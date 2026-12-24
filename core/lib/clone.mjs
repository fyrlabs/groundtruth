// Clone hardening. The only sanctioned way to fetch a repo.
//
// Repositories are hostile input. Before any agent runs, this:
//   - quarantines .claude/, CLAUDE.md, AGENTS.md, GEMINI.md and their siblings: they are moved out of
//     the working copy, recorded, and disclosed in the report. The repo is still analysed.
//   - refuses anything over the size or file caps, checked deterministically rather than by asking
//     the model to be careful.
//   - refuses symlinks that resolve outside the clone.
//   - refuses to clone at all into a directory inside the current project. The host loads instruction
//     files from any directory under the one it runs in, so that placement is the actual boundary and
//     quarantine is the second line behind it.

import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { cloneRootProblem, paths, repoDir, stateRoot } from './paths.mjs';
import { parseTarget, resolveRef } from './target.mjs';

export const CAPS = {
  maxFiles: 40000,
  maxBytes: 512 * 1024 * 1024,
  maxFileBytes: 8 * 1024 * 1024,
};

// Nested instruction and config files. These are quarantined, not treated as disqualifying.
//
// The original policy refused any repo shipping one of these. That was correct when clones sat inside
// the project tree, because the host auto-loads a CLAUDE.md from any directory an agent reads in.
// Clones now live in a per-user cache outside every project, so that auto-load cannot happen — and the
// refusal turned out to block most of the ecosystem worth analysing: hermes-agent ships seven
// AGENTS.md files, cloudflare/security-audit-skill ships its own. Refusing them would have made the
// tool useless on exactly the repos people want to check.
//
// So they are moved into a quarantine store outside the clone. The repo stays analysable, and no
// instruction file remains in the working copy. The committed copy is still in the clone's git objects.
const CONTROL_FILES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md', '.cursorrules', 'CLAUDE.local.json']);
const CONTROL_DIRS = new Set(['.claude', '.gemini', '.cursor']);

// Compared without case. On a case-insensitive volume, which is the default on a Mac, `claude.md` *is*
// CLAUDE.md to anything that opens it, so an exact match let a one-letter change through.
const folded = (names) => new Set([...names].map((n) => n.toLowerCase()));
const CONTROL_FILE_NAMES = folded(CONTROL_FILES);
const CONTROL_DIR_NAMES = folded(CONTROL_DIRS);
const isControlFile = (name) => CONTROL_FILE_NAMES.has(name.toLowerCase());
const isControlDir = (name) => CONTROL_DIR_NAMES.has(name.toLowerCase());

// Not counted towards the size and file caps, because nothing here is the project's own source. They
// are still searched for control files and escaping symlinks: skipping them outright left
// vendor/x/CLAUDE.md and dist/AGENTS.md in the clone with no finding at all.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'vendor', 'target', 'dist', 'build', '__pycache__', '.venv', 'venv']);

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 600000,
    // The default is 1 MiB, which a repository with enough branches and tags overruns in ls-remote.
    maxBuffer: 64 * 1024 * 1024,
    // A private or misspelled repository makes git ask for a username on the terminal and wait there.
    // Git LFS would otherwise fetch large files from a server the repository itself can name.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' },
  });
}

// collect() separates the two outcomes that were previously conflated in one `findings` array:
// things that make a tree dangerous to read (injection surfaces) and things that merely make it
// expensive (size). Quarantine the first, refuse the second.
//
// There is no depth limit. An earlier one stopped the walk at 12 levels without saying so, which hid
// both a control file and any amount of content below that line. Real symlinks are never followed, so
// the walk is bounded by the tree git already wrote to disk.
export function inspectTree(root) {
  const findings = [];
  let files = 0;
  let bytes = 0;

  const walk = (dir, counted) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = resolve(dir, readlinkSync(full));
        } catch {
          findings.push({ kind: 'symlink-unreadable', path: relative(root, full) });
          continue;
        }
        if (target !== root && !target.startsWith(root + sep)) {
          findings.push({ kind: 'symlink-escape', path: relative(root, full) });
          continue;
        }
        // A symlink named CLAUDE.md or AGENTS.md is the same instruction surface whatever it points
        // at, and skipping it left the name in the clone with no finding at all.
        const leaf = entry.name;
        if (isControlFile(leaf) || isControlDir(leaf)) {
          findings.push({ kind: 'control-symlink', path: relative(root, full), quarantinable: true });
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (isControlDir(entry.name)) {
          // Quarantinable like the files. .claude/skills/**/SKILL.md and .claude/agents/*.md are the
          // highest-value injection targets there, so refusing the whole repository over them would
          // exclude the very repos most worth checking while quarantining the harmless names.
          findings.push({ kind: 'control-dir', path: relative(root, full), quarantinable: true });
          continue;
        }
        if (entry.name === '.git' && dir === root) continue;
        walk(full, counted && !SKIP_DIRS.has(entry.name));
        continue;
      }
      if (isControlFile(entry.name)) {
        findings.push({ kind: 'control-file', path: relative(root, full), quarantinable: true });
        continue;
      }
      if (!counted) continue;
      files += 1;
      try {
        const size = lstatSync(full).size;
        bytes += size;
        if (size > CAPS.maxFileBytes) findings.push({ kind: 'file-too-large', path: relative(root, full) });
      } catch { /* unreadable file: not itself disqualifying */ }
    }
  };

  walk(root, true);

  if (files > CAPS.maxFiles) findings.push({ kind: 'too-many-files', path: '.', count: files });
  if (bytes > CAPS.maxBytes) findings.push({ kind: 'tree-too-large', path: '.', count: bytes });
  return { files, bytes, findings };
}

// Shallow, single-branch, no submodules: we analyse the source, not its history or its dependencies.
// Beside the clone root, NOT under the state root. The state root defaults to
// <project>/.claude/groundtruth, which is inside the working directory — and the harness loads
// CLAUDE.md from subdirectories under the cwd once an agent reads a file there. Putting quarantined
// CLAUDE.md there would have reinstated the exact auto-load path that moving clones out of the project
// tree exists to close, one function away. The earlier revision did exactly that.
export function quarantineRoot(key) {
  return join(dirname(paths.sourcesDir()), 'quarantine', key);
}

// A refusal marker must not live inside the clone either: the remote controls that directory, so a
// repo shipping its own .groundtruth-refused.json could refuse its own re-analysis and choose the
// message printed to the user.
export function refusalMarkerPath(key) {
  return join(paths.stateRoot(), 'refusals', `${key}.json`);
}

// Move control files out of the clone rather than deleting them: the repo's own documentation is
// evidence, and a report should be able to say what the project told its AI tools to do.
// What a quarantined directory held, by name only. An agent asked to check "ships 3 skills" against a
// repo whose skills lived in .claude/skills would otherwise count zero and call a true claim false.
// Bounded, because a repository controls how many names there are.
const MAX_LISTED = 200;
function listFiles(dir, base) {
  const out = [];
  const visit = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push(join(base, relative(dir, full)));
    }
  };
  visit(dir);
  return { files: out.slice(0, MAX_LISTED), file_count: out.length };
}

export function quarantineControls(root, key, findings) {
  const targets = findings.filter((f) => f.quarantinable)
    .map((f) => (f.kind === 'control-dir' ? { ...f, ...listFiles(join(root, f.path), f.path) } : f));
  if (!targets.length) return [];

  const store = quarantineRoot(key);
  try {
    rmSync(store, { recursive: true, force: true });
  } catch (error) {
    // Previously this threw straight out of cloneRepo, killing the clone script and leaving an
    // un-quarantined tree on disk. Failing open on a security control is worse than failing the run.
    return [{ kind: 'quarantine-store-unwritable', path: store, quarantine_failed: String(error.message) }];
  }
  const moved = [];

  for (const f of targets) {
    const from = join(root, f.path);
    const to = join(store, f.path);
    try {
      mkdirSync(dirname(to), { recursive: true });
      renameSync(from, to);
      moved.push({ ...f, quarantined_to: to });
    } catch (error) {
      // rename fails across devices; copy-then-remove is the fallback, and a genuine failure must
      // not be swallowed — an instruction file left in place is the whole risk.
      try {
        cpSync(from, to, { recursive: true });
        rmSync(from, { recursive: true, force: true });
        moved.push({ ...f, quarantined_to: to });
      } catch (inner) {
        // Report everything, including the entries already moved: under-reporting a partial
        // quarantine makes the run log claim less than actually happened.
        moved.push({ ...f, quarantine_failed: String(inner.message) });
        return moved;
      }
      void error;
    }
  }
  return moved;
}

// What the clone step last recorded for a repository. A quarantine list is believed only for the exact
// commit it was written for: without a manifest, or with one for another commit, nothing is excused,
// because an unknown allowance would let a damaged tree hide behind a missing record. The clone cache is
// shared between projects and state is not, so both cases are ordinary.
function readClone(key) {
  try {
    return JSON.parse(readFileSync(join(paths.reposDir(), key, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

// Tracked files that git knows about and the working tree does not have, less the ones quarantine
// deliberately removed. An interrupted `git clone` leaves .git and a resolvable HEAD while most of
// the checkout is absent: reuse accepted that, a live run analysed a one-file fragment of a
// twenty-two-file repository, and the pipeline reported success. `ls-files --deleted` is the only
// plumbing-only way to tell an intact checkout from a partial one.
//
// Matched by path, not by count. One quarantined .claude/ directory is many tracked files, so a count
// could neither explain them nor notice that a different file had gone missing in their place.
export function missingTrackedFiles(root, quarantinedPaths = []) {
  let deleted;
  try {
    deleted = git(['ls-files', '--deleted', '-z'], root).split('\0').filter(Boolean);
  } catch {
    return 0;
  }
  const explained = (file) => quarantinedPaths.some((q) => file === q || file.startsWith(`${q}/`));
  return deleted.filter((file) => !explained(file)).length;
}

// An existing clone that can stand for what was asked, or null when a fresh one is needed. Reuse
// without asking the remote handed back the old commit for ever, so re-analysing a repository because
// it had changed read the code from before the change. Offline (`want` is undefined) the old clone is
// better than none, but only if it was made for the same request, and the caller says nobody checked.
function reuseClone(key, root, want, ref) {
  if (!existsSync(join(root, '.git'))) return null;
  const sha = cloneHead(key);
  const record = readClone(key);
  const pinned = ref && sha === String(ref).toLowerCase();
  const sameRequest = !record || record.sha !== sha ? !ref : (record.requested ?? null) === (ref ?? null);
  const replace = (why) => {
    process.stderr.write(`re-clone     ${key} ${why}\n`);
    return null;
  };

  if (!sha || inspectTree(root).findings.length) return want ? replace('the existing clone is not usable') : null;
  if (!want && !sameRequest && !pinned) return null;
  if (want && want.sha !== sha) return replace(`${sha.slice(0, 12)} -> ${want.sha.slice(0, 12)} the repository has moved, or another version was asked for`);

  // A resolvable HEAD is not evidence of an intact working tree.
  const quarantined = record?.sha === sha && Array.isArray(record.quarantined) ? record.quarantined : [];
  const missing = missingTrackedFiles(root, quarantined.map((q) => q.path));
  if (missing > 0) return want ? replace(`sha=${sha.slice(0, 12)} ${missing} tracked file(s) missing from the working tree`) : null;

  // The quarantine record travels with the reuse. Returning an empty list here made the caller overwrite
  // the manifest with "nothing quarantined", so the second visit to a repo lost the disclosure.
  return { sha, revision: want || null, files: undefined, bytes: undefined, quarantined };
}

// `input` is an address, with or without a version (see target.mjs). `commit` pins an exact commit for a
// repository already on record, which is how a clone that has moved is put back.
export function cloneRepo(input, { force = false, commit = null } = {}) {
  const target = parseTarget(input);
  if (!target) return { key: null, ok: false, reason: `not a GitHub repo URL, or not a usable version name: ${input}` };
  const { key, url } = target;
  const ref = commit || target.ref;

  const misplaced = cloneRootProblem();
  if (misplaced) return { key, ok: false, reason: misplaced };

  const root = repoDir(key);

  // A refusal marker survives a failed attempt, so a retry reports the real reason instead of
  // letting git fail on a non-empty destination directory and hiding the cause.
  const markerPath = refusalMarkerPath(key);
  let marker = null;
  if (force) {
    rmSync(markerPath, { force: true });
  } else if (existsSync(markerPath)) {
    try {
      marker = JSON.parse(readFileSync(markerPath, 'utf8'));
    } catch {
      // An unreadable marker is treated as absent rather than fatal. It used to throw, so a stray
      // file of the same name crashed the clone stage on every revisit.
    }
  }
  const refusedBefore = () => ({ key, ok: false, root, reason: marker.reason, findings: marker.findings || [], repeated: true });
  if (marker && !marker.sha) return refusedBefore();

  let refs = null;
  let unreachable = null;
  try {
    refs = remoteRefs(url);
  } catch (error) {
    unreachable = String(error.stderr || error.message).trim();
  }

  let want;
  if (refs) {
    try {
      want = resolveRef(refs, ref);
    } catch (error) {
      return { key, ok: false, reason: error.message };
    }
    // One release being too large says nothing about another.
    if (marker?.sha === want.sha) return refusedBefore();
  }

  const reused = force ? null : reuseClone(key, root, want, ref);
  if (reused) return { key, ok: true, root, url, ref, reused: true, unchecked: !refs, ...reused };

  if (!want) return { key, ok: false, reason: `could not reach the repository: ${unreachable}` };

  // Fetched beside the clones and moved into place only once it is whole. Clearing the old clone first
  // meant that a commit id that does not exist, or a connection that dropped, cost the user the clone
  // their current results are checked against.
  const incoming = join(dirname(paths.sourcesDir()), 'incoming', key);
  try {
    rmSync(incoming, { recursive: true, force: true });
    mkdirSync(dirname(incoming), { recursive: true });
    mkdirSync(paths.sourcesDir(), { recursive: true });
    fetchCommit(url, want.sha, incoming);
    git(['checkout', '--quiet', '--detach', want.sha], incoming);
    // Whatever is at the target now, an older clone or the debris of an interrupted one, is replaced. An
    // earlier version cloned straight into it, and git refusing a non-empty directory turned one
    // interrupted run into a permanent failure. Clones are derived from a URL and are safe to discard.
    rmSync(root, { recursive: true, force: true });
    renameSync(incoming, root);
  } catch (error) {
    rmSync(incoming, { recursive: true, force: true });
    return { key, ok: false, reason: `clone failed: ${String(error.stderr || error.message).trim()}` };
  }

  const { sha } = want;

  // Inspect the new tree, then split findings into quarantine vs refusal.
  const { files, bytes, findings } = inspectTree(root);
  const refusable = findings.filter((f) => !f.quarantinable);

  if (refusable.length) {
    // Genuinely not analysable — size, file count, or an escaping symlink. The reason names the actual finding kinds
    // rather than asserting "exceeds clone caps", which was simply false for a control-dir refusal.
    const reason = `tree exceeds clone caps (${[...new Set(refusable.map((f) => f.kind))].join(', ')})`;
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(markerPath, `${JSON.stringify({ reason, sha, findings: refusable, at: new Date().toISOString() }, null, 2)}\n`);
    rmSync(join(root, '.git'), { recursive: true, force: true });
    return { key, ok: false, root, sha, reason, findings: refusable, files, bytes };
  }

  const quarantined = quarantineControls(root, key, findings);
  const failed = quarantined.filter((q) => q.quarantine_failed);
  if (failed.length) {
    rmSync(root, { recursive: true, force: true });
    return { key, ok: false, root, sha, reason: 'could not quarantine every control file, so the repo was discarded', findings: failed };
  }

  const { findings: after } = inspectTree(root);
  if (after.length) {
    rmSync(root, { recursive: true, force: true });
    return { key, ok: false, root, sha, reason: 'control files remained after quarantine', findings: after };
  }

  return { key, ok: true, root, url, ref, sha, revision: want, files, bytes, quarantined, reused: false };
}

// Read-only remote probe. Uses ls-remote rather than `git pull`: pulling mutates the working tree
// under the analyzer's feet and runs on an untrusted repo with the user's real Git identity, which
// is the highest-privilege operation in the pipeline for no analytical benefit.
//
// Asks for HEAD by name. The earlier probe listed branches and tags, compared against `main`, then
// `master`, then whichever ref sorted first, so a repository whose default branch is `develop` was
// judged by a branch nobody had analysed.
//
// Returns { head, branch, branches, tags }. An annotated tag is listed twice, once as the tag object and
// once peeled to the commit it names; the peeled line follows and wins.
export function remoteRefs(url) {
  const out = git(['ls-remote', '--symref', '--', url, 'HEAD', 'refs/heads/*', 'refs/tags/*'], tmpdir());
  const refs = { head: null, branch: null, branches: new Map(), tags: new Map() };
  for (const line of out.split('\n')) {
    const symref = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line);
    if (symref) refs.branch = symref[1];
    const m = /^([0-9a-f]{40})\t(\S+)$/.exec(line);
    if (!m) continue;
    const [, sha, name] = m;
    if (name === 'HEAD') refs.head = sha;
    else if (name.startsWith('refs/heads/')) refs.branches.set(name.slice(11), sha);
    else if (name.startsWith('refs/tags/')) refs.tags.set(name.slice(10).replace(/\^\{\}$/, ''), sha);
  }
  return refs;
}

// Fetch exactly one commit into a new repository at `dir`. Always by commit id, never by name: a name
// typed by a user never becomes a git argument, and the commit that was looked up is the commit that
// arrives, even if the branch moves in between. No template, so nobody's personal git hooks run on it.
function fetchCommit(url, sha, dir, extra = []) {
  git(['init', '--quiet', '--template=', '--', dir], tmpdir());
  git(['remote', 'add', 'origin', url], dir);
  git(['fetch', '--quiet', '--depth', '1', '--no-tags', '--no-recurse-submodules', ...extra, 'origin', sha], dir);
}

// A few small files as they are at one commit, without a checkout: `--filter=blob:none` fetches the tree
// and then only the blobs asked for. Lets the drift check compare versions and changelogs without
// cloning a repository that may turn out not to need it.
export function remoteFiles(url, sha, names) {
  const dir = mkdtempSync(join(tmpdir(), 'groundtruth-drift-'));
  try {
    fetchCommit(url, sha, dir, ['--filter=blob:none']);
    const files = {};
    for (const name of names) {
      try {
        files[name] = git(['show', `${sha}:${name}`], dir);
      } catch { /* not in this repository */ }
    }
    return files;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The commit a clone is at, or null when there is none.
export function cloneHead(key) {
  try {
    return git(['rev-parse', 'HEAD'], repoDir(key)).trim();
  } catch {
    return null;
  }
}

export function logInjection(root, key, detections) {
  if (!detections.length) return;
  const file = join(stateRoot(), 'injections.jsonl');
  mkdirSync(stateRoot(), { recursive: true });
  for (const d of detections) {
    appendFileSync(file, `${JSON.stringify({ repo: key, file: d.file, kind: d.kind, at: new Date().toISOString() })}\n`);
  }
}

export { CONTROL_FILES, CONTROL_DIRS, CAPS as CLONE_CAPS };