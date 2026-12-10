#!/usr/bin/env node
// Serves the app, proxies /api/2.0/* to api.bitbucket.org and (optionally) handles
// "Sign in with Bitbucket" (OAuth 2.0 authorization code grant). No dependencies, Node 18+.
//
//   node server.js
//
// Environment:
//   PORT, HOST                 listen address (default 0.0.0.0:8080; Render sets PORT)
//   BITBUCKET_CLIENT_ID        OAuth consumer key     } both set = Bitbucket login enabled
//   BITBUCKET_CLIENT_SECRET    OAuth consumer secret  }
//   SESSION_SECRET             key for the encrypted session cookie. Without it a random key is used
//                              and everyone is signed out whenever the server restarts.
//   PUBLIC_URL                 URL the browser uses to reach this server, e.g. https://bbm.example.com
//                              (the OAuth callback is PUBLIC_URL + /auth/callback). On Render this
//                              defaults to RENDER_EXTERNAL_URL.
//
// Sessions are stateless: the OAuth tokens are encrypted (AES-256-GCM) into an HttpOnly cookie,
// so they survive restarts and are never readable by page scripts.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const CLIENT_ID = process.env.BITBUCKET_CLIENT_ID || '';
const CLIENT_SECRET = process.env.BITBUCKET_CLIENT_SECRET || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const BB_WEB = (process.env.BITBUCKET_URL || 'https://bitbucket.org').replace(/\/+$/, '');      // overridable for tests
const BB_API = (process.env.BITBUCKET_API || 'https://api.bitbucket.org').replace(/\/+$/, '');
const OAUTH = !!(CLIENT_ID && CLIENT_SECRET);
const SECURE = PUBLIC_URL.startsWith('https://');
const SESSION_DAYS = 30;
const KEY = process.env.SESSION_SECRET
  ? crypto.createHash('sha256').update(process.env.SESSION_SECRET).digest()
  : crypto.randomBytes(32);

const FILES = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' https:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  ...(SECURE ? { 'strict-transport-security': 'max-age=31536000' } : {}),
};

/* ---------- encrypted cookies ---------- */

function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}

function unseal(str) {
  try {
    const b = Buffer.from(str, 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  } catch { return null; }
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function cookie(name, value, maxAgeSec) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${SECURE ? '; Secure' : ''}`;
}

// Session: { a: access token, r: refresh token (optional), e: access expiry (ms), u: user, c: created (ms) }
// OAuth tokens can be long (JWTs), so the sealed session is split over several cookies
// (bbm_sid0, bbm_sid1, ...) to stay below the browser limit of ~4 KB per cookie.
const CHUNK = 3500;
const MAX_CHUNKS = 8;

function getSession(req) {
  const c = parseCookies(req);
  let raw = '';
  for (let i = 0; i < MAX_CHUNKS && c['bbm_sid' + i]; i++) raw += c['bbm_sid' + i];
  const s = raw && unseal(raw);
  if (!s || !s.a || s.c + SESSION_DAYS * 864e5 <= Date.now()) return null;
  if (!s.r && s.e <= Date.now()) return null;            // no refresh token and access expired
  return s;
}

function sessionCookies(s) {
  const left = Math.max(Math.floor((s.c + SESSION_DAYS * 864e5 - Date.now()) / 1000), 0);
  const sealed = seal(s);
  const parts = sealed.match(new RegExp(`.{1,${CHUNK}}`, 'g'));
  if (parts.length > MAX_CHUNKS) console.error(`Session too large (${sealed.length} bytes), sign-in will not persist.`);
  const out = [];
  for (let i = 0; i < MAX_CHUNKS; i++) out.push(cookie('bbm_sid' + i, parts[i] || '', parts[i] ? left : 0));
  return out;
}

function clearSessionCookies() {
  const out = [cookie('bbm_sid', '', 0)];               // cookie name used by older versions
  for (let i = 0; i < MAX_CHUNKS; i++) out.push(cookie('bbm_sid' + i, '', 0));
  return out;
}

/* ---------- OAuth ---------- */

async function tokenRequest(params) {
  const res = await fetch(`${BB_WEB}/site/oauth2/access_token`, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(params).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    const err = new Error(`Token request failed (${res.status}): ${body.error_description || body.error || 'unknown error'}`);
    err.tokenError = true;
    throw err;
  }
  return body;
}

function applyTokens(s, t) {
  s.a = t.access_token;
  if (t.refresh_token) s.r = t.refresh_token;
  s.e = Date.now() + (Number(t.expires_in) || 3600) * 1000;
}

// Concurrent requests with the same session share one refresh.
const refreshing = new Map(); // refresh token -> Promise<token response>

// Makes sure s.a is valid (refreshing shortly before expiry). Returns true if the session changed.
async function ensureAccess(s, force = false) {
  if (!force && s.e - Date.now() > 60e3) return false;
  if (!s.r) {                                              // no refresh token: sign in again when it expires
    if (s.e > Date.now() && !force) return false;
    const err = new Error('Access token expired and no refresh token available');
    err.tokenError = true;
    throw err;
  }
  let p = refreshing.get(s.r);
  if (!p) {
    p = tokenRequest({ grant_type: 'refresh_token', refresh_token: s.r });
    refreshing.set(s.r, p);
    p.catch(() => {}).finally(() => setTimeout(() => refreshing.delete(s.r), 5000));
  }
  applyTokens(s, await p);
  return true;
}

/* ---------- handlers ---------- */

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function json(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), { 'content-type': 'application/json', ...headers });
}

async function handleAuth(req, res, url) {
  if (url.pathname === '/auth/config' && req.method === 'GET') {
    const s = OAUTH ? getSession(req) : null;
    return json(res, 200, { oauth: OAUTH, user: s ? s.u || { display_name: 'Bitbucket' } : null });
  }
  if (!OAUTH) return send(res, 404, 'Bitbucket login is not configured on this server.');

  if (url.pathname === '/auth/login' && req.method === 'GET') {
    const state = crypto.randomBytes(24).toString('base64url');
    const target = `${BB_WEB}/site/oauth2/authorize?` + new URLSearchParams({ client_id: CLIENT_ID, response_type: 'code', state });
    return send(res, 302, '', { location: target, 'set-cookie': cookie('bbm_state', seal({ s: state, x: Date.now() + 10 * 60e3 }), 600) });
  }

  if (url.pathname === '/auth/callback' && req.method === 'GET') {
    const fail = msg => send(res, 302, '', {
      location: '/?auth_error=' + encodeURIComponent(msg),
      'set-cookie': cookie('bbm_state', '', 0),
    });
    if (url.searchParams.get('error')) return fail(url.searchParams.get('error_description') || url.searchParams.get('error'));
    // The state must match the one this browser started with (protects against login CSRF).
    const st = unseal(parseCookies(req).bbm_state || '');
    const state = url.searchParams.get('state');
    if (!st || !state || st.s !== state || st.x < Date.now()) {
      console.log(`OAuth callback: state check failed (state cookie ${st ? 'present' : 'missing'}, state param ${state ? 'present' : 'missing'})`);
      return fail('Login expired or invalid, please try again.');
    }
    const code = url.searchParams.get('code');
    if (!code) return fail('No authorization code received.');
    try {
      const s = { c: Date.now(), u: null };
      const t = await tokenRequest({ grant_type: 'authorization_code', code });
      applyTokens(s, t);
      // Diagnostics without secrets: which fields came back and how large they are.
      console.log('OAuth login: token response fields:', Object.keys(t).join(', '),
        `| access token ${String(t.access_token || '').length} chars | refresh token ${t.refresh_token ? String(t.refresh_token).length + ' chars' : 'missing'}`,
        `| expires_in ${t.expires_in} | scopes ${t.scopes || t.scope || '-'}`);
      try {
        const u = await fetch(`${BB_API}/2.0/user`, { headers: { Authorization: 'Bearer ' + s.a } });
        if (u.ok) { const j = await u.json(); s.u = { display_name: j.display_name }; }
      } catch { /* display name is optional */ }
      const cookies = sessionCookies(s);
      console.log(`OAuth login: session stored in ${cookies.filter(c => !c.includes('Max-Age=0')).length} cookie(s), user ${s.u ? 'loaded' : 'not loaded'}`);
      return send(res, 302, '', { location: '/?auth=ok', 'set-cookie': [...cookies, cookie('bbm_state', '', 0)] });
    } catch (err) {
      console.error('OAuth callback:', err.message);
      return fail('Could not complete the Bitbucket login.');
    }
  }

  if (url.pathname === '/auth/logout' && req.method === 'POST') {
    return json(res, 200, { ok: true }, { 'set-cookie': clearSessionCookies() });
  }
  return send(res, 404, 'Not found');
}

async function handleProxy(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, '');
  const headers = {};
  for (const h of ['range', 'accept']) if (req.headers[h]) headers[h] = req.headers[h];

  let s = null, changed = false;
  if (req.headers.authorization) {
    headers.authorization = req.headers.authorization;   // token mode: pass the browser's token through
  } else {
    s = OAUTH ? getSession(req) : null;
    // Session mode: require a custom header. Other sites cannot send it without a CORS preflight,
    // which this server never answers, so they cannot use the session cookie (CSRF protection).
    if (!s || req.headers['x-bbm'] !== '1') {
      return json(res, 401, { error: { message: 'Not signed in' } }, { 'x-bbm-proxy': '1' });
    }
  }

  const target = BB_API + url.pathname.slice(4) + url.search;
  try {
    let up;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (s) {
        if (await ensureAccess(s, attempt > 0)) changed = true;
        headers.authorization = 'Bearer ' + s.a;
      }
      // fetch follows redirects (e.g. to signed log URLs) and drops Authorization on cross-origin hops.
      up = await fetch(target, { method: req.method, headers });
      if (!(s && up.status === 401)) break;                 // retry once with a fresh token
    }
    const out = { 'x-bbm-proxy': '1' };
    for (const h of ['content-type', 'content-range']) if (up.headers.get(h)) out[h] = up.headers.get(h);
    if (changed) out['set-cookie'] = sessionCookies(s);
    return send(res, up.status, Buffer.from(await up.arrayBuffer()), out);
  } catch (err) {
    if (s && err.tokenError) {                              // refresh token revoked: sign in again
      return json(res, 401, { error: { message: 'Session expired, please sign in again.' } },
        { 'x-bbm-proxy': '1', 'set-cookie': clearSessionCookies() });
    }
    return send(res, 502, 'Upstream error: ' + err.message, { 'content-type': 'text/plain', 'x-bbm-proxy': '1' });
  }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/healthz') return send(res, 200, 'ok', { 'content-type': 'text/plain' });
    if (url.pathname.startsWith('/auth/')) return await handleAuth(req, res, url);
    if (url.pathname.startsWith('/api/2.0/')) return await handleProxy(req, res, url);
  } catch (err) {
    console.error(err);
    return send(res, 500, 'Internal error');
  }
  const file = FILES[url.pathname];
  if (!file) return send(res, 404, 'Not found');
  fs.readFile(path.join(__dirname, file), (err, data) => {
    if (err) return send(res, 500, '');
    send(res, 200, data, { 'content-type': TYPES[path.extname(file)], 'cache-control': 'no-cache' });
  });
}).listen(PORT, HOST, () => {
  console.log(`Bitbucket Mobile on http://${HOST}:${PORT} (public URL: ${PUBLIC_URL})`);
  console.log(OAUTH
    ? `Bitbucket login enabled. OAuth callback URL: ${PUBLIC_URL}/auth/callback`
    : 'Bitbucket login disabled (set BITBUCKET_CLIENT_ID and BITBUCKET_CLIENT_SECRET to enable).');
  if (OAUTH && !process.env.SESSION_SECRET) console.log('SESSION_SECRET not set: sessions end when the server restarts.');
});
