'use strict';

const MAX_NAME_LENGTH = 64;
// Room for a 24-character root key, a dash, and a full project name.
const MAX_SESSION_NAME_LENGTH = 96;
const PROJECT_NAME_RE = /^[a-zA-Z0-9._-]+$/;
const SESSION_NAME_RE = /^[a-zA-Z0-9_-]+$/;

function isValidProjectName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= MAX_NAME_LENGTH &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    PROJECT_NAME_RE.test(name)
  );
}

function isValidSessionName(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= MAX_SESSION_NAME_LENGTH &&
    SESSION_NAME_RE.test(name)
  );
}

function toSessionName(projectName) {
  if (!isValidProjectName(projectName)) {
    throw new Error('invalid project name');
  }
  return projectName.replace(/[^a-zA-Z0-9_-]/g, '_');
}

// Text read from a terminal or a transcript, made safe to show as one short
// line: control, bidi and zero-width characters become spaces, whitespace
// collapses, and long text is cut with an ellipsis.
function cleanDisplayText(value, maxLength) {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

module.exports = {
  MAX_NAME_LENGTH,
  cleanDisplayText,
  isValidProjectName,
  isValidSessionName,
  toSessionName,
};
