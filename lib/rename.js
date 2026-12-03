'use strict';

// Renames a project folder and moves what Claude Code keys by its path:
// the history folder under ~/.claude/projects/, the `cwd` recorded in each
// transcript line (so `claude --continue` still finds the conversation), and
// the project's entry in ~/.claude.json. Everything touched is backed up
// first, and a failure part-way undoes the steps already done.
//
// ccfleet's own state (autostart, settings, schedules) is moved by the
// caller, which owns those stores.

const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const readline = require('readline');
const { randomBytes } = require('crypto');
const { encodeProjectPath } = require('./claude');
const { codedError } = require('./stateDir');

const MAX_BACKUPS = 10;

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

// Replaces "cwd":"<old>" and "cwd":"<old>/…" in each line. Returns the
// number of lines changed. File times are kept: `--continue` picks the
// newest transcript by modification time.
async function rewriteCwd(file, oldDir, newDir) {
  const oldEsc = JSON.stringify(oldDir).slice(1, -1);
  const newEsc = JSON.stringify(newDir).slice(1, -1);
  const exact = `"cwd":"${oldEsc}"`;
  const prefix = `"cwd":"${oldEsc}/`;
  // One handle for stat, read and the trailing-byte check, so they all see
  // the same file.
  const fh = await fs.open(file, 'r');
  const st = await fh.stat();
  const tmp = `${file}.ccfleet-rename.${randomBytes(4).toString('hex')}.tmp`;
  let changed = 0;
  const input = fh.createReadStream({ encoding: 'utf8', autoClose: false, start: 0 });
  const output = fsSync.createWriteStream(tmp, { mode: st.mode & 0o777 });
  try {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let first = true;
    for await (const line of rl) {
      let next = line;
      if (line.includes(exact) || line.includes(prefix)) {
        next = line.split(exact).join(`"cwd":"${newEsc}"`).split(prefix).join(`"cwd":"${newEsc}/`);
        changed += 1;
      }
      if (!output.write((first ? '' : '\n') + next)) await new Promise((r) => { output.once('drain', r); });
      first = false;
    }
    // Keep a trailing newline if the file had one.
    const tail = Buffer.alloc(1);
    if (st.size > 0) await fh.read(tail, 0, 1, st.size - 1);
    if (st.size > 0 && tail[0] === 0x0a) output.write('\n');
    await new Promise((resolve, reject) => { output.end((err) => (err ? reject(err) : resolve())); });
    await fh.close();
    if (changed === 0) {
      await fs.rm(tmp, { force: true });
      return 0;
    }
    await fs.rename(tmp, file);
    await fs.utimes(file, st.atime, st.mtime);
    return changed;
  } catch (err) {
    output.destroy();
    input.destroy();
    await fh.close().catch(() => {});
    await fs.rm(tmp, { force: true });
    throw err;
  }
}

// Moves projects[oldDir] to projects[newDir] in ~/.claude.json. Claude
// processes write this file too, so the read-modify-write is kept short and
// the file is replaced atomically.
async function moveClaudeJsonEntry(claudeJson, oldDir, newDir) {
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
  if (!projects.has(oldDir)) return false;
  projects.set(newDir, projects.get(oldDir));
  projects.delete(oldDir);
  config.projects = Object.fromEntries(projects);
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

// Checks that can fail before anything is touched.
async function preflight({ oldDir, newDir, claudeHome }) {
  if (path.dirname(oldDir) !== path.dirname(newDir)) throw codedError('RENAME_INVALID', 'a project can only be renamed within its root');
  if (!(await exists(oldDir))) throw codedError('PROJECT_NOT_FOUND', 'project not found');
  if (await exists(newDir)) throw codedError('RENAME_TARGET_EXISTS', `"${path.basename(newDir)}" already exists in this root`);
  const newHistory = path.join(claudeHome, 'projects', encodeProjectPath(newDir));
  const oldHistory = path.join(claudeHome, 'projects', encodeProjectPath(oldDir));
  if (newHistory !== oldHistory && (await exists(newHistory))) {
    throw codedError('RENAME_HISTORY_EXISTS', `Claude already has history for "${path.basename(newDir)}"; move or delete ${newHistory} first`);
  }
}

async function renameProject({ oldDir, newDir, claudeHome, claudeJson, backupRoot, logger }) {
  await preflight({ oldDir, newDir, claudeHome });
  const oldHistory = path.join(claudeHome, 'projects', encodeProjectPath(oldDir));
  const newHistory = path.join(claudeHome, 'projects', encodeProjectPath(newDir));
  const historyMoves = oldHistory !== newHistory && (await exists(oldHistory));

  // Back up first: ~/.claude.json and every transcript (clones on APFS, so
  // cheap even for large histories).
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupRoot, `${stamp}-${path.basename(oldDir).slice(0, 64)}`);
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  if (await exists(claudeJson)) await fs.copyFile(claudeJson, path.join(backupDir, 'claude.json'), fsSync.constants.COPYFILE_FICLONE);
  const transcripts = historyMoves ? await listJsonl(oldHistory) : [];
  for (const file of transcripts) {
    const dest = path.join(backupDir, 'history', path.relative(oldHistory, file));
    await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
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
        }
        await fs.rename(newHistory, oldHistory);
      });
      result.history_moved = true;
      for (const file of transcripts) {
        const moved = path.join(newHistory, path.relative(oldHistory, file));
        if ((await rewriteCwd(moved, oldDir, newDir)) > 0) result.transcripts_updated += 1;
      }
    }

    result.claude_json_updated = await moveClaudeJsonEntry(claudeJson, oldDir, newDir);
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

module.exports = { moveClaudeJsonEntry, preflight, renameProject, rewriteCwd };
