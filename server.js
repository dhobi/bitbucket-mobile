#!/usr/bin/env node
// Serves the app, proxies /api/2.0/* to api.bitbucket.org and (optionally) handles
// "Sign in with Bitbucket" (OAuth 2.0 authorization code grant). No dependencies, Node 18+.
//
//   node server.js
//
// Environment:
//   PORT, HOST                 listen address (default 0.0.0.0:8080)
//   BITBUCKET_CLIENT_ID        OAuth consumer key     } both set = Bitbucket login enabled
//   BITBUCKET_CLIENT_SECRET    OAuth consumer secret  }
//   PUBLIC_URL                 URL the browser uses to reach this server, e.g. https://bbm.example.com
//                              (the OAuth callback is PUBLIC_URL + /auth/callback)
//
// OAuth tokens never reach the browser: they stay in server memory, and the browser only gets
// an HttpOnly session cookie. Sessions are lost on restart (users sign in again).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const CLIENT_ID = process.env.BITBUCKET_CLIENT_ID || '';
const CLIENT_SECRET = process.env.BITBUCKET_CLIENT_SECRET || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const BB_WEB = (process.env.BITBUCKET_URL || 'https://bitbucket.org').replace(/\/+$/, '');      // overridable for tests
const BB_API = (process.env.BITBUCKET_API || 'https://api.bitbucket.org').replace(/\/+$/, '');
const OAUTH = !!(CLIENT_ID && CLIENT_SECRET);
const SECURE = PUBLIC_URL.startsWith('https://');
const SESSION_DAYS = 30;

const FILES = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

/* ---------- sessions (in memory) ---------- */

const sessions = new Map();      // sid -> { access, refresh, expiresAt, user, created, refreshing }
const pendingStates = new Map(); // state -> expiry (ms)

setInterval(() => {
  const now = Date.now();
  for (const [s, exp] of pendingStates) if (exp < now) pendingStates.delete(s);
  for (const [sid, s] of sessions) if (s.created + SESSION_DAYS * 864e5 < now) sessions.delete(sid);
}, 60e3).unref();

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

function getSession(req) {
  const sid = parseCookies(req).bbm_sid;
  return sid && sessions.has(sid) ? { sid, s: sessions.get(sid) } : null;
}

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
    throw new Error(`Token request failed (${res.status}): ${body.error_description || body.error || 'unknown error'}`);
  }
  return body;
}

function applyTokens(s, t) {
  s.access = t.access_token;
  if (t.refresh_token) s.refresh = t.refresh_token;
  s.expiresAt = Date.now() + (Number(t.expires_in) || 3600) * 1000;
}

// Returns a valid access token, refreshing it shortly before it expires (one refresh at a time).
async function accessToken(s, force = false) {
  if (!force && s.expiresAt - Date.now() > 60e3) return s.access;
  if (!s.refreshing) {
    s.refreshing = tokenRequest({ grant_type: 'refresh_token', refresh_token: s.refresh })
      .then(t => applyTokens(s, t))
      .finally(() => { s.refreshing = null; });
  }
  await s.refreshing;
  return s.access;
}

/* ---------- handlers ---------- */

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'cache-control': 'no-store', ...headers });
  res.end(body);
}

function json(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), { 'content-type': 'application/json', ...headers });
}

async function handleAuth(req, res, url) {
  if (url.pathname === '/auth/config' && req.method === 'GET') {
    const sess = getSession(req);
    return json(res, 200, { oauth: OAUTH, user: sess ? sess.s.user : null });
  }
  if (!OAUTH) return send(res, 404, 'Bitbucket login is not configured on this server.');

  if (url.pathname === '/auth/login' && req.method === 'GET') {
    const state = crypto.randomBytes(24).toString('base64url');
    pendingStates.set(state, Date.now() + 10 * 60e3);
    const target = `${BB_WEB}/site/oauth2/authorize?` + new URLSearchParams({ client_id: CLIENT_ID, response_type: 'code', state });
    return send(res, 302, '', { location: target, 'set-cookie': cookie('bbm_state', state, 600) });
  }

  if (url.pathname === '/auth/callback' && req.method === 'GET') {
    const fail = msg => send(res, 302, '', {
      location: '/?auth_error=' + encodeURIComponent(msg),
      'set-cookie': cookie('bbm_state', '', 0),
    });
    const state = url.searchParams.get('state');
    const code = url.searchParams.get('code');
    if (url.searchParams.get('error')) return fail(url.searchParams.get('error_description') || url.searchParams.get('error'));
    // The state must match the one this browser started with (protects against login CSRF).
    if (!state || state !== parseCookies(req).bbm_state || !pendingStates.has(state)) return fail('Login expired or invalid, please try again.');
    pendingStates.delete(state);
    if (!code) return fail('No authorization code received.');
    try {
      const s = { created: Date.now(), user: null, refreshing: null };
      applyTokens(s, await tokenRequest({ grant_type: 'authorization_code', code }));
      try {
        const u = await fetch(`${BB_API}/2.0/user`, { headers: { Authorization: 'Bearer ' + s.access } });
        if (u.ok) { const j = await u.json(); s.user = { display_name: j.display_name, nickname: j.nickname }; }
      } catch { /* display name is optional */ }
      const sid = crypto.randomBytes(32).toString('base64url');
      sessions.set(sid, s);
      res.writeHead(302, { location: '/', 'cache-control': 'no-store', 'set-cookie': [
        cookie('bbm_sid', sid, SESSION_DAYS * 86400), cookie('bbm_state', '', 0)] });
      return res.end();
    } catch (err) {
      console.error('OAuth callback:', err.message);
      return fail('Could not complete the Bitbucket login.');
    }
  }

  if (url.pathname === '/auth/logout' && req.method === 'POST') {
    const sess = getSession(req);
    if (sess) sessions.delete(sess.sid);
    return json(res, 200, { ok: true }, { 'set-cookie': cookie('bbm_sid', '', 0) });
  }
  return send(res, 404, 'Not found');
}

async function handleProxy(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, '');
  const headers = {};
  for (const h of ['range', 'accept']) if (req.headers[h]) headers[h] = req.headers[h];

  let sess = null;
  if (req.headers.authorization) {
    headers.authorization = req.headers.authorization;   // token mode: pass the browser's token through
  } else {
    sess = getSession(req);
    // Session mode: require a custom header. Other sites cannot send it without a CORS preflight,
    // which this server never answers, so they cannot use the session cookie (CSRF protection).
    if (!sess || req.headers['x-bbm'] !== '1') {
      return json(res, 401, { error: { message: 'Not signed in' } }, { 'x-bbm-proxy': '1' });
    }
  }

  const target = BB_API + url.pathname.slice(4) + url.search;
  try {
    let up;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (sess) headers.authorization = 'Bearer ' + await accessToken(sess.s, attempt > 0);
      // fetch follows redirects (e.g. to signed log URLs) and drops Authorization on cross-origin hops.
      up = await fetch(target, { method: req.method, headers });
      if (!(sess && up.status === 401)) break;            // retry once with a fresh token
    }
    const out = { 'x-bbm-proxy': '1' };
    for (const h of ['content-type', 'content-range']) if (up.headers.get(h)) out[h] = up.headers.get(h);
    return send(res, up.status, Buffer.from(await up.arrayBuffer()), out);
  } catch (err) {
    if (sess && /Token request failed/.test(err.message)) {
      sessions.delete(sess.sid);                            // refresh token revoked: sign in again
      return json(res, 401, { error: { message: 'Session expired, please sign in again.' } }, { 'x-bbm-proxy': '1' });
    }
    return send(res, 502, 'Upstream error: ' + err.message, { 'content-type': 'text/plain', 'x-bbm-proxy': '1' });
  }
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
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
    send(res, 200, data, { 'content-type': TYPES[path.extname(file)] });
  });
}).listen(PORT, HOST, () => {
  console.log(`Bitbucket Mobile on http://${HOST}:${PORT}`);
  console.log(OAUTH
    ? `Bitbucket login enabled. OAuth callback URL: ${PUBLIC_URL}/auth/callback`
    : 'Bitbucket login disabled (set BITBUCKET_CLIENT_ID and BITBUCKET_CLIENT_SECRET to enable).');
});
