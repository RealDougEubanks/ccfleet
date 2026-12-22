'use strict';

// Turns what is known about a session into one stoplight. Red: Claude is
// stopped until someone answers. Yellow: nothing is blocked, but something is
// worth a look. Green: working. Off: idle.

const COLORS = ['red', 'yellow', 'green', 'off'];

const NEEDS_LABELS = {
  permission: 'Needs Permission',
  question: 'Has a Question',
  plan_approval: 'Plan to Approve',
  elicitation: 'Needs Input',
  quota_reset: 'Limit Reset, Resume?',
};

// The first open pull request that is ready or failing. Drafts and requests
// whose checks are still running need nobody yet.
function pullRequestLight(pullRequests) {
  let ready = null;
  for (const pr of pullRequests) {
    const s = pr.status;
    if (!s || s.state !== 'open') continue;
    const found = { number: s.number ?? pr.number, url: pr.url };
    if (s.checks.failed > 0) return { label: 'Checks Failed', pull_request: found };
    if (s.checks.pending === 0 && !ready) ready = { label: s.checks.passed > 0 ? 'PR Ready' : 'PR Open', pull_request: found };
  }
  return ready;
}

// activity: { state, reason }; pullRequests: prStatuses() results.
function lightFor(activity, pullRequests = []) {
  const { state, reason } = activity;
  const light = (color, label, pullRequest = null) => ({ color, label, pull_request: pullRequest });
  if (state === 'needs_input') {
    return light('red', Object.hasOwn(NEEDS_LABELS, reason ?? '') ? NEEDS_LABELS[reason] : 'Needs an Answer');
  }
  if (state === 'working') return light('green', 'Working');
  if (state === 'exited') return light('yellow', 'Claude Has Exited');
  if (state !== 'idle') return light('yellow', 'Status Unavailable');
  const pr = pullRequestLight(pullRequests);
  return pr ? light('yellow', pr.label, pr.pull_request) : light('off', 'Idle');
}

function countLights(lights) {
  const counts = Object.fromEntries(COLORS.map((c) => [c, 0]));
  for (const l of lights) counts[l.color] += 1;
  return counts;
}

module.exports = { COLORS, countLights, lightFor };
