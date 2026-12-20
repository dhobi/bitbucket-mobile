'use strict';

const API = 'https://api.bitbucket.org/2.0';
const STORE_KEY = 'bbm.auth';
const PIN_KEY = 'bbm.pins';
const POLL_MS = 5000;

const $view = document.getElementById('view');
const $ptr = document.getElementById('ptr');
const $toast = document.getElementById('toast');

let auth = loadAuth();
let pollTimer = null;
let renderSeq = 0;
let repoCache = null;
let repoFilter = '';
let repoChip = 'all';             // all | running | failed | pinned
let pins = new Set(loadPins());
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');

// The Content-Security-Policy allows no inline style attributes, so colours and bar heights are
// passed as data attributes and set here through the DOM.
function applyDataStyles(root) {
  root.querySelectorAll('[data-bg]').forEach(el => { el.style.background = el.dataset.bg; el.removeAttribute('data-bg'); });
  root.querySelectorAll('[data-h]').forEach(el => { el.style.height = el.dataset.h; el.removeAttribute('data-h'); });
}
new MutationObserver(muts => {
  for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) { applyDataStyles(n); if (n.matches('[data-bg],[data-h]')) applyDataStyles(n.parentNode); }
}).observe(document.getElementById('view'), { childList: true, subtree: true });

/* ---------- auth ---------- */

function loadAuth() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || JSON.parse(sessionStorage.getItem(STORE_KEY));
  } catch { return null; }
}

function saveAuth(a, remember) {
  (remember ? localStorage : sessionStorage).setItem(STORE_KEY, JSON.stringify(a));
}

// Signs out. With "Sign in with Bitbucket" the server ends the session; if that fails, the user
// is told, because the session cookie would otherwise sign them in again on the next visit.
async function clearAuth() {
  if (auth && auth.mode === 'oauth') {
    const res = await fetch('/auth/logout', { method: 'POST', headers: { 'X-BBM': '1' } }).catch(() => null);
    if (!res || !res.ok) { alert('Signing out failed. Check your connection and try again.'); return false; }
  }
  localStorage.removeItem(STORE_KEY);
  sessionStorage.removeItem(STORE_KEY);
  localStorage.removeItem(RT_KEY);
  runtimes.clear();
  auth = null;
  repoCache = null;
  repoStates.clear();
  return true;
}

function authHeader(a) {
  // Atlassian API tokens use Basic auth with the account e-mail.
  // Repository / workspace / project access tokens use Bearer.
  return a.email
    ? 'Basic ' + btoa(unescape(encodeURIComponent(a.email + ':' + a.token)))
    : 'Bearer ' + a.token;
}

function loadPins() {
  try { return JSON.parse(localStorage.getItem(PIN_KEY)) || []; } catch { return []; }
}

function togglePin(full) {
  if (pins.has(full)) pins.delete(full); else pins.add(full);
  localStorage.setItem(PIN_KEY, JSON.stringify([...pins]));
  toast(pins.has(full) ? `Pinned ${full.split('/')[1]}` : `Unpinned ${full.split('/')[1]}`);
}

/* ---------- api ---------- */

// "Sign in with Bitbucket": the server holds the OAuth token, the browser only has a session cookie.
// All API calls then go through the server's /api/2.0 proxy.
const PROXY = '/api/2.0';

// Paths are relative to /2.0. Absolute URLs (the "next" links of paged results) are only accepted
// on api.bitbucket.org/2.0, so credentials are never sent anywhere else.
function requestFor(path, a, extraHeaders = {}) {
  let rel = path;
  if (/^[a-z]+:/i.test(path)) {
    if (!path.startsWith(API + '/')) throw new Error('Refused to follow a link outside api.bitbucket.org.');
    rel = path.slice(API.length);
  }
  if (!rel.startsWith('/')) throw new Error('Invalid API path.');
  if (a.mode === 'oauth') return { url: PROXY + rel, headers: { 'X-BBM': '1', ...extraHeaders } };
  return { url: API + rel, headers: { Authorization: authHeader(a), ...extraHeaders } };
}

async function api(path, opts = {}, a = auth) {
  const rq = requestFor(path, a, { Accept: 'application/json' });
  const res = await fetch(rq.url, { method: opts.method || 'GET', headers: rq.headers });
  if (!res.ok) {
    let msg = res.status + ' ' + res.statusText;
    try {
      const body = await res.json();
      if (body && body.error && body.error.message) msg += ': ' + body.error.message;
    } catch { /* ignore */ }
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  if (res.status === 204) return null;
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function apiAll(path, maxPages = 20) {
  let url = path, out = [];
  for (let i = 0; url && i < maxPages; i++) {
    const page = await api(url);
    out = out.concat(page.values || []);
    url = page.next;
  }
  return out;
}

const enc = encodeURIComponent;
const repoPath = (ws, slug) => `/repositories/${enc(ws)}/${enc(slug)}`;

/* ---------- helpers ---------- */

// Build numbers are integers from Bitbucket; anything else is shown as "?".
const num = n => (Number.isSafeInteger(+n) && n !== '' && n != null ? String(+n) : '?');

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function ago(iso) {
  if (!iso) return '';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  return Math.floor(s / 86400) + 'd ago';
}

function dayLabel(iso) {
  const d = new Date(iso), today = new Date();
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(today) - day(d)) / 86400e3);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString(undefined, diff < 7 ? { weekday: 'long' } : { weekday: 'short', day: 'numeric', month: 'short' });
}

const clock = iso => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

// Elapsed seconds of a pipeline or step: from its start/end timestamps (running: until now),
// falling back to duration_in_seconds, which Bitbucket only sends for finished items.
function elapsed(item, startKey = 'started_on') {
  if (status(item.state).cls === 'paused' && item.duration_in_seconds != null) return item.duration_in_seconds;
  const start = item[startKey] && Date.parse(item[startKey]);
  if (start) {
    const end = item.completed_on ? Date.parse(item.completed_on) : status(item.state).running ? Date.now() : null;
    if (end) return Math.max(0, (end - start) / 1000);
  }
  return item.duration_in_seconds ?? null;
}

function dur(sec) {
  if (sec == null) return '';
  sec = Math.round(sec);
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? `${m}m ${s}s` : `${s}s`;
}

// Duration that keeps counting on screen while the item runs (see the ticker below).
function timer(item, startKey = 'started_on') {
  const secs = elapsed(item, startKey);
  if (secs == null) return '';
  const st = status(item.state);
  const live = st.running && st.cls !== 'paused' && !item.completed_on && item[startKey];
  return live ? `<span data-since="${Date.parse(item[startKey])}">${dur(secs)}</span>` : esc(dur(secs));
}

setInterval(() => {
  if (document.hidden) return;
  document.querySelectorAll('[data-since]').forEach(el => { el.textContent = dur((Date.now() - +el.dataset.since) / 1000); });
}, 1000);

// Maps a pipeline/step state to { cls, label, running }.
function status(state) {
  if (!state) return { cls: '', label: 'Unknown', running: false };
  const name = state.name;
  if (name === 'PENDING') return { cls: 'queued', label: 'Queued', running: true };
  if (name === 'IN_PROGRESS' || name === 'RUNNING') {
    const stage = state.stage && state.stage.name;
    if (stage === 'PAUSED') return { cls: 'paused', label: 'Paused', running: true };
    if (stage === 'HALTED') return { cls: 'warn', label: 'Halted', running: true };
    return { cls: 'run', label: 'Running', running: true };
  }
  if (name === 'PAUSED') return { cls: 'paused', label: 'Paused', running: true };
  if (name === 'HALTED') return { cls: 'warn', label: 'Halted', running: true };
  if (name === 'COMPLETED') {
    const r = state.result && state.result.name;
    if (r === 'SUCCESSFUL') return { cls: 'ok', label: 'Successful', running: false };
    if (r === 'FAILED') return { cls: 'fail', label: 'Failed', running: false };
    if (r === 'ERROR') return { cls: 'fail', label: 'Error', running: false };
    if (r === 'STOPPED') return { cls: '', label: 'Stopped', running: false };
    if (r === 'NOT_RUN') return { cls: '', label: 'Not run', running: false };
    if (r === 'EXPIRED') return { cls: '', label: 'Expired', running: false };
    if (r === 'PAUSED') return { cls: 'paused', label: 'Paused', running: false };
    return { cls: '', label: r || 'Completed', running: false };
  }
  if (name === 'NOT_RUN') return { cls: '', label: 'Not run', running: false };
  return { cls: '', label: name, running: false };
}

// Overview colours (repo list and repo page): a paused pipeline waits for a manual step after
// the previous steps succeeded, so it counts as green there. The pipeline page shows it as paused.
function listStatus(state) {
  const st = status(state);
  return st.cls === 'paused' ? { ...st, cls: 'ok' } : st;
}

const ICON = { ok: '&#10003;', fail: '&#10007;', run: '&#8635;', queued: '&#8943;', warn: '!', paused: '&#10074;&#10074;', '': '&#8211;' };

const svg = (body, size = 22, extra = '') =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${body}</svg>`;
const PIN_PATH = '<path d="M12 17v5M8.5 3h7l-1 6.5 3.5 3.5h-12l3.5-3.5z"/>';
const SVG = {
  back: svg('<path d="M15 5l-7 7 7 7"/>', 26, 'stroke-width="2.4"'),
  ext: svg('<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>'),
  refresh: svg('<path d="M20 12a8 8 0 1 1-2.34-5.66M20 4v5h-5"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>', 18),
  pin: svg(PIN_PATH),
  pinFill: svg(PIN_PATH.replace('<path', '<path fill="currentColor"')),
  pinSmall: svg(PIN_PATH.replace('<path', '<path fill="currentColor"'), 14),
  stop: '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor"/></svg>',
};

// A step is really executing only when it is IN_PROGRESS and has a start time. Steps waiting
// for a (busy) runner have not started yet: READY, PENDING, or IN_PROGRESS without started_on.
function isExecuting(step) {
  return !!(step && step.state && step.state.name === 'IN_PROGRESS' && step.started_on);
}

function stepStatus(step) {
  const state = step.state || {};
  const stage = state.stage && state.stage.name;
  if (state.name === 'IN_PROGRESS') {
    return isExecuting(step) ? { cls: 'run', label: 'Running', running: true } : { cls: 'queued', label: 'Queued', running: true };
  }
  if (state.name === 'READY') return { cls: 'queued', label: 'Queued', running: true };
  if (state.name === 'PENDING') {
    if (stage === 'PAUSED' || (curRun && curRun.paused)) return { cls: 'paused', label: 'Waiting (manual)', running: false };
    return { cls: '', label: 'Pending', running: false };
  }
  return status(state);
}

// Refines a "running" pipeline with its steps: running (a step executes, step k of n) or
// queued (waiting for a runner).
function activity(p, steps) {
  const st = status(p.state);
  if (st.cls !== 'run' || !steps) return st;
  const i = steps.findIndex(isExecuting);
  return i >= 0
    ? { ...st, step: steps[i].name || 'Step', k: i + 1, n: steps.length }
    : { cls: 'queued', label: 'Queued', running: true, n: steps.length };
}

const stepsOf = (ws, slug, uuid) => apiAll(`${repoPath(ws, slug)}/pipelines/${enc(uuid)}/steps/?pagelen=100`, 3);

// Runtime of a pipeline: the time its steps really executed (started_on → completed_on, or until now
// for an executing step). Steps whose times overlap ran in parallel: of such a group only the longest
// step counts. Time spent waiting for a runner, before or between steps, does not count.
// Returns { secs, live } or null if no step has started yet; live: the runtime grows with the clock.
function runtime(steps) {
  const spans = (steps || []).filter(s => s.started_on).map(s => {
    const a = Date.parse(s.started_on);
    const b = s.completed_on ? Date.parse(s.completed_on) : isExecuting(s) ? Date.now() : a;
    return { a, b: Math.max(a, b), run: !s.completed_on && isExecuting(s) };
  }).sort((x, y) => x.a - y.a);
  if (!spans.length) return null;
  const groups = [];
  for (const sp of spans) {
    const g = groups[groups.length - 1];
    if (g && sp.a < g.end) { g.list.push(sp); g.end = Math.max(g.end, sp.b); } else groups.push({ end: sp.b, list: [sp] });
  }
  let ms = 0, live = false;
  for (const { list } of groups) {
    const longest = Math.max(...list.map(sp => sp.b - sp.a));
    ms += longest;
    if (list.some(sp => sp.run && sp.b - sp.a === longest)) live = true;
  }
  return { secs: ms / 1000, live };
}

// Runtime shown with a ticker while a step executes.
function runtimeHtml(steps) {
  const rt = runtime(steps);
  if (!rt) return '';
  return rt.live ? `<span data-since="${Math.round(Date.now() - rt.secs * 1000)}">${dur(rt.secs)}</span>` : esc(dur(rt.secs));
}

// Runtimes of finished pipelines never change: load their steps once and keep the result
// (seconds, or -1 if no step ran) in localStorage, for at most RT_MAX pipelines.
const RT_KEY = 'bbm.runtimes2', RT_MAX = 1000;
localStorage.removeItem('bbm.runtimes');   // cache of the earlier calculation (overlaps merged)
const runtimes = new Map((() => { try { return JSON.parse(localStorage.getItem(RT_KEY)) || []; } catch { return []; } })());
const finished = p => !status(p.state).running;
const knownRuntime = p => { const v = runtimes.get(p.uuid); return v == null || v < 0 ? null : v; };
const rtPending = new Set();
async function loadRuntimes(ws, slug, list, parallel = 3) {
  const todo = list.filter(p => finished(p) && !runtimes.has(p.uuid) && !rtPending.has(p.uuid));
  todo.forEach(p => rtPending.add(p.uuid));
  let got = 0;
  const worker = async () => {
    for (let p; (p = todo.shift());) {
      try {
        const rt = runtime(await stepsOf(ws, slug, p.uuid));
        runtimes.set(p.uuid, rt ? Math.round(rt.secs) : -1);
        got++;
      } catch { /* leave unknown, try again next time */ } finally { rtPending.delete(p.uuid); }
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  if (got) {
    const keep = [...runtimes].slice(-RT_MAX);
    try { localStorage.setItem(RT_KEY, JSON.stringify(keep)); } catch { /* storage full: memory only */ }
  }
  return got;
}

function refLabel(p) {
  const t = p.target || {};
  return t.ref_name || (t.source && `${t.source} → ${t.destination}`) || (t.selector && t.selector.pattern) || '';
}

const shortHash = p => (p.target && p.target.commit && p.target.commit.hash ? p.target.commit.hash.slice(0, 7) : '');

// Commit details (message, author) for the status card and the pipeline header; cached per hash.
const commitCache = new Map();
function commitInfo(ws, slug, hash) {
  if (!hash) return Promise.resolve(null);
  const key = `${ws}/${slug}@${hash}`;
  if (!commitCache.has(key)) commitCache.set(key, api(`${repoPath(ws, slug)}/commit/${enc(hash)}`).catch(() => null));
  return commitCache.get(key);
}

function authorName(c) {
  const a = c && c.author;
  if (!a) return '';
  return (a.user && a.user.display_name) || String(a.raw || '').replace(/\s*<[^>]*>\s*$/, '');
}

const AV_COLORS = ['#0c66e4', '#6e5dc6', '#1f845a', '#b65c02', '#c9372c', '#206a83', '#943d73'];
function avColor(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) | 0;
  return AV_COLORS[Math.abs(h) % AV_COLORS.length];
}
function initials(name) {
  const parts = String(name || '?').trim().replace(/@.*$/, '').split(/[\s._@-]+/).filter(Boolean);
  return ((parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}
const avatar = name => `<span class="avatar" data-bg="${avColor(name)}" title="${esc(name)}" aria-hidden="true">${esc(initials(name))}</span>`;
const accountName = () => (auth.user && (auth.user.display_name || auth.user.nickname)) || auth.email || auth.workspace || 'Bitbucket';

function header({ title, sub = '', back, right = '', large = false }) {
  document.title = title + ' · Bitbucket Mobile';
  return `<header class="top${large ? ' large' : ''}">
    ${back ? `<a class="icon-btn back" href="${back}" aria-label="Back">${SVG.back}</a>` : ''}
    <div class="titles"><h1 id="title">${esc(title)}</h1>${sub ? `<div class="sub" id="subtitle">${sub}</div>` : ''}</div>
    ${right}</header>`;
}

function schedulePoll(fn) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { if (!document.hidden) fn(); else schedulePoll(fn); }, POLL_MS);
}

let toastTimer = null;
function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $toast.classList.remove('show'), 2200);
}

// Route parts of the URL hash, decoded. Malformed parts and "." / ".." give an empty route.
function hashParts() {
  try {
    const parts = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
    return parts.some(x => x === '.' || x === '..') ? [''] : parts;
  } catch { return ['']; }
}

function showError(err) {
  const parts = hashParts();
  const back = parts[0] === 'run' && parts.length === 4 ? `#/repo/${enc(parts[1])}/${enc(parts[2])}` : parts[0] === 'repo' ? '#/' : null;
  const head = header({ title: back ? 'Error' : 'Bitbucket', back });
  $view.classList.remove('has-bar');
  if (err.status === 401) {
    $view.innerHTML = head + `<div class="card"><p class="error">${auth && auth.mode === 'oauth'
      ? 'Your Bitbucket session has expired (401).' : 'Authentication failed (401). Check your token.'}</p>
      <button class="btn" id="relogin">Sign in again</button></div>`;
    document.getElementById('relogin').onclick = async () => { if (await clearAuth()) { location.hash = ''; route(); } };
    return;
  }
  $view.innerHTML = head + `<div class="card"><p class="error">${esc(err.message)}</p></div>`;
}

// Scroll position per page, so going back returns to the same place in a list.
const scrollMem = new Map();
let curHash = location.hash;
const restoreScroll = () => window.scrollTo(0, scrollMem.get(location.hash) || 0);

/* ---------- views ---------- */

function viewLogin(errMsg) {
  $view.innerHTML = header({ title: 'Bitbucket Mobile', sub: 'Repositories and pipelines on the go', large: true }) + `
    ${serverConfig.oauth ? `<div class="card">
      <a class="btn first" href="/auth/login">Sign in with Bitbucket</a>
      <p class="hint">Sign in with your Bitbucket account to see the repositories of all your workspaces. Bitbucket asks you once to allow access.</p>
    </div>
    <p class="divider">or use a token</p>` : ''}
    <form class="card" id="login" autocomplete="off">
      <label for="token">Bitbucket API token</label>
      <input id="token" type="password" required autocapitalize="off" spellcheck="false">
      <label for="email">Atlassian account e-mail <span class="hint">(required for personal API tokens, leave empty for access tokens)</span></label>
      <input id="email" type="email" autocapitalize="off" spellcheck="false" placeholder="you@example.com">
      <label for="ws">Workspace <span class="hint">(optional, limits the list)</span></label>
      <input id="ws" type="text" autocapitalize="off" spellcheck="false" placeholder="my-workspace">
      <label class="check">
        <input id="remember" type="checkbox"> Remember on this device <span class="hint">(stores the token unencrypted in this browser)</span>
      </label>
      ${errMsg ? `<p class="error">${esc(errMsg)}</p>` : ''}
      <button class="btn" type="submit">Sign in</button>
      <p class="hint">The token is only stored in this browser and sent directly to api.bitbucket.org.
      Needed scopes: read repositories, read pipelines, write pipelines (to stop runs).</p>
    </form>`;
  document.getElementById('login').onsubmit = async e => {
    e.preventDefault();
    const a = {
      token: document.getElementById('token').value.trim(),
      email: document.getElementById('email').value.trim(),
      workspace: document.getElementById('ws').value.trim(),
    };
    const btn = e.target.querySelector('button');
    btn.disabled = true; btn.textContent = 'Checking…';
    try {
      await api(a.workspace ? `/repositories/${enc(a.workspace)}?pagelen=1` : '/user/workspaces?pagelen=1', {}, a);
      auth = a;
      saveAuth(a, document.getElementById('remember').checked);
      route();
    } catch (err) {
      viewLogin(err.status === 401 ? 'Invalid token (401). Personal API tokens need the e-mail address.'
        : !a.workspace && (err.status === 403 || err.status === 404)
          ? `${err.message}\nAccess tokens cannot list workspaces: enter the workspace. Personal API tokens need the scope read:workspace:bitbucket.`
          : err.message);
    }
  };
}

// Bitbucket removed the cross-workspace endpoint GET /2.0/repositories, so list the user's
// workspaces first and then the repositories of each workspace.
async function loadRepos(seq) {
  const byUpdated = (a, b) => (b.updated_on || '').localeCompare(a.updated_on || '');
  if (auth.workspace) {
    return { repos: await apiAll(`/repositories/${enc(auth.workspace)}?pagelen=100&sort=-updated_on`), failed: [] };
  }
  let workspaces;
  try {
    workspaces = (await apiAll('/user/workspaces?pagelen=100')).map(w => w.workspace && w.workspace.slug).filter(Boolean);
  } catch (err) {
    if (err.status === 403) err.message += '\nThe login needs permission to read your workspaces (Account: Read / read:workspace:bitbucket).';
    throw err;
  }
  const repos = [], failed = [];
  let done = 0;
  const queue = [...workspaces];
  const worker = async () => {
    while (queue.length) {
      const ws = queue.shift();
      try { repos.push(...await apiAll(`/repositories/${enc(ws)}?pagelen=100&sort=-updated_on`, 10)); }
      catch { failed.push(ws); }
      done++;
      const $l = document.getElementById('loading');
      if (seq === renderSeq && $l && done < workspaces.length) $l.textContent = `Loading repositories… (${done}/${workspaces.length} workspaces)`;
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, workspaces.length) }, worker));
  return { repos: repos.sort(byUpdated), failed };
}

function reposHeader() {
  const name = accountName();
  return header({
    title: auth.workspace || 'Repositories',
    sub: '<span id="summary"></span>',
    large: true,
    right: `<button class="icon-btn" id="refresh" aria-label="Refresh">${SVG.refresh}</button>
      <button class="avatar lg" id="account" data-bg="${avColor(name)}" aria-label="Signed in as ${esc(name)}. Sign out">${esc(initials(name))}</button>`,
  });
}

async function viewRepos(force) {
  const seq = renderSeq;
  if (!repoCache || force) {
    if (!repoCache) $view.innerHTML = reposHeader() + '<p class="empty" id="loading">Loading repositories…</p>';
    const result = await loadRepos(seq);
    if (seq !== renderSeq) return;
    repoCache = result.repos;
    repoCache.failed = result.failed;
  }
  $view.innerHTML = reposHeader() + `
    ${repoCache.failed && repoCache.failed.length ? `<div class="card"><p class="error">Could not load ${repoCache.failed.length} workspace(s): ${esc(repoCache.failed.join(', '))}</p></div>` : ''}
    <div class="search">${SVG.search}<input id="q" type="search" aria-label="Filter repositories" placeholder="Search ${repoCache.length} repositories" value="${esc(repoFilter)}" autocomplete="off" autocapitalize="off" spellcheck="false"></div>
    <div class="chips" role="group" aria-label="Show">${chipsHtml()}</div>
    <div id="repos"></div>`;
  document.getElementById('q').oninput = e => { repoFilter = e.target.value; drawRepoList(); };
  if (repoChip === 'running' || repoChip === 'failed') checkTopRepos();
  drawRepoList();
  updateCounts();
  restoreScroll();
  const tick = () => { refreshVisibleRepoStates(); schedulePoll(tick); };
  schedulePoll(tick);
}

function repoCounts() {
  const c = { running: 0, queued: 0, failed: 0, checked: 0 };
  for (const r of repoCache || []) {
    const st = repoStates.get(r.full_name);
    if (!st || (!st.cls && !st.none)) continue;
    c.checked++;
    if (st.cls === 'run') c.running++;
    else if (st.cls === 'queued') c.queued++;
    else if (st.cls === 'fail') c.failed++;
  }
  return c;
}

function chipsHtml() {
  return [['all', 'All'], ['running', 'Running'], ['failed', 'Failed'], ['pinned', 'Pinned']]
    .map(([k, l]) => `<button class="chip" data-chip="${k}" aria-pressed="${repoChip === k}">${l} <span class="n"></span></button>`).join('');
}

function updateCounts() {
  if (!repoCache) return;
  const c = repoCounts();
  const n = { all: repoCache.length, running: c.running + c.queued, failed: c.failed, pinned: repoCache.filter(r => pins.has(r.full_name)).length };
  document.querySelectorAll('.chip[data-chip]').forEach(b => { b.querySelector('.n').textContent = n[b.dataset.chip]; });
  const $s = document.getElementById('summary');
  if ($s) {
    $s.textContent = [`${repoCache.length} repositories`, c.running && `${c.running} running`, c.queued && `${c.queued} queued`, c.failed && `${c.failed} failed`]
      .filter(Boolean).join(' · ');
  }
}

function drawRepoList() {
  const $l = document.getElementById('repos');
  if (!$l || !repoCache) return;
  const q = repoFilter.toLowerCase();
  const stOf = r => repoStates.get(r.full_name) || {};
  let items = repoCache.filter(r => !q || r.full_name.toLowerCase().includes(q));
  if (repoChip === 'running') items = items.filter(r => stOf(r).cls === 'run' || stOf(r).cls === 'queued');
  else if (repoChip === 'failed') items = items.filter(r => stOf(r).cls === 'fail');
  else if (repoChip === 'pinned') items = items.filter(r => pins.has(r.full_name));
  const rows = list => `<ul class="rows">${list.map(repoRow).join('')}</ul>`;
  let html = '';
  if (repoChip === 'all' && !q) {
    const pinned = items.filter(r => pins.has(r.full_name));
    const rest = items.filter(r => !pins.has(r.full_name));
    if (pinned.length) html += `<h2 class="section">Pinned</h2>${rows(pinned)}${rest.length ? '<h2 class="section">All repositories</h2>' : ''}`;
    if (rest.length) html += rows(rest);
  } else if (items.length) {
    html += rows(items);
  }
  if (!items.length) {
    html += `<p class="empty">${repoChip === 'running' ? 'Nothing running' : repoChip === 'failed' ? 'No failed builds'
      : repoChip === 'pinned' && !q ? 'No pinned repositories yet. Swipe a repository to the left to pin it.' : 'No repositories'}</p>`;
  }
  if (repoChip === 'running' || repoChip === 'failed') {
    const c = repoCounts();
    if (c.checked < repoCache.length) html += `<p class="footnote">Checked ${c.checked} of ${repoCache.length} repositories (the ${Math.min(TOP_REPOS, repoCache.length)} most recently updated, and the ones you scrolled to).</p>`;
  }
  $l.innerHTML = html;
  observeRepoStates($l);
}

function repoRow(r) {
  const full = r.full_name;
  const [ws, slug] = full.split('/');
  const pinned = pins.has(full);
  return `<li class="swipe" data-repo="${esc(full)}">
    <a class="row" draggable="false" href="#/repo/${enc(ws)}/${enc(slug)}">
      ${repoDot(full)}
      <div class="grow"><div class="name"><span>${esc(r.name)}</span>${pinned ? `<i class="pinmark" title="Pinned">${SVG.pinSmall}</i>` : ''}</div>
      ${repoSub(r)}</div>
      ${repoBars(full)}
    </a>
    <div class="actions">
      <button class="act pin" data-pin="${esc(full)}">${pinned ? SVG.pinFill : SVG.pin}${pinned ? 'Unpin' : 'Pin'}</button>
      <a class="act open" href="https://bitbucket.org/${enc(ws)}/${enc(slug)}" target="_blank" rel="noopener">${SVG.ext}Open</a>
    </div></li>`;
}

function repoSub(r) {
  const st = repoStates.get(r.full_name) || {};
  const [ws] = r.full_name.split('/');
  if (st.cls === 'run') return `<div class="sub run">Running${st.step ? ' · ' + esc(st.step) : ''}${st.k ? ` · ${st.k} of ${st.n}` : ''}</div>`;
  if (st.cls === 'queued') return '<div class="sub run">Queued · waiting for a runner</div>';
  if (st.cls === 'fail') return `<div class="sub fail">#${esc(st.build)} ${esc(st.label.toLowerCase())} · ${esc(ago(st.when))}</div>`;
  return `<div class="sub">${esc(ws)}${r.mainbranch ? ' · ' + esc(r.mainbranch.name) : ''} · updated ${esc(ago(r.updated_on))}</div>`;
}

function repoBars(full) {
  const st = repoStates.get(full);
  const t = st && st.trend;
  if (!t) return '<span class="bars" aria-hidden="true"></span>';
  // Until all runtimes are known, flat placeholder bars (never a mix of right and wrong heights).
  const bars = t.pending ? Array.from({ length: Math.min(LIST_BARS, t.bars.length + t.missing.length) }, () => ({ cls: '', pct: 60 }))
    : t.bars.slice(-LIST_BARS);
  return `<span class="bars${t.pending ? ' pending' : ''}" aria-hidden="true">${bars.map(b => `<i class="${b.cls}" data-h="${b.pct}%"></i>`).join('')}</span>`;
}

/* ---------- pipeline state per repository (repo list) ---------- */

// Latest pipeline runs of each repository (status dot, mini history), loaded only for rows on
// screen, at most 4 requests at a time. The Running/Failed filters also check the most recently
// updated repositories.
const repoStates = new Map();   // full_name -> { cls, label, step, k, n, build, when, hist, none, at, loading }
const visibleRepos = new Set();
const wantedRepos = new Set();
const stateQueue = [];
let stateWorkers = 0;
let repoObserver = null;
const STATE_TTL = 60e3, STATE_TTL_RUNNING = 10e3, TOP_REPOS = 100;

function repoDot(full) {
  const st = repoStates.get(full);
  if (!st || st.loading && !st.cls && !st.none) return '<span class="dot state-loading" aria-hidden="true"></span>';
  if (st.none) return '<span class="dot state-none" title="No pipelines" aria-hidden="true"></span>';
  const label = st.step ? `${st.label}: ${st.step}` : st.label;
  return `<span class="dot ${st.cls}" title="${esc(label)}" role="img" aria-label="Last pipeline: ${esc(label)}"></span>`;
}

// Duration chart of a repository, shared by the repository page and the list (whose small bars
// are the newest LIST_BARS bars of the same chart): the last TREND_RUNS finished runs whose steps
// executed, oldest first, with heights in % of the longest of them. A run whose runtime is not
// loaded yet takes a place too and makes the chart pending (missing: those runs).
const TREND_RUNS = 12, LIST_BARS = 8, LIST_PAGELEN = 15;
function trendOf(runs) {
  const picked = [];
  for (const p of runs) {
    if (picked.length === TREND_RUNS) break;
    if (finished(p) && (!runtimes.has(p.uuid) || runtimes.get(p.uuid) >= 0)) picked.push(p);
  }
  const missing = picked.filter(p => !runtimes.has(p.uuid));
  const list = picked.filter(p => runtimes.has(p.uuid)).reverse();
  const secs = list.map(knownRuntime);
  const max = Math.max(1, ...secs);
  const bars = list.map((p, i) => ({ p, secs: secs[i], cls: listStatus(p.state).cls, pct: Math.max(10, Math.round(100 * secs[i] / max)) }));
  return { bars, missing, pending: missing.length > 0 };
}

function repoStateOf(runs, steps) {
  const p = runs[0];
  if (!p) return { none: true };
  let st = listStatus(p.state);
  if (st.cls === 'run') st = activity(p, steps);
  return { ...st, none: false, build: num(p.build_number), when: p.completed_on || p.created_on,
    trend: trendOf(runs), runs: runs.slice(0, LIST_PAGELEN) };
}

// Loads the runtimes behind the mini history of repositories on screen, 2 at a time.
const rtQueue = [];
let rtWorkers = 0;
function queueRuntimes(full) {
  const st = repoStates.get(full);
  if (!st || !st.trend || !st.trend.pending || rtQueue.includes(full)) return;
  rtQueue.push(full);
  while (rtWorkers < 2 && rtQueue.length) runRuntimeWorker();
}
async function runRuntimeWorker() {
  rtWorkers++;
  try {
    while (rtQueue.length) {
      const full = rtQueue.shift();
      const st = repoStates.get(full);
      if (!visibleRepos.has(full) || !st || !st.runs) continue;
      const [ws, slug] = full.split('/');
      // Runs without executed steps free their place for older ones: load until the chart is complete.
      let trend = trendOf(st.runs);
      while (trend.pending && await loadRuntimes(ws, slug, trend.missing, 1)) trend = trendOf(st.runs);
      const cur = repoStates.get(full);
      if (!cur || !cur.runs) continue;
      cur.trend = trendOf(cur.runs);
      const li = [...document.querySelectorAll('li[data-repo]')].find(el => el.dataset.repo === full);
      if (li) li.querySelector('.bars').outerHTML = repoBars(full);
    }
  } finally {
    rtWorkers--;
  }
}

function onRepoState(full) {
  updateCounts();
  if (repoChip === 'running' || repoChip === 'failed') { scheduleListRedraw(); return; }
  const li = [...document.querySelectorAll('li[data-repo]')].find(el => el.dataset.repo === full);
  const r = repoCache && repoCache.find(x => x.full_name === full);
  if (!li || !r) return;
  li.querySelector('.dot').outerHTML = repoDot(full);
  li.querySelector('.sub').outerHTML = repoSub(r);
  li.querySelector('.bars').outerHTML = repoBars(full);
}

let redrawTimer = null;
function scheduleListRedraw() {
  clearTimeout(redrawTimer);
  redrawTimer = setTimeout(() => { if (swipeBusy()) scheduleListRedraw(); else drawRepoList(); }, 300);
}

function isStale(full) {
  const st = repoStates.get(full);
  if (!st) return true;
  if (st.loading) return false;
  return Date.now() - st.at > (st.running ? STATE_TTL_RUNNING : STATE_TTL);
}

function queueRepoState(full) {
  if (!isStale(full)) return;
  const st = repoStates.get(full) || {};
  repoStates.set(full, { ...st, loading: true });
  stateQueue.push(full);
  while (stateWorkers < 4 && stateQueue.length) runStateWorker();
}

async function runStateWorker() {
  stateWorkers++;
  try {
    while (stateQueue.length) {
      const full = stateQueue.shift();
      const prev = repoStates.get(full) || {};
      if (!visibleRepos.has(full) && !wantedRepos.has(full) && !prev.cls && !prev.none) {   // scrolled away before loading
        repoStates.delete(full);
        continue;
      }
      const [ws, slug] = full.split('/');
      let st;
      try {
        const page = await api(`${repoPath(ws, slug)}/pipelines/?sort=-created_on&pagelen=${LIST_PAGELEN}`);
        const runs = (page && page.values) || [];
        const steps = runs[0] && listStatus(runs[0].state).cls === 'run' ? await stepsOf(ws, slug, runs[0].uuid).catch(() => null) : null;
        st = repoStateOf(runs, steps);
      } catch {
        st = { none: true };                                     // pipelines disabled or no access
      }
      repoStates.set(full, { ...st, at: Date.now(), loading: false });
      onRepoState(full);
      queueRuntimes(full);
    }
  } finally {
    stateWorkers--;
  }
}

function observeRepoStates($list) {
  if (repoObserver) repoObserver.disconnect();
  visibleRepos.clear();
  const keep = stateQueue.filter(f => wantedRepos.has(f));
  for (const f of stateQueue) {
    if (wantedRepos.has(f)) continue;
    const v = repoStates.get(f);
    if (v && (v.cls || v.none)) v.loading = false; else repoStates.delete(f);
  }
  stateQueue.length = 0;
  stateQueue.push(...keep);
  repoObserver = new IntersectionObserver(entries => {
    for (const e of entries) {
      const full = e.target.dataset.repo;
      if (e.isIntersecting) { visibleRepos.add(full); queueRepoState(full); queueRuntimes(full); }
      else visibleRepos.delete(full);
    }
  }, { rootMargin: '200px 0px' });
  $list.querySelectorAll('li[data-repo]').forEach(li => repoObserver.observe(li));
}

function checkTopRepos() {
  for (const r of repoCache.slice(0, TOP_REPOS)) { wantedRepos.add(r.full_name); queueRepoState(r.full_name); }
}

function refreshVisibleRepoStates() {
  for (const full of visibleRepos) queueRepoState(full);
  for (const full of wantedRepos) queueRepoState(full);
}

/* ---------- repository page ---------- */

async function viewRepo(ws, slug) {
  const seq = renderSeq;
  const key = `repo:${ws}/${slug}`;
  const full = `${ws}/${slug}`;
  const bbUrl = `https://bitbucket.org/${enc(ws)}/${enc(slug)}`;
  const head = () => header({
    title: slug, sub: esc(ws), back: '#/',
    right: `<button class="icon-btn" id="pin" aria-pressed="${pins.has(full)}" aria-label="Pin repository">${pins.has(full) ? SVG.pinFill : SVG.pin}</button>
      <a class="icon-btn" href="${bbUrl}/pipelines" target="_blank" rel="noopener" aria-label="Open in Bitbucket">${SVG.ext}</a>`,
  });
  const first = $view.dataset.key !== key;
  if (first) $view.innerHTML = head() + '<p class="empty">Loading…</p>';
  const base = repoPath(ws, slug);
  const [repo, page] = await Promise.all([
    api(base),
    api(`${base}/pipelines/?sort=-created_on&pagelen=30`).catch(err => ({ error: err })),
  ]);
  if (seq !== renderSeq) return;

  if (page.error) {
    $view.dataset.key = key;
    $view.innerHTML = head() + `<div class="card"><p class="error">Could not load pipelines: ${esc(page.error.message)}</p>
      <p class="hint">Pipelines may be disabled for this repository, or the token lacks the pipeline read scope.</p></div>`;
    return;
  }

  const main = (repo.mainbranch && repo.mainbranch.name) || 'main';
  const runs = page.values || [];
  runs.forEach(p => buildNumbers.set(p.uuid, num(p.build_number)));
  // On the repo page, paused pipelines (waiting for a manual step) count as finished, not active.
  const isActive = p => { const st = status(p.state); return st.running && st.cls !== 'paused'; };
  const running = runs.filter(isActive);
  // Steps of the running pipelines: which really execute a step, and which wait for a runner?
  const acts = new Map(), stepMap = new Map();
  await Promise.all(running.slice(0, 10).map(async p => {
    const steps = await stepsOf(ws, slug, p.uuid).catch(() => null);
    stepMap.set(p.uuid, steps);
    acts.set(p.uuid, activity(p, steps));
  }));
  const lastMain = runs.find(p => p.target && p.target.ref_name === main && !isActive(p))
    || runs.find(p => p.target && p.target.ref_name === main);
  const commit = lastMain ? await commitInfo(ws, slug, lastMain.target.commit && lastMain.target.commit.hash) : null;
  if (seq !== renderSeq) return;
  repoStates.set(full, { ...repoStateOf(runs, runs[0] && stepMap.get(runs[0].uuid)), at: Date.now(), loading: false });
  // Do not re-render under the finger: an open Stop action would close.
  if (!first && swipeBusy()) { schedulePoll(() => guarded(() => viewRepo(ws, slug))); return; }
  $view.dataset.key = key;

  let html = head();
  if (lastMain) {
    const st = listStatus(lastMain.state);
    const phrase = st.cls === 'ok' ? `${main} is green` : st.cls === 'fail' ? `${main} is red` : `${main}: ${st.label.toLowerCase()}`;
    const who = authorName(commit) || (lastMain.creator && lastMain.creator.display_name) || '';
    const msg = commit && commit.message ? commit.message.split('\n')[0] : '';
    html += `<a class="card" href="#/run/${enc(ws)}/${enc(slug)}/${enc(lastMain.uuid)}">
      <div class="hero"><div class="big ${st.cls}" aria-hidden="true">${ICON[st.cls]}</div>
      <div class="grow"><div class="title">${esc(phrase)}</div>
      <div class="sub">${esc(st.label)} · #${num(lastMain.build_number)} · ${esc(ago(lastMain.completed_on || lastMain.created_on))}${rtSpan(lastMain, stepMap.get(lastMain.uuid), ' · ')}</div></div></div>
      ${msg || who ? `<div class="commit">${who ? avatar(who) : ''}<div class="grow"><div class="msg">${esc(msg || 'Commit ' + shortHash(lastMain))}</div>
        <div class="by">${[who, shortHash(lastMain)].filter(Boolean).map(esc).join(' · ')}</div></div></div>` : ''}
      <div data-trend>${trendHtml(runs)}</div>
    </a>`;
  } else {
    html += `<div class="card"><div class="hero"><div class="big" aria-hidden="true">${ICON['']}</div>
      <div class="grow"><div class="title">${esc(main)}: no recent build</div>
      <div class="sub">No pipeline found in the last ${runs.length} runs</div></div></div></div>`;
  }

  html += `<h2 class="section">Running (${running.length})</h2>`;
  html += running.length
    ? `<ul class="rows">${running.map(p => runCard(ws, slug, p, acts.get(p.uuid) || status(p.state), stepMap.get(p.uuid))).join('')}</ul>`
    : '<div class="card empty">No running pipelines</div>';

  const done = runs.filter(p => !isActive(p)).slice(0, 20);
  html += '<h2 class="visually-hidden">Recent runs</h2>';
  if (!done.length) html += '<h2 class="section">Recent runs</h2><div class="card empty">No pipelines yet</div>';
  const groups = [];
  for (const p of done) {
    const label = dayLabel(p.created_on);
    if (!groups.length || groups[groups.length - 1][0] !== label) groups.push([label, []]);
    groups[groups.length - 1][1].push(p);
  }
  html += groups.map(([label, list]) => `<h2 class="section">${esc(label)}</h2><div class="group">${list.map(p => recentRow(ws, slug, p)).join('')}</div>`).join('');

  $view.innerHTML = html;
  document.getElementById('pin').onclick = () => {
    togglePin(full);
    const b = document.getElementById('pin');
    b.setAttribute('aria-pressed', pins.has(full));
    b.innerHTML = pins.has(full) ? SVG.pinFill : SVG.pin;
  };
  if (first) restoreScroll();
  if (running.length) schedulePoll(() => guarded(() => viewRepo(ws, slug)));

  // Runtimes of the finished runs come from their steps; fill them in once loaded.
  const shown = [lastMain, ...runs.filter(p => !isActive(p)).slice(0, 20)].filter(Boolean);
  let got = await loadRuntimes(ws, slug, shown), t = trendOf(runs), more;
  while (t.pending && (more = await loadRuntimes(ws, slug, t.missing))) { got += more; t = trendOf(runs); }
  if (got && seq === renderSeq && $view.dataset.key === key) {
    $view.querySelectorAll('[data-rt]').forEach(el => {
      const p = runs.find(x => x.uuid === el.dataset.rt);
      if (p) el.outerHTML = rtSpan(p, null, el.dataset.pre || '');
    });
    const $t = $view.querySelector('[data-trend]');
    if ($t) $t.innerHTML = trendHtml(runs);
  }
}

// Runtime of a pipeline for the repo page; empty until the steps of a finished run are loaded.
function rtSpan(p, steps, pre = '') {
  const known = knownRuntime(p);
  const inner = known != null ? esc(dur(known)) : !finished(p) && steps ? runtimeHtml(steps) : '';
  return `<span data-rt="${esc(p.uuid)}" data-pre="${esc(pre)}">${inner ? esc(pre) + inner : ''}</span>`;
}

function trendHtml(runs) {
  const { bars, pending } = trendOf(runs);
  if (pending || bars.length < 2) return '';
  const avg = bars.reduce((a, b) => a + b.secs, 0) / bars.length;
  return `<div class="trend"><div class="legend"><span>Duration · last ${bars.length} runs</span><span>avg ${dur(avg)}</span></div>
    <div class="tbars" role="img" aria-label="Durations of the last ${bars.length} runs, average ${dur(avg)}">${bars.map(b =>
      `<i class="${b.cls}" data-h="${b.pct}%" title="#${num(b.p.build_number)} · ${dur(b.secs)}"></i>`).join('')}</div></div>`;
}

function runCard(ws, slug, p, st, steps) {
  const who = p.creator && p.creator.display_name;
  const what = st.cls === 'run' ? `Running${st.step ? ' · ' + esc(st.step) : ''}${st.k ? ` · step ${st.k} of ${st.n}` : ''}`
    : st.cls === 'queued' ? 'Queued · waiting for a runner' : esc(st.label);
  const segs = steps && steps.length
    ? `<div class="segs" aria-hidden="true">${steps.map(s => `<i class="seg ${stepStatus(s).cls}"></i>`).join('')}</div>` : '';
  return `<li class="swipe" data-run="${esc(p.uuid)}">
    <a class="row runcard" draggable="false" href="#/run/${enc(ws)}/${enc(slug)}/${enc(p.uuid)}">
      <div class="line"><span class="dot ${st.cls}"></span>
        <div class="grow"><div class="name"><span>#${num(p.build_number)} ${esc(refLabel(p))}</span></div><div class="sub run">${what}</div></div>
        <span class="meta">${steps ? runtimeHtml(steps) : ''}</span></div>
      ${segs}
      ${who ? `<div class="line">${avatar(who)}<span class="sub">${esc([who, shortHash(p)].filter(Boolean).join(' · '))}</span></div>` : ''}
    </a>
    <div class="actions"><button class="act stop" data-stop="${esc(p.uuid)}" data-build="${num(p.build_number)}">${SVG.stop}Stop</button></div></li>`;
}

function recentRow(ws, slug, p) {
  const st = listStatus(p.state);
  const who = p.creator && p.creator.display_name;
  return `<a class="row" href="#/run/${enc(ws)}/${enc(slug)}/${enc(p.uuid)}">
    <span class="dot ${st.cls}" title="${esc(st.label)}"></span>
    <div class="grow"><div class="name"><span>#${num(p.build_number)} ${esc(refLabel(p))}</span></div>
    <div class="sub">${esc([st.label, clock(p.created_on), who].filter(Boolean).join(' · '))}</div></div>
    <span class="meta">${rtSpan(p)}</span></a>`;
}

async function stopRun(ws, slug, uuid, build) {
  if (!confirm(`Stop pipeline #${build}?`)) return null;
  if (navigator.vibrate) navigator.vibrate(30);
  try {
    await api(`${repoPath(ws, slug)}/pipelines/${enc(uuid)}/stopPipeline`, { method: 'POST' });
    toast(`Stop requested for #${build}`);
    return true;
  } catch (err) {
    alert('Stop failed: ' + err.message + (err.status === 403 ? '\nThe token needs the pipeline write scope.' : ''));
    return false;
  }
}

/* ---------- pipeline page ---------- */

// Build numbers of runs seen on the repo page, so the pipeline page has its title right away.
const buildNumbers = new Map();   // pipeline uuid -> build number
const runTitle = (uuid, slug) => buildNumbers.has(uuid) ? `#${buildNumbers.get(uuid)} · ${slug}` : slug;

let selStep = null;               // step whose log is shown
let userSel = false;              // chosen by the user (else it follows the executing step)

function defaultStep(steps) {
  const s = steps.find(isExecuting) || steps.find(x => stepStatus(x).cls === 'fail')
    || [...steps].reverse().find(x => x.started_on) || steps[0];
  return s ? s.uuid : null;
}

async function viewRun(ws, slug, uuid) {
  const seq = renderSeq;
  const key = `run:${uuid}`;
  const first = $view.dataset.key !== key;
  // Only set the title when the page is opened, not on its own refreshes (avoids a title jump).
  if (first) $view.innerHTML = header({ title: runTitle(uuid, slug), back: `#/repo/${enc(ws)}/${enc(slug)}` }) + '<p class="empty">Loading…</p>';
  const base = `${repoPath(ws, slug)}/pipelines/${enc(uuid)}`;
  const [p, steps] = await Promise.all([api(base), apiAll(`${base}/steps/?pagelen=100`, 5).catch(() => [])]);
  if (seq !== renderSeq) return;
  buildNumbers.set(uuid, num(p.build_number));
  if (!curRun || curRun.uuid !== uuid) { logCache.clear(); selStep = null; userSel = false; }
  curRun = { ws, slug, uuid, steps, p, paused: status(p.state).cls === 'paused', commit: curRun && curRun.uuid === uuid ? curRun.commit : null };
  if (!userSel || !steps.some(s => s.uuid === selStep)) selStep = defaultStep(steps);
  const sel = steps.find(s => s.uuid === selStep);
  const [, commit] = await Promise.all([sel ? loadLog(sel, false) : null, commitInfo(ws, slug, p.target && p.target.commit && p.target.commit.hash)]);
  if (seq !== renderSeq) return;
  curRun.commit = commit;
  // Do not re-render while the user selects text in the log: the selection would be lost.
  const selection = getSelection();
  const selecting = !first && String(selection) && selection.anchorNode && selection.anchorNode.parentElement
    && selection.anchorNode.parentElement.closest('.log');
  if (selecting) { schedulePoll(() => guarded(() => viewRun(ws, slug, uuid))); return; }
  $view.dataset.key = key;
  drawRun();
  if (first) { restoreScroll(); scrollTabIntoView(); }
  if (status(p.state).running) schedulePoll(() => guarded(() => viewRun(ws, slug, uuid)));
}

function drawRun() {
  const { ws, slug, uuid, steps, p, commit } = curRun;
  const st = activity(p, steps);
  const t = p.target || {};
  const who = authorName(commit) || (p.creator && p.creator.display_name) || '';
  const bb = `https://bitbucket.org/${enc(ws)}/${enc(slug)}/pipelines/results/${num(p.build_number)}`;
  const live = st.running && st.cls !== 'paused';
  const rt = runtime(steps), secs = rt && rt.secs;
  if (rt && finished(p) && !runtimes.has(p.uuid)) runtimes.set(p.uuid, Math.round(rt.secs));
  let html = header({
    title: `#${num(p.build_number)} · ${slug}`,
    sub: esc([refLabel(p), shortHash(p), who].filter(Boolean).join(' · ')),
    back: `#/repo/${enc(ws)}/${enc(slug)}`,
    right: `<a class="icon-btn" href="${bb}" target="_blank" rel="noopener" aria-label="Open in Bitbucket">${SVG.ext}</a>`,
  });

  let line;
  if (st.cls === 'run' || st.cls === 'warn') line = `${rt ? runtimeHtml(steps) + ' so far' : 'starting'}${st.k ? ` · step ${st.k} of ${st.n}` : ''}`;
  else if (st.cls === 'queued') line = `${rt ? runtimeHtml(steps) + ' so far · ' : ''}waiting for a runner`;
  else if (st.cls === 'paused') line = `waiting for a manual step${rt ? ' · ' + dur(secs) : ''}`;
  else line = `${rt ? 'took ' + dur(secs) + ' · ' : ''}${esc(ago(p.completed_on || p.created_on))}`;
  const pulse = st.cls === 'run' || st.cls === 'queued';
  html += `<div class="status-line"><span class="badge ${st.cls}">${pulse ? '<i class="pdot"></i>' : ''}${esc(st.label)}</span><span>${line}</span></div>`;
  const trig = t.selector && t.selector.type ? t.selector.type + (t.selector.pattern ? ': ' + t.selector.pattern : '') : '';
  html += `<p class="hint details">${p.created_on ? 'Started ' + esc(new Date(p.created_on).toLocaleString()) : ''}${trig ? ' · ' + esc(trig) : ''}${p.creator ? ' · by ' + esc(p.creator.display_name) : ''}</p>`;

  html += steps.length
    ? `<h2 class="section">Steps (${steps.length})</h2><div class="card timeline">${steps.map((s, i) => stepRow(s, i, steps)).join('')}</div>`
    : '<div class="card empty">No steps</div>';
  html += logPanel(steps);
  if (live) {
    html += `<div class="bottombar"><div class="inner">
      <button class="btn stop" id="stop">${SVG.stop} Stop pipeline</button>
      <a class="icon-btn" href="${bb}" target="_blank" rel="noopener" aria-label="Open in Bitbucket">${SVG.ext}</a></div></div>`;
  }

  const scroll = captureLogScroll();
  $view.innerHTML = html;
  $view.classList.toggle('has-bar', live);
  restoreLogScroll(scroll);

  const $stop = document.getElementById('stop');
  if ($stop) {
    $stop.onclick = async () => {
      $stop.disabled = true;
      const ok = await stopRun(ws, slug, uuid, num(p.build_number));
      if (ok) {
        $stop.textContent = 'Stop requested';
        setTimeout(() => guarded(() => viewRun(ws, slug, uuid)), 1500);
      } else $stop.disabled = false;
    };
  }
}

function stepRow(s, i, steps) {
  const ss = stepStatus(s);
  const done = x => (x && stepStatus(x).cls === 'ok' ? 'done' : '');
  return `<button class="step" data-step="${esc(s.uuid)}" aria-pressed="${s.uuid === selStep}" aria-label="${esc(s.name || 'Step')}: ${esc(ss.label)}. Show log">
    <span class="rail"><i class="${i ? done(steps[i - 1]) : 'none'}"></i><span class="tl-dot ${ss.cls || 'idle'}"></span><i class="${i < steps.length - 1 ? done(s) : 'none'}"></i></span>
    <span class="body"><span><span class="sname">${esc(s.name || 'Step')}</span><span class="slabel ${ss.cls}">${esc(ss.label)}</span></span>
    <span class="sdur">${timer(s)}</span></span></button>`;
}

function logPanel(steps) {
  if (!steps.length) return '';
  const sel = steps.find(s => s.uuid === selStep);
  return `<section class="logpanel" aria-label="Step log">
    <div class="tabs" role="tablist">${steps.map(s =>
      `<button class="tab" role="tab" data-tab="${esc(s.uuid)}" aria-selected="${s.uuid === selStep}" tabindex="${s.uuid === selStep ? 0 : -1}"><i class="tdot ${stepStatus(s).cls}"></i>${esc(s.name || 'Step')}</button>`).join('')}</div>
    <div role="tabpanel">${sel ? logBody(sel.uuid) : '<p class="logmsg">Select a step to see its log.</p>'}</div>
    <p class="loghint">Swipe sideways to switch steps</p>
  </section>`;
}

/* ---------- step logs ---------- */

const LOG_TAIL = 64 * 1024;       // bytes fetched by default (end of the log)
const logCache = new Map();       // step uuid -> { text, truncated, full, final, none, error }
let curRun = null;                // { ws, slug, uuid, steps, p, commit, paused } of the pipeline on screen

function cleanLog(t) {
  return t.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// Fetch the log of a step: with the token sign-in directly from api.bitbucket.org (the token never
// goes to this app's server), with "Sign in with Bitbucket" through the server's proxy.
async function fetchLog(path, full) {
  const rq = requestFor(path, auth, full ? {} : { Range: `bytes=-${LOG_TAIL}` });
  let res;
  try {
    res = await fetch(rq.url, { headers: rq.headers });
  } catch {
    const err = new Error('The browser could not load this log (Bitbucket blocked the cross-origin request). Open the pipeline in Bitbucket to read it.');
    err.blocked = true;
    throw err;
  }
  if (res.status === 401) { const err = new Error(auth.mode === 'oauth' ? 'Session expired (401).' : 'Authentication failed (401).'); err.status = 401; throw err; }
  if (res.status === 416) return { text: '', truncated: false };  // empty log
  if (res.status === 404) return { none: true };
  if (!res.ok) {
    const err = new Error(res.status === 403 ? '403 Forbidden: the token needs the pipeline read scope.' : `${res.status} ${res.statusText}`);
    err.status = res.status;
    throw err;
  }
  const buf = await res.arrayBuffer();
  let text = cleanLog(new TextDecoder().decode(buf));
  let truncated = false;
  if (res.status === 206) {
    const cr = res.headers.get('content-range');              // "bytes 123-456/789", may be hidden by CORS
    const m = cr && cr.match(/bytes (\d+)-/);
    truncated = m ? +m[1] > 0 : buf.byteLength >= LOG_TAIL;
    if (truncated) text = text.slice(text.indexOf('\n') + 1);  // drop the cut first line
  }
  return { text, truncated };
}

async function loadLog(step, full) {
  const cached = logCache.get(step.uuid);
  const final = !status(step.state).running;
  if (cached && cached.final && !cached.error && (cached.full || !full)) return;
  const path = `${repoPath(curRun.ws, curRun.slug)}/pipelines/${enc(curRun.uuid)}/steps/${enc(step.uuid)}/log`;
  try {
    const r = await fetchLog(path, full || (cached && cached.full));
    logCache.set(step.uuid, { ...r, full: !!(full || (cached && cached.full)), final: final && !r.none });
  } catch (err) {
    logCache.set(step.uuid, { error: err.message });
  }
}

function logBody(uuid) {
  const lc = logCache.get(uuid);
  if (!lc) return '<p class="logmsg">Loading log…</p>';
  if (lc.error) return `<p class="logmsg error">${esc(lc.error)}</p>`;
  if (lc.none) return '<p class="logmsg">No log available yet.</p>';
  if (!lc.text) return '<p class="logmsg">Log is empty.</p>';
  const lines = lc.text.replace(/\n$/, '').split('\n');
  return (lc.truncated && !lc.full ? `<button class="more" data-full="${esc(uuid)}">Showing the end of the log. Load full log</button>` : '')
    + `<div class="log" data-log="${esc(uuid)}" tabindex="0">${lines.map(l => `<div class="ln${/^\+ /.test(l) ? ' cmd' : ''}">${esc(l) || ' '}</div>`).join('')}</div>`;
}

// Keep the log's scroll position across re-renders; follow the end if the user was there.
function captureLogScroll() {
  const out = {};
  const log = document.querySelector('.log[data-log]');
  if (log) out[log.dataset.log] = { top: log.scrollTop, bottom: log.scrollTop + log.clientHeight >= log.scrollHeight - 8 };
  const tabs = document.querySelector('.tabs');
  if (tabs) out.tabs = tabs.scrollLeft;
  return out;
}

function restoreLogScroll(saved) {
  const tabs = document.querySelector('.tabs');
  if (tabs && saved.tabs != null) tabs.scrollLeft = saved.tabs;
  const log = document.querySelector('.log[data-log]');
  if (!log) return;
  const st = saved[log.dataset.log];
  log.scrollTop = !st || st.bottom ? log.scrollHeight : st.top;
}

function scrollTabIntoView() {
  const tabs = document.querySelector('.tabs');
  const tab = tabs && tabs.querySelector('.tab[aria-selected="true"]');
  if (!tab) return;
  if (tab.offsetLeft < tabs.scrollLeft || tab.offsetLeft + tab.offsetWidth > tabs.scrollLeft + tabs.clientWidth) {
    tabs.scrollLeft = tab.offsetLeft - 12;
  }
}

async function selectStep(uuid, focusTab = false) {
  const step = curRun && curRun.steps.find(s => s.uuid === uuid);
  if (!step) return;
  selStep = uuid;
  userSel = true;
  drawRun();
  scrollTabIntoView();
  if (focusTab) { const t = document.querySelector('.tab[aria-selected="true"]'); if (t) t.focus(); }
  const run = curRun;
  await loadLog(step, false);
  if (curRun === run && selStep === uuid) { drawRun(); scrollTabIntoView(); if (focusTab) { const t = document.querySelector('.tab[aria-selected="true"]'); if (t) t.focus(); } }
}

function switchStep(dir, focusTab) {
  if (!curRun || !curRun.steps.length) return;
  const i = curRun.steps.findIndex(s => s.uuid === selStep);
  const n = Math.max(0, Math.min(curRun.steps.length - 1, i + dir));
  if (n !== i) selStep && selectStep(curRun.steps[n].uuid, focusTab);
}

/* ---------- interactions ---------- */

$view.addEventListener('click', async e => {
  const more = e.target.closest('button.more');
  if (more) {
    const step = curRun && curRun.steps.find(s => s.uuid === more.dataset.full);
    if (!step) return;
    more.disabled = true; more.textContent = 'Loading full log…';
    await loadLog(step, true);
    if (curRun && selStep === step.uuid) drawRun();
    return;
  }
  const stepBtn = e.target.closest('.step[data-step]');
  if (stepBtn) {
    selectStep(stepBtn.dataset.step).then(() => {
      const panel = document.querySelector('.logpanel');
      const r = panel && panel.getBoundingClientRect();
      if (r && r.top > innerHeight - 120) panel.scrollIntoView({ behavior: reduceMotion.matches ? 'auto' : 'smooth', block: 'start' });
    });
    return;
  }
  const tab = e.target.closest('.tab[data-tab]');
  if (tab) { selectStep(tab.dataset.tab); return; }
  const chip = e.target.closest('.chip[data-chip]');
  if (chip) {
    repoChip = chip.dataset.chip;
    if (repoChip === 'running' || repoChip === 'failed') checkTopRepos(); else wantedRepos.clear();
    document.querySelectorAll('.chip[data-chip]').forEach(b => b.setAttribute('aria-pressed', b === chip));
    drawRepoList();
    return;
  }
  const pin = e.target.closest('[data-pin]');
  if (pin) { togglePin(pin.dataset.pin); drawRepoList(); updateCounts(); return; }
  const stop = e.target.closest('[data-stop]');
  if (stop) {
    const [, ws, slug] = hashParts();
    stop.disabled = true;
    const ok = await stopRun(ws, slug, stop.dataset.stop, stop.dataset.build);
    closeSwipes();
    if (ok) setTimeout(() => guarded(() => viewRepo(ws, slug)), 1500); else stop.disabled = false;
    return;
  }
  if (e.target.closest('#refresh')) { refresh(); return; }
  if (e.target.closest('#account')) {
    if (confirm(auth && auth.mode === 'oauth' ? `Signed in as ${accountName()}.\nSign out of Bitbucket?` : 'Sign out and forget the token?')) {
      if (await clearAuth()) { location.hash = ''; route(); }
    }
  }
});

$view.addEventListener('keydown', e => {
  const tab = e.target.closest && e.target.closest('.tab[data-tab]');
  if (tab && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) { e.preventDefault(); switchStep(e.key === 'ArrowRight' ? 1 : -1, true); return; }
  const row = e.target.closest && e.target.closest('.swipe > .row');
  if (row && e.key === 'ArrowLeft') { e.preventDefault(); openSwipe(row.parentElement); }
  else if (row && (e.key === 'ArrowRight' || e.key === 'Escape')) closeSwipes();
});

// Swipe a row to the left to reveal its actions (pin / open, or stop a run). A right click or a
// long press (context menu) and the left arrow key do the same.
const swipe = { li: null };
const swipeBusy = () => !!document.querySelector('.swipe.open, .swipe.dragging');
const actionsWidth = li => li.querySelector('.actions').offsetWidth;

function openSwipe(li) {
  closeSwipes(li);
  li.classList.add('open');
  li.querySelector('.row').style.marginRight = `${actionsWidth(li)}px`;
}

function closeSwipes(except) {
  document.querySelectorAll('.swipe.open').forEach(li => {
    if (li === except) return;
    li.classList.remove('open');
    li.querySelector('.row').style.marginRight = '';
  });
}

$view.addEventListener('pointerdown', e => {
  const row = e.target.closest('.swipe > .row');
  if (row && (e.pointerType !== 'mouse' || e.button === 0) && !(e.pointerType === 'touch' && e.clientX < 24)) {
    const li = row.parentElement;
    Object.assign(swipe, { li, row, x0: e.clientX, y0: e.clientY, base: li.classList.contains('open') ? -actionsWidth(li) : 0, active: false, id: e.pointerId, dx: 0 });
  }
  const log = e.target.closest('.log');
  if (log && e.pointerType !== 'mouse') {
    logGesture = { x: e.clientX, y: e.clientY, t: Date.now() };
  }
});

$view.addEventListener('pointermove', e => {
  if (!swipe.li || e.pointerId !== swipe.id) return;
  const dx = e.clientX - swipe.x0, dy = e.clientY - swipe.y0;
  if (!swipe.active) {
    if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.2) {
      swipe.active = true;
      swipe.li.classList.add('dragging');
      swipe.row.style.transition = 'none';
      try { swipe.row.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      closeSwipes(swipe.li);
    } else if (Math.abs(dy) > 10) { swipe.li = null; return; } else return;
  }
  const w = actionsWidth(swipe.li);
  let x = swipe.base + dx;
  if (x > 0) x = 0;
  if (x < -w) x = -w - (-w - x) * 0.25;        // rubber band past the actions
  swipe.dx = dx;
  swipe.row.style.marginRight = `${-x}px`;   // shrink the row so its name stays readable
});

function endSwipe(e) {
  if (logGesture) {
    const dx = e.clientX - logGesture.x, dy = e.clientY - logGesture.y;
    if (e.type === 'pointerup' && !String(getSelection()) && Math.abs(dx) > 60 && Math.abs(dx) > 2 * Math.abs(dy) && Date.now() - logGesture.t < 800) {
      switchStep(dx < 0 ? 1 : -1);
    }
    logGesture = null;
  }
  if (!swipe.li || e.pointerId !== swipe.id) return;
  const { li, row, active, base, dx } = swipe;
  swipe.li = null;
  if (!active) return;
  row.style.transition = '';
  li.classList.remove('dragging');
  li.dataset.swiped = Date.now();
  if (base + dx < -actionsWidth(li) / 2) openSwipe(li);
  else { li.classList.remove('open'); row.style.marginRight = ''; }
}
let logGesture = null;
$view.addEventListener('pointerup', endSwipe);
$view.addEventListener('pointercancel', endSwipe);

// A tap on a swiped row closes it instead of opening the page; so does a tap elsewhere.
document.addEventListener('click', e => {
  const li = e.target.closest('.swipe');
  if (li && e.target.closest('.actions')) return;
  if (li && Date.now() - (+li.dataset.swiped || 0) < 400) { e.preventDefault(); e.stopPropagation(); return; }
  if (swipeBusy()) { e.preventDefault(); e.stopPropagation(); closeSwipes(); }
}, true);

$view.addEventListener('contextmenu', e => {
  const row = e.target.closest('.swipe > .row');
  if (!row) return;
  e.preventDefault();
  if (row.parentElement.classList.contains('open')) closeSwipes(); else openSwipe(row.parentElement);
});

// Pull down at the top of a page to refresh it.
let pull = null;
const PULL_GO = 70;
document.addEventListener('touchstart', e => {
  pull = auth && window.scrollY <= 0 && e.touches.length === 1 && !e.target.closest('.log, .tabs, .chips, .bottombar, input')
    ? { x0: e.touches[0].clientX, y0: e.touches[0].clientY, d: 0, on: false } : null;
}, { passive: true });
document.addEventListener('touchmove', e => {
  if (!pull) return;
  const dy = e.touches[0].clientY - pull.y0, dx = e.touches[0].clientX - pull.x0;
  if (!pull.on && (dy < 0 || Math.abs(dx) > dy || window.scrollY > 0 || swipe.active)) { if (dy < -4 || Math.abs(dx) > 10) pull = null; return; }
  pull.on = true;
  pull.d = Math.min(dy * 0.5, 100);
  $ptr.classList.add('pulling');
  $ptr.style.transform = `translateY(${pull.d - 60}px) rotate(${pull.d * 4}deg)`;
  $ptr.style.opacity = Math.min(1, pull.d / PULL_GO);
}, { passive: true });
document.addEventListener('touchend', () => {
  if (!pull) return;
  const go = pull.on && pull.d >= PULL_GO;
  pull = null;
  $ptr.classList.remove('pulling');
  if (go) refresh(); else resetPtr();
});

function resetPtr() {
  $ptr.classList.remove('loading', 'pulling');
  $ptr.style.transform = '';
  $ptr.style.opacity = '';
}

function refresh() {
  $ptr.classList.add('loading');
  $ptr.style.transform = 'translateY(16px)';
  $ptr.style.opacity = 1;
  for (const v of repoStates.values()) if (!v.loading) v.at = 0;
  return Promise.resolve(route(true)).finally(() => setTimeout(resetPtr, 250));
}

/* ---------- routing ---------- */

async function guarded(fn) {
  try { await fn(); } catch (err) { showError(err); }
}

function route(force = false) {
  renderSeq++;
  clearTimeout(pollTimer);
  closeSwipes();
  if (!auth) { $view.classList.remove('has-bar'); viewLogin(); return Promise.resolve(); }
  const parts = hashParts();
  if (parts[0] !== 'run') $view.classList.remove('has-bar');
  if (parts[0] === 'repo' && parts.length === 3) return guarded(() => viewRepo(parts[1], parts[2]));
  if (parts[0] === 'run' && parts.length === 4) return guarded(() => viewRun(parts[1], parts[2], parts[3]));
  return guarded(() => viewRepos(force));
}

if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
window.addEventListener('hashchange', () => {
  scrollMem.set(curHash, window.scrollY);
  curHash = location.hash;
  $view.dataset.key = '';
  $view.classList.remove('has-bar');
  route();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden && auth && location.hash.length > 2) route(); });

// Startup: ask the server (if there is one) whether Bitbucket login is available and whether
// this browser already has a session. On a plain static host this request fails and token login stays.
let serverConfig = { oauth: false };
// The server only sends these codes; any other value shows the generic message.
const AUTH_ERRORS = {
  denied: 'Bitbucket login failed: access was not granted.',
  state: 'Bitbucket login failed: the login expired or was started elsewhere. Please try again.',
  failed: 'Bitbucket login failed. Please try again.',
};
(async () => {
  const params = new URLSearchParams(location.search);
  const authError = params.get('auth_error');
  const authOk = params.get('auth') === 'ok';
  if (authError || authOk) history.replaceState(null, '', location.pathname + location.hash);
  try {
    const res = await fetch('/auth/config', { headers: { Accept: 'application/json' } });
    if (res.ok && (res.headers.get('content-type') || '').includes('json')) serverConfig = await res.json();
  } catch { /* static hosting: no server */ }
  if (!auth && serverConfig.user) auth = { mode: 'oauth', user: serverConfig.user };
  if (auth && auth.mode === 'oauth' && !serverConfig.user) auth = null;
  if (authError && !auth) return viewLogin(Object.hasOwn(AUTH_ERRORS, authError) ? AUTH_ERRORS[authError] : AUTH_ERRORS.failed);
  if (authOk && !auth) return viewLogin('Bitbucket accepted the login, but the browser did not keep the session cookie. Check that cookies are allowed for this site, and look at the server log for details.');
  route();
})();
