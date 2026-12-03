'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseNumstat, parsePorcelain, sumProcessTree } = require('../lib/projectDetail');

test('parsePorcelain reads statuses and skips the source path of renames', () => {
  const out = ' M lib/a.js\0?? new file.txt\0R  b.js\0old-b.js\0A  c.js\0';
  assert.deepEqual(parsePorcelain(out), [
    { status: 'M', path: 'lib/a.js' },
    { status: '??', path: 'new file.txt' },
    { status: 'R', path: 'b.js' },
    { status: 'A', path: 'c.js' },
  ]);
  assert.deepEqual(parsePorcelain(''), []);
  assert.deepEqual(parsePorcelain('x\0'), []);
});

test('parseNumstat reads counts, binary files and renames', () => {
  const stats = parseNumstat('3\t1\tlib/a.js\0-\t-\timg.png\0' + '2\t0\t\0old.js\0new.js\0garbage\0');
  assert.deepEqual(stats.get('lib/a.js'), { added: 3, removed: 1 });
  assert.deepEqual(stats.get('img.png'), { added: null, removed: null });
  assert.deepEqual(stats.get('new.js'), { added: 2, removed: 0 });
  assert.equal(stats.size, 3);
});

test('sumProcessTree sums a process and its descendants only', () => {
  const ps = [
    '  100     1  1.5  1000',
    '  101   100 20.0  2000',
    '  102   101  0.5   500',
    '  200     1 99.0  9999',
    'garbage line',
    '  103   102  abc   xyz',
  ].join('\n');
  assert.deepEqual(sumProcessTree(ps, 100), { cpu_pct: 22, rss_bytes: 3500 * 1024, processes: 4 });
  assert.equal(sumProcessTree(ps, 999), null);
  assert.equal(sumProcessTree('', 100), null);
});

test('sumProcessTree survives a parent cycle', () => {
  assert.deepEqual(sumProcessTree('1 2 1 1\n2 1 1 1', 1), { cpu_pct: 2, rss_bytes: 2048, processes: 2 });
});
