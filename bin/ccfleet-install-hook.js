#!/usr/bin/env node
'use strict';

// Adds or removes ccfleet's hook in a Claude Code settings file.

const os = require('os');
const path = require('path');
const { parseArgs } = require('util');
const { HOOK_FILE, stableNodePath, updateSettingsFile } = require('../lib/hookInstaller');
const { stateDir } = require('../lib/stateDir');

const USAGE = `Usage: node bin/ccfleet-install-hook.js [options]

Adds ccfleet's hook to your Claude Code settings, so ccfleet knows exactly when
a session is working, waiting for you or finished.

  --settings <file>    settings file (default: ~/.claude/settings.json, or the
                       one in CLAUDE_CONFIG_DIR)
  --state-dir <dir>    ccfleet's state folder, if CCFLEET_STATE_DIR is set for
                       the ccfleet service
  --dry-run            show what would change and write nothing
  --uninstall          remove the hook
  --help               show this text
`;

const out = (text) => process.stdout.write(`${text}\n`);

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      settings: { type: 'string' },
      'state-dir': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      uninstall: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const settings = path.resolve(values.settings || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json'));
  const target = values.uninstall ? null : {
    nodePath: await stableNodePath(),
    hookPath: path.join(__dirname, HOOK_FILE),
    stateDir: path.resolve(values['state-dir'] || stateDir()),
  };
  const dryRun = values['dry-run'];
  const result = await updateSettingsFile(settings, target, { dryRun });

  if (!result.changed.length) {
    out(`Nothing to change in ${result.file}`);
  } else {
    const verb = values.uninstall ? 'remove' : 'install';
    out(`${dryRun ? `Would ${verb}` : `${verb === 'remove' ? 'Removed' : 'Installed'}`} the ccfleet hook in ${result.file}`);
    out(`  events: ${result.changed.join(', ')}`);
    if (target) out(`  runs:   ${target.nodePath} ${target.hookPath} --state-dir ${target.stateDir}`);
    if (result.backup) out(`  backup: ${result.backup}`);
    if (!dryRun) out('Running sessions may need a restart to pick this up.');
  }
  if (result.hooksDisabled) out('Note: disableAllHooks is true in this file, so Claude Code runs no hooks.');
}

main(process.argv.slice(2)).catch((err) => {
  process.stderr.write(`error: ${err.message}${err.code ? ` (${err.code})` : ''}\n`);
  process.exitCode = 1;
});
