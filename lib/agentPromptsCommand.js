'use strict';

// The host command that decides which projects accept prompts from other
// agents. ccfleet's API has no way to do it, because anything the API can do
// an agent with access to ccfleet can do too. Turning it on needs a person at
// a terminal, who types the project's name.

const USAGE = `Usage:
  ccfleet-agent-prompts list
  ccfleet-agent-prompts on <project> [--root <key>]
  ccfleet-agent-prompts off <project> [--root <key>]
`;

function parseArgs(argv) {
  const args = argv.slice();
  const i = args.indexOf('--root');
  let rootKey;
  if (i >= 0) [, rootKey] = args.splice(i, 2);
  const [action, name, ...rest] = args;
  if (rest.length || (i >= 0 && !rootKey)) return null;
  if (action === 'list' && !name && i < 0) return { action };
  return (action === 'on' || action === 'off') && name ? { action, name, rootKey } : null;
}

// deps: { projectSettings, keyFor(rootKey, name) -> key (throws when invalid),
//   describe(rootKey, name) -> { exists, skipsPermissions },
//   isTerminal, ask(question) -> answer, write(text), logger }
// Returns the exit code.
async function runAgentPrompts(argv, deps) {
  const { projectSettings, write } = deps;
  const parsed = parseArgs(argv);
  if (!parsed) {
    write(USAGE);
    return 2;
  }
  if (parsed.action === 'list') {
    const on = Object.entries(await projectSettings.listSettings()).filter(([, v]) => v.agent_prompts === true).map(([k]) => k);
    write(on.length ? `Projects that accept prompts from agents:\n${on.map((k) => `  ${k}\n`).join('')}` : 'No project accepts prompts from agents.\n');
    return 0;
  }
  const key = deps.keyFor(parsed.rootKey, parsed.name);
  if (parsed.action === 'off') {
    // Works for a project that no longer exists, and without a terminal.
    await projectSettings.setAgentPrompts(key, false);
    deps.logger.info({ event: 'agent_prompts_changed', project: key, enabled: false }, 'agent prompts turned off');
    write(`${key} no longer accepts prompts from agents.\n`);
    return 0;
  }
  const { exists, skipsPermissions } = await deps.describe(parsed.rootKey, parsed.name);
  if (!exists) {
    write(`There is no project "${key}".\n`);
    return 1;
  }
  if (!deps.isTerminal) {
    write('Turning this on needs a person at a terminal.\n');
    return 1;
  }
  write(`Claude sessions that can reach ccfleet will be able to type prompts into "${key}".\n`);
  if (skipsPermissions) write('Its permission prompts are OFF: whatever such a prompt asks for runs without asking you.\n');
  if ((await deps.ask(`Type ${parsed.name} to turn it on: `)).trim() !== parsed.name) {
    write('Not changed.\n');
    return 1;
  }
  await projectSettings.setAgentPrompts(key, true);
  deps.logger.warn({ event: 'agent_prompts_changed', project: key, enabled: true, permission_prompts_off: skipsPermissions }, 'agent prompts turned on');
  write(`${key} now accepts prompts from agents. No restart is needed.\n`);
  return 0;
}

module.exports = { runAgentPrompts };
