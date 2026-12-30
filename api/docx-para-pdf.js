// api/docx-para-pdf.js  (função da Vercel)
// Recebe o DOCX já preenchido (binário) e devolve o PDF.
// Conversão principal: iLoveAPI (iLovePDF), ferramenta officepdf.
//   Variável de ambiente na Vercel: ILOVEPDF_PUBLIC_KEY
//   (chave pública do projeto em https://www.iloveapi.com/user/projects)
// Reserva: se a chave da iLoveAPI não estiver configurada, usa a
// ConvertAPI como antes (CONVERTAPI_TOKEN), para não quebrar a emissão
// enquanto a chave nova não é cadastrada. Se a iLoveAPI falhar, NÃO cai
// para a ConvertAPI sozinho, para não gastar conversão paga sem aviso.

const LIMITE_BYTES = 4.4 * 1024 * 1024; // limite de payload da Vercel (4,5 MB)

async function lerCorpo(req) {
    const partes = [];
    let total = 0;
    for await (const p of req) {
        total += p.length;
        if (total > LIMITE_BYTES) throw new Error('Arquivo grande demais para converter.');
        partes.push(p);
    }
    return Buffer.concat(partes);
}

function ehDocx(buf) {
    // DOCX é um ZIP: começa com "PK\x03\x04".
    return buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

async function fetchComPrazo(url, opcoes = {}, ms = 50000) {
    return fetch(url, { ...opcoes, signal: AbortSignal.timeout(ms) });
}

async function erroDe(resposta, etapa) {
    let detalhe = '';
    try { detalhe = (await resposta.text()).slice(0, 300); } catch (e) { /* sem detalhe */ }
    return new Error(`Erro na conversão (${etapa}, HTTP ${resposta.status}). ${detalhe}`.trim());
}

// ------------------------------------------------------------
// iLoveAPI: auth -> start -> upload -> process -> download
// ------------------------------------------------------------
async function converterIloveApi(docx) {
    const chave = process.env.ILOVEPDF_PUBLIC_KEY;

    const auth = await fetchComPrazo('https://api.ilovepdf.com/v1/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ public_key: chave })
    });
    if (!auth.ok) throw await erroDe(auth, 'autenticação iLoveAPI');
    const { token } = await auth.json();
    if (!token) throw new Error('Erro na conversão (autenticação iLoveAPI sem token).');
    const cabecalho = { Authorization: `Bearer ${token}` };

    const inicio = await fetchComPrazo('https://api.ilovepdf.com/v1/start/officepdf', {
        headers: cabecalho
    });
    if (!inicio.ok) throw await erroDe(inicio, 'início iLoveAPI');
    const { server, task } = await inicio.json();
    // O servidor de processamento vem da resposta; só aceita host da iLovePDF.
    if (!server || !/^[a-z0-9-]+\.ilovepdf\.com$/i.test(server) || !task) {
        throw new Error('Erro na conversão (resposta inesperada da iLoveAPI).');
    }
    const base = `https://${server}/v1`;

    const form = new FormData();
    form.append('task', task);
    form.append('file', new Blob([docx], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    }), 'documento.docx');
    const envio = await fetchComPrazo(`${base}/upload`, {
        method: 'POST',
        headers: cabecalho,
        body: form
    });
    if (!envio.ok) throw await erroDe(envio, 'envio iLoveAPI');
    const { server_filename } = await envio.json();
    if (!server_filename) throw new Error('Erro na conversão (envio iLoveAPI sem arquivo).');

    const processo = await fetchComPrazo(`${base}/process`, {
        method: 'POST',
        headers: { ...cabecalho, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            task,
            tool: 'officepdf',
            files: [{ server_filename, filename: 'documento.docx' }]
        })
    });
    if (!processo.ok) throw await erroDe(processo, 'processamento iLoveAPI');

    const download = await fetchComPrazo(`${base}/download/${encodeURIComponent(task)}`, {
        headers: cabecalho
    });
    if (!download.ok) throw await erroDe(download, 'download iLoveAPI');
    return Buffer.from(await download.arrayBuffer());
}

// ------------------------------------------------------------
// ConvertAPI (reserva, só enquanto a chave da iLoveAPI não existe)
// ------------------------------------------------------------
async function converterConvertApi(docx) {
    const form = new FormData();
    form.append('File', new Blob([docx]), 'documento.docx');
    form.append('StoreFile', 'false');

    const r = await fetchComPrazo('https://v2.convertapi.com/convert/docx/to/pdf', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.CONVERTAPI_TOKEN}` },
        body: form
    });
    if (!r.ok) throw await erroDe(r, 'ConvertAPI');

    const json = await r.json();
    const url = json?.Files?.[0]?.Url;
    if (!url) throw new Error('Erro na conversão (ConvertAPI sem arquivo).');
    const pdf = await fetchComPrazo(url);
    if (!pdf.ok) throw await erroDe(pdf, 'download ConvertAPI');
    return Buffer.from(await pdf.arrayBuffer());
}

async function handler(req, res) {
    // Teste rápido: abrir /api/docx-para-pdf no navegador mostra se a função
    // está no ar e qual conversão está configurada (sem mostrar chave).
    if (req.method === 'GET') {
        const provedor = process.env.ILOVEPDF_PUBLIC_KEY
            ? 'iLoveAPI'
            : process.env.CONVERTAPI_TOKEN
                ? 'ConvertAPI (reserva, cadastre ILOVEPDF_PUBLIC_KEY)'
                : 'NENHUM - cadastre ILOVEPDF_PUBLIC_KEY na Vercel';
        return res.status(200).send(`Função no ar. Conversão configurada: ${provedor}`);
    }
    if (req.method !== 'POST') return res.status(405).end();
    if (!process.env.ILOVEPDF_PUBLIC_KEY && !process.env.CONVERTAPI_TOKEN) {
        return res.status(500).send('Conversão não configurada: cadastre ILOVEPDF_PUBLIC_KEY na Vercel.');
    }

    try {
        const docx = await lerCorpo(req);
        if (!ehDocx(docx)) return res.status(400).send('Arquivo inválido: esperado um DOCX.');

        const pdf = process.env.ILOVEPDF_PUBLIC_KEY
            ? await converterIloveApi(docx)
            : await converterConvertApi(docx);

        res.status(200);
        res.setHeader('Content-Type', 'application/pdf');
        res.send(pdf);
    } catch (e) {
        res.status(500).send(String(e.message || e));
    }
}

module.exports = handler;
module.exports.config = { api: { bodyParser: false } };
