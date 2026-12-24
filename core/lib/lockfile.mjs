// What a repository locks, read from its lockfiles without a model and without running a package manager.
//
// Everything in here is text a repository controls. It is parsed, bounded, and never evaluated.

import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const MAX_PACKAGES = 20000;
const MAX_NAME = 214;
const MAX_VERSION = 128;

// In order of preference where two describe the same install: npm itself ignores package-lock.json when a
// shrinkwrap is present.
const SUPPORTED = [
  { file: 'Cargo.lock', ecosystem: 'crates.io', parse: parseCargoLock },
  { file: 'npm-shrinkwrap.json', ecosystem: 'npm', parse: parsePackageLock },
  { file: 'package-lock.json', ecosystem: 'npm', parse: parsePackageLock },
];

// Recognised so the report can name what it did not check. Silence would read as "nothing there".
const OTHER = new Set(['yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', 'uv.lock', 'poetry.lock', 'Pipfile.lock',
  'pdm.lock', 'Gemfile.lock', 'composer.lock', 'go.sum', 'mix.lock', 'pubspec.lock', 'Package.resolved', 'Podfile.lock',
  'gradle.lockfile', 'packages.lock.json', 'deno.lock', 'flake.lock']);
const VENDORED = new Set(['.git', 'node_modules', 'vendor', 'target', 'dist', 'build', '__pycache__', '.venv', 'venv']);

const usable = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\u0000-\u0020\u007f]/.test(s);

// A version carrying a pre-release part, such as 1.0.0-rc.1. Build metadata after `+` does not count.
export function isPrerelease(version) {
  return /^\d+\.\d+\.\d+-/.test(String(version).split('+')[0]);
}

// Cargo.lock is TOML, but cargo writes it in one fixed shape, so the handful of lines needed are matched
// directly. `source` decides whether an advisory database can know the package: only crates.io versions
// are comparable, and a fork pulled from git can carry any version number it likes.
export function parseCargoLock(text) {
  const blocks = text.split(/^\[\[package\]\]\s*$/m).slice(1);
  if (!blocks.length) throw new Error('no [[package]] entries');
  const field = (block, name) => new RegExp(`^${name}\\s*=\\s*"([^"\\n]*)"`, 'm').exec(block)?.[1];
  const packages = blocks.map((raw) => {
    const block = raw.split(/^\[/m)[0];
    const source = field(block, 'source');
    return {
      name: field(block, 'name'),
      version: field(block, 'version'),
      from: !source ? 'local'
        : /^(?:registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index|sparse\+https:\/\/index\.crates\.io\/)$/.test(source) ? 'registry'
          : source.startsWith('git+') ? 'git' : 'other',
      dev: null,
      needs: [...(/^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(block)?.[1] || '').matchAll(/"([^"\n]+)"/g)].map((m) => m[1]),
    };
  });
  // "name" when only one version is locked, "name version" when several are.
  const direct = new Set(packages.filter((p) => p.from === 'local').flatMap((p) => p.needs));
  return packages.map(({ needs, ...p }) => ({ ...p, direct: direct.has(p.name) || direct.has(`${p.name} ${p.version}`) }));
}

function npmOrigin(entry) {
  const at = entry.resolved ?? '';
  if (entry.link || /^file:/.test(at) || /^file:/.test(entry.version ?? '')) return 'local';
  if (/^git(?:\+|:)/.test(at) || /^(?:git\+|git:|github:)/.test(entry.version ?? '')) return 'git';
  // npm can be told to leave `resolved` out, and bundled packages never have it.
  if (!at || /^https:\/\/registry\.npmjs\.org\//.test(at)) return 'registry';
  return 'other';
}

export function parsePackageLock(text) {
  const lock = JSON.parse(text);
  if (!lock || typeof lock !== 'object') throw new Error('not a lockfile');
  const out = [];

  if (lock.packages && typeof lock.packages === 'object') {
    const direct = new Set();
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (path.includes('node_modules/') || !entry) continue;
      for (const group of ['dependencies', 'devDependencies', 'optionalDependencies']) for (const name of Object.keys(entry[group] || {})) direct.add(name);
    }
    for (const [path, entry] of Object.entries(lock.packages)) {
      const at = path.lastIndexOf('node_modules/');
      if (at === -1 || !entry || typeof entry !== 'object') continue; // the project itself, or a workspace
      const alias = path.slice(at + 'node_modules/'.length);
      if (entry.link) continue; // points at a workspace, listed under its own path
      out.push({
        name: entry.name ?? alias,
        version: entry.version,
        from: npmOrigin(entry),
        dev: entry.dev === true || entry.devOptional === true,
        direct: at === 0 && direct.has(alias),
      });
    }
    return out;
  }

  // Version 1, written by npm 6 and earlier: nested, and without a list of what is direct.
  if (!lock.dependencies || typeof lock.dependencies !== 'object') throw new Error('no packages listed');
  const queue = [lock.dependencies];
  while (queue.length && out.length <= MAX_PACKAGES) {
    for (const [name, entry] of Object.entries(queue.pop())) {
      if (!entry || typeof entry !== 'object') continue;
      const alias = /^npm:(.+)@([^@]+)$/.exec(entry.version ?? '');
      out.push({ name: alias?.[1] ?? name, version: alias?.[2] ?? entry.version, from: npmOrigin(entry), dev: entry.dev === true, direct: null });
      if (entry.dependencies && typeof entry.dependencies === 'object') queue.push(entry.dependencies);
    }
  }
  return out;
}

function findUnchecked(root) {
  const found = [];
  const names = new Set([...OTHER, ...SUPPORTED.map((s) => s.file)]);
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory() && !VENDORED.has(entry.name)) walk(full);
      else if (entry.isFile() && names.has(entry.name)) found.push(relative(root, full));
    }
  };
  walk(root);
  return found.sort();
}

// Reads the lockfiles at the root of a clone. Returns
//   { lockfiles: [{ path, ecosystem, packages, error? }], unchecked: [path], packages: [...] }
// where a package is { ecosystem, name, version, from, direct, dev, prerelease }, once per version.
export function readLockfiles(root) {
  const lockfiles = [];
  const byId = new Map();
  let shrinkwrapped = false;

  for (const { file, ecosystem, parse } of SUPPORTED) {
    const path = join(root, file);
    try {
      if (!lstatSync(path).isFile()) continue;
    } catch {
      continue;
    }
    if (ecosystem === 'npm' && shrinkwrapped) continue;
    if (ecosystem === 'npm') shrinkwrapped = true;
    try {
      const parsed = parse(readFileSync(path, 'utf8'));
      if (parsed.length > MAX_PACKAGES) throw new Error(`more than ${MAX_PACKAGES} packages`);
      const packages = parsed.filter((p) => usable(p.name, MAX_NAME) && usable(p.version, MAX_VERSION));
      lockfiles.push({ path: file, ecosystem, packages: parsed.length, unreadable: parsed.length - packages.length });
      for (const p of packages) {
        const id = `${ecosystem}|${p.name}|${p.version}|${p.from}`;
        const seen = byId.get(id);
        if (!seen) byId.set(id, { ecosystem, ...p, prerelease: isPrerelease(p.version) });
        else Object.assign(seen, { direct: seen.direct || p.direct, dev: seen.dev && p.dev });
      }
    } catch (error) {
      lockfiles.push({ path: file, ecosystem, packages: 0, error: `could not be read: ${String(error.message).split('\n')[0].slice(0, 120)}` });
    }
  }

  const read = new Set(lockfiles.filter((l) => !l.error).map((l) => l.path));
  return { lockfiles, unchecked: findUnchecked(root).filter((p) => !read.has(p)), packages: [...byId.values()] };
}
