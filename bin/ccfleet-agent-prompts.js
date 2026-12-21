#!/usr/bin/env node
'use strict';

// Lets other agents' prompts into a project, or stops them. Run on the
// ccfleet host as the user ccfleet runs as. See docs/coordinator.md.

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const readline = require('readline/promises');
const { runAgentPrompts } = require('../lib/agentPromptsCommand');
const { globalClaudeSettings } = require('../lib/claude');
const logger = require('../lib/logger');
const projectSettings = require('../lib/projectSettings');
const { projectExists } = require('../lib/projects');
const { DEFAULT_ROOT_KEY, isValidRootKey, projectKey, resolveProject } = require('../lib/roots');
const { isValidProjectName } = require('../lib/sanitize');
const { effectiveOverrides } = require('../lib/tmux');

async function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

runAgentPrompts(process.argv.slice(2), {
  projectSettings,
  logger,
  ask,
  isTerminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  write: (text) => process.stdout.write(text),
  keyFor(rootKey = DEFAULT_ROOT_KEY, name) {
    if (!isValidRootKey(rootKey) || !isValidProjectName(name)) throw new Error('invalid project or root name');
    return projectKey(rootKey, name);
  },
  async describe(rootKey, name) {
    const project = resolveProject(rootKey, name);
    return {
      exists: await projectExists(project.root.path, project.name),
      skipsPermissions: { ...globalClaudeSettings(), ...(await effectiveOverrides(project)) }.skip_permissions === true,
    };
  },
}).then((code) => {
  process.exitCode = code;
}, (err) => {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = 1;
});
