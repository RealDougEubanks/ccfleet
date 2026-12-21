'use strict';

// State and check results for pull requests a conversation opened, from the
// GitHub CLI (`gh`). Results are cached per URL and refreshed in the
// background, so the detail page never waits on GitHub.

const { execFile } = require('child_process');

const GH_TIMEOUT_MS = 10000;
const FRESH_MS = 60 * 1000;
// Merged and closed pull requests rarely change again.
const SETTLED_FRESH_MS = 60 * 60 * 1000;
const MAX_CACHED = 200;
const PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}\/pull\/\d{1,9}$/;
const FIELDS = 'number,title,state,isDraft,url,statusCheckRollup';

const cache = new Map();

function runGh(url) {
  return new Promise((resolve, reject) => {
    execFile('gh', ['pr', 'view', url, '--json', FIELDS], {
      timeout: GH_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
    }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

// Reduces statusCheckRollup (check runs and commit statuses) to counts.
function summarizeChecks(rollup) {
  const counts = { passed: 0, failed: 0, pending: 0, skipped: 0 };
  for (const c of Array.isArray(rollup) ? rollup : []) {
    const conclusion = String(c.conclusion || c.state || '').toUpperCase();
    const status = String(c.status || '').toUpperCase();
    if (status && status !== 'COMPLETED') counts.pending += 1;
    else if (['SUCCESS', 'NEUTRAL'].includes(conclusion)) counts.passed += 1;
    else if (['SKIPPED', 'STALE'].includes(conclusion)) counts.skipped += 1;
    else if (['PENDING', 'EXPECTED', 'QUEUED', 'IN_PROGRESS', ''].includes(conclusion)) counts.pending += 1;
    else counts.failed += 1;
  }
  return counts;
}

function parsePr(json) {
  const d = JSON.parse(json);
  const state = ['OPEN', 'CLOSED', 'MERGED'].includes(d.state) ? d.state.toLowerCase() : 'unknown';
  return {
    number: Number.isInteger(d.number) ? d.number : null,
    title: typeof d.title === 'string' ? d.title.slice(0, 200) : null,
    state: d.isDraft === true && state === 'open' ? 'draft' : state,
    checks: summarizeChecks(d.statusCheckRollup),
  };
}

function refresh(url, entry, logger) {
  entry.refreshing = true;
  runGh(url)
    .then((out) => {
      entry.value = parsePr(out);
      entry.error = null;
    })
    .catch((err) => {
      // ENOENT: gh not installed. Otherwise auth, network or a deleted PR.
      entry.error = err.code === 'ENOENT' ? 'GH_MISSING' : 'GH_FAILED';
      if (logger) logger.debug({ event: 'pr_status_failed', code: err.code, killed: err.killed }, 'gh pr view failed');
    })
    .finally(() => {
      entry.at = Date.now();
      entry.refreshing = false;
    });
}

// Returns what is known now for each link and starts a refresh where stale.
function prStatuses(links, logger) {
  return links.map((link) => {
    if (!PR_URL_RE.test(link.url)) return { ...link, status: null, error: 'NOT_GITHUB' };
    let entry = cache.get(link.url);
    if (!entry) {
      entry = { value: null, error: null, at: 0, refreshing: false };
      cache.set(link.url, entry);
      if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
    }
    const settled = entry.value && ['merged', 'closed'].includes(entry.value.state);
    if (!entry.refreshing && Date.now() - entry.at > (settled ? SETTLED_FRESH_MS : FRESH_MS)) refresh(link.url, entry, logger);
    return { ...link, status: entry.value, error: entry.error, checking: entry.refreshing && !entry.value };
  });
}

module.exports = { PR_URL_RE, parsePr, prStatuses, summarizeChecks };
