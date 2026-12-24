// Real clones of a local repository, through a GitHub-shaped URL.
//
// cloneRepo is GitHub-only by design, so the clone path itself used to be untestable offline and the
// suites seeded a directory instead. git can rewrite an address from environment variables, which lets
// a test run the real `git clone`, `git fetch` and `git ls-remote` against a repository it just made.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const URL = 'https://github.com/acme/sample';

export function withOrigin(files, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gt-origin-'));
  const origin = join(dir, 'origin');
  const set = {
    GROUNDTRUTH_STATE_DIR: join(dir, 'state'),
    GROUNDTRUTH_CLONE_DIR: join(dir, 'clones'),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
    GIT_CONFIG_VALUE_0: URL,
  };
  const previous = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
  Object.assign(process.env, set);

  const git = (...args) => execFileSync('git', args, { cwd: origin, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (contents) => {
    for (const [name, body] of Object.entries(contents)) {
      mkdirSync(dirname(join(origin, name)), { recursive: true });
      writeFileSync(join(origin, name), body);
    }
  };
  const commit = (contents, message = 'change') => {
    write(contents);
    git('add', '-A', '-f');
    git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  // Scripts are run as a user would run them: a separate process, from a directory of its own.
  const run = (script, ...args) => {
    const input = typeof args.at(-1) === 'object' ? JSON.stringify(args.pop()) : undefined;
    return spawnSync(process.execPath, [join(ROOT, 'scripts', script), ...args], { cwd: ROOT, encoding: 'utf8', input });
  };

  try {
    mkdirSync(origin, { recursive: true });
    mkdirSync(set.GROUNDTRUTH_CLONE_DIR, { recursive: true });
    git('init', '-q', '-b', 'main');
    commit(files, 'init');
    return fn({ dir, origin, git, commit, run, url: URL, key: 'acme.sample', clone: join(set.GROUNDTRUTH_CLONE_DIR, 'acme.sample') });
  } finally {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}
