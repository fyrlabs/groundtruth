// The version a project declares, read from its manifests rather than asked of a model, so that drift
// classification never depends on an agent's arithmetic.

const MANIFESTS = [
  ['package.json', /"version"\s*:\s*"([^"]+)"/],
  ['pyproject.toml', /^version\s*=\s*"([^"]+)"/m],
  ['Cargo.toml', /^version\s*=\s*"([^"]+)"/m],
  ['setup.py', /version\s*=\s*["']([^"']+)["']/],
];

export const VERSION_FILES = MANIFESTS.map(([name]) => name);
export const CHANGELOG_FILES = ['CHANGELOG.md', 'CHANGES.md', 'HISTORY.md'];

// `read` returns a file's text, or null or a throw when it is absent.
export function declaredVersion(read) {
  for (const [name, re] of MANIFESTS) {
    let text = null;
    try {
      text = read(name);
    } catch { /* not present */ }
    const m = text ? re.exec(text) : null;
    if (m) return m[1];
  }
  return '';
}

function parts(version) {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(version || ''));
  return m ? [Number(m[1]), Number(m[2])] : null;
}

// True for a major or minor change, false for a patch or none, null when either side declares nothing
// comparable. Null is not false: "no version to compare" and "same version" lead to different actions.
export function isFeatureBump(before, after) {
  const [a, b] = [parts(before), parts(after)];
  if (!a || !b) return null;
  return a[0] !== b[0] || a[1] !== b[1];
}

// Lines in the new changelog that were not in the old one and announce a break.
export function newBreakingLines(before, after) {
  const known = new Set(String(before || '').split('\n').map((l) => l.trim()));
  return String(after || '').split('\n').map((l) => l.trim())
    .filter((l) => l && !known.has(l) && /\bBREAKING\b|\bbreaking changes?\b/i.test(l));
}
