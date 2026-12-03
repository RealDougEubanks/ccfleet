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

// The first matching minute strictly after `from`.
function nextRun(expr, from = new Date()) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const start = new Date(from.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  const day = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    if (dayMatches(c, day)) {
      for (const h of [...c.hour].sort((a, b) => a - b)) {
        for (const m of [...c.minute].sort((a, b) => a - b)) {
          const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
          // A DST gap can move the time to another hour; skip those.
          if (t.getHours() !== h || t.getMinutes() !== m) continue;
          if (t >= start) return t;
        }
      }
    }
    day.setDate(day.getDate() + 1);
  }
  return null;
}

module.exports = { MAX_EXPRESSION_LENGTH, nextRun, parseCron };
