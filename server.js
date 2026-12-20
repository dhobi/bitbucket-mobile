#!/usr/bin/env node
// Serves the app, proxies /api/2.0/* to api.bitbucket.org and (optionally) handles
// "Sign in with Bitbucket" (OAuth 2.0 authorization code grant). No dependencies, Node 20+.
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
//
// The proxy only serves signed-in sessions and only the API calls the app makes (allowlist below).
// API tokens of the token sign-in never pass through this server.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const dns = require('dns').promises;
const net = require('net');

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
// Separate keys for the session and the login state, derived with HKDF from SESSION_SECRET.
const SECRET = process.env.SESSION_SECRET ? Buffer.from(process.env.SESSION_SECRET) : crypto.randomBytes(32);
const deriveKey = purpose => Buffer.from(crypto.hkdfSync('sha256', SECRET, 'bitbucket-mobile', purpose, 32));
const KEYS = { session: deriveKey('session v2'), state: deriveKey('oauth state v2') };
// Cookie names: on https the __Host- prefix binds the cookies to this exact host.
const CK = SECURE ? '__Host-bbm_' : 'bbm_';

const MAX_BODY = 20 * 1024 * 1024;        // largest upstream response passed on (full step logs)
const UPSTREAM_TIMEOUT = 30e3;

const FILES = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'referrer-policy': 'no-referrer',
  // connect-src stays https: because step logs (token sign-in) are redirected to storage hosts that are not documented.
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self' https:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  ...(SECURE ? { 'strict-transport-security': 'max-age=31536000' } : {}),
};

/* ---------- encrypted cookies ---------- */

function seal(obj, key = KEYS.session) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}

function unseal(str, key = KEYS.session) {
  try {
    const b = Buffer.from(str, 'base64url');
    if (b.length < 29) return null;                          // 12 IV + 16 tag + at least 1 byte
    const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  } catch { return null; }
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* malformed: ignore */ }
  }
  return out;
}

function cookie(name, value, maxAgeSec) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${SECURE ? '; Secure' : ''}`;
}

// Session: { i: id, a: access token, r: refresh token (optional), e: access expiry (ms), u: user, c: created (ms) }
// OAuth tokens can be long (JWTs), so the sealed session is split over several cookies
// (bbm_sid0, bbm_sid1, ...) to stay below the browser limit of ~4 KB per cookie. Six chunks (~21 KB)
// stay below the request header limit (raised to 32 KB below).
const CHUNK = 3500;
const MAX_CHUNKS = 6;
const OLD_CHUNKS = 8;                     // cleared on sign-out (earlier versions used up to 8)

// Signed-out session ids, so a copied cookie stops working after "Sign out". Kept in memory
// until the session would expire anyway; a server restart forgets them.
const revoked = new Map();                // session id -> expiry (ms)
setInterval(() => { const now = Date.now(); for (const [k, x] of revoked) if (x <= now) revoked.delete(k); }, 3600e3).unref();

function getSession(req) {
  const c = parseCookies(req);
  let raw = '';
  for (let i = 0; i < MAX_CHUNKS && c[CK + 'sid' + i]; i++) raw += c[CK + 'sid' + i];
  const s = raw && unseal(raw);
  if (!s || !s.a || !s.i || revoked.has(s.i) || s.c + SESSION_DAYS * 864e5 <= Date.now()) return null;
  if (!s.r && s.e <= Date.now()) return null;            // no refresh token and access expired
  return s;
}

function sessionCookies(s) {
  const left = Math.max(Math.floor((s.c + SESSION_DAYS * 864e5 - Date.now()) / 1000), 0);
  const sealed = seal(s);
  const parts = sealed.match(new RegExp(`.{1,${CHUNK}}`, 'g'));
  if (parts.length > MAX_CHUNKS) {
    const err = new Error(`Session too large (${sealed.length} bytes)`);
    err.tokenError = true;
    throw err;
  }
  const out = [];
  for (let i = 0; i < MAX_CHUNKS; i++) out.push(cookie(CK + 'sid' + i, parts[i] || '', parts[i] ? left : 0));
  return out;
}

function clearSessionCookies() {
  const out = [];
  for (let i = 0; i < OLD_CHUNKS; i++) out.push(cookie(CK + 'sid' + i, '', 0));
  // Cookie names of earlier versions (without the __Host- prefix).
  const legacy = name => `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE ? '; Secure' : ''}`;
  if (CK !== 'bbm_') for (let i = 0; i < OLD_CHUNKS; i++) out.push(legacy('bbm_sid' + i));
  out.push(legacy('bbm_sid'));
  return out;
}

/* ---------- OAuth ---------- */

async function tokenRequest(params) {
  const res = await fetch(`${BB_WEB}/site/oauth2/access_token`, {
    method: 'POST',
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT),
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
  const r = s.r;
  let p = refreshing.get(r);
  if (!p) {
    p = tokenRequest({ grant_type: 'refresh_token', refresh_token: r });
    refreshing.set(r, p);
    p.catch(() => {}).finally(() => setTimeout(() => refreshing.delete(r), 5000));
  }
  applyTokens(s, await p);
  return true;
}

/* ---------- handlers ---------- */

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

// Login states already used (a state works once), until they expire.
const usedStates = new Map();             // state -> expiry (ms)
setInterval(() => { const now = Date.now(); for (const [k, x] of usedStates) if (x <= now) usedStates.delete(k); }, 60e3).unref();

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
    // Only start a login from this app (or a typed URL), not from links on other sites.
    if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 302, '', { location: '/' });
    const state = crypto.randomBytes(24).toString('base64url');
    const target = `${BB_WEB}/site/oauth2/authorize?` + new URLSearchParams({ client_id: CLIENT_ID, response_type: 'code', state });
    return send(res, 302, '', { location: target, 'set-cookie': cookie(CK + 'state', seal({ s: state, x: Date.now() + 10 * 60e3 }, KEYS.state), 600) });
  }

  if (url.pathname === '/auth/callback' && req.method === 'GET') {
    // Only fixed error codes go to the page (no free text from the URL), see AUTH_ERRORS in app.js.
    const fail = code => send(res, 302, '', { location: '/?auth_error=' + code, 'set-cookie': cookie(CK + 'state', '', 0) });
    // The state must match the one this browser started with (protects against login CSRF), once.
    // Checked first, so a link from another site cannot cancel a login in progress.
    const st = unseal(parseCookies(req)[CK + 'state'] || '', KEYS.state);
    const state = url.searchParams.get('state');
    if (!st || !state || st.s !== state || st.x < Date.now() || usedStates.has(state)) {
      console.log(`OAuth callback: state check failed (state cookie ${st ? 'present' : 'missing'}, state param ${state ? 'present' : 'missing'})`);
      return send(res, 302, '', { location: '/?auth_error=state' });
    }
    usedStates.set(state, st.x);
    const error = url.searchParams.get('error');
    if (error) {
      const safe = /^[a-z_]{1,40}$/.test(error) ? error : 'other';   // never log free text from the URL
      console.log('OAuth callback: Bitbucket returned error', safe);
      return fail(error === 'access_denied' ? 'denied' : 'failed');
    }
    const code = url.searchParams.get('code');
    if (!code) return fail('failed');
    try {
      const s = { i: crypto.randomBytes(12).toString('base64url'), c: Date.now(), u: null };
      const t = await tokenRequest({ grant_type: 'authorization_code', code });
      applyTokens(s, t);
      // Diagnostics without secrets: which fields came back and how large they are.
      console.log('OAuth login: token response fields:', Object.keys(t).join(', '),
        `| access token ${String(t.access_token || '').length} chars | refresh token ${t.refresh_token ? String(t.refresh_token).length + ' chars' : 'missing'}`,
        `| expires_in ${t.expires_in} | scopes ${t.scopes || t.scope || '-'}`);
      try {
        const u = await fetch(`${BB_API}/2.0/user`, { headers: { Authorization: 'Bearer ' + s.a }, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT) });
        if (u.ok) { const j = await u.json(); s.u = { display_name: j.display_name }; }
      } catch { /* display name is optional */ }
      const cookies = sessionCookies(s);
      console.log(`OAuth login: session stored in ${cookies.filter(c => !c.includes('Max-Age=0')).length} cookie(s), user ${s.u ? 'loaded' : 'not loaded'}`);
      return send(res, 302, '', { location: '/?auth=ok', 'set-cookie': [...cookies, cookie(CK + 'state', '', 0)] });
    } catch (err) {
      console.error('OAuth callback:', err.message);
      return fail('failed');
    }
  }

  if (url.pathname === '/auth/logout' && req.method === 'POST') {
    // Same CSRF protection as the proxy: other sites cannot send this header.
    if (req.headers['x-bbm'] !== '1') return json(res, 403, { error: { message: 'Forbidden' } });
    const s = getSession(req);
    if (s) revoked.set(s.i, s.c + SESSION_DAYS * 864e5);
    return json(res, 200, { ok: true }, { 'set-cookie': clearSessionCookies() });
  }
  return send(res, 404, 'Not found');
}

// The API calls the app makes. Anything else is refused, so the proxy cannot be used to reach other
// parts of the Bitbucket API (for example merging pull requests).
const SEG = '[^/]+';
const REPO = `/2\\.0/repositories/${SEG}/${SEG}`;
const PIPE = `${REPO}/pipelines/${SEG}`;
const ALLOW = {
  GET: [
    '/2\\.0/user', '/2\\.0/user/workspaces', `/2\\.0/repositories/${SEG}/?`, `${REPO}/?`, `${REPO}/commit/${SEG}`,
    `${REPO}/pipelines/?`, `${PIPE}/?`, `${PIPE}/steps/?`, `${PIPE}/steps/${SEG}/log`,
  ].map(p => new RegExp(`^${p}$`)),
  POST: [new RegExp(`^${PIPE}/stopPipeline$`)],
};
const isLog = p => /\/steps\/[^/]+\/log$/.test(p);

function allowed(method, pathname) {
  const segs = pathname.split('/');
  if (segs.some(x => { try { const d = decodeURIComponent(x); return d === '.' || d === '..' || /[/\\]/.test(d); } catch { return true; } })) return false;
  return (ALLOW[method] || []).some(re => re.test(pathname));
}

// True for loopback, private, link-local, carrier-grade NAT and other non-public addresses.
function privateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19));
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateAddress(v.slice(7));
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith('ff');
}

// A redirect target for step logs must be https on a public host name that resolves to public addresses.
async function checkRedirect(next) {
  const host = next.hostname.replace(/\.$/, '').toLowerCase();
  const bad = next.protocol !== 'https:' || !host || net.isIP(host.replace(/^\[|\]$/g, '')) || !host.includes('.')
    || /(^|\.)(localhost|local|internal|lan|home|corp|intranet)$/.test(host);
  if (bad) throw new Error('Refused redirect to ' + next.protocol + '//' + host);
  const addrs = await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length || addrs.some(a => privateAddress(a.address))) throw new Error('Refused redirect to ' + host);
}

// fetch with a timeout for the response headers only; the body has its own idle timeout (pipeBody).
async function timedFetch(url, opts) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(Object.assign(new Error('Timeout'), { name: 'TimeoutError' })), UPSTREAM_TIMEOUT);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); } finally { clearTimeout(timer); }
}

// Follows redirects by hand: only for step logs, only to public https hosts, never with the token.
async function upstream(target, method, headers, logRequest) {
  let urlNow = target, hdrs = headers;
  for (let hop = 0; hop < 4; hop++) {
    const r = await timedFetch(urlNow, { method, headers: hdrs, redirect: 'manual' });
    if (r.status < 300 || r.status >= 400 || !r.headers.get('location')) return r;
    if (r.body) r.body.cancel().catch(() => {});
    if (!logRequest || method !== 'GET') throw new Error('Unexpected redirect from Bitbucket');
    const next = new URL(r.headers.get('location'), urlNow);
    await checkRedirect(next);
    if (next.origin !== new URL(urlNow).origin) { hdrs = { ...hdrs }; delete hdrs.authorization; }
    urlNow = next.href;
  }
  throw new Error('Too many redirects');
}

// Passes the upstream body on as a stream, cut off at MAX_BODY.
function pipeBody(up, res, status, headers) {
  const len = +up.headers.get('content-length');
  if (len > MAX_BODY) { up.body && up.body.cancel().catch(() => {}); return send(res, 502, 'Upstream response too large', { 'content-type': 'text/plain', 'x-bbm-proxy': '1' }); }
  res.writeHead(status, { 'cache-control': 'no-store', ...SECURITY_HEADERS, ...headers });
  if (!up.body) return res.end();
  let bytes = 0;
  const body = Readable.fromWeb(up.body);
  // Ends the transfer if Bitbucket sends nothing for UPSTREAM_TIMEOUT (slow but steady logs keep going).
  let idle = setTimeout(() => { body.destroy(); res.destroy(); }, UPSTREAM_TIMEOUT);
  body.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > MAX_BODY) { body.destroy(); res.destroy(); return; }
    idle.refresh();
  });
  body.on('close', () => clearTimeout(idle));
  body.on('error', () => res.destroy());
  res.on('close', () => body.destroy());
  body.pipe(res);
}

async function handleProxy(req, res, url) {
  const p = url.pathname.slice(4);                           // "/2.0/..."
  if (!allowed(req.method, p)) return json(res, 403, { error: { message: 'This request is not supported by the proxy.' } }, { 'x-bbm-proxy': '1' });
  const headers = {};
  for (const h of ['range', 'accept']) if (req.headers[h]) headers[h] = req.headers[h];

  // Signed-in sessions only. The custom header cannot be sent by other sites without a CORS
  // preflight, which this server never answers, so they cannot use the session cookie (CSRF).
  const s = OAUTH ? getSession(req) : null;
  if (!s || req.headers['x-bbm'] !== '1') {
    return json(res, 401, { error: { message: 'Not signed in' } }, { 'x-bbm-proxy': '1' });
  }
  let changed = false;
  const target = BB_API + p + url.search;
  try {
    let up;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (await ensureAccess(s, attempt > 0)) changed = true;
      headers.authorization = 'Bearer ' + s.a;
      up = await upstream(target, req.method, headers, isLog(p));
      if (up.status !== 401) break;                          // retry once with a fresh token
      if (attempt === 0) up.body && await up.body.cancel().catch(() => {});
    }
    const out = { 'x-bbm-proxy': '1' };
    for (const h of ['content-type', 'content-range']) if (up.headers.get(h)) out[h] = up.headers.get(h);
    if (changed) out['set-cookie'] = sessionCookies(s);
    return pipeBody(up, res, up.status, out);
  } catch (err) {
    if (err.tokenError) {                                    // refresh token revoked: sign in again
      return json(res, 401, { error: { message: 'Session expired, please sign in again.' } },
        { 'x-bbm-proxy': '1', 'set-cookie': clearSessionCookies() });
    }
    console.error('Proxy:', err.message);
    return send(res, 502, err.name === 'TimeoutError' ? 'Bitbucket did not answer in time.' : 'Upstream error', { 'content-type': 'text/plain', 'x-bbm-proxy': '1' });
  }
}

/* ---------- rate limits ---------- */

// Per client IP: requests per minute and requests in flight. On Render the client IP is the last
// entry of X-Forwarded-For (added by Render's proxy); elsewhere the socket address.
const LIMITS = { api: { perMin: 600, inFlight: 8 }, auth: { perMin: 30, inFlight: 4 }, config: { perMin: 300, inFlight: 8 } };
const usage = new Map();                  // "kind ip" -> { n, t, inFlight }
setInterval(() => { const now = Date.now(); for (const [k, v] of usage) if (now - v.t > 120e3 && !v.inFlight) usage.delete(k); }, 60e3).unref();

function clientIp(req) {
  const xff = process.env.RENDER && req.headers['x-forwarded-for'];
  return xff ? xff.split(',').pop().trim() : req.socket.remoteAddress || '?';
}

function acquire(kind, req) {
  const key = kind + ' ' + clientIp(req), now = Date.now();
  let u = usage.get(key);
  if (!u || now - u.t > 60e3) { u = { n: 0, t: now, inFlight: u ? u.inFlight : 0 }; usage.set(key, u); }
  if (u.n >= LIMITS[kind].perMin || u.inFlight >= LIMITS[kind].inFlight) return null;
  u.n++; u.inFlight++;
  let done = false;
  return () => { if (!done) { done = true; u.inFlight--; } };
}

const server = http.createServer({ maxHeaderSize: 32 * 1024 }, async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    return send(res, 400, 'Bad request');
  }
  try {
    if (url.pathname === '/healthz') return send(res, 200, 'ok', { 'content-type': 'text/plain' });
    const kind = url.pathname === '/auth/config' ? 'config' : url.pathname.startsWith('/auth/') ? 'auth' : url.pathname.startsWith('/api/') ? 'api' : null;
    if (kind) {
      const release = acquire(kind, req);
      if (!release) return send(res, 429, 'Too many requests, please slow down.', { 'content-type': 'text/plain', 'retry-after': '10', 'x-bbm-proxy': '1' });
      res.on('close', release);
      if (kind !== 'api') return await handleAuth(req, res, url);
      if (url.pathname.startsWith('/api/2.0/')) return await handleProxy(req, res, url);
      return send(res, 404, 'Not found');
    }
  } catch (err) {
    console.error(err);
    if (!res.headersSent) return send(res, 500, 'Internal error');
    return res.destroy();
  }
  const file = FILES[url.pathname];
  if (!file) return send(res, 404, 'Not found');
  fs.readFile(path.join(__dirname, file), (err, data) => {
    if (err) return send(res, 500, '');
    send(res, 200, data, { 'content-type': TYPES[path.extname(file)], 'cache-control': 'no-cache' });
  });
});
server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy();
});
process.on('unhandledRejection', err => console.error('Unhandled rejection:', err));
process.on('uncaughtException', err => { console.error('Uncaught exception:', err); process.exit(1); });
server.listen(PORT, HOST, () => {
  console.log(`Bitbucket Mobile on http://${HOST}:${PORT} (public URL: ${PUBLIC_URL})`);
  console.log(OAUTH
    ? `Bitbucket login enabled. OAuth callback URL: ${PUBLIC_URL}/auth/callback`
    : 'Bitbucket login disabled (set BITBUCKET_CLIENT_ID and BITBUCKET_CLIENT_SECRET to enable).');
  if (OAUTH && !process.env.SESSION_SECRET) console.log('SESSION_SECRET not set: sessions end when the server restarts.');
  else if (OAUTH && process.env.SESSION_SECRET.length < 32) console.log('SESSION_SECRET is short: use at least 32 random characters.');
});
