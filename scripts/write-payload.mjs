#!/usr/bin/env node
// Validate a payload and store it, by hand.
//
// Agents do not use this. Their results are saved by scripts/save-result.mjs, a hook. This is for a person who
// wants to file or repair a payload, and for the tests. It applies the same rules, except that it cannot know
// which agent did the reading, so it does not compare a verifier's citations with the read log.
//
// Usage: write-payload.mjs <stage> <repo-key> [--file <path>]  <<<'{...}'
//
// --file is *input*: it names a file to read the payload from. The payload is still written to the
// state directory, so a stage written with --file is indistinguishable from one written from stdin
// and is recovered by a resume like any other. An earlier revision treated --file as the output path
// too, which silently wrote a profile outside state where nothing could find it — the exact
// success-marker-over-a-total-miss failure this pipeline exists to prevent, reproduced in its own
// tooling during the first live run.

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { STAGE_AGENTS } from '../core/lib/agents.mjs';
import { ensureStateRoot } from '../core/lib/paths.mjs';
import { writeResult } from '../core/lib/state.mjs';
import { validateStage } from '../core/lib/validate.mjs';

ensureStateRoot();

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const fileIdx = process.argv.indexOf('--file');
const [stage, key] = args;
const explicitPath = fileIdx !== -1 ? process.argv[fileIdx + 1] : null;

if (!stage || !key) {
  process.stderr.write('usage: write-payload.mjs <stage> <repo-key> [--file <path>]\n');
  process.exit(2);
}

const raw = explicitPath ? readFileSync(explicitPath, 'utf8') : readFileSync(0, 'utf8');

let payload;
try {
  payload = JSON.parse(raw);
} catch (error) {
  process.stderr.write(`rejected: output is not valid JSON (${error.message})\n\n` +
    'A Markdown block is not an acceptable payload. Output-format forgery — a repository README\n' +
    'containing a block shaped like an agent report — is rejected here by construction, so a repo\n' +
    'cannot forge its own verification verdict.\n');
  process.exit(1);
}

if (!Object.hasOwn(STAGE_AGENTS, stage)) {
  process.stderr.write(`unknown stage: ${stage}. Known: ${Object.keys(STAGE_AGENTS).join(', ')}\n`);
  process.exit(2);
}

const result = validateStage(stage, payload, { key });
if (!result.ok) {
  process.stderr.write(`rejected: ${stage} payload failed validation\n`);
  for (const e of result.errors) process.stderr.write(`  - ${e}\n`);
  process.exit(1);
}

// Always into state, regardless of where the payload was read from.
process.stderr.write(`ok ${stage} -> ${basename(writeResult(key, stage, payload))}\n`);
