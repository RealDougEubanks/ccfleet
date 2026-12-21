'use strict';

// Builds the "Today" timeline from the event history: when each project was
// working and when it waited for an answer.

const MIN_SEGMENT_MS = 1000;

// Follows one Claude session through its events. `end` closes whatever is
// open at time t.
function track() {
  const segments = [];
  let open = null; // { state, from }
  let turnFrom = null;
  const turns = [];
  const close = (t) => {
    if (open && t - open.from >= MIN_SEGMENT_MS) segments.push({ state: open.state, from: open.from, to: t });
    open = null;
  };
  return {
    segments,
    turns,
    isOpen: () => open !== null,
    enter(state, t) {
      if (turnFrom === null) turnFrom = t;
      if (open && open.state === state) return;
      close(t);
      open = { state, from: t };
    },
    end(t) {
      close(t);
      if (turnFrom !== null) turns.push(t - turnFrom);
      turnFrom = null;
    },
  };
}

// Joins overlapping or touching ranges of one state.
function union(segments, state) {
  const out = [];
  for (const s of segments.filter((x) => x.state === state).sort((a, b) => a.from - b.from)) {
    const last = out[out.length - 1];
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else out.push({ ...s });
  }
  return out;
}

// events: oldest first, from the start of the day. live: Map of project ->
// 'working' | 'waiting' | null for what each session is doing now; an open
// segment that no live session explains ends at the project's last event,
// because its finish was missed.
function buildDay(events, { from, now, live }) {
  const projects = new Map(); // key -> { sessions, lastAt, finished, subagents, peak }
  const forProject = (key) => {
    if (!projects.has(key)) projects.set(key, { sessions: new Map(), lastAt: from, finished: 0, subagents: 0, peak: 0 });
    return projects.get(key);
  };
  const schedules = { ran: 0, failed: 0, skipped: 0 };

  for (const e of events) {
    const t = Date.parse(e.at);
    if (e.type === 'schedule_run') {
      if (e.reason === 'sent') schedules.ran += 1;
      else if (e.reason === 'failed') schedules.failed += 1;
      else schedules.skipped += 1;
      continue;
    }
    const p = forProject(e.project);
    p.lastAt = t;
    if (e.type === 'session_killed' || e.type === 'session_reloaded') {
      for (const s of p.sessions.values()) s.end(t);
      p.subagents = 0;
      continue;
    }
    if (!e.claude_session_id) continue;
    if (!p.sessions.has(e.claude_session_id)) p.sessions.set(e.claude_session_id, track());
    const s = p.sessions.get(e.claude_session_id);
    if (e.type === 'turn_started') s.enter('working', t);
    else if (e.type === 'needs_input') s.enter('waiting', t);
    // Only after a question: an answer noticed late must not open a new turn.
    else if (e.type === 'input_received' && s.isOpen()) s.enter('working', t);
    else if (e.type === 'turn_finished') {
      if (s.isOpen()) p.finished += 1;
      s.end(t);
    } else if (e.type === 'session_ended') s.end(t);
    else if (e.type === 'subagent_started') {
      p.subagents += 1;
      p.peak = Math.max(p.peak, p.subagents);
    } else if (e.type === 'subagent_stopped') p.subagents = Math.max(0, p.subagents - 1);
  }

  const rows = [];
  for (const [key, p] of projects) {
    const until = live.get(key) ? now : p.lastAt;
    for (const s of p.sessions.values()) if (s.isOpen()) s.end(until);
    const all = [...p.sessions.values()].flatMap((s) => s.segments);
    const working = union(all, 'working');
    const waiting = union(all, 'waiting');
    if (!working.length && !waiting.length) continue;
    const sum = (list) => list.reduce((total, x) => total + x.to - x.from, 0);
    const longest = (list) => list.reduce((max, x) => Math.max(max, x), 0);
    rows.push({
      project: key,
      segments: [...working, ...waiting].map((x) => ({ state: x.state, from: new Date(x.from).toISOString(), to: new Date(x.to).toISOString() })),
      working_ms: sum(working),
      waiting_ms: sum(waiting),
      longest_turn_ms: longest([...p.sessions.values()].flatMap((s) => s.turns)),
      longest_wait_ms: longest(waiting.map((x) => x.to - x.from)),
      turns_finished: p.finished,
      most_subagents: p.peak,
    });
  }
  rows.sort((a, b) => b.working_ms - a.working_ms || a.project.localeCompare(b.project));
  return { rows, schedules };
}

const AWARDS = [
  ['longest_turn', 'longest_turn_ms'],
  ['most_turns', 'turns_finished'],
  ['most_subagents', 'most_subagents'],
  ['longest_wait', 'longest_wait_ms'],
];

// The project that leads each category; categories nobody scored in are left out.
function awards(rows) {
  const out = [];
  for (const [id, field] of AWARDS) {
    const best = rows.reduce((top, r) => (r[field] > (top ? top[field] : 0) ? r : top), null);
    if (best) out.push({ id, project: best.project, value: best[field] });
  }
  return out;
}

module.exports = { awards, buildDay };
