// Choosing a version: what is accepted, what it resolves to, and whether the report can be trusted to say.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cloneRepo } from '../core/lib/clone.mjs';
import { paths } from '../core/lib/paths.mjs';
import { listProfiles, renderReport } from '../core/lib/render.mjs';
import { readJson, writeJson } from '../core/lib/state.mjs';
import { describeRevision, parseTarget, resolveRef, validRef } from '../core/lib/target.mjs';
import { validateProfile } from '../core/lib/validate.mjs';
import { withOrigin } from './helpers/origin.mjs';

const REPO = 'https://github.com/acme/tool';
const text = 'z'.repeat(30);
const dir = (key) => join(paths.reposDir(), key);
const manifest = (key) => readJson(join(dir(key), 'manifest.json'));
const profile = (key, repo = {}) => ({
  schema_version: 1,
  repo: { key, owner: 'acme', name: 'sample', url: 'https://github.com/acme/sample', ...repo },
  analyzed_at: '2026-12-24T00:00:00.000Z',
  prose: { what_it_does: text, how_it_works: text, verdict: text },
  claims: [],
  coverage: { claims_total: 0, verified: 0, self_reported: 0, contradicted: 0, unverifiable: 0, uncovered: 0 },
});

export default ({ test, assert }) => {
  test('every way of naming a version parses to the same repository', () => {
    const sha = 'a'.repeat(40);
    for (const [input, ref] of [
      [REPO, null], [`${REPO}/`, null], [`${REPO}.git`, null],
      [`${REPO}@v1.2.3`, 'v1.2.3'],
      [`${REPO}@release/1.x`, 'release/1.x'],
      [`${REPO}@@scope/pkg@1.2.3`, '@scope/pkg@1.2.3'],
      [`${REPO}/releases/tag/v1.2.3`, 'v1.2.3'],
      [`${REPO}/releases/tag/%40scope%2Fpkg%401.2.3`, '@scope/pkg@1.2.3'],
      [`${REPO}/tree/v1.2.3/`, 'v1.2.3'],
      [`${REPO}/tree/main?tab=readme`, 'main'],
      [`${REPO}/commit/${sha}`, sha],
    ]) {
      assert.deepEqual(parseTarget(input), { url: REPO, key: 'acme.tool', ref }, `wrong parse of ${input}`);
    }
  });

  test('names that are not usable versions are rejected before anything runs', () => {
    for (const ref of ['--upload-pack=touch /tmp/x', '-b', 'a..b', '../../etc', 'a b', 'a\tb', 'a\nb', 'a~1', 'a^{}', 'a:b', 'x@{1}', '@', '/a', 'a/', 'a//b', 'a.lock', '.hidden', 'a/.b', 'a.', 'a,b', 'a*', '[a]', 'a\\b', '', 'x'.repeat(201)]) {
      assert.equal(validRef(ref), false, `accepted ${JSON.stringify(ref)}`);
      assert.equal(parseTarget(`${REPO}@${ref}`), null, `parsed ${JSON.stringify(ref)}`);
    }
    assert.equal(parseTarget(`${REPO}/releases/tag/%2Dx`), null, 'an encoded dash got through');
    assert.equal(parseTarget(`${REPO}/releases/tag/%`), null, 'a broken escape was not handled');
    assert.equal(parseTarget(`${REPO}/issues/1`), null);
  });

  test('a tag wins over a branch, and the clash is reported', () => {
    withOrigin({ 'README.md': 'release\n' }, ({ git, commit, run, url, clone }) => {
      git('tag', 'v1.0.0');
      git('checkout', '-qb', 'v1.0.0');
      commit({ 'README.md': 'swapped\n' });
      const out = run('clone.mjs', `${url}@v1.0.0`);
      assert.equal(out.status, 0, out.stdout + out.stderr);
      assert.equal(readFileSync(join(clone, 'README.md'), 'utf8'), 'release\n', 'the branch replaced the release');
      assert.match(out.stdout, /WARNING: a branch is also called v1\.0\.0/);
      run('clone.mjs', `${url}@refs/heads/v1.0.0`);
      assert.equal(readFileSync(join(clone, 'README.md'), 'utf8'), 'swapped\n', 'the branch cannot be asked for explicitly');
    });
  });

  test('lightweight tags, annotated tags, branches and commits all resolve', () => {
    withOrigin({ 'README.md': 'one\n' }, ({ git, commit, run, url, key }) => {
      const one = git('rev-parse', 'HEAD');
      git('tag', 'light');
      git('-c', 'user.email=t@t', '-c', 'user.name=t', 'tag', '-a', 'annotated', '-m', 'x');
      const two = commit({ 'README.md': 'two\n' });
      git('branch', 'side/way');
      commit({ 'README.md': 'three\n' });
      for (const [ref, sha, tracking] of [['light', one, 'tag'], ['annotated', one, 'tag'], ['side/way', two, 'branch'], [two, two, 'commit']]) {
        const out = run('clone.mjs', `${url}@${ref}`);
        assert.equal(out.status, 0, out.stdout + out.stderr);
        const m = manifest(key);
        assert.deepEqual([m.sha, m.tracking, m.requested], [sha, tracking, ref], `${ref} resolved wrongly`);
      }
      assert.deepEqual(manifest(key).tags, [], 'a commit without tags claims some');
    });
  });

  test('a version that does not exist says so, and leaves the current clone alone', () => {
    withOrigin({ 'README.md': 'x\n' }, ({ git, run, url, key, clone }) => {
      git('tag', 'v1.0.0');
      run('clone.mjs', url);
      const before = manifest(key);
      const missing = run('clone.mjs', `${url}@1.0.0`);
      assert.equal(missing.status, 1);
      assert.match(missing.stdout, /no tag or branch is called 1\.0\.0\. There is a tag called v1\.0\.0/);
      assert.match(run('clone.mjs', `${url}@abcdef1`).stdout, /use all 40 characters/);
      assert.match(run('clone.mjs', `${url}@${'0'.repeat(40)}`).stdout, /clone failed/);
      assert.equal(readFileSync(join(clone, 'README.md'), 'utf8'), 'x\n', 'a commit that does not exist cost the user their clone');
      assert.deepEqual(manifest(key), before, 'a failed request rewrote the record');
    });
  });

  test('two versions of one repository in one run are not mixed', () => {
    withOrigin({ 'README.md': 'x\n' }, ({ git, commit, run, url, key }) => {
      const first = git('rev-parse', 'HEAD');
      git('tag', 'v1');
      commit({ 'README.md': 'y\n' });
      const out = run('clone.mjs', `${url}@v1`, url);
      assert.equal(out.status, 1);
      assert.match(out.stdout, /one version of a repository at a time/);
      assert.equal(manifest(key).sha, first);
    });
  });

  test('a refusal for one version does not block another', () => {
    withOrigin({ 'README.md': 'x\n' }, ({ git, commit, url }) => {
      git('tag', 'v1');
      commit({ 'big.bin': 'x'.repeat(8 * 1024 * 1024 + 1) });
      assert.match(cloneRepo(url).reason, /file-too-large/);
      assert.equal(cloneRepo(url).repeated, true, 'the refusal was not remembered');
      assert.ok(cloneRepo(`${url}@v1`).ok, 'the small release was refused because the newest commit is too big');
    });
  });

  test('a tag that moves is semantic drift with a warning, and one that vanishes is unknown', () => {
    withOrigin({ 'package.json': '{"version":"1.0.0"}' }, ({ git, commit, run, url, key }) => {
      git('tag', 'v1.0.0');
      run('clone.mjs', `${url}@v1.0.0`);
      writeJson(join(dir(key), 'profile.json'), profile(key));
      const drift = () => JSON.parse(run('drift.mjs', '--json').stdout)[0];
      commit({ 'README.md': 'main moves on\n' });
      assert.equal(drift().level, 'NO_DRIFT', 'a newer commit on main counted against a tag');
      git('tag', '-f', 'v1.0.0');
      const row = drift();
      assert.equal(row.level, 'SEMANTIC_DRIFT');
      assert.match(row.warning, /now points at different code/);
      assert.match(run('drift.mjs').stdout, /WARNING/);
      git('tag', '-d', 'v1.0.0');
      assert.equal(drift().level, 'UNKNOWN_DRIFT');
      assert.match(drift().warning, /deleted/);
    });
  });

  test('a branch drifts with itself, and a commit never does', () => {
    withOrigin({ 'package.json': '{"version":"1.0.0"}' }, ({ git, commit, run, url, key }) => {
      const pinned = git('rev-parse', 'HEAD');
      git('branch', 'stable');
      const drift = () => JSON.parse(run('drift.mjs', '--json').stdout)[0].level;
      run('clone.mjs', `${url}@stable`);
      writeJson(join(dir(key), 'profile.json'), profile(key));
      commit({ 'package.json': '{"version":"2.0.0"}' });
      assert.equal(drift(), 'NO_DRIFT', 'main moved and stable did not');
      git('branch', '-f', 'stable', 'main');
      assert.equal(drift(), 'SEMANTIC_DRIFT');
      run('clone.mjs', `${url}@${pinned}`);
      writeJson(join(dir(key), 'profile.json'), profile(key));
      assert.equal(drift(), 'NO_DRIFT');
    });
  });

  test('a profile cannot claim a commit that was not cloned', () => {
    withOrigin({ 'README.md': 'x\n' }, ({ git, run, url, key }) => {
      run('clone.mjs', url);
      const sha = git('rev-parse', 'HEAD');
      const check = (claimed) => validateProfile(profile(key, { sha: claimed }), { key }).ok;
      assert.ok(check(sha) && check(sha.slice(0, 12)) && check(undefined), 'the real commit was rejected');
      for (const invented of ['deadbeef', '0'.repeat(40), sha.slice(0, 5), 42]) assert.ok(!check(invented), `accepted ${invented}`);
    });
  });

  test('the report states the version from the record, whatever the profile says', () => {
    withOrigin({ 'package.json': '{"version":"1.0.0"}' }, ({ git, commit, run, url, key }) => {
      git('tag', 'v1.0.0');
      const sha = commit({ 'README.md': 'later\n' });
      run('clone.mjs', url);
      writeJson(join(dir(key), 'profile.json'), profile(key, { ref: 'v9.9.9' }));
      const md = readFileSync(renderReport({ now: new Date(0) }).path, 'utf8');
      assert.match(md, /Version analysed: newest commit on `main`, not a tagged release \(its manifest says `1\.0\.0`\)/);
      assert.ok(md.includes(sha.slice(0, 12)));
      assert.ok(!md.includes('v9.9.9'), 'a version typed by the model reached the report');

      run('clone.mjs', `${url}@v1.0.0`);
      writeJson(join(dir(key), 'profile.json'), profile(key));
      assert.match(readFileSync(renderReport({ now: new Date(0) }).path, 'utf8'), /Version analysed: tag `v1\.0\.0`/);
      const llms = readFileSync(join(paths.outputDir(), 'llms.txt'), 'utf8');
      assert.match(llms, /- commit: [0-9a-f]{40} \(tag v1\.0\.0\)/);
    });
  });

  test('tagging the commit later updates the record without discarding results', () => {
    withOrigin({ 'README.md': 'x\n' }, ({ git, run, url, key }) => {
      run('clone.mjs', url);
      writeJson(join(dir(key), 'profile.json'), profile(key));
      git('tag', 'v1.0.0');
      run('clone.mjs', url);
      assert.deepEqual(manifest(key).tags, ['v1.0.0']);
      assert.ok(existsSync(join(dir(key), 'profile.json')), 'results for the same commit were archived');
      assert.equal(describeRevision(listProfiles()[0].revision), 'newest commit on main, tagged v1.0.0');
    });
  });

  test('a clone moved by another project stops the render, and --restore puts it back', () => {
    withOrigin({ 'README.md': 'one\n', 'AGENTS.md': 'x\n' }, ({ git, commit, run, url, key, clone, dir: tmp }) => {
      const one = git('rev-parse', 'HEAD');
      run('clone.mjs', url);
      writeJson(join(dir(key), 'profile.json'), profile(key));
      const before = manifest(key);
      commit({ 'README.md': 'two\n' });

      const mine = process.env.GROUNDTRUTH_STATE_DIR;
      process.env.GROUNDTRUTH_STATE_DIR = join(tmp, 'other-project');
      run('clone.mjs', url);
      process.env.GROUNDTRUTH_STATE_DIR = mine;

      const blocked = run('render.mjs', '--all');
      assert.equal(blocked.status, 1);
      assert.match(blocked.stderr, /clone\.mjs --restore acme\.sample/);
      const restored = run('clone.mjs', '--restore', key);
      assert.equal(restored.status, 0, restored.stdout + restored.stderr);
      assert.equal(git('--git-dir', join(clone, '.git'), 'rev-parse', 'HEAD'), one);
      assert.ok(!existsSync(join(clone, 'AGENTS.md')), 'restoring skipped quarantine');
      assert.deepEqual(manifest(key), before, 'restoring changed the record');
      assert.equal(run('render.mjs', '--all').status, 0);
      assert.equal(run('clone.mjs', '--restore', 'acme.unknown').status, 1);
    });
  });

  test('offline, a clone stands in only for the request it was made for', () => {
    withOrigin({ 'README.md': 'x\n' }, ({ git, commit, run, url, origin, clone }) => {
      git('tag', 'v1');
      commit({ 'README.md': 'y\n' });
      run('clone.mjs', `${url}@v1`);
      rmSync(origin, { recursive: true, force: true });
      assert.equal(run('clone.mjs', `${url}@v1`).status, 0);
      const other = run('clone.mjs', url);
      assert.equal(other.status, 1, 'the v1 clone was passed off as the newest commit');
      assert.match(other.stdout, /could not reach the repository/);
      assert.ok(existsSync(join(clone, 'README.md')), 'an offline request destroyed a good clone');
    });
  });

  test('a repository cannot break out of the version line', () => {
    const revision = { tracking: 'default', name: 'a`|<b>', tags: ['x`y'], version: '1' };
    const [line] = [describeRevision(revision, (s) => `\`${s.replace(/`/g, '')}\``)];
    assert.equal((line.match(/`/g) || []).length % 2, 0);
    assert.equal(resolveRef({ head: 'h', branch: 'main', branches: new Map(), tags: new Map([['a', 'h'], ['b', 'other']]) }, null).tags.join(), 'a');
  });

  test('git hooks from a personal template do not run on a clone', () => {
    withOrigin({ 'README.md': 'x\n' }, ({ dir: tmp, run, url, clone }) => {
      const config = join(tmp, 'gitconfig');
      const template = join(tmp, 'template');
      writeJson(join(template, 'hooks', 'placeholder.json'), {});
      writeFileSync(join(template, 'hooks', 'post-checkout'), '#!/bin/sh\ntouch ran-the-hook\n', { mode: 0o755 });
      writeFileSync(config, `[init]\n\ttemplateDir = ${template}\n`);
      const previous = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = config;
      try {
        assert.equal(run('clone.mjs', url).status, 0);
      } finally {
        if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = previous;
      }
      assert.ok(!existsSync(join(clone, 'ran-the-hook')));
    });
  });
};
