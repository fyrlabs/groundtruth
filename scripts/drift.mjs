#!/usr/bin/env node
// Deterministic drift check. No LLM, no `git pull`, no mutation of the working tree.
//
// Compares the recorded commit with what the same request would get now: the default branch, the branch
// that was named, or the tag. A commit chosen by id never drifts. `git ls-remote` is read-only, so it does
// not run the user's real Git identity against an untrusted remote, which is what `git pull` used to do.
// Only when the commit differs does it fetch the version manifests and the changelog, and nothing else,
// to decide whether the change deserves a full re-analysis.
//
// Usage: drift.mjs [--json]

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureStateRoot, paths, repoDir } from '../core/lib/paths.mjs';
import { readJson, readManifest } from '../core/lib/state.mjs';
import { remoteFiles, remoteRefs } from '../core/lib/clone.mjs';
import { parseTarget } from '../core/lib/target.mjs';
import { CHANGELOG_FILES, VERSION_FILES, declaredVersion, isFeatureBump, newBreakingLines } from '../core/lib/version.mjs';

ensureStateRoot();

const short = (sha) => String(sha || '?').slice(0, 12);

// The changelog as it was analysed. The clone is normally still at that commit; if it is not there, every
// "breaking" in the project's history would look new, so the comparison is skipped rather than guessed.
function analysedChangelog(key) {
  for (const name of CHANGELOG_FILES) {
    try {
      return { name, text: readFileSync(join(repoDir(key), name), 'utf8') };
    } catch { /* try the next name */ }
  }
  return null;
}

function classify(key, url, record) {
  if (record.tracking === 'commit') return { level: 'NO_DRIFT', why: `pinned to commit ${short(record.sha)}` };

  const refs = remoteRefs(url);
  const now = { tag: refs.tags, branch: refs.branches }[record.tracking]?.get(record.name) ?? (record.tracking === 'tag' || record.tracking === 'branch' ? null : refs.head);
  if (!now) {
    const what = record.tracking === 'tag' || record.tracking === 'branch' ? `${record.tracking} ${record.name} no longer exists` : 'the remote exposes no commit';
    return { level: 'UNKNOWN_DRIFT', why: what, ...(record.tracking === 'tag' ? { warning: `the tag ${record.name} was deleted after it was analysed` } : {}) };
  }
  if (now === record.sha) return { level: 'NO_DRIFT', why: `${record.tracking === 'tag' ? `tag ${record.name}` : 'sha'} unchanged (${short(record.sha)})` };

  const moved = `sha changed ${short(record.sha)} -> ${short(now)}`;
  // A release is meant to be one fixed thing. When its tag points somewhere else, the profile describes
  // code that people installing that version no longer get, whatever the size of the change.
  if (record.tracking === 'tag') {
    return { level: 'SEMANTIC_DRIFT', why: `${moved}; the tag itself moved`, warning: `the tag ${record.name} now points at different code than when it was analysed` };
  }
  const files = remoteFiles(url, now, [...VERSION_FILES, ...CHANGELOG_FILES]);
  const after = declaredVersion((name) => files[name]);
  if (isFeatureBump(record.version, after)) {
    return { level: 'SEMANTIC_DRIFT', why: `major/minor version bump ${record.version} -> ${after}` };
  }
  const before = analysedChangelog(key);
  if (before && newBreakingLines(before.text, files[before.name]).length) {
    return { level: 'SEMANTIC_DRIFT', why: `${moved}; ${before.name} announces a breaking change since the last analysis` };
  }
  const version = after ? (after === record.version ? `version unchanged at ${after}` : `version ${record.version || '(none)'} -> ${after}`) : 'no version to compare';
  return { level: 'CONTENT_DRIFT', why: `${moved}; ${version}` };
}

const dirs = existsSync(paths.reposDir()) ? readdirSync(paths.reposDir()) : [];
const rows = [];

for (const key of dirs) {
  const record = readManifest(key);
  const profile = readJson(join(paths.reposDir(), key, 'profile.json'), null);
  if (!profile?.repo?.url || !record?.sha) continue;

  // The address goes to git, and a profile is written by a model that has read the repository. Prefer the
  // one the clone step recorded, and accept either only if it names this repository.
  const target = parseTarget(record.url || profile.repo.url);
  const url = target?.url;
  let result;
  if (target?.key !== key) {
    result = { level: 'UNKNOWN_DRIFT', why: `the recorded address does not name ${key}` };
  } else {
    try {
      result = classify(key, url, record);
    } catch (e) {
      result = { level: 'UNKNOWN_DRIFT', why: `could not read the remote: ${String(e.stderr || e.message).trim().split('\n')[0]}` };
    }
  }
  rows.push({ key, url: url || null, recorded_sha: record.sha, requested: record.requested ?? null, ...result });
}

const asJson = process.argv.includes('--json');
if (asJson) {
  process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
} else if (!rows.length) {
  process.stdout.write('no previously-analysed repos to check\n');
} else {
  for (const r of rows) {
    process.stdout.write(`${r.level.padEnd(15)} ${r.key.padEnd(28)} ${r.why}\n`);
    if (r.warning) process.stdout.write(`${'WARNING'.padEnd(15)} ${r.key.padEnd(28)} ${r.warning}\n`);
  }
}

// A network blip must never be mistaken for a full re-analysis.
process.exit(rows.some((r) => r.level === 'UNKNOWN_DRIFT') ? 2 : 0);