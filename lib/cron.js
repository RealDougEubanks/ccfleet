'use strict';

// Five-field cron expressions (minute hour day-of-month month day-of-week),
// evaluated in the server's local time. Supports *, numbers, a-b ranges,
// comma lists and /n steps. Day names, month names and @-macros are not
// supported; the dashboard shows examples instead.

const { codedError } = require('./stateDir');

const MAX_EXPRESSION_LENGTH = 100;
const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
];
// Far enough to find "Feb 29 on a Monday"-style schedules.
const MAX_SEARCH_DAYS = 366 * 8;

function parseField(text, { name, min, max }) {
  const values = new Set();
  for (const part of text.split(',')) {
    const m = part.match(/^(\*|\d{1,2}(?:-\d{1,2})?)(?:\/(\d{1,2}))?$/);
    if (!m) throw codedError('INVALID_CRON', `invalid ${name} "${part}"`);
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-').map(Number);
      lo = a;
      hi = b === undefined ? (m[2] ? max : a) : b;
    }
    const step = m[2] ? Number(m[2]) : 1;
    if (lo < min || hi > max || lo > hi || step < 1) {
      throw codedError('INVALID_CRON', `${name} "${part}" is out of range ${min}-${max}`);
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

function parseCron(expr) {
  if (typeof expr !== 'string' || expr.length > MAX_EXPRESSION_LENGTH) {
    throw codedError('INVALID_CRON', 'cron expression must be a string of at most 100 characters');
  }
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw codedError('INVALID_CRON', 'cron expression needs 5 fields: minute hour day month weekday');
  const [minute, hour, dom, month, dow] = parts.map((p, i) => parseField(p, FIELDS[i]));
  if (dow.has(7)) dow.add(0);
  return {
    minute, hour, dom, month, dow,
    // Standard cron: when both day fields are restricted, either may match.
    domAny: parts[2] === '*',
    dowAny: parts[4] === '*',
  };
}

function dayMatches(c, d) {
  if (!c.month.has(d.getMonth() + 1)) return false;
  const domOk = c.dom.has(d.getDate());
  const dowOk = c.dow.has(d.getDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return dowOk;
  if (c.dowAny) return domOk;
  return domOk || dowOk;
}

const ascending = (a, b) => a - b;

// The matching times on one day, earliest first. A DST gap can move a time
// to another hour; those are left out.
function timesOn(c, day) {
  const times = [];
  for (const h of [...c.hour].sort(ascending)) {
    for (const m of [...c.minute].sort(ascending)) {
      const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
      if (t.getHours() === h && t.getMinutes() === m) times.push(t);
    }
  }
  return times;
}

// Walks day by day from `from`, forward or back, to the first day where
// `pick` finds a time.
function search(expr, from, step, pick) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const day = new Date(from.getFullYear(), from.getMonth(), from.getDate());
  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    const found = dayMatches(c, day) ? pick(timesOn(c, day)) : undefined;
    if (found) return found;
    day.setDate(day.getDate() + step);
  }
  return null;
}

// The first matching minute strictly after `from`.
function nextRun(expr, from = new Date()) {
  const start = new Date(from.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  return search(expr, start, 1, (times) => times.find((t) => t >= start));
}

// The last matching minute at or before `from`.
function previousRun(expr, from = new Date()) {
  return search(expr, from, -1, (times) => times.findLast((t) => t <= from));
}

module.exports = { MAX_EXPRESSION_LENGTH, nextRun, parseCron, previousRun };
