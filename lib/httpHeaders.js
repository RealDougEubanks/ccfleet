'use strict';

// Validates extra request headers taken from configuration (for example
// Cloudflare Access service-token headers), so a value can never smuggle in
// another header or a line break.

const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
const MAX_HEADER_VALUE = 4096;
const MAX_HEADERS = 20;
const RESERVED_HEADERS = new Set(['content-type', 'content-length', 'host', 'connection', 'transfer-encoding']);

// Returns null when valid, else a message naming the problem.
function headerProblem(name, value) {
  if (!HEADER_NAME_RE.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) return `header name "${String(name).slice(0, 64)}" is not allowed`;
  // eslint-disable-next-line no-control-regex -- header values must not carry control characters
  if (typeof value !== 'string' || value.length > MAX_HEADER_VALUE || /[\u0000-\u001f\u007f]/.test(value)) {
    return `value for "${name}" must be a single-line string of at most ${MAX_HEADER_VALUE} characters`;
  }
  return null;
}

// Parses a JSON object of header names to values. Throws Error with a
// message on any problem; the caller adds its own context.
function parseHeaderObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('must be a JSON object of header names to values');
  const entries = Object.entries(value);
  if (entries.length > MAX_HEADERS) throw new Error(`may set at most ${MAX_HEADERS} headers`);
  const out = {};
  for (const [name, v] of entries) {
    const problem = headerProblem(name, v);
    if (problem) throw new Error(problem);
    out[name] = v;
  }
  return out;
}

module.exports = { headerProblem, parseHeaderObject };
