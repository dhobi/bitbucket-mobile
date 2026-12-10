'use strict';

const API = 'https://api.bitbucket.org/2.0';
const STORE_KEY = 'bbm.auth';
const POLL_MS = 5000;

const $view = document.getElementById('view');
const $title = document.getElementById('title');
const $back = document.getElementById('back');
const $refresh = document.getElementById('refresh');
const $logout = document.getElementById('logout');

let auth = loadAuth();
let pollTimer = null;
let renderSeq = 0;
let repoCache = null;
let repoFilter = '';

/* ---------- auth ---------- */

function loadAuth() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || JSON.parse(sessionStorage.getItem(STORE_KEY));
  } catch { return null; }
}

function saveAuth(a, remember) {
  (remember ? localStorage : sessionStorage).setItem(STORE_KEY, JSON.stringify(a));
}

function clearAuth() {
  if (auth && auth.mode === 'oauth') fetch('/auth/logout', { method: 'POST' }).catch(() => {});
  localStorage.removeItem(STORE_KEY);
  sessionStorage.removeItem(STORE_KEY);
  auth = null;
  repoCache = null;
}

function authHeader(a) {
  // Atlassian API tokens use Basic auth with the account e-mail.
  // Repository / workspace / project access tokens use Bearer.
  return a.email
    ? 'Basic ' + btoa(unescape(encodeURIComponent(a.email + ':' + a.token)))
    : 'Bearer ' + a.token;
}

/* ---------- api ---------- */

// "Sign in with Bitbucket": the server holds the OAuth token, the browser only has a session cookie.
// All API calls then go through the server's /api/2.0 proxy.
const PROXY = '/api/2.0';

function requestFor(path, a, extraHeaders = {}) {
  if (a.mode === 'oauth') {
    const rel = path.startsWith('http') ? path.replace(/^https:\/\/api\.bitbucket\.org\/2\.0/, '') : path;
    return { url: PROXY + rel, headers: { 'X-BBM': '1', ...extraHeaders } };
  }
  return { url: path.startsWith('http') ? path : API + path, headers: { Authorization: authHeader(a), ...extraHeaders } };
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

// Refines a "running" pipeline with its steps: running (a step executes) or queued (waiting for a runner).
function activity(p, steps) {
  const st = status(p.state);
  if (st.cls !== 'run' || !steps) return st;
  const step = steps.find(isExecuting);
  return step ? { ...st, step: step.name || 'Step' } : { cls: 'queued', label: 'Queued', running: true };
}

const stepsOf = (ws, slug, uuid) => apiAll(`${repoPath(ws, slug)}/pipelines/${enc(uuid)}/steps/?pagelen=100`, 3);

function targetLabel(p) {
  const t = p.target || {};
  const ref = t.ref_name || (t.source && `${t.source} → ${t.destination}`) || (t.selector && t.selector.pattern) || '';
  const sha = t.commit && t.commit.hash ? t.commit.hash.slice(0, 7) : '';
  return [ref, sha].filter(Boolean).join(' · ');
}

function setChrome({ title, back, refresh = true }) {
  $title.textContent = title;
  $back.hidden = !back;
  $back.onclick = back ? () => { location.hash = back; } : null;
  $refresh.hidden = !refresh;
  $logout.hidden = !auth || !!back;
  document.title = title + ' · Bitbucket Mobile';
}

function schedulePoll(fn) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { if (!document.hidden) fn(); else schedulePoll(fn); }, POLL_MS);
}

function showError(err) {
  if (err.status === 401) {
    $view.innerHTML = `<div class="card"><p class="error">${auth && auth.mode === 'oauth'
      ? 'Your Bitbucket session has expired (401).' : 'Authentication failed (401). Check your token.'}</p>
      <button class="btn" id="relogin">Sign in again</button></div>`;
    document.getElementById('relogin').onclick = () => { clearAuth(); location.hash = ''; route(); };
    return;
  }
  $view.innerHTML = `<div class="card"><p class="error">${esc(err.message)}</p></div>`;
}

/* ---------- views ---------- */

function viewLogin(errMsg) {
  setChrome({ title: 'Bitbucket', refresh: false });
  $view.innerHTML = `
    ${serverConfig.oauth ? `<div class="card">
      <a class="btn" href="/auth/login" style="text-align:center;text-decoration:none;margin-top:0">Sign in with Bitbucket</a>
      <p class="hint">Shows the repositories of your Bitbucket account. The login is handled by this app's server; the token never reaches the browser.</p>
    </div>
    <p class="divider">or use a token</p>` : ''}
    <form class="card" id="login" autocomplete="off">
      <label for="token">Bitbucket API token</label>
      <input id="token" type="password" required autocapitalize="off" spellcheck="false">
      <label for="email">Atlassian account e-mail <span class="hint">(required for personal API tokens, leave empty for access tokens)</span></label>
      <input id="email" type="email" autocapitalize="off" spellcheck="false" placeholder="you@example.com">
      <label for="ws">Workspace <span class="hint">(optional, limits the list)</span></label>
      <input id="ws" type="text" autocapitalize="off" spellcheck="false" placeholder="my-workspace">
      <label style="display:flex;gap:8px;align-items:center;color:inherit">
        <input id="remember" type="checkbox" style="width:auto"> Remember on this device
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
      if (seq === renderSeq && done < workspaces.length) {
        $view.innerHTML = `<p class="empty">Loading repositories… (${done}/${workspaces.length} workspaces)</p>`;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, workspaces.length) }, worker));
  return { repos: repos.sort(byUpdated), failed };
}

async function viewRepos(force) {
  setChrome({ title: auth.workspace || (auth.user && auth.user.display_name) || 'Repositories' });
  const seq = renderSeq;
  if (!repoCache || force) {
    $view.innerHTML = '<p class="empty">Loading repositories…</p>';
    const result = await loadRepos(seq);
    if (seq !== renderSeq) return;
    repoCache = result.repos;
    repoCache.failed = result.failed;
  }
  $view.innerHTML = `
    ${repoCache.failed && repoCache.failed.length ? `<div class="card"><p class="error">Could not load ${repoCache.failed.length} workspace(s): ${esc(repoCache.failed.join(', '))}</p></div>` : ''}
    <input class="search" id="q" type="search" placeholder="Filter ${repoCache.length} repositories" value="${esc(repoFilter)}">
    <ul class="list" id="repos"></ul>`;
  const $list = document.getElementById('repos');
  const draw = () => {
    const q = repoFilter.toLowerCase();
    const items = repoCache.filter(r => !q || r.full_name.toLowerCase().includes(q));
    $list.innerHTML = items.length ? items.map(r => {
      const [ws, slug] = r.full_name.split('/');
      return `<li data-repo="${esc(r.full_name)}"><a href="#/repo/${enc(ws)}/${enc(slug)}">
        ${repoDot(r.full_name)}
        <div class="grow"><div class="name">${esc(r.name)}</div>
        <div class="sub">${esc(ws)}${r.mainbranch ? ' · ' + esc(r.mainbranch.name) : ''} · updated ${esc(ago(r.updated_on))}</div></div>
        <span class="chev">&#8250;</span></a></li>`;
    }).join('') : '<li class="empty">No repositories</li>';
    observeRepoStates($list);
  };
  document.getElementById('q').oninput = e => { repoFilter = e.target.value; draw(); };
  draw();
  const tick = () => { refreshVisibleRepoStates(); schedulePoll(tick); };
  schedulePoll(tick);
}

/* ---------- pipeline state per repository (repo list) ---------- */

// Latest pipeline run of each repository, loaded only for rows on screen, at most 4 requests at a time.
const repoStates = new Map();   // full_name -> { cls, label, none, at, loading }
const visibleRepos = new Set();
const stateQueue = [];
let stateWorkers = 0;
let repoObserver = null;
const STATE_TTL = 60e3, STATE_TTL_RUNNING = 10e3;

function repoDot(full) {
  const st = repoStates.get(full);
  if (!st || st.loading && !st.cls && !st.none) return '<span class="dot state-loading" aria-hidden="true"></span>';
  if (st.none) return '<span class="dot state-none" title="No pipelines" aria-hidden="true"></span>';
  const label = st.step ? `${st.label}: ${st.step}` : st.label;
  return `<span class="dot ${st.cls}" title="${esc(label)}" role="img" aria-label="Last pipeline: ${esc(label)}"></span>`;
}

function updateRepoDot(full) {
  const li = [...document.querySelectorAll('li[data-repo]')].find(el => el.dataset.repo === full);
  const dot = li && li.querySelector('.dot');
  if (dot) dot.outerHTML = repoDot(full);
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
      if (!visibleRepos.has(full) && !(repoStates.get(full) || {}).cls) {   // scrolled away before loading: skip
        repoStates.delete(full);
        continue;
      }
      const [ws, slug] = full.split('/');
      let st;
      try {
        const page = await api(`${repoPath(ws, slug)}/pipelines/?sort=-created_on&pagelen=1`);
        const p = page && page.values && page.values[0];
        st = p ? { ...listStatus(p.state), none: false } : { none: true };
        if (st.cls === 'run') st = { ...st, ...activity(p, await stepsOf(ws, slug, p.uuid).catch(() => null)) };
      } catch {
        st = { none: true };                                     // pipelines disabled or no access
      }
      repoStates.set(full, { ...st, at: Date.now(), loading: false });
      updateRepoDot(full);
    }
  } finally {
    stateWorkers--;
  }
}

function observeRepoStates($list) {
  if (repoObserver) repoObserver.disconnect();
  visibleRepos.clear();
  stateQueue.length = 0;
  for (const [k, v] of repoStates) if (v.loading) repoStates.delete(k);   // dropped from the queue
  repoObserver = new IntersectionObserver(entries => {
    for (const e of entries) {
      const full = e.target.dataset.repo;
      if (e.isIntersecting) { visibleRepos.add(full); queueRepoState(full); }
      else visibleRepos.delete(full);
    }
  }, { rootMargin: '200px 0px' });
  $list.querySelectorAll('li[data-repo]').forEach(li => repoObserver.observe(li));
}

function refreshVisibleRepoStates() {
  for (const full of visibleRepos) queueRepoState(full);
}

async function viewRepo(ws, slug) {
  setChrome({ title: slug, back: '#/' });
  const seq = renderSeq;
  if (!$view.dataset.key || $view.dataset.key !== `repo:${ws}/${slug}`) {
    $view.innerHTML = '<p class="empty">Loading…</p>';
  }
  const base = repoPath(ws, slug);
  const [repo, page] = await Promise.all([
    api(base),
    api(`${base}/pipelines/?sort=-created_on&pagelen=30`).catch(err => ({ error: err })),
  ]);
  if (seq !== renderSeq) return;
  $view.dataset.key = `repo:${ws}/${slug}`;

  const main = repo.mainbranch && repo.mainbranch.name;
  let html = '';

  if (page.error) {
    html += `<div class="card"><p class="error">Could not load pipelines: ${esc(page.error.message)}</p>
      <p class="hint">Pipelines may be disabled for this repository, or the token lacks the pipeline read scope.</p></div>`;
    $view.innerHTML = html;
    return;
  }

  const runs = page.values || [];
  runs.forEach(p => buildNumbers.set(p.uuid, p.build_number));
  // On the repo page, paused pipelines (waiting for a manual step) count as finished, not active.
  const isActive = p => { const st = status(p.state); return st.running && st.cls !== 'paused'; };
  const running = runs.filter(isActive);
  // Which of the running pipelines really execute a step, and which wait for a runner?
  const acts = new Map();
  await Promise.all(running.slice(0, 10).filter(p => status(p.state).cls === 'run').map(async p => {
    acts.set(p.uuid, activity(p, await stepsOf(ws, slug, p.uuid).catch(() => null)));
  }));
  if (seq !== renderSeq) return;
  const lastMain = runs.find(p => p.target && p.target.ref_name === main && !isActive(p))
    || runs.find(p => p.target && p.target.ref_name === main);

  // Build state of the main branch
  if (lastMain) {
    const st = listStatus(lastMain.state);
    html += `<a class="card hero" style="color:inherit;text-decoration:none" href="#/run/${enc(ws)}/${enc(slug)}/${enc(lastMain.uuid)}">
      <div class="big ${st.cls}">${ICON[st.cls]}</div>
      <div class="grow"><div class="name">${esc(main)}: ${esc(st.label)}</div>
      <div class="sub">#${lastMain.build_number} · ${esc(ago(lastMain.completed_on || lastMain.created_on))}${elapsed(lastMain, 'created_on') != null ? ' · ' + dur(elapsed(lastMain, 'created_on')) : ''}</div></div>
      <span class="chev">&#8250;</span></a>`;
  } else {
    html += `<div class="card hero"><div class="big">${ICON['']}</div>
      <div class="grow"><div class="name">${esc(main || 'main')}: no recent build</div>
      <div class="sub">No pipeline found in the last ${runs.length} runs</div></div></div>`;
  }

  html += `<h2>Running (${running.length})</h2>`;
  html += running.length ? runList(ws, slug, running, acts) : '<div class="card empty">No running pipelines</div>';
  repoStates.set(`${ws}/${slug}`, { ...(runs[0] ? acts.get(runs[0].uuid) || listStatus(runs[0].state) : { none: true }), at: Date.now(), loading: false });

  const done = runs.filter(p => !isActive(p)).slice(0, 15);
  html += `<h2>Recent runs</h2>`;
  html += done.length ? runList(ws, slug, done) : '<div class="card empty">No pipelines yet</div>';
  html += `<a class="ext" href="https://bitbucket.org/${enc(ws)}/${enc(slug)}/pipelines" target="_blank" rel="noopener">Open in Bitbucket</a>`;

  $view.innerHTML = html;
  if (running.length) schedulePoll(() => guarded(() => viewRepo(ws, slug)));
}

function runList(ws, slug, runs, acts = new Map()) {
  return '<ul class="list">' + runs.map(p => {
    buildNumbers.set(p.uuid, p.build_number);
    const st = acts.get(p.uuid) || listStatus(p.state);
    const who = p.creator && p.creator.display_name ? ' · ' + p.creator.display_name : '';
    return `<li><a href="#/run/${enc(ws)}/${enc(slug)}/${enc(p.uuid)}">
      <span class="dot ${st.cls}"></span>
      <div class="grow"><div class="name">#${p.build_number} ${esc(targetLabel(p))}</div>
      <div class="sub">${esc(st.label)}${st.step ? ': ' + esc(st.step) : ''} · ${esc(ago(p.created_on))}${esc(who)}</div></div>
      <span class="chev">&#8250;</span></a></li>`;
  }).join('') + '</ul>';
}

// Build numbers of runs seen on the repo page, so the pipeline page has its title right away.
const buildNumbers = new Map();   // pipeline uuid -> build number
const runTitle = (uuid, slug) => buildNumbers.has(uuid) ? `#${buildNumbers.get(uuid)} · ${slug}` : slug;

async function viewRun(ws, slug, uuid) {
  const seq = renderSeq;
  const key = `run:${uuid}`;
  // Only set the title when the page is opened, not on its own refreshes (avoids a title jump).
  if ($view.dataset.key !== key) setChrome({ title: runTitle(uuid, slug), back: `#/repo/${enc(ws)}/${enc(slug)}` });
  if ($view.dataset.key !== key) $view.innerHTML = '<p class="empty">Loading…</p>';
  const base = `${repoPath(ws, slug)}/pipelines/${enc(uuid)}`;
  const [p, steps] = await Promise.all([api(base), apiAll(`${base}/steps/?pagelen=100`, 5).catch(() => [])]);
  if (seq !== renderSeq) return;
  buildNumbers.set(uuid, p.build_number);
  if (!curRun || curRun.uuid !== uuid) { openSteps.clear(); logCache.clear(); }
  curRun = { ws, slug, uuid, steps, paused: status(p.state).cls === 'paused' };
  await Promise.all(steps.filter(s => openSteps.has(s.uuid)).map(s => loadLog(s, false)));
  if (seq !== renderSeq) return;
  $view.dataset.key = key;

  const st = activity(p, steps);
  setChrome({ title: `#${p.build_number} · ${slug}`, back: `#/repo/${enc(ws)}/${enc(slug)}` });
  const t = p.target || {};
  let html = `<div class="card">
    <div class="hero"><div class="big ${st.cls}">${ICON[st.cls]}</div>
    <div class="grow"><div class="name">Pipeline #${p.build_number}</div>
    <div class="sub"><span class="badge ${st.cls}">${esc(st.label)}</span></div></div></div>
    <dl class="kv">
      <dt>Target</dt><dd>${esc(targetLabel(p)) || '–'}</dd>
      ${t.selector && t.selector.type ? `<dt>Trigger</dt><dd>${esc(t.selector.type)}${t.selector.pattern ? ': ' + esc(t.selector.pattern) : ''}</dd>` : ''}
      <dt>Started</dt><dd>${p.created_on ? esc(new Date(p.created_on).toLocaleString()) + ' (' + esc(ago(p.created_on)) + ')' : '–'}</dd>
      <dt>Duration</dt><dd>${esc(dur(elapsed(p, 'created_on'))) || '–'}${st.running && st.cls !== 'paused' ? ' (so far)' : ''}</dd>
      ${p.creator ? `<dt>By</dt><dd>${esc(p.creator.display_name)}</dd>` : ''}
    </dl>
    ${st.running && st.cls !== 'paused' ? '<button class="btn stop" id="stop">Stop pipeline</button>' : ''}
  </div>`;

  html += `<h2>Steps (${steps.length})</h2>`;
  html += steps.length ? '<ul class="list">' + steps.map(stepItem).join('') + '</ul>' : '<div class="card empty">No steps</div>';
  html += `<a class="ext" href="https://bitbucket.org/${enc(ws)}/${enc(slug)}/pipelines/results/${p.build_number}" target="_blank" rel="noopener">Open in Bitbucket</a>`;
  const scroll = captureLogScroll();
    $view.innerHTML = html;
  restoreLogScroll(scroll);

  const $stop = document.getElementById('stop');
  if ($stop) {
    $stop.onclick = async () => {
      if (!confirm(`Stop pipeline #${p.build_number}?`)) return;
      $stop.disabled = true; $stop.textContent = 'Stopping…';
      try {
        await api(`${base}/stopPipeline`, { method: 'POST' });
        $stop.textContent = 'Stop requested';
        setTimeout(() => guarded(() => viewRun(ws, slug, uuid)), 1500);
      } catch (err) {
        $stop.disabled = false; $stop.textContent = 'Stop pipeline';
        alert('Stop failed: ' + err.message + (err.status === 403 ? '\nThe token needs the pipeline write scope.' : ''));
      }
    };
  }
  if (st.running) schedulePoll(() => guarded(() => viewRun(ws, slug, uuid)));
}

/* ---------- step logs ---------- */

const LOG_TAIL = 64 * 1024;       // bytes fetched by default (end of the log)
const openSteps = new Set();      // step uuids with an expanded log
const logCache = new Map();       // step uuid -> { text, truncated, full, final, none, error }
let curRun = null;                // { ws, slug, uuid, steps } of the pipeline on screen

function cleanLog(t) {
  return t.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// Fetch the log of a step. Tries api.bitbucket.org directly; if the browser blocks it
// (for example CORS on a redirect target), retries via the optional same-origin proxy (server.js).
async function fetchLog(path, full) {
  const rq = requestFor(path, auth, full ? {} : { Range: `bytes=-${LOG_TAIL}` });
  const headers = rq.headers;
  let res;
  try {
    res = await fetch(rq.url, { headers });
    if (auth.mode === 'oauth' && res.status === 401) { const err = new Error('Session expired (401).'); err.status = 401; throw err; }
  } catch (e) {
    if (e.status) throw e;
    try { res = await fetch('/api/2.0' + path, { headers }); } catch { res = null; }
    if (!res || !res.headers.get('x-bbm-proxy')) {
      throw new Error('The browser could not load the log (blocked cross-origin request). Start the app with "node server.js" to load logs through the local proxy.');
    }
  }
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
  if (!lc) return '<p class="hint logmsg">Loading log…</p>';
  if (lc.error) return `<p class="error logmsg">${esc(lc.error)}</p>`;
  if (lc.none) return '<p class="hint logmsg">No log available yet.</p>';
  if (!lc.text) return '<p class="hint logmsg">Log is empty.</p>';
  return (lc.truncated && !lc.full ? `<button class="more" data-full="${esc(uuid)}">Showing the end of the log. Load full log</button>` : '')
    + `<pre class="log">${esc(lc.text)}</pre>`;
}

function stepItem(s) {
  const ss = stepStatus(s);
  const open = openSteps.has(s.uuid);
  return `<li data-step="${esc(s.uuid)}"><a class="step" role="button" tabindex="0" aria-expanded="${open}">
    <span class="dot ${ss.cls}"></span>
    <div class="grow"><div class="name">${esc(s.name || 'Step')}</div>
    <div class="sub">${esc(ss.label)}${elapsed(s) != null ? ' · ' + dur(elapsed(s)) : ''}</div></div>
    <span class="chev">${open ? '&#9662;' : '&#8250;'}</span></a>
    ${open ? `<div class="logbox">${logBody(s.uuid)}</div>` : ''}</li>`;
}

// Keep each open log's scroll position across re-renders; follow the end if the user was there.
function captureLogScroll() {
  const out = {};
  document.querySelectorAll('li[data-step] pre.log').forEach(pre => {
    out[pre.closest('li').dataset.step] = { top: pre.scrollTop, bottom: pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8 };
  });
  return out;
}

function restoreLogScroll(saved) {
  document.querySelectorAll('li[data-step] pre.log').forEach(pre => {
    const st = saved[pre.closest('li').dataset.step];
    pre.scrollTop = !st || st.bottom ? pre.scrollHeight : st.top;
  });
}

function rerenderStep(uuid) {
  const li = [...document.querySelectorAll('li[data-step]')].find(el => el.dataset.step === uuid);
  const step = curRun && curRun.steps.find(s => s.uuid === uuid);
  if (!li || !step) return;
  const scroll = captureLogScroll();
  li.outerHTML = stepItem(step);
  restoreLogScroll(scroll);
}

async function toggleStep(uuid) {
  const step = curRun && curRun.steps.find(s => s.uuid === uuid);
  if (!step) return;
  if (openSteps.has(uuid)) { openSteps.delete(uuid); rerenderStep(uuid); return; }
  openSteps.add(uuid);
  rerenderStep(uuid);
  const run = curRun;
  await loadLog(step, false);
  if (curRun === run) rerenderStep(uuid);
}

$view.addEventListener('click', async e => {
  const more = e.target.closest('button.more');
  if (more) {
    const step = curRun && curRun.steps.find(s => s.uuid === more.dataset.full);
    if (!step) return;
    more.disabled = true; more.textContent = 'Loading full log…';
    await loadLog(step, true);
    rerenderStep(step.uuid);
    return;
  }
  const head = e.target.closest('a.step');
  if (head) toggleStep(head.closest('li').dataset.step);
});
$view.addEventListener('keydown', e => {
  const head = e.target.closest && e.target.closest('a.step');
  if (head && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggleStep(head.closest('li').dataset.step); }
});

/* ---------- routing ---------- */

async function guarded(fn) {
  try { await fn(); } catch (err) { showError(err); }
}

function route(force = false) {
  renderSeq++;
  clearTimeout(pollTimer);
  if (!auth) return viewLogin();
  const parts = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  if (parts[0] === 'repo' && parts.length === 3) return guarded(() => viewRepo(parts[1], parts[2]));
  if (parts[0] === 'run' && parts.length === 4) return guarded(() => viewRun(parts[1], parts[2], parts[3]));
  return guarded(() => viewRepos(force));
}

window.addEventListener('hashchange', () => { $view.dataset.key = ''; route(); });
$refresh.onclick = () => route(true);
$logout.onclick = () => {
  if (confirm(auth && auth.mode === 'oauth' ? 'Sign out of Bitbucket?' : 'Sign out and forget the token?')) { clearAuth(); location.hash = ''; route(); }
};
document.addEventListener('visibilitychange', () => { if (!document.hidden && auth && location.hash.length > 2) route(); });

// Startup: ask the server (if there is one) whether Bitbucket login is available and whether
// this browser already has a session. On a plain static host this request fails and token login stays.
let serverConfig = { oauth: false };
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
  if (authError && !auth) return viewLogin('Bitbucket login failed: ' + authError);
  if (authOk && !auth) return viewLogin('Bitbucket accepted the login, but the browser did not keep the session cookie. Check that cookies are allowed for this site, and look at the server log for details.');
  route();
})();
