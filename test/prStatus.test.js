'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PR_URL_RE, parsePr, prStatuses, summarizeChecks } = require('../lib/prStatus');

test('summarizeChecks counts check runs and commit statuses', () => {
  assert.deepEqual(summarizeChecks([
    { status: 'COMPLETED', conclusion: 'SUCCESS' },
    { status: 'COMPLETED', conclusion: 'FAILURE' },
    { status: 'IN_PROGRESS', conclusion: '' },
    { status: 'COMPLETED', conclusion: 'SKIPPED' },
    { state: 'SUCCESS' },
    { state: 'PENDING' },
    { state: 'ERROR' },
  ]), { passed: 2, failed: 2, pending: 2, skipped: 1 });
  assert.deepEqual(summarizeChecks(null), { passed: 0, failed: 0, pending: 0, skipped: 0 });
});

test('parsePr maps state, drafts and bounds the title', () => {
  const pr = parsePr(JSON.stringify({ number: 7, title: 'x'.repeat(300), state: 'OPEN', isDraft: true, statusCheckRollup: [] }));
  assert.equal(pr.state, 'draft');
  assert.equal(pr.title.length, 200);
  assert.equal(parsePr(JSON.stringify({ state: 'WEIRD' })).state, 'unknown');
  assert.throws(() => parsePr('not json'));
});

test('prStatuses only asks gh about github.com pull request URLs', () => {
  assert.ok(PR_URL_RE.test('https://github.com/o/r/pull/12'));
  for (const bad of ['https://github.com/o/r/issues/1', 'https://evil.com/o/r/pull/1', 'https://github.com/o/r/pull/1;rm', 'http://github.com/o/r/pull/1']) {
    assert.ok(!PR_URL_RE.test(bad), bad);
  }
  const [r] = prStatuses([{ number: 1, url: 'https://gitlab.com/o/r/merge_requests/1' }]);
  assert.equal(r.error, 'NOT_GITHUB');
  assert.equal(r.status, null);
});
