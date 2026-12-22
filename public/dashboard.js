'use strict';

// The dashboard and the light board. app.js decides which view is shown and
// passes in the helpers it already has; everything here is drawn from
// /api/overview, /api/overview/today and /api/events.
window.ccfleetDashboard = function createDashboard(helpers) {
  const { api, button, detailHash, duration, elem, fmtBytes, fmtClock, fmtTokens, openClaude } = helpers;

  const LIGHTS_POLL_MS = 15 * 1000;
  const DAY_POLL_MS = 60 * 1000;
  const EVENT_DELAY_MS = 300;
  const SUMMARY_POLL_MS = 5 * 1000;
  const MAX_CHANGES = 8;
  const SVG = 'http://www.w3.org/2000/svg';
  const LAMPS = [['red', 'M8 5v14M16 5v14'], ['yellow', 'M12 4v10M12 20v.01'], ['green', 'M12 20V5M5 11l7-7 7 7']];
  const CHANGE_TYPES = [
    'turn_started', 'needs_input', 'input_received', 'turn_finished', 'session_created', 'session_killed',
    'session_restarted', 'session_reloaded', 'session_ended', 'schedule_run', 'project_renamed',
  ];
  const CHECK_NAMES = { claude: 'Claude Code', claude_auth: 'Claude Sign-In', git_root: 'Project Folders', tmux: 'tmux' };
  const AWARDS = {
    longest_turn: ['Longest Turn', (v) => span(v)],
    most_turns: ['Most Turns Finished', String],
    most_subagents: ['Most Subagents at Once', String],
    longest_wait: ['Longest Red Light', (v) => span(v)],
  };

  const dash = document.getElementById('dashboard-view');
  const board = document.getElementById('board-view');
  const data = { lights: null, day: null, changes: null, health: null, resources: null, tasks: null, summary: null, error: null };
  let view = null; // 'dashboard' | 'board' | null
  let selected = null;
  let wall = false;
  let stream = null;
  let lightsTimer = null;
  let dayTimer = null;
  let eventTimer = null;
  let summaryTimer = null;

  // ---- small pieces ----

  function span(ms) {
    const m = Math.round(ms / 60000);
    if (m < 1) return 'Under a Minute';
    return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
  }

  // Offers line breaks inside long names: after _ . - and before a capital.
  function nameNode(name) {
    const node = elem('span', 'light-name');
    for (const part of name.split(/(?<=[._-])|(?<=[a-z0-9])(?=[A-Z])/)) node.append(document.createTextNode(part), document.createElement('wbr'));
    return node;
  }

  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const projectOf = (light) => ({ name: light.name, root: light.root });

  // "work/api" -> { root: 'work', name: 'api' }; the default root has no prefix.
  function projectFromKey(key) {
    const i = key.indexOf('/');
    return i < 0 ? { root: 'default', name: key } : { root: key.slice(0, i), name: key.slice(i + 1) };
  }

  function projectLink(key, className) {
    const project = projectFromKey(key);
    const a = elem('a', className, project.name);
    a.href = detailHash(project);
    a.title = key;
    return a;
  }

  function signal(color, size) {
    const box = elem('span', `signal ${size}`);
    box.setAttribute('aria-hidden', 'true');
    for (const [name, path] of LAMPS) {
      const lamp = elem('i', color === name ? `lamp ${name} on` : 'lamp');
      if (color === name) {
        const svg = document.createElementNS(SVG, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24');
        const p = document.createElementNS(SVG, 'path');
        p.setAttribute('d', path);
        svg.append(p);
        lamp.append(svg);
      }
      box.append(lamp);
    }
    return box;
  }

  function extra(light) {
    if (light.color === 'red') {
      const waited = duration(light.since);
      return waited ? `for ${waited}` : '';
    }
    if (light.pull_request) return `PR #${light.pull_request.number}`;
    if (light.color === 'green' && light.subagents) return plural(light.subagents, 'Subagent', 'Subagents');
    return '';
  }

  function describe(light) {
    return [light.label, extra(light)].filter(Boolean).join(light.color === 'red' ? ' ' : ', ');
  }

  function heading(tag, text, className) {
    return elem(tag, className || 'dash-h2', text);
  }

  function prLink(light, className) {
    const a = elem('a', className, 'Open PR');
    a.href = light.pull_request.url;
    a.target = '_blank';
    a.rel = 'noopener';
    return a;
  }

  function actions(light) {
    const box = elem('div', 'row-buttons');
    if (light.color === 'red') box.append(key(button('Answer in Claude', 'primary', openClaude), `answer:${light.key}`));
    if (light.pull_request && /^https:\/\//.test(light.pull_request.url)) box.append(key(prLink(light, 'button-link'), `pr:${light.key}`));
    const page = elem('a', 'button-link', 'Project Page');
    page.href = detailHash(projectOf(light));
    box.append(key(page, `page:${light.key}`));
    return box;
  }

  // Redrawing drops keyboard focus; the key puts it back on the same control.
  function key(node, name) {
    node.dataset.fkey = name;
    return node;
  }

  function replace(root, nodes) {
    const focused = root.contains(document.activeElement) ? document.activeElement.dataset.fkey : null;
    root.replaceChildren(...nodes);
    if (!focused) return;
    const again = root.querySelector(`[data-fkey="${CSS.escape(focused)}"]`);
    if (again) again.focus();
  }

  // ---- dashboard ----

  function headline() {
    const { red, yellow } = data.lights.counts;
    const box = elem('div', 'dash-headline');
    const title = !data.lights.lights.length ? 'No Sessions Running' : red ? plural(red, 'Red Light', 'Red Lights') : 'No Red Lights';
    const names = data.lights.lights.filter((l) => l.color === 'red').map((l) => l.name);
    const parts = [];
    if (names.length === 1) parts.push(`${names[0]} is stopped until you answer.`);
    else if (names.length) parts.push(`Stopped until you answer: ${names.join(', ')}.`);
    if (yellow) parts.push(`${plural(yellow, 'yellow', 'yellows')} can wait until you have a minute.`);
    else if (data.lights.lights.length) parts.push('Nothing else needs a look.');
    else parts.push('Start one from the Projects page.');
    const words = elem('div', 'dash-words');
    words.append(elem('h1', 'dash-h1', title), elem('p', 'dash-lede', parts.join(' ')));
    const link = elem('a', 'text-link', 'Open the Light Board');
    link.href = '#/lights';
    box.append(words, link);
    return box;
  }

  function strip() {
    const list = elem('ul', 'light-strip');
    for (const light of data.lights.lights) {
      const a = key(elem('a', 'light'), `light:${light.key}`);
      a.href = detailHash(projectOf(light));
      a.setAttribute('aria-label', `${light.key}: ${describe(light)}`);
      a.append(signal(light.color, 'medium'), nameNode(light.name), elem('span', 'light-label', light.label));
      const li = elem('li');
      li.append(a);
      list.append(li);
    }
    return list;
  }

  const SUMMARY_ERRORS = {
    SUMMARY_TIMEOUT: 'Claude took too long, so only the facts are shown.',
    SUMMARY_CLAUDE_MISSING: 'Claude Code was not found on this machine, so only the facts are shown.',
  };

  function summaryFacts(p) {
    return [
      p.working_ms ? `${span(p.working_ms)} Working` : null,
      p.turns_finished ? plural(p.turns_finished, 'Turn Finished', 'Turns Finished') : null,
      p.errors ? plural(p.errors, 'Stop on an Error', 'Stops on Errors') : null,
      p.schedules_failed ? plural(p.schedules_failed, 'Failed Scheduled Prompt', 'Failed Scheduled Prompts') : null,
    ].filter(Boolean).join(' · ');
  }

  async function requestSummary() {
    data.summary = { ...data.summary, writing: true };
    render();
    try {
      data.summary = await api('/api/summary', { method: 'POST', body: '{}' });
    } catch (err) {
      data.summary = { ...data.summary, writing: false, failed: err.message };
    }
    render();
    pollSummary();
  }

  function summary() {
    const { summary: last, writing, next_run_at: next, failed } = data.summary;
    const sec = elem('section', 'dash-section');
    const head = elem('div', 'dash-row');
    const again = key(button(writing ? 'Writing…' : last ? 'Write a New One' : 'Write One Now', 'small', requestSummary), 'summary');
    again.disabled = writing;
    head.append(heading('h2', 'Overnight Summary'), again);
    sec.append(head);
    if (failed) sec.append(elem('p', 'dialog-error', failed));
    if (!last) {
      const p = elem('p', 'dash-panel dash-empty', writing ? 'Claude is reading what the sessions did in the last 14 hours. This can take a minute.' : 'No summary yet. ');
      if (!writing) {
        if (next) p.append(document.createTextNode(`The first one is due ${fmtClock(next)}.`));
        else p.append(document.createTextNode('To get one every morning, set '), elem('code', null, 'CCFLEET_SUMMARY_CRON'), document.createTextNode(' in ccfleet’s .env file.'));
      }
      sec.append(p);
      return sec;
    }
    const box = elem('div', 'dash-panel summary');
    if (last.headline) box.append(elem('p', 'summary-headline', last.headline));
    if (last.error_code) box.append(elem('p', 'muted', SUMMARY_ERRORS[last.error_code] || 'Claude could not write the text this time, so only the facts are shown.'));
    if (!last.projects.length) box.append(elem('p', 'dash-empty', 'No project did anything in this time.'));
    const list = elem('ul', 'summary-list');
    for (const p of last.projects) {
      const li = elem('li');
      const top = elem('div', 'need-top');
      top.append(projectLink(p.project, 'mono change-name'), elem('span', 'muted', summaryFacts(p)));
      li.append(top);
      if (p.did) li.append(elem('p', null, p.did));
      if (p.needs) {
        const needs = elem('p', 'summary-needs');
        needs.append(elem('strong', null, 'Left for You: '), document.createTextNode(p.needs));
        li.append(needs);
      }
      list.append(li);
    }
    box.append(list);
    const when = `Covers ${fmtClock(last.from)} to ${fmtClock(last.to)}.`;
    sec.append(box, elem('p', 'muted', last.headline ? `${when} Written by Claude from what the sessions said, so check anything important.` : when));
    return sec;
  }

  function needsYou() {
    const sec = elem('section', 'dash-section');
    sec.append(heading('h2', 'Needs You, Reds First'));
    const waiting = data.lights.lights
      .filter((l) => l.color === 'red' || l.color === 'yellow')
      .sort((a, b) => (a.color === b.color ? String(a.since).localeCompare(String(b.since)) : a.color === 'red' ? -1 : 1));
    if (!waiting.length) {
      sec.append(elem('p', 'dash-panel dash-empty', 'Nothing right now.'));
      return sec;
    }
    const list = elem('ul', 'dash-panel need-list');
    for (const light of waiting) {
      const li = elem('li', 'need');
      const words = elem('div', 'need-words');
      const top = elem('div', 'need-top');
      top.append(elem('span', `tag ${light.color}`, light.label), elem('strong', 'mono', light.name));
      const age = duration(light.since);
      if (age) top.append(elem('span', 'muted', age));
      words.append(top);
      const text = light.detail || (light.pull_request ? `Pull Request #${light.pull_request.number}` : '');
      if (text) words.append(elem('p', 'need-text', text));
      li.append(words, actions(light));
      list.append(li);
    }
    sec.append(list);
    return sec;
  }

  function changeText(e) {
    const failed = e.type === 'turn_finished' && !['completed', 'background_running', 'interrupted', null].includes(e.reason);
    if (failed) return e.reason === 'rate_limit' ? 'Stopped at a Usage Limit' : 'Stopped on an Error';
    switch (e.type) {
      case 'turn_started': return 'Started Working';
      case 'needs_input': return 'Stopped and Needs You';
      case 'input_received': return 'Got Its Answer and Went On';
      case 'turn_finished': return e.reason === 'interrupted' ? 'Was Interrupted' : 'Finished a Turn';
      case 'session_created': return 'Session Started';
      case 'session_killed': return 'Session Stopped';
      case 'session_ended': return 'Conversation Ended';
      case 'session_restarted': return 'Was Restarted by ccfleet';
      case 'session_reloaded': return 'Was Reloaded';
      case 'schedule_run':
        if (e.reason === 'sent') return 'Got a Scheduled Prompt';
        return e.reason === 'failed' ? 'Scheduled Prompt Failed' : 'Scheduled Prompt Was Skipped';
      case 'project_renamed': return `Was Renamed From ${projectFromKey(e.previous_project || '').name}`;
      default: return e.type.replaceAll('_', ' ');
    }
  }

  function changes() {
    const sec = elem('section', 'dash-section');
    sec.append(heading('h2', 'Recent Changes'), changeList());
    return sec;
  }

  function changeList() {
    const shown = [];
    for (const e of data.changes || []) {
      const last = shown[shown.length - 1];
      // One question can be reported twice.
      if (last && last.project === e.project && last.type === e.type) continue;
      shown.push(e);
      if (shown.length === MAX_CHANGES) break;
    }
    if (!shown.length) return elem('p', 'dash-panel dash-empty', data.changes ? 'Nothing recorded yet.' : 'Loading…');
    const list = elem('ul', 'dash-panel change-list');
    for (const e of shown) {
      const li = elem('li');
      const text = elem('span');
      text.append(projectLink(e.project, 'mono change-name'), document.createTextNode(` ${changeText(e)}`));
      li.append(elem('time', 'muted', fmtClock(e.at)), text);
      list.append(li);
    }
    return list;
  }

  // Whole-hour marks between two times, thinned to at most eight.
  function hourMarks(from, to) {
    const first = new Date(from);
    first.setMinutes(0, 0, 0);
    if (first.getTime() < from) first.setHours(first.getHours() + 1);
    const step = Math.max(1, Math.ceil((to - from) / 3600000 / 8));
    const marks = [];
    for (const t = first; t.getTime() <= to; t.setHours(t.getHours() + step)) marks.push(t.getTime());
    return marks;
  }

  function timeline() {
    const sec = elem('section', 'dash-section');
    const head = elem('div', 'dash-row');
    head.append(heading('h2', 'Today, by Session'));
    const legend = elem('div', 'legend');
    for (const [state, text] of [['working', 'Working'], ['waiting', 'Waiting for You'], ['quiet', 'Idle']]) {
      const item = elem('span');
      item.append(elem('i', `swatch ${state}`), document.createTextNode(text));
      legend.append(item);
    }
    head.append(legend);
    sec.append(head);
    const { projects, to, waiting_ms: waitingMs } = data.day;
    if (!projects.length) {
      const p = elem('p', 'dash-panel dash-empty', 'No turns recorded today. The timeline needs the Claude Code hook; to add it, run ');
      p.append(elem('code', null, 'node bin/ccfleet-install-hook.js'), document.createTextNode(' in the ccfleet folder.'));
      sec.append(p);
      return sec;
    }
    const end = Date.parse(to);
    const start = new Date(Math.min(...projects.flatMap((p) => p.segments.map((s) => Date.parse(s.from))))).setMinutes(0, 0, 0);
    const pct = (t) => `${((t - start) / (end - start)) * 100}%`;
    const panel = elem('div', 'dash-panel timeline');
    const inner = elem('div', 'timeline-inner');
    const axis = elem('div', 'tl-row tl-axis');
    axis.setAttribute('aria-hidden', 'true');
    const hours = elem('div', 'tl-track');
    for (const t of hourMarks(start, end)) {
      // The last label would run into the next column.
      if ((t - start) / (end - start) > 0.94) continue;
      const label = elem('span', 'tl-hour', new Date(t).toLocaleTimeString([], { hour: 'numeric' }));
      label.style.left = pct(t);
      hours.append(label);
    }
    axis.append(elem('span'), hours, elem('span'));
    inner.append(axis);
    for (const p of projects) {
      const row = elem('div', 'tl-row');
      const track = elem('div', 'tl-track tl-line');
      const said = [];
      for (const s of p.segments) {
        const bar = elem('span', `tl-seg ${s.state}`);
        const words = `${s.state === 'waiting' ? 'Waiting' : 'Working'} ${fmtClock(s.from)} to ${fmtClock(s.to)}`;
        bar.style.left = pct(Date.parse(s.from));
        bar.style.width = `${((Date.parse(s.to) - Date.parse(s.from)) / (end - start)) * 100}%`;
        bar.title = words;
        said.push(words);
        track.append(bar);
      }
      track.setAttribute('role', 'img');
      track.setAttribute('aria-label', `${p.project}: ${said.join('; ')}`);
      row.append(projectLink(p.project, 'mono tl-name'), track, elem('span', 'muted tl-total', `${span(p.working_ms)} Working`));
      inner.append(row);
    }
    panel.append(inner);
    sec.append(panel, elem('p', 'muted', waitingMs >= 60000 ? `Sessions waited on you for ${span(waitingMs)} today.` : 'No session has waited on you for more than a minute today.'));
    return sec;
  }

  function card(title, rows) {
    const sec = elem('section', 'dash-panel dash-card');
    sec.append(heading('h2', title));
    if (!rows.length) {
      sec.append(elem('p', 'muted', 'Nothing to show yet.'));
      return sec;
    }
    const list = elem('dl', 'facts');
    for (const [name, value, level] of rows) {
      const row = elem('div');
      row.append(elem('dt', null, name), elem('dd', level || null, value));
      list.append(row);
    }
    sec.append(list);
    return sec;
  }

  // Names the tasks that need a look; the rest are only counted.
  function taskRow({ tasks, invalid }) {
    const named = (status, label) => {
      const names = tasks.filter((t) => t.status === status).map((t) => t.name);
      return names.length ? `${label}: ${names.join(', ')}` : null;
    };
    const bad = [named('failed', 'Failed'), named('missed', 'Missed'), invalid.length ? plural(invalid.length, 'Unreadable File', 'Unreadable Files') : null].filter(Boolean);
    const review = named('review', 'Review');
    const text = [...bad, review].filter(Boolean).join('; ');
    return ['Scheduled Tasks', text || `${tasks.length} on Track`, bad.length ? 'bad' : null];
  }

  function healthRows() {
    const rows = [];
    if (data.health) {
      const bad = Object.entries(data.health.checks).filter(([, c]) => c.status !== 'ok').map(([n]) => CHECK_NAMES[n] || n);
      rows.push(['Checks', bad.length ? `Look At: ${bad.join(', ')}` : 'All Pass', bad.length ? 'bad' : null]);
    }
    if (data.resources) {
      const { disk, mem } = data.resources;
      rows.push(['Disk', `${fmtBytes(disk.total - disk.used)} Free`, disk.pct >= 90 ? 'bad' : null]);
      rows.push(['Memory', `${mem.pct}% Used`]);
    }
    const { ran, failed, skipped } = data.day.schedules;
    if (ran + failed + skipped) {
      rows.push(['Scheduled Prompts', [`${ran} Sent`, skipped && `${skipped} Skipped`, failed && `${failed} Failed`].filter(Boolean).join(', '), failed ? 'bad' : null]);
    }
    if (data.tasks && (data.tasks.tasks.length || data.tasks.invalid.length)) rows.push(taskRow(data.tasks));
    rows.push(['ccfleet Running Since', fmtClock(data.day.ccfleet_started_at)]);
    return rows;
  }

  function tokensCard() {
    const sec = elem('section', 'dash-panel dash-card');
    sec.append(heading('h2', 'Output Tokens Today'));
    const top = data.day.tokens.slice(0, 5);
    if (!top.length) sec.append(elem('p', 'muted', 'None yet.'));
    const list = elem('ul', 'token-list');
    for (const t of top) {
      const li = elem('li');
      const bar = elem('span', 'token-bar');
      bar.style.width = `${(t.output_tokens / top[0].output_tokens) * 100}%`;
      li.append(projectLink(t.project, 'mono'), elem('span', null, `${t.partial ? 'At Least ' : ''}${fmtTokens(t.output_tokens)}`), bar);
      list.append(li);
    }
    sec.append(list);
    return sec;
  }

  function renderDashboard() {
    const nodes = [];
    if (data.error) nodes.push(elem('p', 'dialog-error', `Could not refresh: ${data.error}`));
    if (!data.lights) {
      if (!data.error) nodes.push(elem('p', 'empty', 'Loading…'));
      replace(dash, nodes);
      return;
    }
    nodes.push(headline());
    if (data.lights.lights.length) nodes.push(strip());
    const two = elem('div', 'dash-two');
    two.append(needsYou(), changes());
    nodes.push(two);
    if (data.summary) nodes.push(summary());
    if (data.day) {
      const cards = elem('div', 'dash-cards');
      cards.append(
        card('Machine Health', healthRows()),
        tokensCard(),
        card('Today’s Awards', data.day.awards.map((a) => [AWARDS[a.id][0], `${projectFromKey(a.project).name}, ${AWARDS[a.id][1](a.value)}`])),
      );
      nodes.push(timeline(), cards);
    }
    replace(dash, nodes);
  }

  // ---- light board ----

  function boardBar() {
    const bar = elem('div', 'board-bar');
    const { red, yellow, green, off } = data.lights.counts;
    const tally = elem('p', 'board-tally', `${red} Red, ${yellow} Yellow, ${green} Green, ${off} Idle`);
    tally.setAttribute('role', 'status');
    bar.append(elem('h1', 'dash-h2', 'Light Board'), tally, key(button(wall ? 'Leave Wall Mode' : 'Wall Mode', '', () => setWall(!wall)), 'wall'));
    return bar;
  }

  function renderBoard() {
    document.body.classList.toggle('wall', wall && view === 'board');
    if (!data.lights) {
      replace(board, [elem('p', data.error ? 'dialog-error' : 'empty', data.error || 'Loading…')]);
      return;
    }
    const { lights } = data.lights;
    const current = lights.find((l) => l.key === selected) || lights.find((l) => l.color === 'red') || lights.find((l) => l.color === 'yellow') || lights.find((l) => l.color === 'green') || lights[0];
    const nodes = [boardBar()];
    if (data.error) nodes.push(elem('p', 'dialog-error', `Could not refresh: ${data.error}`));
    if (!current) {
      nodes.push(elem('p', 'empty', 'No sessions running.'));
      replace(board, nodes);
      return;
    }
    const cols = elem('div', 'board-cols');
    const grid = elem('div', 'board-grid');
    for (const light of lights) {
      const b = key(button('', `light${light === current && !wall ? ' selected' : ''}`, () => { selected = light.key; renderBoard(); }), `board:${light.key}`);
      b.setAttribute('aria-label', `${light.key}: ${describe(light)}`);
      if (!wall) b.setAttribute('aria-pressed', String(light === current));
      b.append(signal(light.color, 'large'), nameNode(light.name), elem('span', `light-label ${light.color}`, light.label), elem('span', 'light-extra', extra(light)));
      grid.append(b);
    }
    cols.append(grid);
    if (!wall) {
      const side = elem('aside', 'board-side');
      side.setAttribute('aria-label', 'Selected Session and Recent Changes');
      const about = elem('section');
      about.append(elem('h2', 'mono board-name', current.name), elem('p', `light-label ${current.color}`, describe(current)));
      if (current.detail) about.append(elem('p', null, current.detail));
      const age = duration(current.since);
      if (current.color !== 'red' && age) about.append(elem('p', 'muted', `For ${age}`));
      about.append(actions(current));
      const recent = elem('section');
      recent.append(heading('h2', 'Recent Changes'), changeList());
      side.append(about, recent, elem('p', 'muted board-key', 'Red: stopped until you answer. Yellow: worth a look, nothing is blocked. Green: working. Dark: idle.'));
      cols.append(side);
    }
    nodes.push(cols);
    replace(board, nodes);
  }

  function setWall(on) {
    wall = on;
    renderBoard();
  }

  function render() {
    if (view === 'dashboard') renderDashboard();
    else if (view === 'board') renderBoard();
  }

  // ---- loading ----

  async function loadLights() {
    try {
      const [lights, events] = await Promise.all([api('/api/overview'), api(`/api/events?limit=40&type=${CHANGE_TYPES.join(',')}`)]);
      data.lights = lights;
      data.changes = events.events;
      data.error = null;
    } catch (err) {
      data.error = err.message;
    }
    render();
  }

  async function loadDay() {
    if (view !== 'dashboard') return;
    loadSummary();
    // /health answers 503 with the same body when a check fails.
    const health = fetch('/health').then((r) => r.json()).catch(() => null);
    const [day, checks, resources, tasks] = await Promise.all([
      api('/api/overview/today').catch((err) => { data.error = err.message; return data.day; }),
      health,
      api('/api/system/resources').catch(() => null),
      api('/api/tasks').catch(() => null),
    ]);
    Object.assign(data, { day, health: checks && checks.checks ? checks : null, resources, tasks });
    render();
  }

  async function loadSummary() {
    try {
      data.summary = await api('/api/summary');
    } catch (err) {
      data.error = err.message;
    }
    render();
    pollSummary();
  }

  // Looks again soon while a summary is being written.
  function pollSummary() {
    clearTimeout(summaryTimer);
    if (data.summary && data.summary.writing && view === 'dashboard' && !document.hidden) summaryTimer = setTimeout(loadSummary, SUMMARY_POLL_MS);
  }

  function onEvent() {
    // Several events often arrive together.
    if (eventTimer) return;
    eventTimer = setTimeout(() => { eventTimer = null; loadLights(); }, EVENT_DELAY_MS);
  }

  function connect() {
    if (view && !document.hidden) {
      if (!stream) {
        stream = new EventSource('/api/events/stream');
        stream.onmessage = onEvent;
      }
      if (!lightsTimer) {
        lightsTimer = setInterval(loadLights, LIGHTS_POLL_MS);
        dayTimer = setInterval(loadDay, DAY_POLL_MS);
        loadLights();
        loadDay();
      }
      return;
    }
    if (stream) stream.close();
    clearInterval(lightsTimer);
    clearInterval(dayTimer);
    clearTimeout(eventTimer);
    clearTimeout(summaryTimer);
    stream = null;
    lightsTimer = null;
    dayTimer = null;
    eventTimer = null;
  }

  document.addEventListener('visibilitychange', connect);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && wall && view === 'board') setWall(false); });

  return {
    // Shows 'dashboard' or 'board', or hides both with null.
    show(next) {
      if (next === view) return;
      view = next;
      if (view !== 'board') wall = false;
      document.body.classList.remove('wall');
      dash.hidden = view !== 'dashboard';
      board.hidden = view !== 'board';
      render();
      connect();
      if (view === 'dashboard' && !data.day) loadDay();
    },
    refresh() { return Promise.all([loadLights(), loadDay()]); },
  };
};
