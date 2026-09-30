'use strict';

const POLL_MS = 5000;

const state = {
  config: { remote_control_url: '', ttyd_url: '' },
  projects: [],
  sessions: [],
  autostart: new Set(),
  autostartResults: {},
  autostartError: false,
  settings: { defaults: {}, projects: {} },
  clones: [],
};

// Last status this browser saw per clone, so a toast fires once per change
// and not for clones that finished before the page loaded.
const cloneSeen = new Map();

const el = {
  active: document.getElementById('active-sessions'),
  activeEmpty: document.getElementById('active-empty'),
  available: document.getElementById('available-projects'),
  availableEmpty: document.getElementById('available-empty'),
  refresh: document.getElementById('refresh'),
  toast: document.getElementById('toast'),
  confirm: document.getElementById('confirm-dialog'),
  confirmText: document.getElementById('confirm-text'),
  confirmOk: document.getElementById('confirm-ok'),
  lastRefreshed: document.getElementById('last-refreshed'),
  btnReload: document.getElementById('btn-reload'),
  btnRestartCcfleet: document.getElementById('btn-restart-ccfleet'),
  btnRestartTtyd: document.getElementById('btn-restart-ttyd'),
  ttydRow: document.getElementById('ttyd-row'),
  envDialog: document.getElementById('env-dialog'),
  envDialogTitle: document.getElementById('env-dialog-title'),
  envContent: document.getElementById('env-content'),
  envSave: document.getElementById('env-save'),
  envReload: document.getElementById('env-reload'),
  envCancel: document.getElementById('env-cancel'),
  statCpu: document.getElementById('stat-cpu'),
  statMem: document.getElementById('stat-mem'),
  statDisk: document.getElementById('stat-disk'),
  settingsDialog: document.getElementById('settings-dialog'),
  settingsForm: document.getElementById('settings-form'),
  settingsTitle: document.getElementById('settings-dialog-title'),
  settingsModel: document.getElementById('settings-model'),
  settingsEffort: document.getElementById('settings-effort'),
  settingsEffortDefault: document.getElementById('settings-effort-default'),
  settingsSkip: document.getElementById('settings-skip'),
  settingsSkipDefault: document.getElementById('settings-skip-default'),
  settingsSkipWarning: document.getElementById('settings-skip-warning'),
  settingsError: document.getElementById('settings-error'),
  settingsSave: document.getElementById('settings-save'),
  settingsReload: document.getElementById('settings-reload'),
  settingsCancel: document.getElementById('settings-cancel'),
  btnNewRepo: document.getElementById('btn-new-repo'),
  newRepoDialog: document.getElementById('new-repo-dialog'),
  newRepoForm: document.getElementById('new-repo-form'),
  newRepoName: document.getElementById('new-repo-name'),
  newRepoError: document.getElementById('new-repo-error'),
  newRepoCreate: document.getElementById('new-repo-create'),
  newRepoCancel: document.getElementById('new-repo-cancel'),
  btnCloneRepo: document.getElementById('btn-clone-repo'),
  cloneDialog: document.getElementById('clone-dialog'),
  cloneForm: document.getElementById('clone-form'),
  cloneUrl: document.getElementById('clone-url'),
  cloneName: document.getElementById('clone-name'),
  cloneError: document.getElementById('clone-error'),
  cloneStart: document.getElementById('clone-start'),
  cloneCancel: document.getElementById('clone-cancel'),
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
    state.settings = await api('/api/settings');
  } catch (err) {
    showToast(`settings: ${err.message}`, 'error');
  }
}

async function refreshClones() {
  try {
    state.clones = (await api('/api/clones')).clones || [];
  } catch {
    return;
  }
  for (const c of state.clones) {
    const prev = cloneSeen.get(c.project_name);
    if (prev === 'cloning' && c.status === 'done') showToast(`cloned ${c.project_name}`);
    if (prev === 'cloning' && c.status === 'failed') showToast(`clone of ${c.project_name} failed: ${c.error}`, 'error');
    cloneSeen.set(c.project_name, c.status);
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
    state.sessions = sessions.sessions || [];
    render();
    el.lastRefreshed.textContent = `last refreshed ${new Date().toLocaleTimeString()}`;
  } catch (err) {
    showToast(err.message, 'error');
  }
  refreshResources();
}

function render() {
  const activeNames = new Set(state.sessions.map((s) => s.session_name));

  el.active.replaceChildren();
  if (state.sessions.length === 0) {
    el.activeEmpty.hidden = false;
  } else {
    el.activeEmpty.hidden = true;
    for (const s of state.sessions) {
      el.active.appendChild(renderSessionCard(s));
    }
  }

  const available = state.projects.filter((p) => !activeNames.has(p.session_name));
  const cloneRows = state.clones.filter((c) => c.status !== 'done');
  el.available.replaceChildren(...cloneRows.map(renderCloneRow));
  if (available.length === 0 && cloneRows.length === 0) {
    el.availableEmpty.textContent = state.projects.length > 0
      ? 'All projects have active sessions.'
      : 'No projects found in GIT_ROOT.';
    el.availableEmpty.hidden = false;
  } else {
    el.availableEmpty.hidden = true;
    for (const p of available) {
      el.available.appendChild(renderProjectRow(p));
    }
  }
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

function effectiveSettings(projectName) {
  const overrides = state.settings.projects[projectName] || {};
  return { ...state.settings.defaults, ...overrides };
}

function renderPromptsOffBadge(projectName) {
  if (effectiveSettings(projectName).skip_permissions !== true) return null;
  const badge = elem('span', 'badge prompts-off', 'prompts off');
  badge.title = 'Sessions for this project run with --dangerously-skip-permissions';
  return badge;
}

function renderSettingsButton(projectName) {
  const hasOverrides = Boolean(state.settings.projects[projectName]);
  const btn = elem('button', hasOverrides ? 'has-overrides' : null, hasOverrides ? 'Settings •' : 'Settings');
  btn.type = 'button';
  btn.setAttribute('aria-label', hasOverrides ? `Settings for ${projectName} (customized)` : `Settings for ${projectName}`);
  btn.addEventListener('click', () => openSettings(projectName));
  return btn;
}

function renderAutostartToggle(projectName) {
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = state.autostart.has(projectName);
  input.disabled = state.autostartError;
  input.addEventListener('change', () => setAutostart(projectName, input));

  const label = elem('label', 'autostart-toggle');
  label.title = 'Start this project\'s session whenever ccfleet starts, including at boot';
  label.append(input, document.createTextNode('Start at boot'));
  return label;
}

function renderAutostartFailure(projectName) {
  const result = state.autostartResults[projectName];
  if (!result || result.status !== 'failed') return null;
  const badge = elem('span', 'badge failed', 'autostart failed');
  badge.title = `Gave up after ${result.attempts} attempts (${result.error_code}). See the ccfleet log.`;
  return badge;
}

async function setAutostart(projectName, input) {
  const enabled = input.checked;
  input.disabled = true;
  try {
    const data = await api(`/api/projects/${encodeURIComponent(projectName)}/autostart`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    });
    state.autostart = new Set(data.projects);
    showToast(enabled ? `${projectName} will start at boot` : `${projectName} will not start at boot`);
  } catch (err) {
    input.checked = !enabled;
    showToast(err.message, 'error');
  } finally {
    input.disabled = state.autostartError;
  }
}

function renderSessionCard(s) {
  const header = elem('div', 'card-header');
  const badges = [renderAutostartFailure(s.project_name), renderPromptsOffBadge(s.project_name)].filter(Boolean);
  header.append(
    elem('span', 'project-name', s.project_name),
    ...badges,
    elem('span', `badge ${s.status}`, s.status),
  );

  const meta = elem(
    'div',
    'card-meta',
    `started ${timeSince(s.started_at)} · ${s.current_command || 'unknown'}`,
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
  envBtn.addEventListener('click', () => openEnvEditor(s.project_name));

  const killBtn = elem('button', 'danger', 'Kill');
  killBtn.addEventListener('click', () => killSession(s));

  const actions = elem('div', 'card-actions');
  actions.append(openBtn, attachBtn, envBtn, renderSettingsButton(s.project_name), killBtn, renderAutostartToggle(s.project_name));

  const card = elem('div', 'card');
  card.append(header, meta, actions);
  return card;
}

function renderProjectRow(p) {
  const envBtn = elem('button', null, '.env');
  envBtn.addEventListener('click', () => openEnvEditor(p.name));

  const startBtn = elem('button', 'primary', 'Start session');
  startBtn.addEventListener('click', () => startSession(p, startBtn));

  const actions = elem('div', 'row-actions');
  actions.append(renderAutostartToggle(p.name), envBtn, renderSettingsButton(p.name), startBtn);

  const name = elem('div', 'row-name');
  const badges = [renderAutostartFailure(p.name), renderPromptsOffBadge(p.name)].filter(Boolean);
  name.append(elem('span', 'project-name', p.name), ...badges);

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
      body: JSON.stringify({ project_name: project.name }),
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

let envEditorProject = null;

async function openEnvEditor(projectName) {
  envEditorProject = projectName;
  el.envDialogTitle.textContent = `${projectName} / .env`;
  el.envContent.value = '';
  el.envContent.disabled = true;
  el.envSave.disabled = true;
  el.envReload.disabled = true;
  el.envReload.hidden = !state.sessions.some((s) => s.project_name === projectName);
  el.envDialog.showModal();
  try {
    const data = await api(`/api/projects/${encodeURIComponent(projectName)}/env`);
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
  if (!envEditorProject) return;
  el.envSave.disabled = true;
  el.envReload.disabled = true;
  try {
    await api(`/api/projects/${encodeURIComponent(envEditorProject)}/env`, {
      method: 'PUT',
      body: JSON.stringify({ content: el.envContent.value }),
    });
    showToast(`.env saved for ${envEditorProject}`);
    el.envDialog.close();
  } catch (err) {
    showToast(err.message, 'error');
    el.envSave.disabled = false;
    el.envReload.disabled = false;
  }
});

el.envReload.addEventListener('click', async () => {
  if (!envEditorProject) return;
  el.envSave.disabled = true;
  el.envReload.disabled = true;
  try {
    await api(`/api/projects/${encodeURIComponent(envEditorProject)}/env`, {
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
    await api(`/api/projects/${encodeURIComponent(envEditorProject)}/sessions/reload`, {
      method: 'POST',
    });
    showToast(`Saved and reloaded ${envEditorProject}`);
  } catch (reloadErr) {
    showToast(`.env saved but reload failed: ${reloadErr.message}`, 'error');
  }
});

// ---- form dialogs ----

function setDialogError(node, message) {
  node.textContent = message || '';
  node.hidden = !message;
}

// ---- per-project settings ----

let settingsProject = null;

function openSettings(projectName) {
  settingsProject = projectName;
  const { defaults } = state.settings;
  const overrides = state.settings.projects[projectName] || {};
  el.settingsTitle.textContent = `${projectName} / settings`;
  el.settingsModel.placeholder = `Default: ${defaults.model || ''}`;
  el.settingsModel.value = overrides.model || '';
  el.settingsEffortDefault.textContent = `Default (${defaults.effort || ''})`;
  el.settingsEffort.value = overrides.effort || '';
  el.settingsSkipDefault.textContent = `Default (${defaults.skip_permissions ? 'off' : 'on'})`;
  el.settingsSkip.value = overrides.skip_permissions === undefined ? '' : String(overrides.skip_permissions);
  el.settingsReload.hidden = !state.sessions.some((s) => s.project_name === projectName);
  setDialogError(el.settingsError, '');
  updateSkipWarning();
  el.settingsSave.disabled = false;
  el.settingsReload.disabled = false;
  el.settingsDialog.showModal();
}

function updateSkipWarning() {
  const value = el.settingsSkip.value;
  el.settingsSkipWarning.hidden = !(value === 'true' || (value === '' && state.settings.defaults.skip_permissions));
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
  const projectName = settingsProject;
  if (!projectName) return;
  if (!el.settingsForm.reportValidity()) return;
  el.settingsSave.disabled = true;
  el.settingsReload.disabled = true;
  try {
    const data = await api(`/api/projects/${encodeURIComponent(projectName)}/settings`, {
      method: 'PUT',
      body: JSON.stringify(settingsBody()),
    });
    if (Object.keys(data.overrides).length) state.settings.projects[projectName] = data.overrides;
    else delete state.settings.projects[projectName];
  } catch (err) {
    setDialogError(el.settingsError, err.message);
    el.settingsSave.disabled = false;
    el.settingsReload.disabled = false;
    return;
  }
  el.settingsDialog.close();
  render();
  if (!reload) {
    showToast(`settings saved for ${projectName}`);
    return;
  }
  try {
    await api(`/api/projects/${encodeURIComponent(projectName)}/sessions/reload`, { method: 'POST' });
    showToast(`saved and reloaded ${projectName}`);
  } catch (err) {
    showToast(`settings saved but reload failed: ${err.message}`, 'error');
  }
}

el.settingsSkip.addEventListener('change', updateSkipWarning);
el.settingsForm.addEventListener('submit', (e) => { e.preventDefault(); saveSettings(false); });
el.settingsReload.addEventListener('click', () => saveSettings(true));
el.settingsCancel.addEventListener('click', () => el.settingsDialog.close());
el.settingsDialog.addEventListener('close', () => { settingsProject = null; });

// ---- new repo ----

el.btnNewRepo.addEventListener('click', () => {
  el.newRepoForm.reset();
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
    await api('/api/projects', { method: 'POST', body: JSON.stringify({ name }) });
    el.newRepoDialog.close();
    showToast(`created ${name}`);
    await refresh();
  } catch (err) {
    setDialogError(el.newRepoError, err.message);
    el.newRepoCreate.disabled = false;
  }
});

// ---- clone repo ----

el.btnCloneRepo.addEventListener('click', () => {
  el.cloneForm.reset();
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
  const body = { url: el.cloneUrl.value.trim() };
  const name = el.cloneName.value.trim();
  if (name) body.name = name;
  el.cloneStart.disabled = true;
  try {
    const job = await api('/api/projects/clone', { method: 'POST', body: JSON.stringify(body) });
    cloneSeen.set(job.project_name, 'cloning');
    el.cloneDialog.close();
    showToast(`cloning ${job.project_name}…`);
    await refresh();
  } catch (err) {
    setDialogError(el.cloneError, err.message);
    el.cloneStart.disabled = false;
  }
});

el.refresh.addEventListener('click', refresh);

el.btnReload.addEventListener('click', () =>
  systemAction('/api/system/reload', el.btnReload, 'Config reloaded'),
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
  await loadConfig();
  await Promise.all([refresh(), refreshResources()]);
  setInterval(refresh, POLL_MS);
})();
