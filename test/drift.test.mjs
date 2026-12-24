// Repeat visits: does a changed repository get noticed, re-read, and kept apart from its old results?
//
// Nothing tested this in 0.2.0, and it did not work. Every case runs the real scripts against a real
// repository that moves between visits.

import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { paths } from '../core/lib/paths.mjs';
import { readJson, repoProgress, writeJson } from '../core/lib/state.mjs';
import { validateProfile } from '../core/lib/validate.mjs';
import { isFeatureBump, newBreakingLines } from '../core/lib/version.mjs';
import { recordRead } from '../scripts/hook-lib.mjs';
import { withOrigin } from './helpers/origin.mjs';

const pkg = (version) => JSON.stringify({ name: 'sample', version });
const stateDir = (key) => join(paths.reposDir(), key);
const profileOf = (key, url, extra = {}) => ({ repo: { key, owner: 'acme', name: 'sample', url }, ...extra });

export default ({ test, assert }) => {
  // Clone, and pretend the analysis finished.
  const analysed = ({ run, url, key }) => {
    const out = run('clone.mjs', url);
    assert.equal(out.status, 0, out.stdout + out.stderr);
    writeJson(join(stateDir(key), 'profile.json'), profileOf(key, url));
  };
  const drift = ({ run }) => {
    const out = run('drift.mjs', '--json');
    return { ...JSON.parse(out.stdout)[0], exit: out.status };
  };

  test('nothing changed is no drift', () => {
    withOrigin({ 'package.json': pkg('1.0.0') }, (o) => {
      analysed(o);
      assert.equal(drift(o).level, 'NO_DRIFT');
    });
  });

  test('the default branch decides, whatever it is called', () => {
    // main exists and is stale; the default branch is develop. 0.2.0 compared against main and reported a
    // change on every run, for ever.
    withOrigin({ 'package.json': pkg('1.0.0') }, (o) => {
      o.git('checkout', '-qb', 'develop');
      o.commit({ 'README.md': 'dev\n' });
      analysed(o);
      assert.equal(drift(o).level, 'NO_DRIFT');
      o.git('checkout', '-q', 'main');
      o.commit({ 'README.md': 'main moved\n' });
      o.git('checkout', '-q', 'develop');
      assert.equal(drift(o).level, 'NO_DRIFT', 'a commit on another branch counted as drift');
    });
  });

  for (const [name, before, after, level] of [
    ['a major bump is semantic', '1.4.0', '2.0.0', 'SEMANTIC_DRIFT'],
    ['a minor bump is semantic', '1.4.0', '1.5.0', 'SEMANTIC_DRIFT'],
    ['a patch is content', '1.4.0', '1.4.1', 'CONTENT_DRIFT'],
    ['the same version is content', '1.4.0', '1.4.0', 'CONTENT_DRIFT'],
  ]) {
    test(`drift level: ${name}`, () => {
      withOrigin({ 'package.json': pkg(before) }, (o) => {
        analysed(o);
        o.commit({ 'package.json': pkg(after), 'x.txt': 'x\n' });
        const row = drift(o);
        assert.equal(row.level, level, row.why);
      });
    });
  }

  test('a new breaking changelog entry is semantic, and an old one is not', () => {
    withOrigin({ 'package.json': pkg('1.0.0'), 'CHANGELOG.md': '# Changelog\n\n- BREAKING: ancient history\n' }, (o) => {
      analysed(o);
      o.commit({ 'x.txt': 'x\n' });
      assert.equal(drift(o).level, 'CONTENT_DRIFT', 'an entry that was already there counted as new');
      o.commit({ 'CHANGELOG.md': '# Changelog\n\n- **Breaking change:** renamed run()\n- BREAKING: ancient history\n' });
      assert.equal(drift(o).level, 'SEMANTIC_DRIFT');
    });
  });

  test('an unreachable remote is unknown, never a change', () => {
    withOrigin({ 'package.json': pkg('1.0.0') }, (o) => {
      analysed(o);
      rmSync(o.origin, { recursive: true, force: true });
      const row = drift(o);
      assert.equal(row.level, 'UNKNOWN_DRIFT');
      assert.equal(row.exit, 2);
    });
  });

  test('an address that names another repository never reaches git', () => {
    // The profile is written by a model that has just read a hostile repository.
    withOrigin({ 'package.json': pkg('1.0.0') }, (o) => {
      analysed(o);
      const file = join(stateDir(o.key), 'manifest.json');
      const { url, ...withoutUrl } = readJson(file);
      assert.equal(url, o.url, 'the clone step did not record the address');
      writeJson(file, withoutUrl);
      for (const hostile of ['--upload-pack=touch /tmp/owned', 'ext::sh -c id', 'https://github.com/acme/other']) {
        writeJson(join(stateDir(o.key), 'profile.json'), profileOf(o.key, hostile));
        const row = drift(o);
        assert.equal(row.level, 'UNKNOWN_DRIFT');
        assert.match(row.why, /does not name acme\.sample/);
      }
    });
  });

  test('cloning a repository that moved fetches the new commit', () => {
    withOrigin({ 'README.md': 'old\n' }, (o) => {
      o.run('clone.mjs', o.url);
      const sha = o.commit({ 'README.md': 'new\n' });
      const out = o.run('clone.mjs', o.url);
      assert.match(out.stderr, /the repository has moved/);
      assert.equal(readFileSync(join(o.clone, 'README.md'), 'utf8'), 'new\n', 'the old code was handed back');
      assert.equal(readJson(join(stateDir(o.key), 'manifest.json')).sha, sha);
    });
  });

  test('an unreachable remote reuses the clone and says nobody checked', () => {
    withOrigin({ 'README.md': 'x\n', 'AGENTS.md': 'x\n' }, (o) => {
      o.run('clone.mjs', o.url);
      rmSync(o.origin, { recursive: true, force: true });
      const out = o.run('clone.mjs', o.url);
      assert.equal(out.status, 0, out.stdout);
      assert.match(out.stdout, /not checked for newer commits/);
      assert.match(out.stdout, /AGENTS\.md/, 'the quarantine record was lost offline');
    });
  });

  test('results for the old commit are archived whole, and nothing counts as done', () => {
    withOrigin({ 'README.md': 'old\n' }, (o) => {
      analysed(o);
      const old = readJson(join(stateDir(o.key), 'manifest.json')).sha;
      const wrote = o.run('write-payload.mjs', 'technical', o.key, { verdicts: [] });
      assert.equal(wrote.status, 0, wrote.stderr);
      assert.ok(repoProgress(o.key).complete.includes('technical'), 'precondition: the stage is done');

      o.commit({ 'README.md': 'new\n' });
      o.run('clone.mjs', o.url);
      assert.deepEqual(repoProgress(o.key).complete, ['clone']);
      assert.ok(!/technical/.test(o.run('state.mjs', 'show').stdout), 'show still reports the old stage as done');
      const kept = join(stateDir(o.key), 'history', old.slice(0, 12));
      assert.deepEqual(readdirSync(kept).sort(), ['manifest.json', 'profile.json', 'stages.json', 'technical.json']);
    });
  });

  test('returning to a commit does not overwrite its earlier archive', () => {
    withOrigin({ 'README.md': 'one\n' }, (o) => {
      const first = o.git('rev-parse', 'HEAD');
      o.run('clone.mjs', o.url);
      o.commit({ 'README.md': 'two\n' });
      const second = o.git('rev-parse', 'HEAD');
      for (const sha of [second, first, second]) {
        o.git('reset', '-q', '--hard', sha);
        o.run('clone.mjs', o.url);
      }
      const kept = readdirSync(join(stateDir(o.key), 'history')).sort();
      assert.deepEqual(kept, [first.slice(0, 12), `${first.slice(0, 12)}-2`, second.slice(0, 12)].sort());
    });
  });

  test('a stage recorded without a commit, as 0.2.0 wrote it, is redone', () => {
    withOrigin({ 'README.md': 'x\n' }, (o) => {
      o.run('clone.mjs', o.url);
      o.run('write-payload.mjs', 'technical', o.key, { verdicts: [] });
      const file = join(stateDir(o.key), 'stages.json');
      const stages = readJson(file);
      delete stages.technical.sha;
      writeJson(file, stages);
      assert.ok(!repoProgress(o.key).complete.includes('technical'));
    });
  });

  test('a file read at an earlier commit does not vouch for a verdict about this one', () => {
    withOrigin({ 'README.md': 'Ships four plugins today.\n' }, (o) => {
      o.run('clone.mjs', o.url);
      const text = 'z'.repeat(30);
      const profile = {
        schema_version: 1, ...profileOf(o.key, o.url), prose: { what_it_does: text, how_it_works: text, verdict: text },
        claims: [{
          claim: 'four plugins', tier: 'self-reported', evidence: 'e', quote: 'Ships four plugins today.', source: { path: 'README.md', line: 1 },
          verdicts: [{ agent: 'technical-verifier', tier: 'self-reported', cited_files: ['README.md'] }],
        }],
      };
      const read = () => recordRead({ tool_input: { file_path: join(o.clone, 'README.md') }, tool_name: 'Read', agent_type: 'technical-verifier' });
      read();
      assert.ok(validateProfile(profile, { key: o.key }).ok, 'precondition: a read at this commit counts');

      const log = join(stateDir(o.key), 'reads.jsonl');
      const stale = JSON.parse(readFileSync(log, 'utf8').trim());
      rmSync(log);
      appendFileSync(log, `${JSON.stringify({ ...stale, sha: '0'.repeat(40) })}\n`);
      const { ok, errors } = validateProfile(profile, { key: o.key });
      assert.ok(!ok && errors.some((e) => /did not read at this commit/.test(e)), errors.join('; '));

      read();
      assert.ok(validateProfile(profile, { key: o.key }).ok);
      assert.ok(existsSync(log));
    });
  });

  test('version comparison separates "the same" from "cannot tell"', () => {
    assert.equal(isFeatureBump('1.2.3', '1.2.9'), false);
    assert.equal(isFeatureBump('1.2.3', '1.3.0'), true);
    assert.equal(isFeatureBump('1.2', '2.0'), true);
    assert.equal(isFeatureBump('', '1.0.0'), null);
    assert.equal(isFeatureBump('1.0.0', undefined), null);
    assert.deepEqual(newBreakingLines('a\n- BREAKING x', '- BREAKING x\nb'), []);
    assert.deepEqual(newBreakingLines('', undefined), []);
  });
};
