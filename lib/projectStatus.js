'use strict';

// What a project's session is doing, for code that acts on the answer.
// readActivity already combines hook events with the pane.

// deps: {
//   getSession(project) -> session | null (null also on a name clash),
//   readActivity(session) -> { state, detail },
//   recordedStatus(session) -> claude's own status, or null when unknown,
// }
function createProjectStatus({ getSession, readActivity, recordedStatus }) {
  // state: idle | working | needs_input | unknown | ended. "ended" covers no
  // session and one whose claude has exited to a shell.
  // `recorded` is claude's own status, which can say busy when the pane looks
  // idle, for example with commands running in the background.
  return async function readStatus(project) {
    const session = await getSession(project);
    if (!session) return { state: 'ended', detail: null, recorded: null };
    const { state, detail } = await readActivity(session);
    if (state === 'exited') return { state: 'ended', detail: null, recorded: null };
    return { state, detail: detail || null, recorded: await recordedStatus(session) };
  };
}

module.exports = { createProjectStatus };
