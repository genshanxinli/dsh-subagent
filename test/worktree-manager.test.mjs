import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WorktreeManager, NotAGitRepoError, git, sanitizeId } from '../src/worktree-manager.mjs';

let tmp, repo, wm;
const sh = async (args, cwd) => { const r = await git(args, { cwd }); assert.equal(r.code, 0, r.stderr); return r.stdout.trim(); };
const mkrepo = async (name) => {
  const d = path.join(tmp, name);
  await fs.mkdir(d);
  await sh(['init', '-q', '-b', 'main'], d);
  await sh(['config', 'user.name', 't'], d); await sh(['config', 'user.email', 't@t'], d);
  await fs.writeFile(path.join(d, 'a.txt'), 'one\ntwo\nthree\n');
  await sh(['add', '-A'], d); await sh(['commit', '-qm', 'init'], d);
  return await fs.realpath(d);
};
before(async () => { tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wt-'))); repo = await mkrepo('r'); wm = new WorktreeManager({ root: path.join(tmp, 'wts') }); });
after(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

test('sanitizeId', () => {
  assert.equal(sanitizeId('a b/c'), 'a-b-c');
  assert.throws(() => sanitizeId('///'));
});

test('non-git repo throws NotAGitRepoError', async () => {
  const d = path.join(tmp, 'plain'); await fs.mkdir(d);
  await assert.rejects(() => wm.create({ repo: d, id: 'x' }), (e) => e instanceof NotAGitRepoError && e.code === 'NOT_A_GIT_REPO');
});

test('create/status/diff/list/cleanup', async () => {
  const w = await wm.create({ repo, id: 'job 1' });
  assert.equal(w.branch, 'dsh/job-1');
  assert.equal(w.repoRoot, repo);
  assert.equal(w.base, await sh(['rev-parse', 'HEAD'], repo));
  let s = await wm.status(w.path);
  assert.deepEqual([s.dirty, s.ahead, s.branch], [false, 0, 'dsh/job-1']);
  await fs.writeFile(path.join(w.path, 'a.txt'), 'one\nTWO\nthree\n');
  await fs.writeFile(path.join(w.path, 'new.txt'), 'hello\n');
  s = await wm.status(w.path);
  assert.equal(s.dirty, true);
  assert.deepEqual(s.files.map((f) => f.path).sort(), ['a.txt', 'new.txt']);
  const d = await wm.diff(w.path);
  assert.match(d.patch, /\+TWO/); assert.match(d.patch, /\+hello/);
  assert.deepEqual(d.untrackedFiles, ['new.txt']);
  assert.equal(d.truncated, false);
  assert.equal((await wm.diff(w.path, { maxBytes: 10 })).truncated, true);
  assert.equal((await wm.diff(w.path, { stat: true })).patch, '');
  assert.equal((await wm.list(repo)).length, 1);
  await assert.rejects(() => wm.cleanup(w.path)); // dirty without force
  await wm.cleanup(w.path, { force: true });
  assert.equal((await wm.list(repo)).length, 0);
  assert.equal(await sh(['branch', '--list', 'dsh/job-1'], repo), '');
});

test('mergeCheck clean + merge land auto-commits dirty', async () => {
  const w = await wm.create({ repo, id: 'm1' });
  await fs.writeFile(path.join(w.path, 'b.txt'), 'b\n');
  const mc = await wm.mergeCheck(w.path);
  assert.deepEqual([mc.clean, mc.baseBranch], [true, 'main']);
  const r = await wm.land(w.path, { strategy: 'merge', message: 'land m1' });
  assert.equal(r.ok, true); assert.ok(r.commit);
  assert.equal(await fs.readFile(path.join(repo, 'b.txt'), 'utf8'), 'b\n');
  assert.equal(await sh(['log', '-1', '--format=%s'], repo), 'land m1');
  await wm.cleanup(w.path);
});

test('conflict: mergeCheck reports, land fails and leaves repo clean', async () => {
  const w = await wm.create({ repo, id: 'c1' });
  await fs.writeFile(path.join(w.path, 'a.txt'), 'one\nWT\nthree\n');
  await sh(['commit', '-qam', 'wt'], w.path);
  await fs.writeFile(path.join(repo, 'a.txt'), 'one\nMAIN\nthree\n');
  await sh(['commit', '-qam', 'main'], repo);
  const mc = await wm.mergeCheck(w.path);
  assert.equal(mc.clean, false); assert.deepEqual(mc.conflicts, ['a.txt']);
  const r = await wm.land(w.path, { strategy: 'merge' });
  assert.equal(r.ok, false); assert.deepEqual(r.conflicts, ['a.txt']);
  assert.equal(await sh(['status', '--porcelain'], repo), '');
  await wm.cleanup(w.path);
});

test('squash land', async () => {
  const r2 = await mkrepo('r2');
  const w = await wm.create({ repo: r2, id: 's1' });
  await fs.writeFile(path.join(w.path, 'x.txt'), '1\n'); await sh(['add', '-A'], w.path); await sh(['commit', '-qm', 'c1'], w.path);
  await fs.writeFile(path.join(w.path, 'y.txt'), '2\n');
  const r = await wm.land(w.path, { strategy: 'squash', message: 'squashed' });
  assert.equal(r.ok, true);
  assert.equal(await sh(['log', '-1', '--format=%s'], r2), 'squashed');
  assert.equal(await sh(['rev-list', '--count', 'HEAD'], r2), '2');
  assert.equal(await fs.readFile(path.join(r2, 'y.txt'), 'utf8'), '2\n');
  await wm.cleanup(w.path);
});

test('cherry-pick land', async () => {
  const r3 = await mkrepo('r3');
  const w = await wm.create({ repo: r3, id: 'cp1' });
  await fs.writeFile(path.join(w.path, 'x.txt'), '1\n'); await sh(['add', '-A'], w.path); await sh(['commit', '-qm', 'pick me'], w.path);
  const r = await wm.land(w.path, { strategy: 'cherry-pick' });
  assert.equal(r.ok, true);
  assert.equal(await sh(['log', '-1', '--format=%s'], r3), 'pick me');
  await wm.cleanup(w.path);
});

test('patch land stages without committing', async () => {
  const r4 = await mkrepo('r4');
  const w = await wm.create({ repo: r4, id: 'p1' });
  await fs.writeFile(path.join(w.path, 'p.txt'), 'patch\n');
  const r = await wm.land(w.path, { strategy: 'patch' });
  assert.equal(r.ok, true); assert.equal(r.applied, true);
  assert.equal(await sh(['rev-list', '--count', 'HEAD'], r4), '1');
  assert.match(await sh(['status', '--porcelain'], r4), /A  p\.txt/);
  await wm.cleanup(w.path);
});

test('unknown strategy / wrong target branch', async () => {
  const r5 = await mkrepo('r5');
  const w = await wm.create({ repo: r5, id: 'u1' });
  assert.equal((await wm.land(w.path, { strategy: 'nope' })).ok, false);
  assert.equal((await wm.land(w.path, { into: 'other' })).ok, false);
  await wm.cleanup(w.path);
});
