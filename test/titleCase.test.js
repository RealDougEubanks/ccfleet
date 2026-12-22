'use strict';

// Labels in the page use Title Case; sentences (help text) do not.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const MINOR = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'if', 'in', 'of', 'on', 'or', 'the', 'to', 'up', 'ccfleet', 'ttyd']);

function lowerCaseWords(text) {
  return text.split(/\s+/).filter((word, i) => /^\(?[a-z]/.test(word) && (i === 0 || !MINOR.has(word)) && !['ccfleet', 'ttyd'].includes(word));
}

test('buttons, links, headings, options and field labels are in Title Case', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const labels = [...html.matchAll(/<(button|a|h2|h3|option|span)\b[^>]*>([^<]+)</g)].map((m) => m[2]);
  labels.push(...[...html.matchAll(/type="checkbox"[^>]*>([^<]+)</g)].map((m) => m[1].trim()));
  assert.ok(labels.length > 40);
  assert.deepEqual(labels.filter((l) => lowerCaseWords(l).length), []);
});
