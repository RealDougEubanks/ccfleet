'use strict';

// Renames a project folder and moves what Claude Code keys by its path:
// the history folder under ~/.claude/projects/, the `cwd` recorded in each
// transcript line (so `claude --continue` still finds the conversation), the
// project's prompt history, and its entries in ~/.claude.json. Everything
// touched is backed up first, and a failure part-way undoes the steps
// already done.
//
// Claude uses paths with symlinks resolved. When the root is reached through
// a symlink, both the real path and the path ccfleet uses may be on record,
// so both are replaced with the new real path.
//
// ccfleet's own state (autostart, settings, schedules) is moved by the
// caller, which owns those stores.

const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { randomBytes } = require('crypto');
const { encodeProjectPath } = require('./claude');
const { isInside } = require('./roots');
const { codedError } = require('./stateDir');

const MAX_BACKUPS = 10;
const CCFLEET_DIR = path.resolve(__dirname, '..');

async function exists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function listJsonl(dir) {
  const out = [];
  async function walk(d, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  }
  await walk(dir, 0);
  return out;
}

// Splits a byte stream on \n only. readline also splits on U+2028 and U+2029,
// which JSON leaves unescaped inside strings, so it would break such a line
// in two.
async function* linesOf(input) {
  let rest = '';
  for await (const chunk of input) {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop();
    yield* parts.map((p) => `${p}\n`);
  }
  if (rest) yield rest;
}

// Replaces "<field>":"<old>" and "<field>":"<old>/…" in each line, for every
// old path. Returns the number of lines changed. File times are kept:
// `--continue` picks the newest transcript by modification time.
async function rewritePaths(file, oldDirs, newDir, field = 'cwd') {
  const esc = (p) => JSON.stringify(p).slice(1, -1);
  const swaps = oldDirs.flatMap((d) => ['"', '/'].map((end) => [`"${field}":"${esc(d)}${end}`, `"${field}":"${esc(newDir)}${end}`]));
  // One handle for stat and read, so both see the same file.
  const fh = await fs.open(file, 'r');
  const tmp = `${file}.ccfleet-rename.${randomBytes(4).toString('hex')}.tmp`;
  let output;
  try {
    const st = await fh.stat();
    let changed = 0;
    output = await fs.open(tmp, 'wx', st.mode & 0o777);
    async function* rewritten() {
      for await (const line of linesOf(fh.createReadStream({ encoding: 'utf8', autoClose: false, start: 0 }))) {
        const next = swaps.reduce((l, [from, to]) => l.split(from).join(to), line);
        if (next !== line) changed += 1;
        yield next;
      }
    }
    await pipeline(rewritten(), output.createWriteStream({ encoding: 'utf8' }));
    if (changed === 0) return 0;
    await fs.utimes(tmp, st.atime, st.mtime);
    await fs.rename(tmp, file);
    return changed;
  } finally {
    await fh.close();
    if (output) await output.close().catch(() => {}); // the stream has usually closed it
    await fs.rm(tmp, { force: true });
  }
}

// Moves the old paths' entry to projects[newDir] in ~/.claude.json, and
// updates the list of local clones Claude keeps per GitHub repo. Claude
// processes write this file too, so the read-modify-write is kept short and
// the file is replaced atomically.
async function moveClaudeJsonEntry(claudeJson, oldDirs, newDir) {
  let raw;
  try {
    raw = await fs.readFile(claudeJson, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
  const config = JSON.parse(raw);
  if (!config || typeof config !== 'object' || !config.projects || typeof config.projects !== 'object') return false;
  const projects = new Map(Object.entries(config.projects));
  const known = oldDirs.filter((d) => projects.has(d));
  if (!known.length) return false;
  projects.set(newDir, projects.get(known[0]));
  for (const d of known) projects.delete(d);
  config.projects = Object.fromEntries(projects);
  if (config.githubRepoPaths && typeof config.githubRepoPaths === 'object') {
    config.githubRepoPaths = Object.fromEntries(Object.entries(config.githubRepoPaths).map(([repo, paths]) => [
      repo,
      Array.isArray(paths) ? [...new Set(paths.map((p) => (oldDirs.includes(p) ? newDir : p)))] : paths,
    ]));
  }
  const st = await fs.stat(claudeJson);
  const tmp = `${claudeJson}.ccfleet.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(config, null, 2), { mode: st.mode & 0o777 });
  await fs.rename(tmp, claudeJson);
  return true;
}

async function pruneBackups(backupRoot) {
  let names;
  try {
    names = (await fs.readdir(backupRoot)).sort();
  } catch {
    return;
  }
  for (const name of names.slice(0, Math.max(0, names.length - MAX_BACKUPS))) {
    await fs.rm(path.join(backupRoot, name), { recursive: true, force: true });
  }
}

// Checks that can fail before anything is touched. Returns the folders with
// symlinks above them resolved.
async function preflight({ oldDir, newDir, claudeHome, ccfleetDir = CCFLEET_DIR }) {
  if (path.dirname(oldDir) !== path.dirname(newDir)) throw codedError('RENAME_INVALID', 'a project can only be renamed within its root');
  if (!(await exists(oldDir))) throw codedError('PROJECT_NOT_FOUND', 'project not found');
  if ((await fs.lstat(oldDir)).isSymbolicLink()) throw codedError('RENAME_INVALID', 'this project is a symlink; rename the folder it points to by hand');
  if (await exists(newDir)) throw codedError('RENAME_TARGET_EXISTS', `"${path.basename(newDir)}" already exists in this root`);
  const parent = await fs.realpath(path.dirname(oldDir));
  const realOld = path.join(parent, path.basename(oldDir));
  if (isInside(ccfleetDir, realOld)) throw codedError('RENAME_INVALID', 'ccfleet runs from this folder, so renaming it would break its service; move it by hand');
  const realNew = path.join(parent, path.basename(newDir));
  const newHistory = path.join(claudeHome, 'projects', encodeProjectPath(realNew));
  const oldHistory = path.join(claudeHome, 'projects', encodeProjectPath(realOld));
  if (newHistory !== oldHistory && (await exists(newHistory))) {
    throw codedError('RENAME_HISTORY_EXISTS', `Claude already has history for "${path.basename(newDir)}"; move or delete ${newHistory} first`);
  }
  return { realOld, realNew, oldHistory, newHistory };
}

async function renameProject({ oldDir, newDir, claudeHome, claudeJson, backupRoot, logger }) {
  const { realOld, realNew, oldHistory, newHistory } = await preflight({ oldDir, newDir, claudeHome });
  const oldDirs = [...new Set([realOld, oldDir])];
  const promptHistory = path.join(claudeHome, 'history.jsonl');
  const historyMoves = oldHistory !== newHistory && (await exists(oldHistory));

  // Back up first: ~/.claude.json and every transcript (clones on APFS, so
  // cheap even for large histories).
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupRoot, `${stamp}-${path.basename(oldDir).slice(0, 64)}`);
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  if (await exists(claudeJson)) await fs.copyFile(claudeJson, path.join(backupDir, 'claude.json'), fsSync.constants.COPYFILE_FICLONE);
  if (await exists(promptHistory)) await fs.copyFile(promptHistory, path.join(backupDir, 'history.jsonl'), fsSync.constants.COPYFILE_FICLONE);
  const transcripts = historyMoves ? await listJsonl(oldHistory) : [];
  const times = new Map();
  for (const file of transcripts) {
    const dest = path.join(backupDir, 'history', path.relative(oldHistory, file));
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    times.set(file, await fs.stat(file));
    await fs.copyFile(file, dest, fsSync.constants.COPYFILE_FICLONE);
  }

  const undo = [];
  const result = { backup_dir: backupDir, history_moved: false, transcripts_updated: 0, claude_json_updated: false };
  try {
    await fs.rename(oldDir, newDir);
    undo.push(() => fs.rename(newDir, oldDir));

    if (historyMoves) {
      await fs.rename(oldHistory, newHistory);
      undo.push(async () => {
        // Put the original transcripts back, then the folder.
        for (const file of transcripts) {
          const rel = path.relative(oldHistory, file);
          await fs.copyFile(path.join(backupDir, 'history', rel), path.join(newHistory, rel));
          await fs.utimes(path.join(newHistory, rel), times.get(file).atime, times.get(file).mtime);
        }
        await fs.rename(newHistory, oldHistory);
      });
      result.history_moved = true;
      for (const file of transcripts) {
        const moved = path.join(newHistory, path.relative(oldHistory, file));
        if ((await rewritePaths(moved, oldDirs, realNew)) > 0) result.transcripts_updated += 1;
      }
    }

    if (await exists(promptHistory)) {
      // Other sessions append to this file, so undo edits it rather than
      // restoring a copy.
      undo.push(() => rewritePaths(promptHistory, [realNew], realOld, 'project'));
      await rewritePaths(promptHistory, oldDirs, realNew, 'project');
    }

    result.claude_json_updated = await moveClaudeJsonEntry(claudeJson, oldDirs, realNew);
  } catch (err) {
    for (const step of undo.reverse()) {
      try {
        await step();
      } catch (undoErr) {
        if (logger) logger.error({ event: 'rename_rollback_failed', code: undoErr.code, backup_dir: backupDir }, 'rename rollback step failed; restore from the backup');
      }
    }
    throw codedError('RENAME_FAILED', `rename failed and was rolled back (${err.code || err.message}); backup in ${backupDir}`, err);
  }
  await pruneBackups(backupRoot);
  return result;
}

module.exports = { moveClaudeJsonEntry, preflight, renameProject, rewritePaths };
