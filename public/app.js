'use strict';

const POLL_MS = 5000;
const ROOT_FILTER_STORAGE_KEY = 'ccfleet.rootFilter';
const COLLAPSED_STORAGE_KEY = 'ccfleet.collapsedRoots';

const state = {
  config: { remote_control_url: '', ttyd_url: '', peers: 0 },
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
  statusFilter: 'all',
  collapsed: new Set(),
  openRoot: null,
  openMenu: null,
  renderPending: false,
  query: '',
  detail: null,
  otherSessions: [],
  peers: [],
  peersError: null,
  tasks: [],
  invalidTasks: [],
};

// Last status this browser saw per clone, so a toast fires once per change
// and not for clones that finished before the page loaded.
const cloneSeen = new Map();

const $ = (id) => document.getElementById(id);

const el = {
  listView: $('list-view'),
  peersSection: $('peers-section'),
  peers: $('peers'),
  detailView: $('detail-view'),
  rootSwitcher: $('root-switcher'),
  active: $('active-sessions'),
  activeEmpty: $('active-empty'),
  statusFilter: $('status-filter'),
  needsBanner: $('needs-banner'),
  start: $('start-projects'),
  startEmpty: $('start-empty'),
  projectSearch: $('project-search'),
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
  settingsRcName: $('settings-rc-name'),
  settingsKeep: $('settings-keep'),
  renameDialog: $('rename-dialog'),
  renameForm: $('rename-form'),
  renameTitle: $('rename-dialog-title'),
  renameName: $('rename-name'),
  renameClaude: $('rename-claude'),
  renameSession: $('rename-session'),
  renameTasks: $('rename-tasks'),
  tasksSection: $('tasks-section'),
  renameError: $('rename-error'),
  renameSave: $('rename-save'),
  renameCancel: $('rename-cancel'),
  scheduleDialog: $('schedule-dialog'),
  scheduleForm: $('schedule-form'),
  scheduleTitle: $('schedule-dialog-title'),
  scheduleCron: $('schedule-cron'),
  schedulePrompt: $('schedule-prompt'),
  scheduleStart: $('schedule-start'),
  scheduleEnabled: $('schedule-enabled'),
  scheduleWait: $('schedule-wait'),
  scheduleError: $('schedule-error'),
  scheduleSave: $('schedule-save'),
  scheduleCancel: $('schedule-cancel'),
};

function elem(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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

// Root keys only, so a stale or edited value can't inject anything.
function loadCollapsed() {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_STORAGE_KEY) || '[]');
    return new Set(Array.isArray(raw) ? raw.filter((k) => typeof k === 'string' && /^[a-z0-9][a-z0-9-]{0,23}$/.test(k)) : []);
  } catch {
    return new Set();
  }
}

function saveCollapsed() {
  try {
    localStorage.setItem(COLLAPSED_STORAGE_KEY, JSON.stringify([...state.collapsed]));
  } catch {
    // Private windows can refuse storage; the groups just won't stay collapsed.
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
  return `${model.replace(/^claude-/, '')} · ${titleWord(String(effort))} · Prompts ${skip ? 'Off' : 'On'}`;
}

async function refreshRoots() {
  try {
    const data = await api('/api/roots');
    state.roots = data.roots || [];
    state.defaults = data.defaults || {};
    if (state.rootFilter !== 'all' && !rootByKey(state.rootFilter)) state.rootFilter = 'all';
  } catch (err) {
    showToast(`Roots: ${err.message}`, 'error');
  }
}

// ---- data loading ----

async function loadConfig() {
  try {
    state.config = await api('/api/config');
    el.ttydRow.hidden = !state.config.ttyd_url;
  } catch (err) {
    showToast(`Config: ${err.message}`, 'error');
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
  if (gb >= 1) return `${gb.toFixed(1)}GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / (1024 ** 2)).toFixed(0)}MB`;
  return `${Math.max(1, Math.round(bytes / 1024))}KB`;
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
    if (!state.autostartError) showToast(`Autostart: ${err.message}`, 'error');
    state.autostartError = true;
  }
}

async function refreshSettings() {
  try {
    const data = await api('/api/settings');
    state.settings = data.projects || {};
    state.defaults = data.defaults || state.defaults;
  } catch (err) {
    showToast(`Settings: ${err.message}`, 'error');
  }
}

async function refreshClones() {
  try {
    state.clones = (await api('/api/clones')).clones || [];
    state.clonesError = false;
  } catch (err) {
    // Surface once, not on every 5s poll.
    if (!state.clonesError) showToast(`Clones: ${err.message}`, 'error');
    state.clonesError = true;
    return;
  }
  for (const c of state.clones) {
    const prev = cloneSeen.get(c.key);
    if (prev === 'cloning' && c.status === 'done') showToast(`Cloned ${c.project_name}`);
    if (prev === 'cloning' && c.status === 'failed') showToast(`Clone of ${c.project_name} failed: ${c.error}`, 'error');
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
      refreshTasks(),
    ]);
    state.projects = projects.projects || [];
    state.rootErrors = new Set(projects.root_errors || []);
    state.sessions = sessions.sessions || [];
    state.otherSessions = sessions.other_sessions || [];
    if (state.config.peers > 0) await refreshPeers();
    // A config reload elsewhere can add roots; pick them up when they appear.
    if (state.projects.some((p) => !rootByKey(p.root))) await refreshRoots();
    render();
    if (state.detail) await refreshDetail();
    el.lastRefreshed.textContent = `Last Refreshed ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    showToast(err.message, 'error');
  }
  refreshResources();
}

// ---- rendering ----

const STATUS_ORDER = { needs: 0, working: 1, idle: 2, exited: 3, unknown: 4 };
const STATUS_LABEL = { needs: 'Needs Input', working: 'Working', idle: 'Idle', exited: 'Exited', unknown: 'Unknown' };
const STATUS_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'needs', label: 'Needs Input' },
  { key: 'working', label: 'Working' },
  { key: 'idle', label: 'Idle' },
];
const MAX_SEARCH_RESULTS = 50;

// Project names are often one long token (client-1234_site.org-upgrade), so
// offer line breaks after _ . - instead of breaking mid-word.
function projectNameNode(name) {
  const span = elem('span', 'project-name');
  for (const part of name.split(/(?<=[._-])/)) {
    span.append(document.createTextNode(part), document.createElement('wbr'));
  }
  return span;
}

// The status dot travels with the name when a long name wraps. With a
// project, the name links to its detail page.
function nameWithDot(name, status, project) {
  const wrap = elem('span', 'name-with-dot');
  if (status) wrap.append(elem('span', `dot ${status}`));
  if (project) {
    const link = elem('a', 'project-link');
    link.href = detailHash(project);
    link.append(projectNameNode(name));
    wrap.append(link);
  } else {
    wrap.append(projectNameNode(name));
  }
  return wrap;
}

function sessionStatus(s) {
  const st = s.activity && s.activity.state;
  if (st === 'needs_input') return 'needs';
  return Object.hasOwn(STATUS_ORDER, st) ? st : 'unknown';
}

// The Idle filter also holds sessions that exited or can't be read, so every
// session appears under exactly one filter.
function statusFilterKey(status) {
  return status === 'needs' || status === 'working' ? status : 'idle';
}

function duration(iso) {
  const then = new Date(iso).getTime();
  if (!iso || Number.isNaN(then)) return null;
  const m = Math.floor(Math.max(0, Date.now() - then) / 60000);
  if (m < 1) return 'Under a Minute';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

function sessionMeta(s, status) {
  const idleFor = duration(s.last_activity_at);
  const { detail, done_at: doneAt } = s.activity || {};
  if (status === 'needs') return [idleFor && `Waiting ${idleFor}`, detail].filter(Boolean).join(' · ');
  if (status === 'working') return detail || 'Working';
  if (status === 'exited') return 'Claude has exited; the pane is at a shell prompt';
  if (status === 'unknown') return 'Status Unavailable';
  return [doneAt && `Replied ${doneAt}`, idleFor && `Idle ${idleFor}`].filter(Boolean).join(' · ') || 'Idle';
}

async function refreshTasks() {
  try {
    const data = await api('/api/tasks');
    state.tasks = data.tasks;
    state.invalidTasks = data.invalid;
  } catch (err) {
    showToast(`Could not load scheduled tasks: ${err.message}`, 'error');
  }
}

async function refreshPeers() {
  try {
    const data = await api('/api/peers');
    state.peers = data.peers || [];
    state.peersError = data.config_error || null;
  } catch (err) {
    state.peersError = err.message;
  }
}

function render() {
  // A refresh while a menu is open would rebuild it under the pointer;
  // wait for the menu to close.
  if (state.openMenu) {
    state.renderPending = true;
    return;
  }
  state.renderPending = false;
  renderRootSwitcher();
  renderActive();
  renderPeers();
  renderLooseTasks();
  renderStart();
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
      if (o.key !== 'all') state.openRoot = o.key;
      saveRootFilter(o.key);
      render();
    });
    return btn;
  }));
}

// ---- active sessions ----

function renderActive() {
  const shown = state.sessions.filter((s) => rootShown(s.root)).map((s) => ({ ...s, ui: sessionStatus(s) }));
  const counts = { needs: 0, working: 0, idle: 0 };
  for (const s of shown) counts[statusFilterKey(s.ui)] += 1;

  el.statusFilter.hidden = shown.length === 0;
  el.statusFilter.replaceChildren(...STATUS_FILTERS.map((f) => {
    const btn = elem('button', null, f.label);
    btn.type = 'button';
    btn.setAttribute('aria-pressed', String(state.statusFilter === f.key));
    if (f.key !== 'all') btn.prepend(elem('span', `dot ${f.key}`));
    btn.append(elem('span', 'count', String(f.key === 'all' ? shown.length : counts[f.key])));
    btn.addEventListener('click', () => { state.statusFilter = f.key; render(); });
    return btn;
  }));

  el.needsBanner.hidden = counts.needs === 0;
  el.needsBanner.replaceChildren(
    elem('span', 'dot needs'),
    elem('strong', null, counts.needs === 1 ? '1 session is waiting on you.' : `${counts.needs} sessions are waiting on you.`),
    document.createTextNode(' They are listed first.'),
  );

  const visible = shown
    .filter((s) => state.statusFilter === 'all' || statusFilterKey(s.ui) === state.statusFilter)
    .sort((a, b) => STATUS_ORDER[a.ui] - STATUS_ORDER[b.ui] || a.project_name.localeCompare(b.project_name));

  el.active.replaceChildren();
  if (!isMultiRoot()) {
    const list = elem('ul', 'session-list');
    list.append(...visible.map(renderSessionRow));
    el.active.append(list);
  } else {
    for (const root of state.roots.filter((r) => rootShown(r.key))) {
      const mine = visible.filter((s) => s.root === root.key);
      if (mine.length) el.active.append(renderSessionGroup(root, mine, shown.filter((s) => s.root === root.key)));
    }
  }
  if (state.otherSessions.length && state.rootFilter === 'all') el.active.append(renderOtherSessions(state.otherSessions));
  el.activeEmpty.hidden = visible.length > 0 || (state.otherSessions.length > 0 && state.rootFilter === 'all');
  if (state.sessions.length === 0) el.activeEmpty.textContent = 'No active sessions. Start one below.';
  else if (shown.length === 0) el.activeEmpty.textContent = 'No active sessions in this root.';
  else el.activeEmpty.textContent = 'No sessions match this filter.';
}

function renderSessionGroup(root, sessions, allInRoot) {
  const open = !state.collapsed.has(root.key);
  const n = (k) => allInRoot.filter((s) => statusFilterKey(s.ui) === k).length;
  const summary = [`${allInRoot.length} ${allInRoot.length === 1 ? 'Session' : 'Sessions'}`];
  if (n('working')) summary.push(`${n('working')} Working`);
  if (n('idle')) summary.push(`${n('idle')} Idle`);

  const toggle = elem('button', 'group-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(open));
  toggle.append(elem('span', 'chevron'), renderRootChip(root.key), elem('span', 'group-summary', summary.join(' · ')));
  if (n('needs')) toggle.append(elem('span', 'status-badge needs push-right', `${n('needs')} Need Input`));
  toggle.addEventListener('click', () => {
    if (open) state.collapsed.add(root.key);
    else state.collapsed.delete(root.key);
    saveCollapsed();
    render();
  });

  const group = elem('div', 'session-group');
  group.dataset.root = root.key;
  group.append(toggle);
  if (open) {
    const list = elem('ul', 'session-list');
    list.append(...sessions.map(renderSessionRow));
    group.append(list);
  }
  return group;
}

function projectFromSession(s) {
  return { name: s.project_name, root: s.root, key: s.key, session_conflict: s.session_conflict, session_name: s.session_name, task_alert: s.task_alert };
}

function renderSessionRow(s) {
  const project = projectFromSession(s);
  const main = elem('div', 'row-main');
  main.append(
    nameWithDot(s.project_name, s.ui, project),
    elem('span', `status-badge ${s.ui}`, STATUS_LABEL[s.ui]),
    ...nameBadges(project),
    elem('span', 'row-meta', sessionMeta(s, s.ui)),
  );
  const line = elem('div', 'session-line');
  line.append(main);

  const openBtn = elem('button', 'primary', 'Open');
  openBtn.type = 'button';
  openBtn.addEventListener('click', openClaude);

  const items = [];
  if (state.config.ttyd_url) items.push({ label: 'Attach Terminal', action: openTerminal });
  items.push(
    { label: 'Edit .env', action: () => openEnvEditor(project) },
    { label: hasOverrides(project) ? 'Settings •' : 'Settings', action: () => openSettings(project) },
    { label: 'Rename', action: () => openRename(project) },
    { node: renderAutostartToggle(project) },
    { label: 'Kill Session', danger: true, action: () => killSession(s) },
  );

  const actions = elem('div', 'row-buttons');
  actions.append(openBtn, renderMenu(`s:${s.key}`, `More Actions for ${s.project_name}`, items));
  line.append(actions);

  const li = elem('li', `session-row ${s.ui}`);
  li.append(line);
  return li;
}

function openClaude() {
  const u = state.config.remote_control_url;
  if (/^https?:\/\//i.test(u)) window.open(u, '_blank', 'noopener');
}

function openTerminal() {
  if (!state.config.ttyd_url) return;
  const url = new URL(state.config.ttyd_url);
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') url.hostname = window.location.hostname;
  if (/^https?:$/i.test(url.protocol)) window.open(url.toString(), '_blank', 'noopener');
}

// ---- ⋯ menus ----

function renderMenu(id, label, items) {
  const wrap = elem('div', 'menu-wrap');
  wrap.dataset.menu = id;
  const open = state.openMenu === id;
  const btn = elem('button', 'menu-button', '⋯');
  btn.type = 'button';
  btn.setAttribute('aria-label', label);
  btn.setAttribute('aria-haspopup', 'menu');
  btn.setAttribute('aria-expanded', String(open));
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (open) closeMenu(true);
    else openMenu(id);
  });
  wrap.append(btn);
  if (!open) return wrap;

  const menu = elem('div', 'menu');
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  for (const item of items) {
    if (item.node) {
      menu.append(item.node);
      continue;
    }
    const mi = elem('button', item.danger ? 'danger-text' : null, item.label);
    mi.type = 'button';
    mi.setAttribute('role', 'menuitem');
    mi.addEventListener('click', () => {
      closeMenu(false);
      item.action();
    });
    menu.append(mi);
  }
  menu.addEventListener('keydown', (e) => {
    const focusable = [...menu.querySelectorAll('button, input')];
    const i = focusable.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); focusable[(i + 1) % focusable.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); focusable[(i - 1 + focusable.length) % focusable.length].focus(); }
  });
  wrap.append(menu);
  return wrap;
}

function openMenu(id) {
  state.openMenu = null;
  render();
  state.openMenu = id;
  renderActive();
  renderStart();
  const first = document.querySelector(`[data-menu="${CSS.escape(id)}"] .menu button, [data-menu="${CSS.escape(id)}"] .menu input`);
  if (first) first.focus();
}

function closeMenu(restoreFocus) {
  const id = state.openMenu;
  if (!id) return;
  state.openMenu = null;
  render();
  if (restoreFocus) {
    const btn = document.querySelector(`[data-menu="${CSS.escape(id)}"] .menu-button`);
    if (btn) btn.focus();
  }
}

document.addEventListener('click', (e) => {
  if (state.openMenu && !e.target.closest('.menu-wrap')) closeMenu(false);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.openMenu) closeMenu(true);
});


// ---- sessions not tied to a project, and other machines ----

function readOnlyRow(s, label, openUrl) {
  const ui = sessionStatus(s);
  const main = elem('div', 'row-main');
  main.append(nameWithDot(label, ui), elem('span', `status-badge ${ui}`, STATUS_LABEL[ui]), elem('span', 'row-meta', sessionMeta(s, ui)));
  const line = elem('div', 'session-line');
  line.append(main);
  if (openUrl) {
    const actions = elem('div', 'row-buttons');
    const open = elem('a', 'button-link', 'Open');
    open.href = openUrl;
    open.target = '_blank';
    open.rel = 'noopener noreferrer';
    actions.append(open);
    line.append(actions);
  }
  const li = elem('li', `session-row ${ui}`);
  li.append(line);
  return li;
}

function renderOtherSessions(list) {
  const group = elem('div', 'session-group');
  const head = elem('div', 'group-toggle static');
  head.append(elem('span', 'group-summary', `Other Claude Sessions in tmux · ${list.length}`));
  head.title = 'Started outside ccfleet and not tied to a project folder';
  const ul = elem('ul', 'session-list');
  const remote = /^https?:\/\//i.test(state.config.remote_control_url) ? state.config.remote_control_url : null;
  ul.append(...list.map((s) => readOnlyRow(s, s.session_name, remote)));
  group.append(head, ul);
  return group;
}

const PEER_ERRORS = {
  TIMEOUT: 'Did Not Answer in Time',
  UNREACHABLE: 'Unreachable',
  AUTH: 'Refused the Credentials',
  AUTH_REDIRECT: 'Redirected to a login page; check its access headers',
  HTTP_ERROR: 'Returned an Error',
  BAD_RESPONSE: 'Did Not Return ccfleet Data',
  TOO_LARGE: 'Response Too Large',
};

function renderPeers() {
  el.peersSection.hidden = state.config.peers === 0 && !state.peersError;
  if (el.peersSection.hidden) return;
  el.peers.replaceChildren();
  if (state.peersError) el.peers.append(elem('p', 'dialog-error', state.peersError));
  const remote = /^https?:\/\//i.test(state.config.remote_control_url) ? state.config.remote_control_url : null;
  for (const peer of state.peers) {
    const group = elem('div', 'session-group');
    const head = elem('div', 'group-toggle static');
    head.append(elem('strong', null, peer.key));
    const needs = peer.sessions.filter((x) => sessionStatus(x) === 'needs').length;
    head.append(elem('span', 'group-summary', peer.ok ? `${peer.sessions.length} ${peer.sessions.length === 1 ? 'Session' : 'Sessions'}` : PEER_ERRORS[peer.error] || 'Unavailable'));
    if (needs) head.append(elem('span', 'status-badge needs push-right', `${needs} Need Input`));
    if (/^https?:\/\//i.test(peer.url)) {
      const link = elem('a', `button-link small${needs ? '' : ' push-right'}`, 'Dashboard');
      link.href = peer.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      head.append(link);
    }
    group.append(head);
    if (peer.ok && peer.sessions.length) {
      const ul = elem('ul', 'session-list');
      const sorted = peer.sessions.map((x) => ({ ...x, ui: sessionStatus(x) }))
        .sort((a, b) => STATUS_ORDER[a.ui] - STATUS_ORDER[b.ui] || String(a.project_name || a.session_name).localeCompare(String(b.project_name || b.session_name)));
      ul.append(...sorted.map((x) => readOnlyRow(x, x.project_name || x.session_name, remote)));
      group.append(ul);
    }
    el.peers.append(group);
  }
}

// ---- start a session ----

function availableProjects() {
  const running = new Set(state.sessions.map((s) => s.key));
  return state.projects.filter((p) => !running.has(p.key) && rootShown(p.root));
}

function renderStart() {
  const available = availableProjects();
  const cloneRows = state.clones.filter((c) => c.status !== 'done' && rootShown(c.root));
  const q = state.query.trim().toLowerCase();
  el.start.replaceChildren();

  if (cloneRows.length) {
    const clones = elem('ul', 'rows');
    clones.append(...cloneRows.map(renderCloneRow));
    el.start.append(clones);
  }

  if (q) {
    const matches = available.filter((p) => p.name.toLowerCase().includes(q));
    const list = elem('ul', 'project-list');
    list.append(...matches.slice(0, MAX_SEARCH_RESULTS).map((p) => renderProjectRow(p, isMultiRoot())));
    el.start.append(list);
    if (matches.length > MAX_SEARCH_RESULTS) {
      el.start.append(elem('p', 'empty', `${matches.length - MAX_SEARCH_RESULTS} more match. Keep typing to narrow the list.`));
    }
    el.startEmpty.hidden = matches.length > 0;
    el.startEmpty.textContent = `No project matches "${state.query.trim()}".`;
    return;
  }

  if (!isMultiRoot()) {
    const list = elem('ul', 'project-list');
    list.append(...available.map((p) => renderProjectRow(p, false)));
    el.start.append(list);
    el.startEmpty.hidden = available.length > 0 || cloneRows.length > 0;
    el.startEmpty.textContent = state.projects.length > 0 ? 'Every project has an active session.' : 'No projects found.';
    return;
  }

  el.startEmpty.hidden = true;
  const roots = state.roots.filter((r) => rootShown(r.key));
  const grid = elem('div', 'root-cards');
  for (const root of roots) grid.append(renderRootCard(root, available));
  el.start.append(grid);
  const openRoot = roots.find((r) => r.key === state.openRoot);
  if (openRoot) el.start.append(renderRootPanel(openRoot, available.filter((p) => p.root === openRoot.key)));
}

function renderRootCard(root, available) {
  const open = state.openRoot === root.key;
  const total = state.projects.filter((p) => p.root === root.key).length;
  const running = state.sessions.filter((s) => s.root === root.key).length;
  const btn = elem('button', 'root-card');
  btn.type = 'button';
  btn.setAttribute('aria-expanded', String(open));
  const label = state.rootErrors.has(root.key) ? 'Cannot Read This Folder' : `${total} Projects · ${running} Running`;
  btn.append(renderRootChip(root.key), elem('span', 'root-card-label', label));
  btn.addEventListener('click', () => { state.openRoot = open ? null : root.key; render(); });
  btn.dataset.available = String(available.filter((p) => p.root === root.key).length);
  return btn;
}

function renderRootPanel(root, projects) {
  const head = elem('div', 'group-head');
  const title = elem('div', 'group-title');
  title.append(renderRootChip(root.key), elem('code', null, root.path));
  const settingsBtn = elem('button', 'small', 'Root Settings');
  settingsBtn.type = 'button';
  settingsBtn.setAttribute('aria-label', `Root Settings for ${root.display_name}`);
  settingsBtn.addEventListener('click', () => openRootSettings(root.key));
  const right = elem('div', 'group-actions');
  right.append(elem('span', 'group-defaults', rootDefaultsSummary(root.key)), settingsBtn);
  head.append(title, right);

  const panel = elem('div', 'root-panel');
  panel.append(head);
  if (state.rootErrors.has(root.key)) {
    panel.append(elem('p', 'dialog-error', 'ccfleet cannot read this folder. Check that it exists and that the ccfleet account can read it.'));
    return panel;
  }
  if (projects.length === 0) {
    const hasAny = state.projects.some((p) => p.root === root.key);
    panel.append(elem('p', 'empty', hasAny ? 'Every project here has an active session.' : 'No projects in this root yet.'));
    return panel;
  }
  const list = elem('ul', 'project-list');
  list.append(...projects.map((p) => renderProjectRow(p, false)));
  panel.append(list);
  return panel;
}

function renderProjectRow(p, showRoot) {
  const startBtn = elem('button', 'primary', 'Start Session');
  startBtn.type = 'button';
  startBtn.disabled = p.session_conflict;
  if (p.session_conflict) startBtn.title = 'Rename one of the clashing folders first';
  startBtn.addEventListener('click', () => startSession(p, startBtn));

  const items = [
    { label: 'Edit .env', action: () => openEnvEditor(p) },
    { label: hasOverrides(p) ? 'Settings •' : 'Settings', action: () => openSettings(p) },
    { label: 'Rename', action: () => openRename(p) },
    { node: renderAutostartToggle(p) },
  ];
  const actions = elem('div', 'row-buttons');
  actions.append(startBtn, renderMenu(`p:${p.key}`, `More Actions for ${p.name}`, items));

  const main = elem('div', 'row-main');
  if (showRoot) main.append(renderRootChip(p.root));
  main.append(nameWithDot(p.name, null, p), ...nameBadges(p));
  const line = elem('div', 'session-line');
  line.append(main, actions);
  const li = elem('li', 'project-row');
  li.append(line);
  return li;
}

function renderCloneRow(job) {
  const name = elem('div', 'row-name');
  name.append(elem('span', 'project-name', job.project_name));
  if (job.status === 'cloning') {
    name.append(elem('span', 'badge cloning', 'Cloning…'));
  } else {
    name.append(elem('span', 'badge failed', 'Clone Failed'));
  }
  const detail = elem('div', 'row-detail', job.status === 'failed' ? job.error : job.url);
  const li = elem('li', 'row clone-row');
  li.append(name, detail);
  return li;
}

function projectOverrides(key) {
  return state.settings[key] || {};
}

function hasOverrides(project) {
  return Boolean(state.settings[project.key]);
}

function renderPromptsOffBadge(project) {
  if (layeredSetting('skip_permissions', project.root, projectOverrides(project.key)).value !== true) return null;
  const badge = elem('span', 'badge prompts-off', 'Prompts Off');
  badge.title = 'Sessions for this project run with --dangerously-skip-permissions';
  return badge;
}

function renderConflictBadge(project) {
  if (!project.session_conflict) return null;
  const badge = elem('span', 'badge failed', 'Name Clash');
  badge.title = `Another project also maps to tmux session "${project.session_name}". Rename one of the folders.`;
  return badge;
}

function renderBootBadge(project) {
  if (!state.autostart.has(project.key)) return null;
  const badge = elem('span', 'badge boot', 'Boot');
  badge.title = 'Starts when ccfleet starts, including at boot';
  return badge;
}

function renderAutostartToggle(project) {
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = state.autostart.has(project.key);
  input.disabled = state.autostartError;
  input.addEventListener('change', () => setAutostart(project, input));

  const label = elem('label', 'autostart-toggle');
  label.title = 'Start this project\'s session whenever ccfleet starts, including at boot';
  label.append(input, document.createTextNode('Start at Boot'));
  return label;
}

function renderAutostartFailure(project) {
  const result = state.autostartResults[project.key];
  if (!result || result.status !== 'failed') return null;
  const badge = elem('span', 'badge failed', 'Autostart Failed');
  badge.title = `Gave up after ${result.attempts} attempts (${result.error_code}). See the ccfleet log.`;
  return badge;
}

function renderKeepRunningBadge(project) {
  if (projectOverrides(project.key).keep_running !== true) return null;
  const badge = elem('span', 'badge boot', 'Auto-Restart');
  badge.title = 'ccfleet restarts this session if it stops';
  return badge;
}

function renderTaskBadge(project) {
  if (!project.task_alert) return null;
  const badge = elem('span', 'badge failed', project.task_alert === 'failed' ? 'Task Failed' : 'Task Missed');
  badge.title = 'A scheduled task needs a look. See the project page.';
  return badge;
}

function nameBadges(project) {
  return [renderTaskBadge(project), renderAutostartFailure(project), renderPromptsOffBadge(project), renderBootBadge(project), renderKeepRunningBadge(project), renderConflictBadge(project)].filter(Boolean);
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
    showToast(enabled ? `${project.name} Will Start at Boot` : `${project.name} Will Not Start at Boot`);
  } catch (err) {
    input.checked = !enabled;
    showToast(err.message, 'error');
  } finally {
    input.disabled = state.autostartError;
  }
}

async function startSession(project, btn) {
  btn.disabled = true;
  btn.textContent = 'Starting…';
  try {
    await api('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ project_name: project.name, root: project.root }),
    });
    showToast(`Started ${project.name}`);
    await refresh();
  } catch (err) {
    showToast(err.message, 'error');
    btn.disabled = false;
    btn.textContent = 'Start Session';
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
      showToast(`Killed ${session.project_name}`);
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
    showToast(`.env Saved for ${project.name}`);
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
    showToast(`Saved and Reloaded ${project.name}`);
  } catch (reloadErr) {
    showToast(`.env saved but reload failed: ${reloadErr.message}`, 'error');
  }
});

// ---- form dialogs ----

// For one-word values from the API, such as a pull request's state.
const titleWord = (word) => word.charAt(0).toUpperCase() + word.slice(1);

function setDialogError(node, message) {
  node.textContent = message || '';
  node.hidden = !message;
}

function defaultLabel(setting, format) {
  return `Default (${format(setting.value)}, From ${setting.from})`;
}

const effortText = (v) => titleWord(v || '');
const promptsText = (v) => (v ? 'Off' : 'On');

// ---- per-project settings ----

let settingsProject = null;

function openSettings(project) {
  settingsProject = project;
  const overrides = projectOverrides(project.key);
  const inherited = (field) => layeredSetting(field, project.root);
  el.settingsTitle.textContent = projectTitle(project, 'Settings');
  el.settingsModel.placeholder = `Default: ${inherited('model').value || ''} (From ${inherited('model').from})`;
  el.settingsModel.value = overrides.model || '';
  el.settingsRcName.value = overrides.remote_control_name || '';
  el.settingsKeep.checked = overrides.keep_running === true;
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
    remote_control_name: el.settingsRcName.value.trim() || null,
    keep_running: el.settingsKeep.checked ? true : null,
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
    showToast(`Settings Saved for ${project.name}`);
    return;
  }
  try {
    await api(projectUrl(project, 'sessions/reload'), { method: 'POST' });
    showToast(`Saved and Reloaded ${project.name}`);
  } catch (err) {
    showToast(`Settings saved but reload failed: ${err.message}`, 'error');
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
  el.rootTitle.textContent = `${root.display_name} / Root Settings`;
  el.rootName.value = root.display_name;
  el.rootName.placeholder = root.is_default ? 'Default' : root.key;
  el.rootKeyNote.textContent = root.is_default
    ? 'This is GIT_ROOT. Its sessions keep plain names.'
    : `Key "${root.key}" comes from .env and prefixes this root's session names.`;
  el.rootPath.textContent = root.path;
  el.rootModel.placeholder = `Default: ${state.defaults.model || ''} (From .env)`;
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
  showToast(`Root Settings Saved for ${name || builtInName}`);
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
    showToast(`Created ${name}`);
    await refresh();
  } catch (err) {
    setDialogError(el.newRepoError, err.message);
    el.newRepoCreate.disabled = false;
  }
});

el.btnCloneRepo.addEventListener('click', () => {
  el.cloneForm.reset();
  fillRootSelect(el.cloneRootField, el.cloneRoot);
  el.cloneName.placeholder = 'From the URL';
  setDialogError(el.cloneError, '');
  el.cloneStart.disabled = false;
  el.cloneDialog.showModal();
});

el.cloneUrl.addEventListener('input', () => {
  const m = el.cloneUrl.value.trim().replace(/\.git$/, '').replace(/\/+$/, '').match(/[^/:]+$/);
  el.cloneName.placeholder = m ? m[0] : 'From the URL';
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
    showToast(`Cloning ${job.project_name}…`);
    await refresh();
  } catch (err) {
    setDialogError(el.cloneError, err.message);
    el.cloneStart.disabled = false;
  }
});

// ---- project detail ----

const ACTIVITY_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'tools', label: 'Tools' },
  { key: 'agents', label: 'Agents' },
  { key: 'errors', label: 'Errors' },
];
const KIND_LABEL = { prompt: 'You', reply: 'Claude', tool: 'Tool', agent: 'Agent', error: 'Error' };
const MAX_HASH_PART = 200;

function detailHash(project) {
  return `#/p/${encodeURIComponent(project.root)}/${encodeURIComponent(project.name)}`;
}

function parseHash(hash) {
  const m = hash.match(/^#\/p\/([^/]{1,200})\/([^/]{1,200})$/);
  if (!m) return null;
  try {
    const root = decodeURIComponent(m[1]);
    const name = decodeURIComponent(m[2]);
    if (!root || !name || root.length > MAX_HASH_PART || name.length > MAX_HASH_PART) return null;
    return { root, name };
  } catch {
    return null;
  }
}

const VIEWS = { '#/lights': 'board', '#/projects': 'projects' };
const NAV = { dashboard: 'nav-dashboard', board: 'nav-lights', projects: 'nav-projects' };
let dashboard = null;

// Which page the address names; anything unknown is the dashboard.
function currentView() {
  if (state.detail) return 'detail';
  return VIEWS[window.location.hash] || 'dashboard';
}

function needsProjectData() {
  return ['projects', 'detail'].includes(currentView());
}

function route() {
  const target = parseHash(window.location.hash);
  const same = target && state.detail && state.detail.root === target.root && state.detail.name === target.name;
  if (!same) {
    state.detail = target ? { ...target, data: null, error: null, filter: 'all', expanded: new Set(), loading: false, previewOpen: true } : null;
  }
  const view = currentView();
  document.body.dataset.view = view;
  dashboard.show(view === 'dashboard' || view === 'board' ? view : null);
  for (const [name, id] of Object.entries(NAV)) {
    const on = name === view || (name === 'projects' && view === 'detail');
    if (on) $(id).setAttribute('aria-current', 'page');
    else $(id).removeAttribute('aria-current');
  }
  el.listView.hidden = view !== 'projects';
  el.detailView.hidden = !target;
  if (!target) {
    document.title = 'ccfleet';
    el.detailView.replaceChildren();
    if (view === 'projects') refresh();
    return;
  }
  if (!same) {
    window.scrollTo(0, 0);
    renderDetail();
    refreshDetail();
  }
}

async function refreshDetail() {
  const d = state.detail;
  if (!d || d.loading) return;
  d.loading = true;
  try {
    const data = await api(projectUrl(d, 'detail'));
    if (state.detail !== d) return;
    d.data = data;
    d.error = null;
  } catch (err) {
    if (state.detail !== d) return;
    d.error = err.message;
  } finally {
    d.loading = false;
  }
  renderDetail();
}

function fmtTokens(n) {
  if (!Number.isFinite(n)) return '–';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

function fmtClock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return sameDay ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`;
}

function ago(iso) {
  const d = duration(iso);
  if (!d) return '';
  return d === 'Under a Minute' ? 'Just Now' : `${d} Ago`;
}

function button(label, className, onClick) {
  const b = elem('button', className, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

// Rebuilding the page every poll would drop keyboard focus; put it back on
// the control with the same key.
function focusKey(node, key) {
  node.dataset.fkey = key;
  return node;
}

function panel(title, ...children) {
  const sec = elem('section', 'detail-panel');
  const h = elem('h3', null, title);
  sec.append(h, ...children.filter(Boolean));
  return sec;
}

function renderDetail() {
  const d = state.detail;
  if (!d) return;
  const focused = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.fkey : null;

  const back = elem('a', 'back-link', '← All Projects');
  back.href = '#/projects';
  const nodes = [back];

  if (!d.data) {
    if (d.error) {
      nodes.push(elem('h2', null, d.name), elem('p', 'dialog-error', d.error));
    } else {
      nodes.push(elem('h2', null, d.name), elem('p', 'empty', 'Loading…'));
    }
    el.detailView.replaceChildren(...nodes);
    document.title = `${d.name} · ccfleet`;
    return;
  }

  const data = d.data;
  const project = data.project;
  const session = data.session ? { ...data.session, project_name: project.name, root: project.root, key: project.key } : null;
  const status = session ? sessionStatus(session) : null;
  document.title = `${status === 'needs' ? '● ' : ''}${project.name} · ccfleet`;

  nodes.push(renderDetailHead(project, session, status, data));
  if (d.error) nodes.push(elem('p', 'dialog-error', `Could not refresh: ${d.error}`));
  if (status === 'needs') {
    const banner = elem('p', 'needs-banner');
    banner.setAttribute('role', 'status');
    banner.append(elem('span', 'dot needs'), elem('strong', null, 'Waiting on you. '),
      document.createTextNode(session.activity.detail || 'Claude is asking a question in the session.'));
    nodes.push(banner);
  }
  nodes.push(renderTiles(data));

  const grid = elem('div', 'detail-grid');
  const left = elem('div', 'detail-col');
  const right = elem('div', 'detail-col');
  left.append(...[renderPreview(data, d), renderActivity(data, d), renderAgents(data, d)].filter(Boolean));
  right.append(...[renderPullRequests(data), renderTasks(data), renderSchedules(data), renderFiles(data), renderConversations(data)].filter(Boolean));
  grid.append(left, right);
  nodes.push(grid);

  el.detailView.replaceChildren(...nodes);
  if (focused) {
    const again = el.detailView.querySelector(`[data-fkey="${CSS.escape(focused)}"]`);
    if (again) again.focus();
  }
}

function renderDetailHead(project, session, status, data) {
  const head = elem('div', 'detail-head');
  const titleRow = elem('div', 'detail-title');
  if (isMultiRoot()) titleRow.append(renderRootChip(project.root));
  const h2 = elem('h2');
  h2.append(nameWithDot(project.name, status));
  titleRow.append(h2);
  if (status) titleRow.append(elem('span', `status-badge ${status}`, STATUS_LABEL[status]));
  else titleRow.append(elem('span', 'status-badge', 'No Session'));
  titleRow.append(...nameBadges(project));
  const wd = data.watchdog;
  if (wd && wd.status === 'restarting') titleRow.append(elem('span', 'status-badge needs', 'Restarting'));
  if (wd && wd.status === 'failed') {
    const b = elem('span', 'badge failed', 'Auto-Restart Gave Up');
    b.title = 'The session stopped several times in a few minutes. Start it to try again.';
    titleRow.append(b);
  }

  const conv = data.conversation;
  const info = elem('div', 'detail-info');
  if (conv && conv.title) info.append(elem('p', 'detail-subtitle', conv.title));
  const meta = [];
  if (session) meta.push(sessionMeta(session, status));
  const model = (conv && conv.model) || data.settings.model;
  if (model) meta.push(model);
  if (data.settings.effort) meta.push(`Effort ${titleWord(data.settings.effort)}`);
  if (conv && conv.permission_mode) meta.push(conv.permission_mode === 'bypassPermissions' ? 'Prompts Off' : conv.permission_mode);
  if (data.files && data.files.branch) meta.push(data.files.branch);
  if (session) meta.push(`Session Up ${duration(session.started_at) || '–'}`);
  info.append(elem('p', 'row-meta', meta.filter(Boolean).join(' · ')));
  const actions = elem('div', 'detail-actions');
  if (session) {
    actions.append(focusKey(button('Open', 'primary', () => {
      const u = state.config.remote_control_url;
      if (/^https?:\/\//i.test(u)) window.open(u, '_blank', 'noopener');
    }), 'open'));
    if (state.config.ttyd_url) actions.append(focusKey(button('Attach Terminal', null, openTerminal), 'attach'));
  } else {
    const start = button('Start Session', 'primary', () => startSession(project, start));
    start.disabled = project.session_conflict;
    actions.append(focusKey(start, 'start'));
  }
  actions.append(
    focusKey(button(hasOverrides(project) ? 'Settings •' : 'Settings', null, () => openSettings(project)), 'settings'),
    focusKey(button('Edit .env', null, () => openEnvEditor(project)), 'env'),
    focusKey(button('Rename', null, () => openRename(project)), 'rename'),
  );
  if (session) actions.append(focusKey(button('Kill Session', 'danger', () => killSession(session)), 'kill'));

  head.append(titleRow, info, actions);
  return head;
}

function tile(label, value, sub, level) {
  const t = elem('div', `tile${level ? ` ${level}` : ''}`);
  t.append(elem('div', 'tile-label', label), elem('div', 'tile-value', value));
  if (sub) t.append(elem('div', 'tile-sub', sub));
  return t;
}

function renderTiles(data) {
  const tiles = elem('div', 'tiles');
  const u = data.usage;
  if (u) {
    const input = u.input_tokens + u.cache_read_tokens + u.cache_creation_tokens;
    const sub = `${fmtTokens(u.output_tokens)} Out · ${fmtTokens(u.cache_read_tokens)} From Cache${u.partial ? ' · Recent Part Only' : ''}`;
    tiles.append(tile('Tokens This Conversation', `${fmtTokens(input)} In`, sub));
  } else {
    tiles.append(tile('Tokens This Conversation', '–', 'No Conversation Yet'));
  }
  const plan = data.session && data.session.activity && data.session.activity.plan;
  if (plan) {
    const parts = [];
    if (plan.five_hour_pct !== null) parts.push(`5h ${plan.five_hour_pct}%`);
    if (plan.seven_day_pct !== null) parts.push(`7d ${plan.seven_day_pct}%`);
    const worst = Math.max(plan.five_hour_pct || 0, plan.seven_day_pct || 0);
    tiles.append(tile('Plan Usage', parts.join(' · '), 'From Claude\'s Status Line, Account-Wide', statLevel(worst)));
  }
  const proc = data.resources.process;
  tiles.append(proc
    ? tile('CPU', `${proc.cpu_pct}%`, `${proc.processes} ${proc.processes === 1 ? 'Process' : 'Processes'} in the Session`)
    : tile('CPU', '–', data.session ? 'Unavailable' : 'No Session'));
  tiles.append(proc ? tile('Memory', fmtBytes(proc.rss_bytes), 'Resident, Whole Session') : tile('Memory', '–', data.session ? 'Unavailable' : 'No Session'));
  const disk = data.resources.disk;
  let diskSub = 'Measuring…';
  if (disk.measured_at) diskSub = `Measured ${ago(disk.measured_at)}`;
  else if (!disk.measuring) diskSub = 'Unavailable';
  tiles.append(tile('Disk', disk.bytes !== null ? fmtBytes(disk.bytes) : '–', diskSub));
  return tiles;
}

function activityMatches(e, filter) {
  if (filter === 'tools') return e.kind === 'tool';
  if (filter === 'agents') return e.kind === 'agent' || e.who !== 'main';
  if (filter === 'errors') return e.kind === 'error';
  return true;
}

function renderActivity(data, d) {
  const pills = elem('div', 'pill-group');
  pills.setAttribute('role', 'group');
  pills.setAttribute('aria-label', 'Filter Activity');
  for (const f of ACTIVITY_FILTERS) {
    const b = button(f.label, null, () => { d.filter = f.key; renderDetail(); });
    b.setAttribute('aria-pressed', String(d.filter === f.key));
    if (f.key !== 'all') b.append(elem('span', 'count', String(data.timeline.filter((e) => activityMatches(e, f.key)).length)));
    pills.append(focusKey(b, `filter:${f.key}`));
  }
  const events = data.timeline.filter((e) => activityMatches(e, d.filter));
  const list = elem('ol', 'timeline');
  for (const e of events) {
    const li = elem('li', `event ${e.kind}`);
    const time = elem('time', 'event-time', fmtClock(e.at));
    time.dateTime = e.at;
    const who = e.who !== 'main' ? elem('span', 'event-who', e.who) : null;
    li.append(time, elem('span', `kind-badge ${e.kind}`, KIND_LABEL[e.kind] || e.kind));
    if (who) li.append(who);
    li.append(elem('span', 'event-text', e.text));
    list.append(li);
  }
  const empty = events.length ? null : elem('p', 'empty', data.conversation ? 'Nothing here yet.' : 'No conversation in this project yet.');
  const sec = panel('Activity', pills, events.length ? list : null, empty);
  sec.classList.add('activity-panel');
  return sec;
}

function renderAgents(data, d) {
  if (!data.agents.length) return panel('Agents', elem('p', 'empty', 'No subagents in this conversation.'));
  const list = elem('ul', 'agent-list');
  for (const a of data.agents) {
    const open = d.expanded.has(a.id);
    const li = elem('li', `agent ${a.status}`);
    const toggle = button('', 'agent-toggle', () => {
      if (open) d.expanded.delete(a.id);
      else d.expanded.add(a.id);
      renderDetail();
    });
    toggle.setAttribute('aria-expanded', String(open));
    const top = elem('span', 'agent-top');
    top.append(elem('span', 'chevron'), elem('strong', null, a.name));
    if (a.type && a.type !== a.name) top.append(elem('span', 'row-meta', a.type));
    top.append(elem('span', `status-badge ${a.status === 'running' ? 'working' : ''}`, titleWord(a.status)));
    toggle.append(top);
    if (a.description) toggle.append(elem('span', 'agent-desc', a.description));
    const stats = [`${a.tool_calls} Tool Calls`, `${fmtTokens(a.tokens.input)} In / ${fmtTokens(a.tokens.output)} Out`];
    if (a.errors) stats.push(`${a.errors} ${a.errors === 1 ? 'Error' : 'Errors'}`);
    if (a.last_at) stats.push(ago(a.last_at));
    toggle.append(elem('span', 'row-meta', stats.join(' · ')));
    li.append(focusKey(toggle, `agent:${a.id}`));
    if (open) {
      const steps = elem('ol', 'timeline steps');
      for (const s of a.steps) {
        const step = elem('li', `event ${s.kind}`);
        const time = elem('time', 'event-time', fmtClock(s.at));
        time.dateTime = s.at || '';
        step.append(time, elem('span', `kind-badge ${s.kind}`, KIND_LABEL[s.kind] || s.kind), elem('span', 'event-text', s.text));
        steps.append(step);
      }
      li.append(a.steps.length ? steps : elem('p', 'empty', 'No tool calls yet.'));
    }
    list.append(li);
  }
  return panel(`Agents (${data.agents.length})`, list);
}

function renderFiles(data) {
  const f = data.files;
  if (!f) return panel('Files Changed', elem('p', 'empty', 'Git status unavailable.'));
  if (!f.total) return panel('Files Changed', elem('p', 'empty', `Working tree clean${f.branch ? ` on ${f.branch}` : ''}.`));
  const list = elem('ul', 'file-list');
  for (const file of f.files) {
    const li = elem('li', 'file-row');
    const code = elem('span', 'file-status', file.status);
    code.title = file.status === '??' ? 'Untracked' : `git status ${file.status}`;
    li.append(code, elem('span', 'file-path', file.path));
    if (file.added !== null || file.removed !== null) {
      const n = elem('span', 'file-stat');
      n.append(elem('span', 'added', `+${file.added ?? 0}`), elem('span', 'removed', `−${file.removed ?? 0}`));
      li.append(n);
    }
    list.append(li);
  }
  const more = f.total > f.files.length ? elem('p', 'empty', `And ${f.total - f.files.length} More`) : null;
  return panel(`Files Changed (${f.total})`, list, more);
}

function renderConversations(data) {
  if (!data.conversations.length) return panel('Conversations', elem('p', 'empty', 'None yet. Starting a session begins one.'));
  const list = elem('ul', 'conv-list');
  for (const c of data.conversations) {
    const li = elem('li', `conv-row${c.current ? ' current' : ''}`);
    li.append(elem('span', 'conv-title', c.title || 'Untitled Conversation'));
    const meta = [ago(c.last_at), fmtBytes(c.size_bytes)];
    li.append(elem('span', 'row-meta', meta.filter(Boolean).join(' · ')));
    if (c.current) li.append(elem('span', 'badge boot', 'Resumes With --continue'));
    list.append(li);
  }
  return panel('Conversations', list);
}


// ---- scheduled tasks ----

const TASK_STATUS = {
  failed: ['Failed', 'failed'],
  missed: ['Missed', 'failed'],
  review: ['Needs Review', 'needs'],
  running: ['Running', 'working'],
  ok: ['OK', ''],
  waiting: ['Has Not Run Yet', ''],
  paused: ['Paused', ''],
};
const TASK_FILE_ERRORS = {
  TASK_FILE_INVALID: 'Not in the Expected Format',
  TASK_FILE_TOO_LARGE: 'Too Large',
  TASK_FILE_UNREADABLE: 'Cannot Be Read',
  TASK_ID_MISMATCH: 'Its ID Does Not Match the File Name',
  TASK_LIMIT_REACHED: 'Over the Limit of 100 Tasks; Later Files Are Left Out Too',
};

function runLength(run) {
  const seconds = Math.round((Date.parse(run.finished_at) - Date.parse(run.started_at)) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  return m < 60 ? `${m}m ${seconds % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

// Everything here was written by the task, so it is only ever set as text.
function renderTaskRow(t, extra) {
  const li = elem('li', `schedule-row${t.enabled ? '' : ' paused'}`);
  const top = elem('div', 'schedule-top');
  const [label, kind] = TASK_STATUS[t.status];
  top.append(elem('strong', null, t.name), elem('span', `status-badge ${kind}`, label));
  li.append(top);
  if (extra) li.append(elem('p', 'row-meta', extra));
  if (t.description) li.append(elem('p', 'schedule-prompt', t.description));
  const when = elem('p', 'row-meta');
  if (t.cron) {
    when.append(elem('code', null, t.cron));
    if (t.next_run_at) when.append(document.createTextNode(` · Next ${fmtClock(t.next_run_at)}`));
  } else {
    when.textContent = 'Runs on Demand';
  }
  li.append(when);
  const run = t.last_run;
  if (run) {
    const time = run.finished_at ? `Last Run ${fmtClock(run.started_at)}, Took ${runLength(run)}` : `Started ${fmtClock(run.started_at)}`;
    // When a run was missed, the badge no longer says how the last one went.
    const result = t.status === 'missed' && run.result ? ` (${TASK_STATUS[run.result][0]})` : '';
    li.append(elem('p', 'row-meta', [`${time}${result}`, run.summary].filter(Boolean).join(': ')));
  }
  return li;
}

function renderTasks(data) {
  if (!data.tasks.length) return null;
  const list = elem('ul', 'schedule-list');
  list.append(...data.tasks.map((t) => renderTaskRow(t)));
  return panel(`Scheduled Tasks (${data.tasks.length})`, list);
}

// Tasks no project page can show, and task files ccfleet could not use.
function renderLooseTasks() {
  const loose = state.tasks.filter((t) => !t.project_found);
  el.tasksSection.hidden = !loose.length && !state.invalidTasks.length;
  const nodes = [];
  const group = (title, note, rows) => {
    const list = elem('ul', 'schedule-list');
    list.append(...rows);
    const box = elem('div', 'card');
    box.append(elem('p', 'row-meta', note), list);
    nodes.push(elem('h2', null, title), box);
  };
  if (loose.length) {
    group('Tasks Without a Project', 'These scheduled tasks report under a project ccfleet cannot find. It may have been renamed or deleted.',
      loose.map((t) => renderTaskRow(t, `Reports as ${t.project}`)));
  }
  if (state.invalidTasks.length) {
    group('Task Files With Problems', 'ccfleet could not use these files, so their tasks are not shown.', state.invalidTasks.map((f) => {
      const li = elem('li', 'schedule-row');
      const top = elem('div', 'schedule-top');
      top.append(elem('code', null, f.file), elem('span', 'row-meta danger-text', TASK_FILE_ERRORS[f.error_code] || f.error_code));
      li.append(top);
      return li;
    }));
  }
  el.tasksSection.replaceChildren(...nodes);
}

// ---- scheduled prompts ----

const RUN_LABEL = {
  sent: 'Sent',
  skipped_busy: 'Skipped: Session Busy',
  queued: 'Waiting for the Session to Be Free',
  skipped_no_session: 'Skipped: No Session',
  skipped_not_ready: 'Skipped: Claude Not Ready',
  failed: 'Failed',
};

function scheduleUrl(project, suffix = '') {
  return `/api/projects/${encodeURIComponent(project.name)}/schedules${suffix}?root=${encodeURIComponent(project.root)}`;
}


function renderPreview(data, d) {
  if (!data.terminal_preview) return null;
  const details = elem('details', 'detail-panel preview-panel');
  details.open = d.previewOpen;
  const summary = elem('summary', null, 'Terminal');
  summary.dataset.fkey = 'preview';
  details.append(summary);
  details.addEventListener('toggle', () => { d.previewOpen = details.open; });
  const pre = elem('pre', 'terminal', data.terminal_preview.join('\n') || ' ');
  pre.setAttribute('aria-label', 'Last lines of the session\'s terminal');
  pre.tabIndex = 0;
  details.append(pre);
  return details;
}

const PR_STATE_CLASS = { open: 'working', draft: '', merged: 'merged', closed: '' };

function renderPullRequests(data) {
  const prs = data.pull_requests || [];
  if (!prs.length) return null;
  const list = elem('ul', 'pr-list');
  for (const pr of prs) {
    const li = elem('li', 'pr-row');
    const top = elem('div', 'pr-top');
    const a = elem('a', null, `#${pr.number ?? '?'}`);
    if (/^https:\/\//i.test(pr.url)) {
      a.href = pr.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
    }
    top.append(a);
    const st = pr.status;
    if (st) {
      top.append(elem('span', `status-badge ${PR_STATE_CLASS[st.state] || ''}`, titleWord(st.state)));
      const c = st.checks;
      const parts = [];
      if (c.failed) parts.push(`${c.failed} Failing`);
      if (c.pending) parts.push(`${c.pending} Running`);
      if (c.passed) parts.push(`${c.passed} Passed`);
      top.append(elem('span', `row-meta${c.failed ? ' danger-text' : ''}`, parts.length ? `Checks: ${parts.join(', ')}` : 'No Checks'));
      li.append(top);
      if (st.title) li.append(elem('p', 'pr-title', st.title));
    } else {
      let note = 'Checking…';
      if (pr.error === 'GH_MISSING') note = 'Install and log in to the GitHub CLI (gh) on the ccfleet host to see status';
      else if (pr.error === 'GH_FAILED') note = 'Status Unavailable (gh Failed)';
      else if (pr.error === 'NOT_GITHUB') note = '';
      if (note) top.append(elem('span', 'row-meta', note));
      li.append(top);
    }
    list.append(li);
  }
  return panel('Pull Requests', list);
}

function renderSchedules(data) {
  const project = data.project;
  const add = focusKey(button('Add', 'small', () => openScheduleDialog(project, null)), 'schedule:add');
  const head = elem('div', 'panel-head');
  head.append(elem('h3', null, `Scheduled Prompts${data.schedules.length ? ` (${data.schedules.length})` : ''}`), add);
  const sec = elem('section', 'detail-panel');
  sec.append(head);
  if (!data.schedules.length) {
    sec.append(elem('p', 'empty', 'None. Add one to send a prompt on a schedule.'));
    return sec;
  }
  const list = elem('ul', 'schedule-list');
  for (const s of data.schedules) {
    const li = elem('li', `schedule-row${s.enabled ? '' : ' paused'}`);
    const top = elem('div', 'schedule-top');
    top.append(elem('code', null, s.cron));
    top.append(elem('span', 'row-meta', s.enabled ? `Next ${fmtClock(s.next_run_at)}` : 'Paused'));
    if (s.start_if_stopped) top.append(elem('span', 'badge boot', 'Starts Session'));
    if (s.wait_minutes) top.append(elem('span', 'badge', `Waits ${s.wait_minutes} Min`));
    li.append(top, elem('p', 'schedule-prompt', s.prompt));
    if (s.last_run) {
      const failed = s.last_run.result === 'failed';
      const text = `Last Run ${fmtClock(s.last_run.at)}: ${RUN_LABEL[s.last_run.result] || s.last_run.result}${s.last_run.error_code ? ` (${s.last_run.error_code})` : ''}`;
      li.append(elem('p', `row-meta${failed ? ' danger-text' : ''}`, text));
    }
    const actions = elem('div', 'schedule-actions');
    actions.append(
      focusKey(button('Run Now', 'small', (e) => runSchedule(project, s, e.currentTarget)), `schedule:run:${s.id}`),
      focusKey(button('Edit', 'small', () => openScheduleDialog(project, s)), `schedule:edit:${s.id}`),
      focusKey(button(s.enabled ? 'Pause' : 'Resume', 'small', () => saveSchedulePatch(project, s, { enabled: !s.enabled })), `schedule:toggle:${s.id}`),
      focusKey(button('Delete', 'small danger-outline', () => deleteSchedule(project, s)), `schedule:delete:${s.id}`),
    );
    li.append(actions);
    list.append(li);
  }
  sec.append(list);
  return sec;
}

let scheduleTarget = null;

function openScheduleDialog(project, s) {
  scheduleTarget = { project, id: s ? s.id : null };
  el.scheduleTitle.textContent = projectTitle(project, s ? 'Edit Scheduled Prompt' : 'New Scheduled Prompt');
  el.scheduleCron.value = s ? s.cron : '';
  el.schedulePrompt.value = s ? s.prompt : '';
  el.scheduleStart.checked = s ? s.start_if_stopped : false;
  el.scheduleEnabled.checked = s ? s.enabled : true;
  el.scheduleWait.value = String(s ? s.wait_minutes || 0 : 0);
  setDialogError(el.scheduleError, '');
  el.scheduleSave.disabled = false;
  el.scheduleDialog.showModal();
}

el.scheduleCancel.addEventListener('click', () => el.scheduleDialog.close());

el.scheduleForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!scheduleTarget || !el.scheduleForm.reportValidity()) return;
  const body = {
    cron: el.scheduleCron.value.trim(),
    prompt: el.schedulePrompt.value,
    start_if_stopped: el.scheduleStart.checked,
    enabled: el.scheduleEnabled.checked,
    wait_minutes: Number(el.scheduleWait.value) || 0,
  };
  const { project, id } = scheduleTarget;
  el.scheduleSave.disabled = true;
  try {
    await api(scheduleUrl(project, id ? `/${encodeURIComponent(id)}` : ''), { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) });
    el.scheduleDialog.close();
    showToast(id ? 'Scheduled Prompt Saved' : 'Scheduled Prompt Added');
    await refreshDetail();
  } catch (err) {
    setDialogError(el.scheduleError, err.message);
    el.scheduleSave.disabled = false;
  }
});

async function saveSchedulePatch(project, s, patch) {
  try {
    await api(scheduleUrl(project, `/${encodeURIComponent(s.id)}`), { method: 'PUT', body: JSON.stringify(patch) });
    await refreshDetail();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function runSchedule(project, s, btn) {
  btn.disabled = true;
  btn.textContent = 'Running…';
  try {
    const r = await api(scheduleUrl(project, `/${encodeURIComponent(s.id)}/run`), { method: 'POST', body: '{}' });
    showToast(`Run: ${RUN_LABEL[r.result] || r.result}`, r.result === 'failed' ? 'error' : undefined);
  } catch (err) {
    showToast(err.message, 'error');
  }
  await refreshDetail();
}

function deleteSchedule(project, s) {
  el.confirmText.textContent = `Delete the scheduled prompt "${s.cron}"?`;
  el.confirmOk.textContent = 'Delete';
  el.confirm.showModal();
  el.confirm.addEventListener('close', async function handler() {
    el.confirm.removeEventListener('close', handler);
    if (el.confirm.returnValue !== 'confirm') return;
    try {
      await api(scheduleUrl(project, `/${encodeURIComponent(s.id)}`), { method: 'DELETE' });
      showToast('Scheduled Prompt Deleted');
      await refreshDetail();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}


// ---- rename ----

let renameProjectTarget = null;
let renameStopsSession = false;

function openRename(project) {
  renameProjectTarget = project;
  el.renameTitle.textContent = projectTitle(project, 'Rename');
  el.renameName.value = project.name;
  el.renameClaude.checked = true;
  renameStopsSession = state.sessions.some((s) => s.key === project.key);
  el.renameSession.hidden = !renameStopsSession;
  el.renameTasks.hidden = !state.tasks.some((t) => t.project === project.key);
  setDialogError(el.renameError, '');
  el.renameSave.disabled = false;
  el.renameDialog.showModal();
  el.renameName.select();
}

el.renameCancel.addEventListener('click', () => el.renameDialog.close());

el.renameForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const project = renameProjectTarget;
  if (!project || !el.renameForm.reportValidity()) return;
  const newName = el.renameName.value.trim();
  el.renameSave.disabled = true;
  try {
    const r = await api(projectUrl(project, 'rename'), {
      method: 'POST',
      body: JSON.stringify({ new_name: newName, update_claude_name: el.renameClaude.checked, stop_session: renameStopsSession }),
    });
    el.renameDialog.close();
    const notes = [];
    if (!r.ccfleet_state_moved) notes.push('Some ccfleet settings did not move; check the log.');
    if (r.session_stopped && !r.session_restarted) notes.push('The session did not start again; start it by hand.');
    showToast([`Renamed to ${r.project_name}.`, ...notes].join(' '), notes.length ? 'error' : undefined);
    if (state.detail && state.detail.name === project.name && state.detail.root === project.root) {
      window.location.hash = detailHash({ name: r.project_name, root: r.root });
    }
    await refresh();
  } catch (err) {
    setDialogError(el.renameError, err.message);
    el.renameSave.disabled = false;
  }
});

// ---- system ----

el.refresh.addEventListener('click', async () => {
  if (!needsProjectData()) {
    await Promise.all([dashboard.refresh(), refreshResources()]);
    return;
  }
  await refreshRoots();
  await refresh();
});

el.btnReload.addEventListener('click', () =>
  systemAction('/api/system/reload', el.btnReload, 'Config Reloaded', {
    after: async () => { await loadConfig(); await refreshRoots(); await refresh(); },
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
  systemAction('/api/system/ttyd/restart', el.btnRestartTtyd, 'ttyd Restarting'),
);

el.projectSearch.addEventListener('input', () => {
  state.query = el.projectSearch.value.slice(0, 100);
  renderStart();
});

(async function init() {
  state.rootFilter = loadRootFilter();
  state.collapsed = loadCollapsed();
  if (state.rootFilter !== 'all') state.openRoot = state.rootFilter;
  await Promise.all([loadConfig(), refreshRoots()]);
  dashboard = window.ccfleetDashboard({ api, button, detailHash, duration, elem, fmtBytes, fmtClock, fmtTokens, openClaude });
  window.addEventListener('hashchange', route);
  route();
  await Promise.all([refresh(), refreshResources()]);
  // A hidden tab has nobody to show changes to. The dashboard and the light
  // board refresh themselves, so only the header needs a poll there.
  const poll = () => {
    if (document.hidden) return;
    if (needsProjectData()) refresh();
    else refreshResources();
  };
  setInterval(poll, POLL_MS);
  document.addEventListener('visibilitychange', poll);
})();
