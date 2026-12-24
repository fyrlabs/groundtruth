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
import { cloneRootProblem, paths, repoDir, repoKey, stateRoot } from './paths.mjs';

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
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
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

// What the manifest says quarantine removed from this exact commit. Without a manifest, or with one
// written for another commit, nothing is excused: an unknown allowance would let a damaged tree hide
// behind a missing record. The clone cache is shared between projects and state is not, so both cases
// are ordinary.
function recordedQuarantine(key, sha) {
  try {
    const manifest = JSON.parse(readFileSync(join(paths.reposDir(), key, 'manifest.json'), 'utf8'));
    return manifest.sha === sha && Array.isArray(manifest.quarantined) ? manifest.quarantined : [];
  } catch {
    return [];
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

export function cloneRepo(url, { force = false } = {}) {
  const key = repoKey(url);
  if (!key) return { key: null, ok: false, reason: `not a GitHub repo URL: ${url}` };

  const misplaced = cloneRootProblem();
  if (misplaced) return { key, ok: false, reason: misplaced };

  const root = repoDir(key);

  // A refusal marker survives a failed attempt, so a retry reports the real reason instead of
  // letting git fail on a non-empty destination directory and hiding the cause.
  const markerPath = refusalMarkerPath(key);
  if (!force && existsSync(markerPath)) {
    try {
      const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
      return { key, ok: false, root, reason: marker.reason, findings: marker.findings || [], repeated: true };
    } catch {
      // An unreadable marker is treated as absent rather than fatal. It used to throw, so a stray
      // file of the same name crashed the clone stage on every revisit.
    }
  }

  // Clean up whenever either signal is present, and let --force decide. Keying cleanup off .git alone
  // made --force unable to recover from a caps refusal, which is the one case that writes a marker.
  if (force && (existsSync(markerPath) || existsSync(join(root, '.git')))) {
    rmSync(root, { recursive: true, force: true });
    rmSync(markerPath, { force: true });
  }

  // Reuse an existing clean clone, but only while it is still the newest commit. Reuse without asking
  // the remote handed back the old commit for ever, so re-analysing a repository because it had changed
  // read the code from before the change. Offline, the old clone is still better than none, and the
  // caller is told that nobody checked.
  if (!force && existsSync(join(root, '.git'))) {
    const { findings } = inspectTree(root);
    if (!findings.length) {
      try {
        const sha = git(['rev-parse', 'HEAD'], root).trim();
        // A resolvable HEAD is not evidence of an intact working tree.
        let remote = null;
        try {
          remote = remoteHead(url).sha;
        } catch { /* unreachable: reported as unchecked below */ }
        const quarantined = recordedQuarantine(key, sha);
        const missing = missingTrackedFiles(root, quarantined.map((q) => q.path));
        if (remote && remote !== sha) {
          process.stderr.write(`re-clone     ${key} ${sha.slice(0, 12)} -> ${remote.slice(0, 12)} the repository has moved\n`);
          rmSync(root, { recursive: true, force: true });
        } else if (missing > 0) {
          process.stderr.write(`re-clone     ${key} sha=${sha.slice(0, 12)} ${missing} tracked file(s) missing from the working tree\n`);
          rmSync(root, { recursive: true, force: true });
        } else {
          // The record travels with the reuse. Returning an empty list here made the caller overwrite the
          // manifest with "nothing quarantined", so the second visit to a repo lost the disclosure.
          return { key, ok: true, root, sha, reused: true, unchecked: !remote, files: undefined, bytes: undefined, quarantined };
        }
      } catch {
        rmSync(root, { recursive: true, force: true });
      }
    } else {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // Anything already sitting at the target that is not a usable clone is debris: git clone refuses a
  // non-empty destination, so leaving it in place turns a recoverable state into a permanent refusal.
  // Found live after an interrupted clone left a .git-less directory — every later run failed with
  // "destination path already exists and is not an empty directory" and nothing in the pipeline could
  // clear it. Clones are derived from a URL and are safe to discard.
  if (existsSync(root)) rmSync(root, { recursive: true, force: true });

  mkdirSync(root, { recursive: true });
  try {
    git(['clone', '--depth', '1', '--no-tags', '--single-branch', '--no-recurse-submodules', url, root], paths.sourcesDir());
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    return { key, ok: false, reason: `clone failed: ${String(error.stderr || error.message).trim()}` };
  }

  const sha = git(['rev-parse', 'HEAD'], root).trim();

  // Re-inspect after any forced re-clone, then split findings into quarantine vs refusal.
  const { files, bytes, findings } = inspectTree(root);
  const refusable = findings.filter((f) => !f.quarantinable);

  if (refusable.length) {
    // Genuinely not analysable — size, file count, or an escaping symlink. The reason names the actual finding kinds
    // rather than asserting "exceeds clone caps", which was simply false for a control-dir refusal.
    const reason = `tree exceeds clone caps (${[...new Set(refusable.map((f) => f.kind))].join(', ')})`;
    mkdirSync(dirname(markerPath), { recursive: true });
    writeFileSync(markerPath, `${JSON.stringify({ reason, findings: refusable, at: new Date().toISOString() }, null, 2)}\n`);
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

  return { key, ok: true, root, sha, files, bytes, quarantined, reused: false };
}

// Read-only remote probe. Uses ls-remote rather than `git pull`: pulling mutates the working tree
// under the analyzer's feet and runs on an untrusted repo with the user's real Git identity, which
// is the highest-privilege operation in the pipeline for no analytical benefit.
//
// Asks for HEAD by name. The earlier probe listed branches and tags, compared against `main`, then
// `master`, then whichever ref sorted first, so a repository whose default branch is `develop` was
// judged by a branch nobody had analysed.
export function remoteHead(url) {
  const out = git(['ls-remote', '--symref', '--', url, 'HEAD'], tmpdir());
  const sha = /^([0-9a-f]{40,64})\tHEAD$/m.exec(out)?.[1] || null;
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out)?.[1] || null;
  if (!sha) throw new Error('remote exposes no HEAD (empty repository)');
  return { sha, branch };
}

// A few small files as they are at the remote's current commit, without a checkout: `--filter=blob:none`
// fetches the tree and then only the blobs asked for. Lets the drift check compare versions and
// changelogs without cloning a repository that may turn out not to need it.
export function remoteFiles(url, names) {
  const dir = mkdtempSync(join(tmpdir(), 'groundtruth-drift-'));
  try {
    git(['clone', '--quiet', '--depth', '1', '--no-tags', '--single-branch', '--no-checkout', '--filter=blob:none', '--', url, dir], tmpdir());
    const files = {};
    for (const name of names) {
      try {
        files[name] = git(['show', `HEAD:${name}`], dir);
      } catch { /* not in this repository */ }
    }
    return files;
  } finally {
    rmSync(dir, { recursive: true, force: true });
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