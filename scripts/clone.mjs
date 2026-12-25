#!/usr/bin/env node
// Shallow, hardened clone. The only sanctioned way to fetch a repo.
//
// Usage: clone.mjs <url>[@<tag, branch or full commit id>]...  [--force] [--json]
//        clone.mjs --restore <owner.repo>...
//
// --restore puts a clone back at the commit its recorded results describe. The clone cache is shared, so
// another project can have moved it, and a report's quotations are checked against the files on disk.

import { ensureStateRoot, repoKey } from '../core/lib/paths.mjs';
import { cloneRepo } from '../core/lib/clone.mjs';
import { archiveRepoState, guardThisSession, readManifest, setRepoStage, writeJson } from '../core/lib/state.mjs';
import { describeRevision } from '../core/lib/target.mjs';
import { declaredVersion } from '../core/lib/version.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from '../core/lib/paths.mjs';

ensureStateRoot();

const urls = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const force = process.argv.includes('--force');
const asJson = process.argv.includes('--json');

if (!urls.length) {
  process.stderr.write('usage: clone.mjs <github-url>[@<version>]... [--force] [--json] | clone.mjs --restore <owner.repo>...\n');
  process.exit(1);
}

// Before anything is fetched: from here on there is hostile text on this machine.
guardThisSession();

if (process.argv.includes('--restore')) {
  let failed = 0;
  for (const key of urls) {
    const record = readManifest(key);
    const r = record?.url && record.sha && repoKey(record.url) === key
      ? cloneRepo(record.url, { commit: record.sha })
      : { ok: false, reason: 'no clone is recorded for it' };
    if (!r.ok) failed += 1;
    process.stdout.write(r.ok ? `restored  ${key} sha=${r.sha.slice(0, 12)}\n` : `refused   ${key}: ${r.reason}\n`);
  }
  process.exit(failed ? 1 : 0);
}

// There is one clone and one live profile per repository, so a second version of the same one in the same
// run would replace the first while its agents were still reading it.
const seen = new Map();
const results = urls.map((url) => {
  const key = repoKey(url);
  if (key && seen.has(key)) {
    return { url, key, ok: false, reason: `already in this run as ${seen.get(key)}: one version of a repository at a time` };
  }
  if (key) seen.set(key, url);
  return { url, ...cloneRepo(url, { force }) };
});
let failed = 0;

for (const r of results) {
  if (r.ok) {
    // Record the SHA at clone time. drift.mjs compares against this, and without a writer for it
    // every repo is skipped — the drift stage would be a permanent no-op while looking like it ran.
    const version = declaredVersion((name) => readFileSync(join(r.root, name), 'utf8'));
    const dir = join(paths.reposDir(), r.key);
    const previous = readManifest(r.key);
    // A different commit means the results on disk describe other code.
    const archived = previous?.sha === r.sha ? null : archiveRepoState(r.key);
    if (archived) process.stderr.write(`archived     ${r.key} results for ${previous?.sha?.slice(0, 12) || 'an unrecorded commit'} -> ${archived}\n`);

    // Which version this is, and how to tell later whether it has moved. Refreshed on every visit that
    // reached the remote: the same commit may have been tagged since, or asked for by another name.
    const revision = r.revision && {
      requested: r.ref,
      tracking: r.revision.tracking,
      name: r.revision.name,
      tags: r.revision.tags.slice(0, 20),
    };
    // Quarantine is persisted, not just printed. stdout is ephemeral, so a registry entry for a repo
    // that shipped a dozen AGENTS.md files would otherwise contain no record that it did — which
    // inverts the property the registry exists for.
    // A reused clone was inspected when it was made, so its record stands. Rewriting it from a reuse
    // erased the file count, the clone date, and the list of what had been quarantined.
    const manifest = r.reused && previous?.sha === r.sha
      ? { ...previous, url: r.url, ...revision }
      : {
        url: r.url,
        sha: r.sha,
        version,
        ...revision,
        files: r.files ?? null,
        quarantined: (r.quarantined || []).map((q) => ({
          kind: q.kind,
          path: q.path,
          ...(q.files ? { files: q.files, file_count: q.file_count } : {}),
        })),
        cloned_at: new Date().toISOString(),
      };
    writeJson(join(dir, 'manifest.json'), manifest);
    setRepoStage(r.key, 'clone', 'done');

    process.stdout.write(`ok        ${r.key}${r.reused ? (r.unchecked ? ' (reused, GitHub unreachable so not checked for newer commits)' : ' (reused)') : ''} sha=${r.sha?.slice(0, 12)}${r.files ? ` files=${r.files}` : ''}\n`);
    process.stdout.write(`            ${describeRevision(manifest) || 'which version this is was not recorded'}\n`);
    if (r.revision?.shadowed) {
      process.stdout.write(`            WARNING: a branch is also called ${r.revision.name}. The tag was used.\n`);
    }
    // Quarantine is not a silent convenience: the repo shipped files that instruct an AI reader,
    // and that belongs in the report.
    for (const q of r.quarantined || []) {
      process.stdout.write(`            quarantined ${q.kind}: ${q.path}\n`);
    }
  } else {
    failed += 1;
    // r.url, not `url`: the loop variable was never in scope, so any non-GitHub URL crashed the
    // whole run on a ReferenceError instead of reporting the rejection.
    process.stdout.write(`refused   ${r.key || r.url}: ${r.reason}\n`);
    for (const f of r.findings || []) process.stdout.write(`            - ${f.kind}: ${f.path}${f.quarantinable ? ' (quarantinable)' : ''}\n`);
  }
}

if (asJson) process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
process.exit(failed ? 1 : 0);