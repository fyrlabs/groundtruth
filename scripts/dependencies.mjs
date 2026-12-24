#!/usr/bin/env node
// What a repository locks, and which of those versions appear in a published security advisory.
// Deterministic: no model reads the lockfile, the comparison, or the result.
//
// Usage: dependencies.mjs <owner.repo>...   check these
//        dependencies.mjs --all             check every repository on record
//        dependencies.mjs --manifest <key>  print the dependency list the conflicts-verifier expects
//
// Run it on every visit, also when the repository has not changed: new advisories are published for old
// code. GROUNDTRUTH_ADVISORIES=off keeps the list and sends nothing.
//
// Not a write-payload.mjs stage, on purpose. An agent holds a shell and that script, so a stage it accepts
// is a stage an injected agent could fill in, and this one says "no advisories found".

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { findAdvisories } from '../core/lib/advisories.mjs';
import { cloneHead } from '../core/lib/clone.mjs';
import { readLockfiles } from '../core/lib/lockfile.mjs';
import { ensureStateRoot, paths, repoDir } from '../core/lib/paths.mjs';
import { readManifest, readPayload, writePayload } from '../core/lib/state.mjs';

ensureStateRoot();

const args = process.argv.slice(2);
const known = () => (existsSync(paths.reposDir()) ? readdirSync(paths.reposDir()) : []).filter((key) => readManifest(key)?.sha);
const keys = args.includes('--all') ? known() : args.filter((a) => !a.startsWith('--'));

if (!keys.length && !args.includes('--all')) {
  process.stderr.write('usage: dependencies.mjs <owner.repo>... | --all | --manifest <owner.repo>\n');
  process.exit(2);
}

if (args.includes('--manifest')) {
  const record = readPayload(keys[0], 'dependencies');
  if (!record) {
    process.stderr.write(`no dependency list for ${keys[0]}. Run dependencies.mjs ${keys[0]} first\n`);
    process.exit(1);
  }
  // Direct dependencies and pre-releases are what the prompt asks about. A full tree can be thousands of
  // lines, and every one of them is text the repository chose.
  const listed = record.packages.filter((p) => p.direct || p.prerelease);
  process.stdout.write(`${JSON.stringify({
    lockfiles: record.lockfiles.map((l) => l.path),
    not_read: record.unchecked,
    total_locked: record.packages.length,
    listed: listed.length > 300 ? 'the first 300 direct or pre-release packages' : 'direct and pre-release packages',
    packages: listed.slice(0, 300).map(({ name, version, direct, dev, prerelease }) => ({ name, version, direct, dev, prerelease })),
  }, null, 2)}\n`);
  process.exit(0);
}

const off = /^(?:off|0|false|no)$/i.test(process.env.GROUNDTRUTH_ADVISORIES || '');

async function check(key) {
  const { sha } = readManifest(key) || {};
  if (!sha) return { line: `skipped   ${key}: no clone is recorded for it` };
  const previous = readPayload(key, 'dependencies');
  const now = new Date().toISOString();

  // The list belongs to the commit, so it is read once. The clone can be gone by the next visit.
  let list = previous?.sha === sha ? previous : null;
  if (!list) {
    if (cloneHead(key) !== sha) return { line: `skipped   ${key}: its clone is missing or at another commit. Run clone.mjs --restore ${key}` };
    list = readLockfiles(repoDir(key));
  }
  const { lockfiles, unchecked, packages } = list;
  const base = { schema_version: 1, sha, lockfiles, unchecked, packages };
  const comparable = packages.filter((p) => p.from === 'registry').length;

  const save = (advisories) => {
    writePayload(key, 'dependencies', { ...base, advisories });
    return advisories;
  };
  // A check that did not finish keeps the last one that did, dated, and says that this one failed.
  const notChecked = (reason) => {
    const last = list.advisories?.status === 'checked' ? list.advisories : null;
    return save(last ? { ...last, later_attempt: { at: now, reason } } : { status: 'not-checked', reason, at: now });
  };

  let result;
  if (!lockfiles.length) result = save({ status: 'no-lockfile', at: now });
  else if (lockfiles.every((l) => l.error)) result = notChecked(`${lockfiles[0].path} ${lockfiles[0].error}`);
  else if (off) result = notChecked('switched off with GROUNDTRUTH_ADVISORIES');
  else {
    try {
      result = save({ status: 'checked', source: 'osv.dev', checked_at: now, compared: comparable, found: await findAdvisories(packages) });
    } catch (error) {
      result = notChecked(error.message);
    }
  }

  const head = `${key}: ${packages.length} locked package(s)`;
  if (result.status === 'no-lockfile') return { line: `none      ${key}: no lockfile this check reads${unchecked.length ? ` (found ${unchecked.slice(0, 3).join(', ')})` : ''}` };
  if (result.status !== 'checked') return { line: `UNCHECKED ${head}, advisories not checked: ${result.reason}` };
  const count = `${result.compared} compared with ${result.source}, ${result.found.length} listing(s) found`;
  if (result.later_attempt) return { line: `STALE     ${head}, ${count} on ${result.checked_at.slice(0, 10)}. Not checked now: ${result.later_attempt.reason}` };
  return { line: `ok        ${head}, ${count}`, found: result.found };
}

let unreachable = false;
for (const key of keys) {
  const { line, found = [] } = await check(key);
  unreachable ||= /could not reach osv\.dev/.test(line);
  process.stdout.write(`${line}\n`);
  for (const a of found.slice(0, 10)) {
    process.stdout.write(`            ${a.kind === 'notice' ? a.notice : a.kind === 'malicious' ? 'MALICIOUS' : a.rating || 'unrated'}: ${a.name} ${a.version} ${a.id}\n`);
  }
  if (found.length > 10) process.stdout.write(`            and ${found.length - 10} more in the report\n`);
}
if (!keys.length) process.stdout.write('no repositories on record\n');
if (unreachable && (process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  process.stderr.write('HTTPS_PROXY is set, and Node ignores it unless NODE_USE_ENV_PROXY=1 is set too (Node 22.21 or later).\n');
}
