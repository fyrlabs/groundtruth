// Compare locked versions with published security advisories, through OSV (https://osv.dev), a public
// database that aggregates GitHub advisories, RustSec and others and needs no key.
//
// What leaves the machine: ecosystem, package name and version of each registry package. Nothing about the
// repository they came from.
//
// The one rule that matters: an incomplete check never looks like a clean one. Anything that stops the
// comparison throws, and the caller records "not checked" with the reason.

const API = 'https://api.osv.dev/v1';
const BATCH = 1000; // the documented maximum per request
const TIMEOUT_MS = 20000;
const MAX_PAGES = 50;
const MAX_DETAILS = 300;
const RATINGS = { critical: 'critical', high: 'high', moderate: 'moderate', medium: 'moderate', low: 'low' };

async function call(fetcher, path, body, attempt = 1) {
  const request = body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  let response;
  try {
    response = await fetcher(`${API}${path}`, { ...request, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    if (attempt < 3) return call(fetcher, path, body, attempt + 1);
    throw new Error(`could not reach osv.dev (${error.cause?.code || error.cause?.message || error.name || error.message})`);
  }
  if ((response.status === 429 || response.status >= 500) && attempt < 3) {
    await new Promise((resolve) => { setTimeout(resolve, 500 * attempt); });
    return call(fetcher, path, body, attempt + 1);
  }
  if (!response.ok) throw new Error(`osv.dev answered ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error('osv.dev sent a reply that is not JSON');
  }
}

// ids of the advisories for each package, in order. Follows the per-package page tokens.
async function matchIds(fetcher, packages) {
  const ids = packages.map(() => new Set());
  let pending = packages.map((p, index) => ({ index, query: { package: { ecosystem: p.ecosystem, name: p.name }, version: p.version } }));
  for (let page = 0; pending.length; page += 1) {
    if (page >= MAX_PAGES) throw new Error('osv.dev kept returning more pages');
    const next = [];
    for (let i = 0; i < pending.length; i += BATCH) {
      const batch = pending.slice(i, i + BATCH);
      const reply = await call(fetcher, '/querybatch', { queries: batch.map((b) => b.query) });
      if (!Array.isArray(reply?.results) || reply.results.length !== batch.length) {
        throw new Error('osv.dev answered for a different number of packages than were asked about');
      }
      reply.results.forEach((result, n) => {
        for (const v of result?.vulns || []) if (typeof v?.id === 'string' && /^[\w.:-]{1,80}$/.test(v.id)) ids[batch[n].index].add(v.id);
        if (result?.next_page_token) next.push({ index: batch[n].index, query: { ...batch[n].query, page_token: result.next_page_token } });
      });
    }
    pending = next;
  }
  return ids;
}

const line = (text, max) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// The few facts a reader needs, from one OSV record. A severity is reported only when the database states
// one in words: many records carry a scoring vector, or nothing, and working out a rating here would be
// this tool's opinion presented as theirs.
export function summarise(record, pkg) {
  const affected = (record.affected || []).filter((a) => a?.package?.ecosystem === pkg.ecosystem && a.package.name === pkg.name);
  const informational = affected.map((a) => a.database_specific?.informational).find(Boolean) || null;
  const stated = [record.database_specific?.severity, ...affected.map((a) => a.ecosystem_specific?.severity ?? a.database_specific?.severity)]
    .find((s) => typeof s === 'string');
  const fixed = new Set(affected.flatMap((a) => a.ranges || []).filter((r) => r?.type !== 'GIT')
    .flatMap((r) => r.events || []).map((e) => e?.fixed).filter((v) => typeof v === 'string'));
  return {
    id: record.id,
    aliases: (record.aliases || []).filter((a) => typeof a === 'string' && /^[\w.:-]{1,80}$/.test(a)).slice(0, 10),
    summary: line(record.summary || record.details, 200),
    kind: record.id.startsWith('MAL-') ? 'malicious' : informational ? 'notice' : 'vulnerability',
    notice: informational ? line(informational, 40) : null,
    rating: RATINGS[String(stated ?? '').toLowerCase()] || null,
    fixed: [...fixed].map((v) => line(v, 40)).slice(0, 5),
    published: typeof record.published === 'string' ? record.published.slice(0, 10) : null,
  };
}

// The same flaw is often filed by several databases that name each other as aliases. Listing it three times
// makes one problem look like three.
function mergeAliases(found) {
  const merged = [];
  for (const a of found) {
    const names = new Set([a.id, ...a.aliases]);
    const twin = merged.find((m) => m.name === a.name && m.version === a.version && [m.id, ...m.aliases].some((n) => names.has(n)));
    if (!twin) {
      merged.push({ ...a });
      continue;
    }
    twin.aliases = [...new Set([...twin.aliases, a.id, ...a.aliases])].filter((n) => n !== twin.id).sort();
    twin.rating ||= a.rating;
    twin.summary ||= a.summary;
    if (!twin.fixed.length) twin.fixed = a.fixed;
    if (a.kind === 'malicious' || (a.kind === 'vulnerability' && twin.kind === 'notice')) Object.assign(twin, { kind: a.kind, notice: a.notice });
  }
  return merged;
}

const KIND_ORDER = ['malicious', 'vulnerability', 'notice'];
const RATING_ORDER = ['critical', 'high', 'moderate', 'low', null];

// Advisories for registry packages: [{ ecosystem, name, version, direct, dev, id, aliases, summary, ... }].
export async function findAdvisories(packages, { fetcher = globalThis.fetch } = {}) {
  const asked = packages.filter((p) => p.from === 'registry');
  if (!asked.length) return [];
  const ids = await matchIds(fetcher, asked);

  const wanted = [...new Set(ids.flatMap((set) => [...set]))].sort();
  if (wanted.length > MAX_DETAILS) throw new Error(`${wanted.length} different advisories match, more than the ${MAX_DETAILS} this check reads`);
  const records = new Map();
  const queue = [...wanted];
  await Promise.all(Array.from({ length: Math.min(8, queue.length) }, async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const record = await call(fetcher, `/vulns/${encodeURIComponent(id)}`);
      if (record?.id !== id) throw new Error(`osv.dev answered with a different advisory than ${id}`);
      records.set(id, record);
    }
  }));

  const found = asked.flatMap((p, n) => [...ids[n]].sort()
    .map((id) => records.get(id))
    .filter((record) => !record.withdrawn)
    .map((record) => ({ ecosystem: p.ecosystem, name: p.name, version: p.version, direct: p.direct, dev: p.dev, ...summarise(record, p) })));

  const rank = (a) => [KIND_ORDER.indexOf(a.kind), RATING_ORDER.indexOf(a.rating)];
  return mergeAliases(found).sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    const id = (v) => `${v.name} ${v.version} ${v.id}`;
    return x[0] - y[0] || x[1] - y[1] || (id(a) < id(b) ? -1 : 1);
  });
}
