// Which Claude Code session is running a check, and since when.
//
// The host runs this plugin's hooks in every session that has the plugin. Without an answer to "is this session
// running a check?" the guards refused `git push` in projects that had never heard of groundtruth.
//
// The answer is one small file per session, under the user's cache and not in the project, so that it does not
// depend on which folder the shell is in. The host gives the same session id to hooks (`session_id`) and to
// shell commands (`CLAUDE_CODE_SESSION_ID`). What turns the guards on: the analyze skill, the scripts that move a
// run forward, and an agent of this pipeline starting. What turns them off is deliberately narrower, because the
// session that runs a check also reads what the agents say about a hostile repository:
//
//   - a message from a person, once the run is finished, or once nothing has happened in it for IDLE_MS
//   - EXPIRES_MS without any sign of the run, so that a crash cannot leave a session guarded for good
//
// Nothing a command or an agent does turns them off, `state.mjs finish` included.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MINUTE = 60 * 1000;
export const IDLE_MS = 30 * MINUTE;
export const EXPIRES_MS = 12 * 60 * MINUTE;

export const sessionsDir = () => join(homedir(), '.cache', 'groundtruth', 'sessions');
export const currentSession = () => process.env.CLAUDE_CODE_SESSION_ID || null;
// Hashed, because the id becomes a file name and arrives from outside.
const fileOf = (id) => join(sessionsDir(), `${createHash('sha256').update(String(id)).digest('hex').slice(0, 32)}.json`);

// Milliseconds since the run last showed a sign of life. The file's own time, so that saying "still alive" is one
// system call and two hooks doing it at once cannot lose each other's change.
const quietFor = (id) => {
  try {
    return Date.now() - statSync(fileOf(id)).mtimeMs;
  } catch {
    return Infinity;
  }
};

export function readSession(id = currentSession()) {
  if (!id) return null;
  try {
    return JSON.parse(readFileSync(fileOf(id), 'utf8'));
  } catch {
    return null;
  }
}

export function isGuarded(id = currentSession()) {
  const record = readSession(id);
  return Boolean(record && !record.lifted && quietFor(id) < EXPIRES_MS);
}

function write(id, record) {
  mkdirSync(sessionsDir(), { recursive: true });
  const tmp = `${fileOf(id)}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(record)}\n`, 'utf8');
  renameSync(tmp, fileOf(id));
}

// Turn the guards on for a session, or note that its run is still going. `run` says the session is running a check
// and not only an agent that someone started by hand. Returns false when it could not be recorded.
export function guardSession({ root, run = false } = {}, id = currentSession()) {
  if (!id) return false;
  try {
    const on = isGuarded(id);
    const old = readSession(id);
    // A run that went quiet and now goes on is the same run.
    const known = old && (on || (old.root && runIsLive(old.root))) ? old : {};
    // The run knows where it keeps its state. An agent only knows which folder the shell is in.
    const next = { root: (run ? root ?? known.root : known.root ?? root) ?? null, run: Boolean(known.run || run) };
    if (on && known.root === next.root && known.run === next.run) {
      const now = new Date();
      utimesSync(fileOf(id), now, now);
    } else {
      write(id, next);
      sweep();
    }
    return true;
  } catch {
    return false;
  }
}

// Records nobody will read again.
function sweep() {
  for (const name of readdirSync(sessionsDir())) {
    const file = join(sessionsDir(), name);
    try {
      if (Date.now() - statSync(file).mtimeMs > 14 * 24 * 60 * MINUTE) rmSync(file, { force: true });
    } catch { /* another session removed it */ }
  }
}

// A run that has been started and not finished. Read directly, because state.mjs needs the state folder and the
// state folder is found through this module.
export function runIsLive(root) {
  try {
    const { status } = JSON.parse(readFileSync(join(root, 'runs', 'active', 'state.json'), 'utf8'));
    return !['IDLE', 'COMPLETE'].includes(status);
  } catch {
    return false;
  }
}

// A person has written. The only way the guards go off before they expire.
export function personWrote(id = currentSession()) {
  const record = readSession(id);
  if (!record || record.lifted) return;
  if (record.run && record.root && runIsLive(record.root) && quietFor(id) < IDLE_MS) return;
  const at = statSync(fileOf(id)).mtime;
  write(id, { ...record, lifted: true });
  utimesSync(fileOf(id), at, at);
}

// Where this session's run keeps its state, whatever folder the shell is in now. A run whose guards went off for
// want of activity is still that session's run until it is finished or another one is started.
export function sessionRoot(id = currentSession()) {
  const record = readSession(id);
  if (!record?.run || !record.root || !existsSync(join(record.root, 'runs'))) return null;
  return isGuarded(id) || runIsLive(record.root) ? record.root : null;
}

// Before a new run: a run that this session has left behind must not decide where the new one goes.
export function forgetLeftRun(id = currentSession()) {
  if (id && readSession(id) && !isGuarded(id)) rmSync(fileOf(id), { force: true });
}
