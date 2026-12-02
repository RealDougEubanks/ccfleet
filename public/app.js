'use strict';

const POLL_MS = 5000;
const ROOT_FILTER_STORAGE_KEY = 'ccfleet.rootFilter';

const state = {
  config: { remote_control_url: '', ttyd_url: '' },
  roots: [],
  rootErrors: new Set(),
  defaults: {},
  rootFilter: 'all',
  projects: [],
  sessions: [],
  autostart: new Set(),
  autostartResults: {},
  autostartError: false,
  settings: {},
  clones: [],
};

// Last status this browser saw per clone, so a toast fires once per change
// and not for clones that finished before the page loaded.
const cloneSeen = new Map();

const $ = (id) => document.getElementById(id);

const el = {
  rootSwitcher: $('root-switcher'),
  active: $('active-sessions'),
  activeEmpty: $('active-empty'),
  available: $('available-projects'),
  availableEmpty: $('available-empty'),
  refresh: $('refresh'),
  toast: $('toast'),
  confirm: $('confirm-dialog'),
  confirmText: $('confirm-text'),
  confirmOk: $('confirm-ok'),
  lastRefreshed: $('last-refreshed'),
  btnReload: $('btn-reload'),
  btnRestartCcfleet: $('btn-restart-ccfleet'),
  btnRestartTtyd: $('btn-restart-ttyd'),
  ttydRow: $('ttyd-row'),
  envDialog: $('env-dialog'),
  envDialogTitle: $('env-dialog-title'),
  envContent: $('env-content'),
  envSave: $('env-save'),
  envReload: $('env-reload'),
  envCancel: $('env-cancel'),
  statCpu: $('stat-cpu'),
  statMem: $('stat-mem'),
  statDisk: $('stat-disk'),
  settingsDialog: $('settings-dialog'),
  settingsForm: $('settings-form'),
  settingsTitle: $('settings-dialog-title'),
  settingsModel: $('settings-model'),
  settingsEffort: $('settings-effort'),
  settingsEffortDefault: $('settings-effort-default'),
  settingsSkip: $('settings-skip'),
  settingsSkipDefault: $('settings-skip-default'),
  settingsSkipWarning: $('settings-skip-warning'),
  settingsError: $('settings-error'),
  settingsSave: $('settings-save'),
  settingsReload: $('settings-reload'),
  settingsCancel: $('settings-cancel'),
  rootDialog: $('root-dialog'),
  rootForm: $('root-form'),
  rootTitle: $('root-dialog-title'),
  rootName: $('root-name'),
  rootKeyNote: $('root-key-note'),
  rootPath: $('root-path'),
  rootModel: $('root-model'),
  rootEffort: $('root-effort'),
  rootEffortDefault: $('root-effort-default'),
  rootSkip: $('root-skip'),
  rootSkipDefault: $('root-skip-default'),
  rootSkipWarning: $('root-skip-warning'),
  rootError: $('root-error'),
  rootSave: $('root-save'),
  rootCancel: $('root-cancel'),
  btnNewRepo: $('btn-new-repo'),
  newRepoDialog: $('new-repo-dialog'),
  newRepoForm: $('new-repo-form'),
  newRepoRootField: $('new-repo-root-field'),
  newRepoRoot: $('new-repo-root'),
  newRepoName: $('new-repo-name'),
  newRepoError: $('new-repo-error'),
  newRepoCreate: $('new-repo-create'),
  newRepoCancel: $('new-repo-cancel'),
  btnCloneRepo: $('btn-clone-repo'),
  cloneDialog: $('clone-dialog'),
  cloneForm: $('clone-form'),
  cloneRootField: $('clone-root-field'),
  cloneRoot: $('clone-root'),
  cloneUrl: $('clone-url'),
  cloneName: $('clone-name'),
  cloneError: $('clone-error'),
  cloneStart: $('clone-start'),
  cloneCancel: $('clone-cancel'),
};

function elem(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function timeSince(iso) {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return 'unknown';
  const diff = Math.max(0, Date.now() - then);
  const m = Math.floor(diff / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

function showToast(msg, kind) {
  el.toast.textContent = msg;
  el.toast.className = 'toast' + (kind === 'error' ? ' error' : '');
  el.toast.hidden = false;
  clearTimeout(showToast.t);
  showToast.t = setTimeout(() => { el.toast.hidden = true; }, 3500);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...opts,
  });
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `request failed (${res.status})`);
  }
  return body;
}

// Every project-scoped route takes the root as ?root=.
function projectUrl(project, suffix) {
  return `/api/projects/${encodeURIComponent(project.name)}/${suffix}?root=${encodeURIComponent(project.root)}`;
}

function loadRootFilter() {
  try {
    return localStorage.getItem(ROOT_FILTER_STORAGE_KEY) || 'all';
  } catch {
    return 'all';
  }
}

function saveRootFilter(value) {
  try {
    localStorage.setItem(ROOT_FILTER_STORAGE_KEY, value);
  } catch {
    // Private windows can refuse storage; the filter just won't be remembered.
  }
}

// ---- roots ----

const isMultiRoot = () => state.roots.length > 1;
const rootByKey = (key) => state.roots.find((r) => r.key === key);
const rootShown = (key) => state.rootFilter === 'all' || state.rootFilter === key;

function rootLabel(key) {
  const root = rootByKey(key);
  return root ? root.display_name : key;
}

function renderRootChip(key) {
  const root = rootByKey(key);
  const chip = elem('span', `root-chip root-c${root ? root.color : 0}`, rootLabel(key));
  chip.title = `Root: ${rootLabel(key)}`;
  return chip;
}

// .env, then the root, then the project: the value and where it came from.
function layeredSetting(field, rootKey, projectOverrides = {}) {
  const root = rootByKey(rootKey);
  if (Object.hasOwn(projectOverrides, field)) return { value: projectOverrides[field], from: 'project' };
  if (root && Object.hasOwn(root.overrides, field)) return { value: root.overrides[field], from: root.display_name };
  return { value: state.defaults[field], from: '.env' };
}

function rootDefaultsSummary(rootKey) {
  const model = layeredSetting('model', rootKey).value || '';
  const effort = layeredSetting('effort', rootKey).value;
  const skip = layeredSetting('skip_permissions', rootKey).value;
  return `${model.replace(/^claude-/, '')} · ${effort} · prompts ${skip ? 'off' : 'on'}`;
}

async function refreshRoots() {
  try {
    const data = await api('/api/roots');
    state.roots = data.roots || [];
    state.defaults = data.defaults || {};
    if (state.rootFilter !== 'all' && !rootByKey(state.rootFilter)) state.rootFilter = 'all';
  } catch (err) {
    showToast(`roots: ${err.message}`, 'error');
  }
}

// ---- data loading ----

async function loadConfig() {
  try {
    state.config = await api('/api/config');
    el.ttydRow.hidden = !state.config.ttyd_url;
  } catch (err) {
    showToast(`config: ${err.message}`, 'error');
  }
}

async function systemAction(endpoint, btn, successMsg, opts = {}) {
  btn.disabled = true;
  try {
    await api(endpoint, { method: 'POST' });
    showToast(successMsg);
    if (opts.reload) setTimeout(() => window.location.reload(), opts.reload);
    if (opts.after) await opts.after();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (!opts.reload) btn.disabled = false;
  }
}

function statLevel(pct) {
  if (pct >= 90) return 'crit';
  if (pct >= 70) return 'warn';
  return 'ok';
}

function memLevel(mem) {
  // On macOS, use the kernel pressure signal; on Linux use percentage thresholds.
  if (mem.pressure !== null && mem.pressure !== undefined) {
    if (mem.pressure >= 2) return 'crit';
    if (mem.pressure >= 1) return 'warn';
    return 'ok';
  }
  return statLevel(mem.pct);
}

function fmtBytes(bytes) {
  const gb = bytes / (1024 ** 3);
  return gb >= 1 ? `${gb.toFixed(1)}GB` : `${(bytes / (1024 ** 2)).toFixed(0)}MB`;
}

async function refreshResources() {
  try {
    const r = await api('/api/system/resources');
    el.statCpu.textContent = `CPU ${r.cpu.pct}%`;
    el.statCpu.className = `stat ${statLevel(r.cpu.pct)}`;
    el.statMem.textContent = `RAM ${fmtBytes(r.mem.used)}/${fmtBytes(r.mem.total)}`;
    el.statMem.className = `stat ${memLevel(r.mem)}`;
    el.statDisk.textContent = `Disk ${fmtBytes(r.disk.used)}/${fmtBytes(r.disk.total)}`;
    el.statDisk.className = `stat ${statLevel(r.disk.pct)}`;
  } catch {
    // non-fatal: leave previous values in place
  }
}

async function refreshAutostart() {
  try {
    const data = await api('/api/autostart');
    state.autostart = new Set(data.projects || []);
    state.autostartResults = (data.last_run && data.last_run.results) || {};
    state.autostartError = false;
  } catch (err) {
    // Surface once, not on every 5s poll.
    if (!state.autostartError) showToast(`autostart: ${err.message}`, 'error');
    state.autostartError = true;
  }
}

async function refreshSettings() {
  try {
    const data = await api('/api/settings');
    state.settings = data.projects || {};
    state.defaults = data.defaults || state.defaults;
  } catch (err) {
    showToast(`settings: ${err.message}`, 'error');
  }
}

async function refreshClones() {
  try {
    state.clones = (await api('/api/clones')).clones || [];
    state.clonesError = false;
  } catch (err) {
    // Surface once, not on every 5s poll.
    if (!state.clonesError) showToast(`clones: ${err.message}`, 'error');
    state.clonesError = true;
    return;
  }
  for (const c of state.clones) {
    const prev = cloneSeen.get(c.key);
    if (prev === 'cloning' && c.status === 'done') showToast(`cloned ${c.project_name}`);
    if (prev === 'cloning' && c.status === 'failed') showToast(`clone of ${c.project_name} failed: ${c.error}`, 'error');
    cloneSeen.set(c.key, c.status);
  }
}

async function refresh() {
  try {
    const [projects, sessions] = await Promise.all([
      api('/api/projects'),
      api('/api/sessions'),
      refreshAutostart(),
      refreshSettings(),
      refreshClones(),
    ]);
    state.projects = projects.projects || [];
    state.rootErrors = new Set(projects.root_errors || []);
    state.sessions = sessions.sessions || [];
    // A config reload elsewhere can add roots; pick them up when they appear.
    if (state.projects.some((p) => !rootByKey(p.root))) await refreshRoots();
    render();
    el.lastRefreshed.textContent = `last refreshed ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    showToast(err.message, 'error');
  }
  refreshResources();
}

// ---- rendering ----

function render() {
  renderRootSwitcher();
  const activeKeys = new Set(state.sessions.map((s) => s.key));

  const sessions = state.sessions.filter((s) => rootShown(s.root));
  el.active.replaceChildren(...sessions.map(renderSessionCard));
  el.activeEmpty.hidden = sessions.length > 0;
  el.activeEmpty.textContent = state.sessions.length > 0 ? 'No active sessions in this root.' : 'No active sessions.';

  const available = state.projects.filter((p) => !activeKeys.has(p.key));
  const cloneRows = state.clones.filter((c) => c.status !== 'done');
  el.available.replaceChildren();

  if (!isMultiRoot()) {
    const list = elem('ul', 'rows');
    list.append(...cloneRows.map(renderCloneRow), ...available.map(renderProjectRow));
    el.available.appendChild(list);
    const empty = available.length === 0 && cloneRows.length === 0;
    el.availableEmpty.hidden = !empty;
    if (empty) {
      el.availableEmpty.textContent = state.projects.length > 0 ? 'All projects have active sessions.' : 'No projects found.';
    }
    return;
  }

  el.availableEmpty.hidden = true;
  for (const root of state.roots.filter((r) => rootShown(r.key))) {
    el.available.appendChild(renderRootGroup(
      root,
      available.filter((p) => p.root === root.key),
      cloneRows.filter((c) => c.root === root.key),
    ));
  }
}

function renderRootSwitcher() {
  el.rootSwitcher.hidden = !isMultiRoot();
  if (!isMultiRoot()) return;
  const counts = new Map(state.roots.map((r) => [r.key, 0]));
  for (const p of state.projects) counts.set(p.root, (counts.get(p.root) || 0) + 1);
  const options = [{ key: 'all', label: 'All', count: state.projects.length }]
    .concat(state.roots.map((r) => ({ key: r.key, label: r.display_name, count: counts.get(r.key) || 0 })));
  el.rootSwitcher.replaceChildren(...options.map((o) => {
    const btn = elem('button', null, o.label);
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(state.rootFilter === o.key));
    btn.append(elem('span', 'count', String(o.count)));
    btn.addEventListener('click', () => {
      state.rootFilter = o.key;
      saveRootFilter(o.key);
      render();
    });
    return btn;
  }));
}

function renderRootGroup(root, projects, cloneRows) {
  const title = elem('div', 'group-title');
  title.append(renderRootChip(root.key), elem('strong', null, root.display_name), elem('code', null, root.path));

  const settingsBtn = elem('button', 'small', 'Root settings');
  settingsBtn.type = 'button';
  settingsBtn.setAttribute('aria-label', `Root settings for ${root.display_name}`);
  settingsBtn.addEventListener('click', () => openRootSettings(root.key));

  const right = elem('div', 'group-actions');
  right.append(elem('span', 'group-defaults', rootDefaultsSummary(root.key)), settingsBtn);

  const head = elem('div', 'group-head');
  head.append(title, right);

  const list = elem('ul', 'rows');
  list.append(...cloneRows.map(renderCloneRow), ...projects.map(renderProjectRow));

  const group = elem('div', 'root-group');
  group.dataset.root = root.key;
  group.append(head, list);
  if (state.rootErrors.has(root.key)) {
    group.append(elem('p', 'dialog-error', 'ccfleet cannot read this folder. Check that it exists and that the ccfleet account can read it.'));
  } else if (projects.length === 0 && cloneRows.length === 0) {
    const hasAny = state.projects.some((p) => p.root === root.key);
    group.append(elem('p', 'empty', hasAny ? 'Every project here has an active session.' : 'No projects in this root yet.'));
  }
  return group;
}

function renderCloneRow(job) {
  const name = elem('div', 'row-name');
  name.append(elem('span', 'project-name', job.project_name));
  if (job.status === 'cloning') {
    name.append(elem('span', 'badge cloning', 'cloning…'));
  } else {
    name.append(elem('span', 'badge failed', 'clone failed'));
  }
  const detail = elem('div', 'row-detail', job.status === 'failed' ? job.error : job.url);
  const li = elem('li', 'row clone-row');
  li.append(name, detail);
  return li;
}

function projectOverrides(key) {
  return state.settings[key] || {};
}

function renderPromptsOffBadge(project) {
  if (layeredSetting('skip_permissions', project.root, projectOverrides(project.key)).value !== true) return null;
  const badge = elem('span', 'badge prompts-off', 'prompts off');
  badge.title = 'Sessions for this project run with --dangerously-skip-permissions';
  return badge;
}

function renderConflictBadge(project) {
  if (!project.session_conflict) return null;
  const badge = elem('span', 'badge failed', 'name clash');
  badge.title = `Another project also maps to tmux session "${project.session_name}". Rename one of the folders.`;
  return badge;
}

function renderSettingsButton(project) {
  const hasOverrides = Boolean(state.settings[project.key]);
  const btn = elem('button', hasOverrides ? 'has-overrides' : null, hasOverrides ? 'Settings •' : 'Settings');
  btn.type = 'button';
  btn.setAttribute('aria-label', hasOverrides ? `Settings for ${project.name} (customized)` : `Settings for ${project.name}`);
  btn.addEventListener('click', () => openSettings(project));
  return btn;
}

function renderAutostartToggle(project) {
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = state.autostart.has(project.key);
  input.disabled = state.autostartError;
  input.addEventListener('change', () => setAutostart(project, input));

  const label = elem('label', 'autostart-toggle');
  label.title = 'Start this project\'s session whenever ccfleet starts, including at boot';
  label.append(input, document.createTextNode('Start at boot'));
  return label;
}

function renderAutostartFailure(project) {
  const result = state.autostartResults[project.key];
  if (!result || result.status !== 'failed') return null;
  const badge = elem('span', 'badge failed', 'autostart failed');
  badge.title = `Gave up after ${result.attempts} attempts (${result.error_code}). See the ccfleet log.`;
  return badge;
}

function nameBadges(project) {
  return [renderAutostartFailure(project), renderPromptsOffBadge(project), renderConflictBadge(project)].filter(Boolean);
}

async function setAutostart(project, input) {
  const enabled = input.checked;
  input.disabled = true;
  try {
    const data = await api(projectUrl(project, 'autostart'), {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    });
    state.autostart = new Set(data.projects);
    showToast(enabled ? `${project.name} will start at boot` : `${project.name} will not start at boot`);
  } catch (err) {
    input.checked = !enabled;
    showToast(err.message, 'error');
  } finally {
    input.disabled = state.autostartError;
  }
}

function renderSessionCard(s) {
  const project = { name: s.project_name, root: s.root, key: s.key, session_conflict: s.session_conflict, session_name: s.session_name };
  const nameLine = elem('div', 'row-name');
  if (isMultiRoot()) nameLine.append(renderRootChip(s.root));
  nameLine.append(elem('span', 'project-name', s.project_name), ...nameBadges(project));

  const header = elem('div', 'card-header');
  header.append(nameLine, elem('span', `badge ${s.status}`, s.status));

  const meta = elem(
    'div',
    'card-meta',
    `started ${timeSince(s.started_at)} · ${s.current_command || 'unknown'}${isMultiRoot() ? ` · ${s.session_name}` : ''}`,
  );

  const openBtn = elem('button', 'primary', 'Open');
  openBtn.addEventListener('click', () => {
    const u = state.config.remote_control_url;
    if (/^https?:\/\//i.test(u)) window.open(u, '_blank', 'noopener');
  });

  const attachBtn = elem('button', null, 'Attach');
  attachBtn.disabled = !state.config.ttyd_url;
  attachBtn.addEventListener('click', () => {
    if (!state.config.ttyd_url) return;
    const url = new URL(state.config.ttyd_url);
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') {
      url.hostname = window.location.hostname;
    }
    if (/^https?:$/i.test(url.protocol)) window.open(url.toString(), '_blank', 'noopener');
  });

  const envBtn = elem('button', null, '.env');
  envBtn.addEventListener('click', () => openEnvEditor(project));

  const killBtn = elem('button', 'danger', 'Kill');
  killBtn.addEventListener('click', () => killSession(s));

  const actions = elem('div', 'card-actions');
  actions.append(openBtn, attachBtn, envBtn, renderSettingsButton(project), killBtn, renderAutostartToggle(project));

  const card = elem('div', 'card');
  card.append(header, meta, actions);
  return card;
}

function renderProjectRow(p) {
  const envBtn = elem('button', null, '.env');
  envBtn.addEventListener('click', () => openEnvEditor(p));

  const startBtn = elem('button', 'primary', 'Start session');
  startBtn.disabled = p.session_conflict;
  if (p.session_conflict) startBtn.title = 'Rename one of the clashing folders first';
  startBtn.addEventListener('click', () => startSession(p, startBtn));

  const actions = elem('div', 'row-actions');
  actions.append(renderAutostartToggle(p), envBtn, renderSettingsButton(p), startBtn);

  const name = elem('div', 'row-name');
  name.append(elem('span', 'project-name', p.name), ...nameBadges(p));

  const li = elem('li', 'row');
  li.append(name, actions);
  return li;
}

async function startSession(project, btn) {
  btn.disabled = true;
  btn.textContent = 'Starting…';
  try {
    await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ project_name: project.name, root: project.root }),
    });
    showToast(`started ${project.name}`);
    await refresh();
  } catch (err) {
    showToast(err.message, 'error');
    btn.disabled = false;
    btn.textContent = 'Start session';
  }
}

async function killSession(session) {
  el.confirmText.textContent = `Kill session "${session.project_name}"?`;
  el.confirmOk.textContent = 'Kill';
  el.confirm.showModal();
  el.confirm.addEventListener('close', async function handler() {
    el.confirm.removeEventListener('close', handler);
    if (el.confirm.returnValue !== 'confirm') return;
    try {
      await api(`/api/sessions/${encodeURIComponent(session.session_name)}`, { method: 'DELETE' });
      showToast(`killed ${session.project_name}`);
      await refresh();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

function projectTitle(project, suffix) {
  const prefix = isMultiRoot() ? `${rootLabel(project.root)} / ` : '';
  return `${prefix}${project.name} / ${suffix}`;
}

// ---- .env editor ----

let envEditorProject = null;

async function openEnvEditor(project) {
  envEditorProject = project;
  el.envDialogTitle.textContent = projectTitle(project, '.env');
  el.envContent.value = '';
  el.envContent.disabled = true;
  el.envSave.disabled = true;
  el.envReload.disabled = true;
  el.envReload.hidden = !state.sessions.some((s) => s.key === project.key);
  el.envDialog.showModal();
  try {
    const data = await api(projectUrl(project, 'env'));
    el.envContent.value = data.content;
    el.envContent.disabled = false;
    el.envSave.disabled = false;
    el.envReload.disabled = false;
  } catch (err) {
    showToast(err.message, 'error');
    el.envDialog.close();
  }
}

el.envCancel.addEventListener('click', () => el.envDialog.close());
el.envDialog.addEventListener('close', () => { envEditorProject = null; });

el.envSave.addEventListener('click', async () => {
  const project = envEditorProject;
  if (!project) return;
  el.envSave.disabled = true;
  el.envReload.disabled = true;
  try {
    await api(projectUrl(project, 'env'), {
      method: 'PUT',
      body: JSON.stringify({ content: el.envContent.value }),
    });
    showToast(`.env saved for ${project.name}`);
    el.envDialog.close();
  } catch (err) {
    showToast(err.message, 'error');
    el.envSave.disabled = false;
    el.envReload.disabled = false;
  }
});

el.envReload.addEventListener('click', async () => {
  const project = envEditorProject;
  if (!project) return;
  el.envSave.disabled = true;
  el.envReload.disabled = true;
  try {
    await api(projectUrl(project, 'env'), {
      method: 'PUT',
      body: JSON.stringify({ content: el.envContent.value }),
    });
  } catch (saveErr) {
    showToast(`Save failed: ${saveErr.message}`, 'error');
    el.envSave.disabled = false;
    el.envReload.disabled = false;
    return;
  }
  // .env saved — now reload the session. Close the dialog regardless; the
  // save succeeded and re-enabling the form would let the user overwrite again.
  el.envDialog.close();
  try {
    await api(projectUrl(project, 'sessions/reload'), { method: 'POST' });
    showToast(`Saved and reloaded ${project.name}`);
  } catch (reloadErr) {
    showToast(`.env saved but reload failed: ${reloadErr.message}`, 'error');
  }
});

// ---- form dialogs ----

function setDialogError(node, message) {
  node.textContent = message || '';
  node.hidden = !message;
}

function defaultLabel(setting, format) {
  return `Default (${format(setting.value)}, from ${setting.from})`;
}

const effortText = (v) => v || '';
const promptsText = (v) => (v ? 'off' : 'on');

// ---- per-project settings ----

let settingsProject = null;

function openSettings(project) {
  settingsProject = project;
  const overrides = projectOverrides(project.key);
  const inherited = (field) => layeredSetting(field, project.root);
  el.settingsTitle.textContent = projectTitle(project, 'settings');
  el.settingsModel.placeholder = `Default: ${inherited('model').value || ''} (from ${inherited('model').from})`;
  el.settingsModel.value = overrides.model || '';
  el.settingsEffortDefault.textContent = defaultLabel(inherited('effort'), effortText);
  el.settingsEffort.value = overrides.effort || '';
  el.settingsSkipDefault.textContent = defaultLabel(inherited('skip_permissions'), promptsText);
  el.settingsSkip.value = overrides.skip_permissions === undefined ? '' : String(overrides.skip_permissions);
  el.settingsReload.hidden = !state.sessions.some((s) => s.key === project.key);
  setDialogError(el.settingsError, '');
  updateSkipWarning();
  el.settingsSave.disabled = false;
  el.settingsReload.disabled = false;
  el.settingsDialog.showModal();
}

function updateSkipWarning() {
  const value = el.settingsSkip.value;
  const inheritedOff = settingsProject && layeredSetting('skip_permissions', settingsProject.root).value;
  el.settingsSkipWarning.hidden = !(value === 'true' || (value === '' && inheritedOff));
}

function settingsBody() {
  const model = el.settingsModel.value.trim();
  const skip = el.settingsSkip.value;
  return {
    model: model || null,
    effort: el.settingsEffort.value || null,
    skip_permissions: skip === '' ? null : skip === 'true',
  };
}

async function saveSettings(reload) {
  const project = settingsProject;
  if (!project) return;
  if (!el.settingsForm.reportValidity()) return;
  el.settingsSave.disabled = true;
  el.settingsReload.disabled = true;
  try {
    const data = await api(projectUrl(project, 'settings'), {
      method: 'PUT',
      body: JSON.stringify(settingsBody()),
    });
    if (Object.keys(data.overrides).length) state.settings[project.key] = data.overrides;
    else delete state.settings[project.key];
  } catch (err) {
    setDialogError(el.settingsError, err.message);
    el.settingsSave.disabled = false;
    el.settingsReload.disabled = false;
    return;
  }
  el.settingsDialog.close();
  render();
  if (!reload) {
    showToast(`settings saved for ${project.name}`);
    return;
  }
  try {
    await api(projectUrl(project, 'sessions/reload'), { method: 'POST' });
    showToast(`saved and reloaded ${project.name}`);
  } catch (err) {
    showToast(`settings saved but reload failed: ${err.message}`, 'error');
  }
}

el.settingsSkip.addEventListener('change', updateSkipWarning);
el.settingsForm.addEventListener('submit', (e) => { e.preventDefault(); saveSettings(false); });
el.settingsReload.addEventListener('click', () => saveSettings(true));
el.settingsCancel.addEventListener('click', () => el.settingsDialog.close());
el.settingsDialog.addEventListener('close', () => { settingsProject = null; });

// ---- root settings ----

let settingsRoot = null;

function openRootSettings(rootKey) {
  const root = rootByKey(rootKey);
  if (!root) return;
  settingsRoot = root;
  const fromEnv = (field) => ({ value: state.defaults[field], from: '.env' });
  el.rootTitle.textContent = `${root.display_name} / root settings`;
  el.rootName.value = root.display_name;
  el.rootName.placeholder = root.is_default ? 'Default' : root.key;
  el.rootKeyNote.textContent = root.is_default
    ? 'This is GIT_ROOT. Its sessions keep plain names.'
    : `Key "${root.key}" comes from .env and prefixes this root's session names.`;
  el.rootPath.textContent = root.path;
  el.rootModel.placeholder = `Default: ${state.defaults.model || ''} (from .env)`;
  el.rootModel.value = root.overrides.model || '';
  el.rootEffortDefault.textContent = defaultLabel(fromEnv('effort'), effortText);
  el.rootEffort.value = root.overrides.effort || '';
  el.rootSkipDefault.textContent = defaultLabel(fromEnv('skip_permissions'), promptsText);
  el.rootSkip.value = root.overrides.skip_permissions === undefined ? '' : String(root.overrides.skip_permissions);
  setDialogError(el.rootError, '');
  updateRootSkipWarning();
  el.rootSave.disabled = false;
  el.rootDialog.showModal();
}

function updateRootSkipWarning() {
  const value = el.rootSkip.value;
  el.rootSkipWarning.hidden = !(value === 'true' || (value === '' && state.defaults.skip_permissions));
}

el.rootSkip.addEventListener('change', updateRootSkipWarning);
el.rootCancel.addEventListener('click', () => el.rootDialog.close());
el.rootDialog.addEventListener('close', () => { settingsRoot = null; });

el.rootForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const root = settingsRoot;
  if (!root || !el.rootForm.reportValidity()) return;
  const name = el.rootName.value.trim();
  const skip = el.rootSkip.value;
  // Saving the built-in name stores nothing, so the default can change later.
  const builtInName = root.is_default ? 'Default' : root.key;
  el.rootSave.disabled = true;
  try {
    await api(`/api/roots/${encodeURIComponent(root.key)}/settings`, {
      method: 'PUT',
      body: JSON.stringify({
        display_name: name && name !== builtInName ? name : null,
        model: el.rootModel.value.trim() || null,
        effort: el.rootEffort.value || null,
        skip_permissions: skip === '' ? null : skip === 'true',
      }),
    });
  } catch (err) {
    setDialogError(el.rootError, err.message);
    el.rootSave.disabled = false;
    return;
  }
  el.rootDialog.close();
  await refreshRoots();
  render();
  showToast(`root settings saved for ${name || builtInName}`);
});

// ---- new repo and clone ----

function fillRootSelect(field, select) {
  field.hidden = !isMultiRoot();
  select.replaceChildren(...state.roots.map((r) => {
    const option = elem('option', null, `${r.display_name} (${r.path})`);
    option.value = r.key;
    return option;
  }));
  const preferred = state.rootFilter !== 'all' ? state.rootFilter : (state.roots[0] && state.roots[0].key);
  if (preferred) select.value = preferred;
}

el.btnNewRepo.addEventListener('click', () => {
  el.newRepoForm.reset();
  fillRootSelect(el.newRepoRootField, el.newRepoRoot);
  setDialogError(el.newRepoError, '');
  el.newRepoCreate.disabled = false;
  el.newRepoDialog.showModal();
});

el.newRepoCancel.addEventListener('click', () => el.newRepoDialog.close());

el.newRepoForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!el.newRepoForm.reportValidity()) return;
  const name = el.newRepoName.value.trim();
  el.newRepoCreate.disabled = true;
  try {
    await api('/api/projects', { method: 'POST', body: JSON.stringify({ name, root: el.newRepoRoot.value }) });
    el.newRepoDialog.close();
    showToast(`created ${name}`);
    await refresh();
  } catch (err) {
    setDialogError(el.newRepoError, err.message);
    el.newRepoCreate.disabled = false;
  }
});

el.btnCloneRepo.addEventListener('click', () => {
  el.cloneForm.reset();
  fillRootSelect(el.cloneRootField, el.cloneRoot);
  el.cloneName.placeholder = 'from the URL';
  setDialogError(el.cloneError, '');
  el.cloneStart.disabled = false;
  el.cloneDialog.showModal();
});

el.cloneUrl.addEventListener('input', () => {
  const m = el.cloneUrl.value.trim().replace(/\.git$/, '').replace(/\/+$/, '').match(/[^/:]+$/);
  el.cloneName.placeholder = m ? m[0] : 'from the URL';
});

el.cloneCancel.addEventListener('click', () => el.cloneDialog.close());

el.cloneForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!el.cloneForm.reportValidity()) return;
  const body = { url: el.cloneUrl.value.trim(), root: el.cloneRoot.value };
  const name = el.cloneName.value.trim();
  if (name) body.name = name;
  el.cloneStart.disabled = true;
  try {
    const job = await api('/api/projects/clone', { method: 'POST', body: JSON.stringify(body) });
    cloneSeen.set(job.key, 'cloning');
    el.cloneDialog.close();
    showToast(`cloning ${job.project_name}…`);
    await refresh();
  } catch (err) {
    setDialogError(el.cloneError, err.message);
    el.cloneStart.disabled = false;
  }
});

// ---- system ----

el.refresh.addEventListener('click', async () => {
  await refreshRoots();
  await refresh();
});

el.btnReload.addEventListener('click', () =>
  systemAction('/api/system/reload', el.btnReload, 'Config reloaded', {
    after: async () => { await refreshRoots(); await refresh(); },
  }),
);

el.btnRestartCcfleet.addEventListener('click', () => {
  el.confirmText.textContent = 'Restart ccfleet? The process will exit and reload only if a service manager (launchd or systemd) is running. If started manually, the server will go offline.';
  el.confirmOk.textContent = 'Restart';
  el.confirm.showModal();
  el.confirm.addEventListener('close', function handler() {
    el.confirm.removeEventListener('close', handler);
    if (el.confirm.returnValue !== 'confirm') return;
    systemAction('/api/system/restart', el.btnRestartCcfleet, 'Restarting — page will reload…', { reload: 2500 });
  });
});

el.btnRestartTtyd.addEventListener('click', () =>
  systemAction('/api/system/ttyd/restart', el.btnRestartTtyd, 'ttyd restarting'),
);

(async function init() {
  state.rootFilter = loadRootFilter();
  await Promise.all([loadConfig(), refreshRoots()]);
  await Promise.all([refresh(), refreshResources()]);
  setInterval(refresh, POLL_MS);
})();
