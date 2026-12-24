// What the user asked for: a repository, and optionally which version of it.
//
//   https://github.com/acme/tool
//   https://github.com/acme/tool@v1.2.3          a tag, a branch, or a full commit id
//   https://github.com/acme/tool/releases/tag/v1.2.3
//   https://github.com/acme/tool/tree/v1.2.3
//   https://github.com/acme/tool/commit/<40 hex>
//
// GitHub only. Other forges and non-repo targets are rejected loudly rather than half-parsed: a
// mis-parsed URL becomes a wrong sources/ directory and a profile attributed to the wrong project,
// which is worse than a clear error.

const TARGET = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/|@(.+)|\/(?:releases\/tag|tree|commit)\/([^?#]+?)\/?(?:[?#].*)?)?$/;

const COMMIT = /^[0-9a-f]{40}$/i;

// The rules of `git check-ref-format`, plus no comma, because run state lists targets separated by
// commas. The name is only ever compared with names the remote lists, never passed to git, so this is
// about a clear error message; the comparison is what makes an odd name harmless.
export function validRef(ref) {
  return typeof ref === 'string' && ref.length > 0 && ref.length <= 200
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u0020\u007f~^:?*[\\,]/.test(ref)
    && !/\.\.|@\{|\/\/|\/\.|\.lock(?:\/|$)/.test(ref)
    && !/^[-/.]|[/.]$/.test(ref) && ref !== '@';
}

// { url, key, ref } or null. `url` is rebuilt from the owner and name, so nothing else that was typed
// reaches git.
export function parseTarget(input) {
  const m = TARGET.exec(String(input).trim());
  if (!m) return null;
  let ref = m[3] ?? m[4] ?? null;
  if (m[4]) {
    try {
      ref = decodeURIComponent(m[4]);
    } catch {
      return null;
    }
  }
  if (ref !== null && !validRef(ref)) return null;
  return {
    url: `https://github.com/${m[1]}/${m[2]}`,
    key: `${m[1].toLowerCase()}.${m[2].toLowerCase()}`.replace(/[^a-z0-9._-]/g, '-'),
    ref,
  };
}

// Turn a requested name into one commit, using only what the remote says it has.
//
// Tags win over branches. git's own `clone --branch` prefers the branch, so anyone who can push a branch
// called v1.2.3 could swap the code behind a release without touching the tag.
export function resolveRef(refs, ref) {
  if (!ref) {
    if (!refs.head) throw new Error('the repository is empty');
    return { sha: refs.head, tracking: 'default', name: refs.branch, tags: tagsAt(refs, refs.head) };
  }
  const tag = ref.replace(/^refs\/tags\//, '');
  const branch = ref.replace(/^refs\/heads\//, '');
  const found = (kind, name, sha) => ({ sha, tracking: kind, name, tags: tagsAt(refs, sha) });

  if (refs.tags.has(tag)) return { ...found('tag', tag, refs.tags.get(tag)), shadowed: !ref.startsWith('refs/') && refs.branches.has(tag) };
  if (refs.branches.has(branch)) return found('branch', branch, refs.branches.get(branch));
  if (COMMIT.test(ref)) return found('commit', ref.toLowerCase(), ref.toLowerCase());

  if (/^[0-9a-f]{7,39}$/i.test(ref)) throw new Error(`no tag or branch is called ${ref}, and a short commit id cannot be looked up remotely: use all 40 characters`);
  const near = [`v${ref}`, ref.replace(/^v/, '')].find((name) => name !== ref && refs.tags.has(name));
  throw new Error(`no tag or branch is called ${ref}${near ? `. There is a tag called ${near}` : ''}`);
}

function tagsAt(refs, sha) {
  return [...refs.tags].filter(([, at]) => at === sha).map(([name]) => name).sort();
}

// One sentence on which code was looked at, from the clone step's record. `mark` wraps names, which a
// repository chooses, so a caller can escape them for where they are going.
//
// It says so when the commit is not a release. Two commits months apart can carry the same version number
// in their manifest, so printing that number alone reads as "the release was checked" when it was not.
export function describeRevision({ tracking, name, tags = [], version = '' } = {}, mark = (text) => text) {
  if (!tracking) return '';
  if (tracking === 'tag') return `tag ${mark(name)}`;
  const where = {
    default: `newest commit${name ? ` on ${mark(name)}` : ''}`,
    branch: `newest commit on branch ${mark(name)}`,
    commit: 'commit chosen by id',
  }[tracking] || 'commit';
  if (tags.length) return `${where}, tagged ${tags.slice(0, 3).map(mark).join(', ')}${tags.length > 3 ? ` and ${tags.length - 3} more` : ''}`;
  return `${where}, not a tagged release${version ? ` (its manifest says ${mark(version)})` : ''}`;
}
