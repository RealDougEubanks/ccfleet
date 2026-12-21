'use strict';

// Types a prompt into a session, only when claude is idle and its input box
// is empty. Scheduled prompts and prompts from other agents both go through
// here, one at a time per session.

// How long a session stays reserved after a prompt was typed, so the next
// check sees claude working rather than the screen from before.
const SETTLE_MS = 1500;

// deps: {
//   readActivity(session) -> { state },
//   hasDraft(session) -> true when the input box holds unsent text,
//   sendPrompt(sessionName, text),
// }
function createDelivery({ readActivity, hasDraft, sendPrompt, settleMs = SETTLE_MS }) {
  const tails = new Map();

  async function attempt(session, compose) {
    const { state } = session.status === 'active' ? await readActivity(session) : { state: 'exited' };
    if (state !== 'idle') return { sent: false, state, draft: false };
    if (await hasDraft(session)) return { sent: false, state, draft: true };
    // Runs last, so whatever it records or counts is for a prompt about to
    // be typed. It may throw to refuse.
    const text = await compose();
    await sendPrompt(session.session_name, text);
    return { sent: true, state, draft: false };
  }

  // Resolves to { sent, state, draft }; rejects with compose's or tmux's error.
  function deliver(session, compose) {
    const name = session.session_name;
    const run = (tails.get(name) || Promise.resolve()).then(() => attempt(session, compose));
    const settle = () => new Promise((resolve) => { setTimeout(resolve, settleMs).unref(); });
    // A failed send may have typed something, so it settles as well.
    const tail = run.then((r) => (r.sent ? settle() : undefined), settle).then(() => {
      if (tails.get(name) === tail) tails.delete(name);
    });
    tails.set(name, tail);
    return run;
  }

  return { deliver };
}

module.exports = { createDelivery };
