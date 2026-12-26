'use strict';
/*
 * chorus — servidor.
 * Sem dependências: só Node.js (>=18). Faz três coisas:
 *   1. serve os arquivos da pasta public/
 *   2. faz o login com o Spotify (OAuth com PKCE, sem Client Secret)
 *   3. repassa consultas à API do Spotify (/api/spotify/*) e cria a
 *      playlist "pra hoje" (POST /api/playlist-hoje).
 * O token do Spotify nunca sai do servidor: o frontend só vê dados.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// ---------- .env mínimo (só para rodar local; no Render usa env vars) ----------
function carregarEnv(arquivo) {
  let texto;
  try {
    texto = fs.readFileSync(arquivo, 'utf8');
  } catch {
    return;
  }
  for (const linha of texto.split(/\r?\n/)) {
    if (linha.trim().startsWith('#')) continue;
    const m = linha.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const valor = m[2].replace(/^["']|["']$/g, '');
    if (!(m[1] in process.env)) process.env[m[1]] = valor;
  }
}
carregarEnv(path.join(__dirname, '.env'));

const PORT = Number(process.env.PORT) || 3000;
const CLIENT_ID = (process.env.SPOTIFY_CLIENT_ID || '').trim();
const REDIRECT_URI = process.env.SPOTIFY_REDIRECT_URI || `http://127.0.0.1:${PORT}/callback`;
const SCOPES =
  'user-top-read user-read-recently-played user-library-read ' +
  'playlist-read-private playlist-modify-private user-read-private';
const PUBLIC_DIR = path.join(__dirname, 'public');
const CONFIGURADO = CLIENT_ID !== '' && CLIENT_ID !== 'cole_aqui_o_client_id';

// Os PNGs de ícone viajam no repositório como .b64 (snapshot só aceita
// texto); ao iniciar, materializa os PNGs que o manifest/atalho pedem.
for (const nome of ['apple-touch-icon.png', 'icon-192.png', 'icon-512.png']) {
  try {
    const b64 = fs.readFileSync(path.join(PUBLIC_DIR, `${nome}.b64`), 'utf8');
    fs.writeFileSync(path.join(PUBLIC_DIR, nome), Buffer.from(b64.trim(), 'base64'));
  } catch {
    // Sem o .b64, segue com o PNG que já estiver na pasta (uso local).
  }
}

// ---------- sessões em memória ----------
const sessoes = new Map();

function pegarSessao(req, res) {
  const cookies = {};
  for (const par of (req.headers.cookie || '').split(';')) {
    const i = par.indexOf('=');
    if (i > 0) cookies[par.slice(0, i).trim()] = par.slice(i + 1).trim();
  }
  let sid = cookies.chorus_sid;
  if (!sid || !sessoes.has(sid)) {
    sid = crypto.randomBytes(24).toString('base64url');
    sessoes.set(sid, {});
    const seguro = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader(
      'Set-Cookie',
      `chorus_sid=${sid}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${seguro}`
    );
  }
  return sessoes.get(sid);
}

// ---------- Spotify ----------
async function pedirToken(parametros) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(parametros),
  });
  const dados = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(dados.error_description || dados.error || `HTTP ${r.status}`);
  return dados;
}

function guardarTokens(sessao, dados) {
  sessao.accessToken = dados.access_token;
  if (dados.refresh_token) sessao.refreshToken = dados.refresh_token;
  sessao.expiraEm = Date.now() + Math.max(30, (dados.expires_in || 3600) - 60) * 1000;
}

async function tokenValido(sessao) {
  if (!sessao.accessToken) return null;
  if (Date.now() < sessao.expiraEm) return sessao.accessToken;
  if (!sessao.refreshToken) return null;
  try {
    guardarTokens(
      sessao,
      await pedirToken({
        grant_type: 'refresh_token',
        refresh_token: sessao.refreshToken,
        client_id: CLIENT_ID,
      })
    );
    return sessao.accessToken;
  } catch {
    delete sessao.accessToken;
    delete sessao.refreshToken;
    return null;
  }
}

// Chamada genérica à API do Spotify com o token da sessão.
// Devolve {status, corpo, retryAfter} — inclusive 429, sem esconder nada.
async function chamarSpotify(sessao, metodo, caminho, corpoJson) {
  const token = await tokenValido(sessao);
  if (!token) return { status: 401, corpo: { error: 'nao_logado' } };
  const opcoes = { method: metodo, headers: { Authorization: `Bearer ${token}` } };
  if (corpoJson !== undefined) {
    opcoes.headers['Content-Type'] = 'application/json';
    opcoes.body = JSON.stringify(corpoJson);
  }
  const r = await fetch('https://api.spotify.com' + caminho, opcoes);
  const texto = await r.text();
  let corpo;
  try {
    corpo = texto ? JSON.parse(texto) : {};
  } catch {
    corpo = { error: texto.slice(0, 200) };
  }
  return { status: r.status, corpo, retryAfter: r.headers.get('retry-after') };
}

// ---------- utilidades HTTP ----------
function json(res, status, corpo, extras = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extras,
  });
  res.end(JSON.stringify(corpo));
}

function redirecionar(res, url) {
  res.writeHead(302, { Location: url, 'Cache-Control': 'no-store' });
  res.end();
}

function lerCorpoJson(req) {
  return new Promise((resolve, reject) => {
    let tamanho = 0;
    const partes = [];
    req.on('data', (p) => {
      tamanho += p.length;
      if (tamanho > 64 * 1024) {
        reject(new Error('corpo_grande'));
        req.destroy();
        return;
      }
      partes.push(p);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(partes).toString('utf8') || '{}'));
      } catch {
        reject(new Error('json_invalido'));
      }
    });
    req.on('error', reject);
  });
}

const TIPOS = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function servirArquivo(res, pathname) {
  const relativo = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const alvo = path.normalize(path.join(PUBLIC_DIR, relativo));
  if (alvo !== PUBLIC_DIR && !alvo.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403);
    return res.end('Acesso negado');
  }
  fs.readFile(alvo, (erro, dados) => {
    if (erro) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Página não encontrada');
    }
    res.writeHead(200, {
      'Content-Type': TIPOS[path.extname(alvo)] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-cache',
    });
    res.end(dados);
  });
}

// ---------- proxy: só leitura, só caminhos conhecidos da API ----------
const PREFIXOS_PERMITIDOS = [
  '/v1/me/top/',
  '/v1/me/albums',
  '/v1/me/playlists',
  '/v1/me/player/recently-played',
  '/v1/browse/new-releases',
  '/v1/artists/',
  '/v1/albums/',
  '/v1/search',
  '/v1/playlists/',
];

function caminhoPermitido(caminho) {
  if (caminho.includes('..') || caminho.includes('\\')) return false;
  return PREFIXOS_PERMITIDOS.some((p) => caminho === p || caminho.startsWith(p));
}

// ---------- rotas ----------
async function tratar(req, res) {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const { pathname } = url;

  if (pathname === '/healthz') {
    return json(res, 200, { ok: true, app: 'chorus', configurado: CONFIGURADO });
  }

  const rotaApp =
    pathname.startsWith('/api/') ||
    pathname === '/login' ||
    pathname === '/callback' ||
    pathname === '/logout';
  if (!rotaApp) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      return res.end();
    }
    return servirArquivo(res, pathname);
  }

  const sessao = pegarSessao(req, res);

  if (pathname === '/login') {
    if (!CONFIGURADO) return redirecionar(res, '/?erro=sem_client_id');
    sessao.verificador = crypto.randomBytes(64).toString('base64url');
    sessao.estado = crypto.randomBytes(16).toString('base64url');
    const desafio = crypto.createHash('sha256').update(sessao.verificador).digest('base64url');
    const destino = new URL('https://accounts.spotify.com/authorize');
    destino.search = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      scope: SCOPES,
      redirect_uri: REDIRECT_URI,
      state: sessao.estado,
      code_challenge_method: 'S256',
      code_challenge: desafio,
    }).toString();
    return redirecionar(res, destino.toString());
  }

  if (pathname === '/callback') {
    const codigo = url.searchParams.get('code');
    const estado = url.searchParams.get('state');
    if (url.searchParams.get('error')) return redirecionar(res, '/?erro=negado');
    if (!codigo || !sessao.estado || estado !== sessao.estado) {
      return redirecionar(res, '/?erro=estado');
    }
    try {
      const dados = await pedirToken({
        grant_type: 'authorization_code',
        code: codigo,
        redirect_uri: REDIRECT_URI,
        client_id: CLIENT_ID,
        code_verifier: sessao.verificador,
      });
      guardarTokens(sessao, dados);
      delete sessao.verificador;
      delete sessao.estado;
      return redirecionar(res, '/');
    } catch (e) {
      console.error('Falha no login:', e.message);
      return redirecionar(res, '/?erro=token');
    }
  }

  if (pathname === '/logout') {
    for (const k of Object.keys(sessao)) delete sessao[k];
    return redirecionar(res, '/');
  }

  // Quem está logado (e se o servidor está configurado). Sem token aqui.
  if (pathname === '/api/me') {
    const token = await tokenValido(sessao);
    if (!token) return json(res, 200, { configurado: CONFIGURADO, logado: false, perfil: null });
    try {
      const r = await chamarSpotify(sessao, 'GET', '/v1/me');
      if (r.status !== 200) {
        const extras = r.retryAfter ? { 'Retry-After': r.retryAfter } : {};
        return json(
          res,
          r.status === 401 ? 200 : r.status,
          { configurado: CONFIGURADO, logado: false, perfil: null, erro_spotify: r.status },
          extras
        );
      }
      const p = r.corpo;
      sessao.spotifyId = p.id;
      return json(res, 200, {
        configurado: CONFIGURADO,
        logado: true,
        perfil: {
          id: p.id,
          nome: p.display_name || '',
          foto: (p.images && p.images[0] && p.images[0].url) || '',
          pais: p.country || '',
          produto: p.product || '',
        },
      });
    } catch (e) {
      return json(res, 502, { error: 'falha_de_rede', detalhe: e.message });
    }
  }

  // Cria a playlist "pra hoje" na conta da pessoa (privada) e adiciona as faixas.
  if (pathname === '/api/playlist-hoje') {
    if (req.method !== 'POST') return json(res, 405, { error: 'metodo' });
    let corpo;
    try {
      corpo = await lerCorpoJson(req);
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
    const uris = Array.isArray(corpo.uris) ? corpo.uris : [];
    const validas = uris.filter((u) => typeof u === 'string' && /^spotify:track:[A-Za-z0-9]+$/.test(u));
    if (!validas.length || validas.length !== uris.length || validas.length > 50) {
      return json(res, 400, { error: 'uris_invalidas' });
    }
    const nome = String(corpo.nome || 'pra hoje à noite · chorus').slice(0, 100);
    const descricao = String(corpo.descricao || 'Montada pelo chorus a partir do seu gosto.').slice(0, 300);
    try {
      const eu = await chamarSpotify(sessao, 'GET', '/v1/me');
      if (eu.status !== 200) {
        const extras = eu.retryAfter ? { 'Retry-After': eu.retryAfter } : {};
        return json(res, eu.status, { error: 'spotify', detalhe: eu.corpo }, extras);
      }
      const criada = await chamarSpotify(
        sessao,
        'POST',
        `/v1/users/${encodeURIComponent(eu.corpo.id)}/playlists`,
        { name: nome, description: descricao, public: false }
      );
      if (criada.status !== 201 && criada.status !== 200) {
        const extras = criada.retryAfter ? { 'Retry-After': criada.retryAfter } : {};
        return json(res, criada.status, { error: 'spotify', detalhe: criada.corpo }, extras);
      }
      const playlistId = criada.corpo.id;
      const adicionadas = await chamarSpotify(
        sessao,
        'POST',
        `/v1/playlists/${encodeURIComponent(playlistId)}/tracks`,
        { uris: validas }
      );
      if (adicionadas.status !== 201 && adicionadas.status !== 200) {
        const extras = adicionadas.retryAfter ? { 'Retry-After': adicionadas.retryAfter } : {};
        return json(
          res,
          adicionadas.status,
          { error: 'spotify', detalhe: adicionadas.corpo, playlist_id: playlistId },
          extras
        );
      }
      return json(res, 201, {
        id: playlistId,
        url: (criada.corpo.external_urls && criada.corpo.external_urls.spotify) || '',
        faixas: validas.length,
      });
    } catch (e) {
      return json(res, 502, { error: 'falha_de_rede', detalhe: e.message });
    }
  }

  // Proxy de leitura: /api/spotify/v1/... -> https://api.spotify.com/v1/...
  if (pathname.startsWith('/api/spotify/')) {
    if (req.method !== 'GET') return json(res, 405, { error: 'metodo' });
    const caminho = pathname.slice('/api/spotify'.length);
    if (!caminhoPermitido(caminho)) return json(res, 404, { error: 'rota_desconhecida' });
    try {
      const r = await chamarSpotify(sessao, 'GET', caminho + url.search);
      const extras = r.retryAfter ? { 'Retry-After': r.retryAfter } : {};
      return json(res, r.status, r.corpo, extras);
    } catch (e) {
      return json(res, 502, { error: 'falha_de_rede', detalhe: e.message });
    }
  }

  return json(res, 404, { error: 'rota_desconhecida' });
}

const servidor = http.createServer((req, res) => {
  tratar(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: 'erro_interno' });
    else res.end();
  });
});

// 0.0.0.0 para funcionar no Render; localmente continua em 127.0.0.1 também.
servidor.listen(PORT, '0.0.0.0', () => {
  console.log(`chorus rodando na porta ${PORT} (http://127.0.0.1:${PORT})`);
  if (!CONFIGURADO) {
    console.log('Aviso: SPOTIFY_CLIENT_ID não definido — a tela de entrada mostra a configuração pendente.');
  }
});
