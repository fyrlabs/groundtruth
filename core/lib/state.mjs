// Atomic, schema-versioned run state.
//
// Two properties matter more than anything else here:
//   1. A crash mid-write must never leave corrupt state (write tmp + rename).
//   2. Resuming must find the actual agent payloads, not just a "done" marker. A ✅ whose
//      payload is gone is a silent lie, and it is the failure mode this file exists to prevent.

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUN_STAGES, STAGE_AGENTS } from './agents.mjs';
import { paths, repoStateDir, stateRoot } from './paths.mjs';
import { currentSession, guardSession, sessionsDir } from './session.mjs';

export const SCHEMA_VERSION = 2;

const STATUSES = ['IDLE', 'STARTED', 'AWAITING_APPROVAL', 'IN_ANALYSIS', 'RECONCILING', 'COMPLETE', 'FAILED'];
// 'profile' is the reconcile stage's stage name: write-payload and every payload path use it, and it
// is the stage that carries the reconciler's output. It was previously listed as 'reconcile', which
// nothing ever wrote — so repoProgress never counted a finished repo complete and every resume redid
// the most expensive stage in the pipeline. Found by running a real resume against live state.
const STAGES = ['clone', 'drift', 'dependencies', 'analysis', 'technical', 'community', 'conflicts', 'spotcheck', 'profile', 'render'];

export function activeRunDir() {
  const dir = join(paths.runsDir(), 'active');
  return existsSync(join(dir, 'state.json')) ? dir : null;
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// Atomic on POSIX: rename over an existing path is a single syscall. Readers never observe a
// half-written file, so an interrupted run is always recoverable from the previous good state.
export function writeJson(file, value) {
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

// Three verifiers finish at about the same time, and each one's result is recorded by a process of its own that
// reads a file, changes it and writes it back. Without this the last writer wins and a finished stage vanishes.
// A directory, because creating one is atomic everywhere.
let held = 0;
export function withLock(fn) {
  if (held) return fn();
  mkdirSync(stateRoot(), { recursive: true });
  const lock = join(stateRoot(), '.lock');
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Whoever held it is gone: nothing done under this lock takes seconds.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 10000) rmSync(lock, { recursive: true, force: true });
      } catch { /* released in between */ }
      if (Date.now() > deadline) throw new Error(`could not lock ${lock}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  held += 1;
  try {
    return fn();
  } finally {
    held -= 1;
    rmSync(lock, { recursive: true, force: true });
  }
}

export function emptyState() {
  return {
    schema_version: SCHEMA_VERSION,
    run_id: null,
    status: 'IDLE',
    started: null,
    updated: null,
    heartbeat: null,
    targets: [],
    new_repos: [],
    known_repos: [],
    discovery: { ran: false, at: null },
    approval: { required: false, at: null },
    queue: {},
    errors: [],
    next_step: 'Run /groundtruth:analyze with GitHub URLs, or with no arguments for discovery mode.',
  };
}

export function loadState() {
  const dir = activeRunDir();
  return dir ? readJson(join(dir, 'state.json'), emptyState()) : emptyState();
}

export function saveState(state) {
  const dir = activeRunDir() || join(paths.runsDir(), 'active');
  mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  state.updated = now;
  state.heartbeat = now;
  writeJson(join(dir, 'state.json'), { ...state, schema_version: SCHEMA_VERSION });
  return state;
}

export function updateState(fn) {
  return withLock(() => {
    const state = loadState();
    return saveState(fn(state) || state);
  });
}

// Runs are numbered from what exists on disk — archived runs plus the active one. An LLM
// incrementing a counter produces duplicate ids under parallel runs; the filesystem cannot.
function nextRunId() {
  const day = new Date().toISOString().slice(0, 10);
  const prefix = `groundtruth-${day}-`;
  let max = 0;
  const consider = (runId) => {
    if (typeof runId !== 'string' || !runId.startsWith(prefix)) return;
    const n = Number.parseInt(runId.slice(prefix.length), 10);
    if (Number.isFinite(n) && n > max) max = n;
  };

  for (const name of existsSync(paths.runsDir()) ? readdirSync(paths.runsDir()) : []) {
    if (name === 'active') {
      // The active run's id lives inside its state file, not its directory name.
      consider(readJson(join(paths.runsDir(), 'active', 'state.json'), {})?.run_id);
    } else {
      consider(name);
    }
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

// Called by every step that moves a run forward. The guards cover the session that takes the step, and no other.
export function guardThisSession() {
  if (!currentSession()) return; // a terminal of the user's own: no hooks there either
  if (!guardSession({ root: stateRoot(), run: true })) {
    process.stderr.write(`warning: could not write to ${sessionsDir()}, so the hooks that guard a check stay off in this session\n`);
  }
}

export function startRun({ targets = [], newRepos = [], knownRepos = [], discoveryRan = false } = {}) {
  const runId = nextRunId();
  // The active run lives at a stable path so every reader (including `state.mjs show`) finds it
  // without first resolving a pointer. Prior runs are archived by id rather than deleted, so an
  // interrupted run's state is still recoverable after the next run starts.
  mkdirSync(paths.runsDir(), { recursive: true });
  const previous = activeRunDir();
  const previousState = previous ? readJson(join(previous, 'state.json'), null) : null;
  if (previous && previousState?.run_id) {
    const archive = join(paths.runsDir(), previousState.run_id);
    if (existsSync(archive)) rmSync(archive, { recursive: true, force: true });
    renameSync(previous, archive);
  }
  const dir = join(paths.runsDir(), 'active');
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, 'state.json'), {
    ...emptyState(),
    run_id: runId,
    status: 'STARTED',
    started: new Date().toISOString(),
    updated: new Date().toISOString(),
    heartbeat: new Date().toISOString(),
    targets,
    new_repos: newRepos,
    known_repos: knownRepos,
    discovery: { ran: discoveryRan, at: discoveryRan ? new Date().toISOString() : null },
    next_step: 'Clone new repos, then drift-check known repos.',
  });

  return { ...emptyState(), run_id: runId, status: 'STARTED', targets, new_repos: newRepos, known_repos: knownRepos };
}

export function readManifest(key) {
  return readJson(join(repoStateDir(key), 'manifest.json'), null);
}

// Results describe one commit. Moving to another one puts them aside under history/<commit>, whole and
// readable, so that nothing from the old commit can be mistaken for the new one's: not a payload, not a
// finished stage, and not the read log, whose entries would otherwise let a verdict cite a file that was
// only ever read before it changed.
export function archiveRepoState(key) {
  const dir = repoStateDir(key);
  if (!existsSync(dir)) return null;
  const entries = readdirSync(dir).filter((name) => name !== 'history');
  if (!entries.length) return null;
  const label = String(readManifest(key)?.sha || 'unknown').slice(0, 12);
  let target = join(dir, 'history', label);
  for (let n = 2; existsSync(target); n += 1) target = join(dir, 'history', `${label}-${n}`);
  mkdirSync(target, { recursive: true });
  for (const name of entries) renameSync(join(dir, name), join(target, name));
  updateState((state) => {
    if (state.queue[key]) state.queue[key] = {};
    return state;
  });
  return target;
}

// The model that was set for the stage's agent when this run started. Kept with the result, because the next run may
// have another one. It is a setting and not a fact: a session that does not offer the model runs something else, and
// a report once named two models that had never been used. What the host says it ran is `ran_on`.
function modelFor(stage) {
  const agent = STAGE_AGENTS[stage];
  const models = loadState().models;
  if (!agent || !models) return null;
  const { tiers } = readJson(join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'config', 'models.json'), { tiers: {} });
  const tier = Object.keys(tiers).find((t) => tiers[t].used_by.includes(agent));
  return models[tier] || null;
}

export function setRepoStage(key, stage, value, detail = null, { ranOn = null } = {}) {
  withLock(() => {
    const dir = repoStateDir(key);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'stages.json');
    const stages = readJson(file, {});
    const model = value === 'done' ? modelFor(stage) : null;
    stages[stage] = { value, detail, sha: readManifest(key)?.sha ?? null, at: new Date().toISOString(), ...(model ? { model } : {}), ...(ranOn ? { ran_on: String(ranOn).slice(0, 100) } : {}) };
    writeJson(file, stages);
    updateState((state) => {
      state.queue[key] = { ...(state.queue[key] || {}), [stage]: value };
      return state;
    });
  });
}

export function readRepoStage(key) {
  return readJson(join(repoStateDir(key), 'stages.json'), {});
}

// Discovery and triage are about a run, so they have no repository folder.
function payloadFile(key, stage) {
  return RUN_STAGES.includes(stage) ? join(stateRoot(), `${stage}.json`) : join(repoStateDir(key), `${stage}.json`);
}

export function readPayload(key, stage) {
  return readJson(payloadFile(key, stage), null);
}

// Store a validated result. Returns the file it went to.
export function writeResult(key, stage, value, { ranOn = null } = {}) {
  const file = payloadFile(key, stage);
  writeJson(file, value);
  if (stage === 'discovery') {
    updateState((state) => {
      state.discovery = { ran: true, at: new Date().toISOString() };
      return state;
    });
  } else if (!RUN_STAGES.includes(stage)) {
    setRepoStage(key, stage, 'done', null, { ranOn });
  }
  return file;
}

// A stage counts as done only when its payload exists and was written for the commit now recorded.
// Status alone is how the pipeline used to claim success over a lost result, and status without a
// commit is how it kept calling a stage done after the code underneath it had changed. A stage written
// before commits were stamped carries none, so it does not match and is redone once.
export function repoProgress(key) {
  const stages = readRepoStage(key);
  const sha = readManifest(key)?.sha ?? null;
  const current = (s) => (stages[s]?.sha ?? null) === sha;
  const done = STAGES.filter((s) => stages[s]?.value === 'done' && current(s) && (s === 'clone' || s === 'drift' || readPayload(key, s) !== null));
  return { stages, complete: STAGES.filter((s) => done.includes(s)) };
}

export function logError(key, stage, message) {
  updateState((state) => {
    state.errors.push({ repo: key, stage, message: String(message), at: new Date().toISOString() });
    return state;
  });
}

export function nextStepFor(state) {
  if (state.status === 'IDLE') return 'Start a run: /groundtruth:analyze <url> or /groundtruth:analyze with no arguments for discovery.';
  // A run waits here from `start` until `approve`. Without this line it fell through to "Complete", so a
  // session that resumed one skipped the whole analysis.
  if (state.status === 'STARTED') return 'Clone and drift-check the targets if that is not done, show the approval checkpoint, then: state.mjs approve';
  if (state.status === 'AWAITING_APPROVAL') return 'Ask the user to approve the analysis queue, then: state.mjs approve';
  if (state.status === 'IN_ANALYSIS') return 'Dispatch the analysis stages for each queued repo (see skills/analyze/SKILL.md Step 5).';
  if (state.status === 'RECONCILING') return 'Dispatch the meta-reconciler per repo, then render.mjs <owner.repo>.';
  if (state.status === 'FAILED') return 'Show the errors and ask whether to retry or skip the failed stage.';
  return 'Complete — start a new run or re-render with render.mjs --all.';
}

export { STATUSES, STAGES, stateRoot };