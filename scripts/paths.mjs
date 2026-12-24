#!/usr/bin/env node
// Print the resolved path layout. Callers must not hardcode paths.

import { ensureStateRoot, paths } from '../core/lib/paths.mjs';
import { parseTarget } from '../core/lib/target.mjs';

const root = ensureStateRoot();
const out = {
  plugin_root: paths.pluginRoot,
  state_root: root,
  runs: paths.runsDir(),
  repos: paths.reposDir(),
  sources: paths.sourcesDir(),
  report: `${paths.outputDir()}/groundtruth-report.md`,
};

if (process.argv[2]) {
  // The address comes after the flags as often as before them.
  const target = parseTarget(process.argv.slice(2).find((a) => !a.startsWith('--')) || '');
  out.repo_key = target?.key ?? null;
  if (target) Object.assign(out, { repo_dir: `${paths.sourcesDir()}/${target.key}`, repo_url: target.url, repo_ref: target.ref });
}

if (process.argv.includes('--json')) {
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
} else {
  for (const [k, v] of Object.entries(out)) process.stdout.write(`${k.padEnd(12)} ${v}\n`);
}