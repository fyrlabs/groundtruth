// Path resolution. The single source of truth for where groundtruth reads and writes.
//
// The harness passes in plugin root / plugin data via environment; everything else is derived.
// Nothing else in the codebase may hardcode a path.

import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sessionRoot } from './session.mjs';
import { parseTarget } from './target.mjs';

// core/lib/paths.mjs -> core/ -> <plugin root>
export const CORE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT
  ? resolve(process.env.CLAUDE_PLUGIN_ROOT)
  : dirname(CORE_ROOT);

const SKILL_DIRS = ['.claude/groundtruth', '.groundtruth'];

// Identity is the repository, not the version: one clone and one live profile per repository, and the
// version is recorded beside them. target.mjs holds the address grammar.
export function repoKey(url) {
  return parseTarget(url)?.key ?? null;
}

export function repoParts(key) {
  const at = key.indexOf('.');
  return at === -1 ? { owner: '', repo: key } : { owner: key.slice(0, at), repo: key.slice(at + 1) };
}

// State must never be shared between unrelated projects by accident, and must never live inside
// the plugin directory (an update would clobber it).
//
// CLAUDE_PLUGIN_DATA is not consulted. The host sets it for hook processes and not for commands run through
// its shell, so the hooks kept their read log in one folder while the validator looked in another, and an
// installed plugin rejected every profile for having no read log.
export function stateRoot() {
  const override = process.env.GROUNDTRUTH_STATE_DIR;
  if (override) return resolve(override);

  // The run this session is on. The shell keeps the folder it last moved to, so a run that was looked for from
  // there was reported as never having happened.
  const own = sessionRoot();
  if (own) return own;

  // Then an existing run. The host tells a hook which project it belongs to, and does not tell a shell command.
  for (const base of [process.cwd(), process.env.CLAUDE_PROJECT_DIR].filter(Boolean)) {
    for (const dir of SKILL_DIRS) {
      const candidate = join(resolve(base), dir);
      if (existsSync(join(candidate, 'runs'))) return candidate;
    }
  }
  // Default to the project so per-project research stays separable, which is the whole point.
  return join(process.cwd(), SKILL_DIRS[0]);
}

export function ensureStateRoot() {
  const root = stateRoot();
  for (const dir of ['', 'runs', 'repos', 'output']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  return root;
}

// Clones are deliberately NOT under the state root, which defaults to <project>/.claude/groundtruth.
// A repository inside the project tree is project configuration as far as the host harness is
// concerned: it would load the clone's CLAUDE.md, AGENTS.md, and .claude/skills/** as instructions
// the moment an agent read a file there. So clones go to a per-user cache instead.
export function cloneRoot() {
  // Resolved, so a relative override means the same directory here as it does in the read guard.
  if (process.env.GROUNDTRUTH_CLONE_DIR) return resolve(process.env.GROUNDTRUTH_CLONE_DIR);
  return join(homedir(), '.cache', 'groundtruth', 'sources');
}

// The real path of something that may not exist yet: canonicalise the longest existing ancestor and
// re-attach the rest. macOS reports /tmp as /private/tmp, so comparing raw strings would miss.
function canonicalPath(target) {
  const rest = [];
  let current = resolve(target);
  for (;;) {
    try {
      return join(realpathSync(current), ...rest);
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

// Why the configured clone directory is unsafe, or null. Being outside the working directory is what
// stops the host loading a clone's instruction files, and the location is configurable, so a clone
// root inside the project would switch the main defence off without a word. The quarantine store is
// checked too: it holds the instruction files themselves.
export function cloneRootProblem(projects = [process.cwd(), process.env.CLAUDE_PROJECT_DIR]) {
  const root = canonicalPath(cloneRoot());
  const store = join(dirname(root), 'quarantine');
  for (const project of projects.filter(Boolean)) {
    const top = canonicalPath(project);
    const inside = (p) => p === top || p.startsWith(top.endsWith(sep) ? top : top + sep);
    if (inside(root) || inside(store)) {
      return `clones would land in ${root}, inside the directory this session runs in (${top}), where the host ` +
        'loads a repository\'s instruction files as its own. Start the session in a project folder that does not ' +
        'contain it, or set GROUNDTRUTH_CLONE_DIR to a directory outside.';
    }
  }
  return null;
}

export const paths = {
  pluginRoot: PLUGIN_ROOT,
  stateRoot: stateRoot,
  runsDir: () => join(stateRoot(), 'runs'),
  reposDir: () => join(stateRoot(), 'repos'),
  sourcesDir: cloneRoot,
  outputDir: () => join(stateRoot(), 'output'),
  schemasDir: () => join(CORE_ROOT, 'schema'),
  libDir: () => join(CORE_ROOT, 'lib'),
};

export function repoDir(key) {
  return join(paths.sourcesDir(), key);
}

export function repoStateDir(key) {
  return join(paths.reposDir(), key);
}

export function reportPath() {
  return join(paths.outputDir(), 'groundtruth-report.md');
}