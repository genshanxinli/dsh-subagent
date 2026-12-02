// Git worktree manager for dsh-subagent. Zero-dependency; never uses a shell.
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

export class NotAGitRepoError extends Error {
  constructor(dir) {
    super(`Not a git repository: ${dir}`);
    this.name = 'NotAGitRepoError';
    this.code = 'NOT_A_GIT_REPO';
  }
}

export function defaultRoot() {
  const home = process.env.DSH_SUBAGENT_HOME || path.join(os.homedir(), '.dsh-subagent');
  return path.join(home, 'worktrees');
}

export function sanitizeId(id) {
  const s = String(id ?? '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-.]+|[-.]+$/g, '').replace(/\.lock$/, '').slice(0, 64);
  if (!s) throw new Error(`Invalid worktree id: ${JSON.stringify(id)}`);
  return s;
}

const IDENT = ['-c', 'user.name=dsh-subagent', '-c', 'user.email=dsh-subagent@localhost'];

/** Run git; resolves {code, stdout, stderr}; rejects only on spawn failure. */
export function git(args, { cwd, input, env } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn('git', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', reject);
    p.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
    p.stdin.on('error', () => {});
    p.stdin.end(input ?? '');
  });
}

async function ok(args, opts) {
  const r = await git(args, opts);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

async function repoTop(dir) {
  let r;
  try { r = await git(['rev-parse', '--show-toplevel'], { cwd: dir }); } catch { throw new NotAGitRepoError(dir); }
  if (r.code !== 0) throw new NotAGitRepoError(dir);
  return await fs.realpath(r.stdout.trim());
}

/** Main (common) repo root for any worktree path. */
async function mainRoot(wt) {
  const common = await ok(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: wt });
  return await fs.realpath(path.basename(common) === '.git' ? path.dirname(common) : common);
}

const baseKey = (branch) => `branch.${branch}.dshbase`;

export class WorktreeManager {
  constructor({ root } = {}) { this.root = root || defaultRoot(); }

  async create({ repo, id, baseRef = 'HEAD', root } = {}) {
    const repoRoot = await repoTop(repo);
    const sid = sanitizeId(id);
    const base = await ok(['rev-parse', '--verify', `${baseRef}^{commit}`], { cwd: repoRoot });
    const wtPath = path.join(root || this.root, sid);
    const branch = `dsh/${sid}`;
    await fs.mkdir(path.dirname(wtPath), { recursive: true });
    await ok(['worktree', 'add', '-b', branch, wtPath, base], { cwd: repoRoot });
    await ok(['config', baseKey(branch), base], { cwd: repoRoot });
    return { path: await fs.realpath(wtPath), branch, base, repoRoot };
  }

  async _info(wt) {
    const repoRoot = await mainRoot(wt);
    const branch = (await git(['branch', '--show-current'], { cwd: wt })).stdout.trim();
    let base = branch ? (await git(['config', baseKey(branch)], { cwd: repoRoot })).stdout.trim() : '';
    if (!base) {
      const r = await git(['merge-base', 'HEAD', (await git(['rev-parse', 'HEAD'], { cwd: repoRoot })).stdout.trim() || 'HEAD'], { cwd: wt });
      base = r.stdout.trim() || 'HEAD';
    }
    return { repoRoot, branch, base };
  }

  async status(wt) {
    const { branch, base } = await this._info(wt);
    const out = (await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: wt })).stdout;
    const files = [];
    const parts = out.split('\0').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i];
      files.push({ status: e.slice(0, 2).trim() || '?', path: e.slice(3) });
      if (e[0] === 'R' || e[0] === 'C') i++; // skip rename source
    }
    const ahead = Number((await git(['rev-list', '--count', `${base}..HEAD`], { cwd: wt })).stdout.trim()) || 0;
    return { dirty: files.length > 0, files, ahead, branch };
  }

  async diff(wt, { base, stat = false, maxBytes = 200000 } = {}) {
    const info = await this._info(wt);
    const b = base || info.base;
    const untrackedFiles = (await git(['ls-files', '--others', '--exclude-standard', '-z'], { cwd: wt })).stdout.split('\0').filter(Boolean);
    let patch = (await git(['diff', '--binary', b], { cwd: wt })).stdout;
    for (const f of untrackedFiles) patch += (await git(['diff', '--no-index', '--binary', '--', '/dev/null', f], { cwd: wt })).stdout;
    const statOut = (await git(['diff', '--stat', b], { cwd: wt })).stdout;
    const statText = statOut + untrackedFiles.map((f) => ` ${f} (untracked)\n`).join('');
    let truncated = false;
    if (Buffer.byteLength(patch) > maxBytes) { patch = Buffer.from(patch).subarray(0, maxBytes).toString('utf8'); truncated = true; }
    return { patch: stat ? '' : patch, stat: statText, truncated: stat ? false : truncated, untrackedFiles };
  }

  async _target(info, into) {
    const cur = (await git(['branch', '--show-current'], { cwd: info.repoRoot })).stdout.trim();
    return { cur, target: into || cur };
  }

  async mergeCheck(wt, { into } = {}) {
    const info = await this._info(wt);
    const { cur, target } = await this._target(info, into);
    const baseBranch = target;
    const ahead = Number((await git(['rev-list', '--count', `${info.base}..HEAD`], { cwd: wt })).stdout.trim()) || 0;
    if (!target) return { clean: false, conflicts: [], baseBranch: '', ahead, error: 'target repo is on a detached HEAD; pass `into`' };
    let r = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', target, info.branch || 'HEAD'], { cwd: info.repoRoot });
    if (r.code === 0) return { clean: true, conflicts: [], baseBranch, ahead };
    if (r.code === 1) {
      const lines = r.stdout.split('\n').slice(1);
      const conflicts = [...new Set(lines.slice(0, lines.indexOf('') < 0 ? undefined : lines.indexOf('')).filter(Boolean))];
      return { clean: false, conflicts, baseBranch, ahead };
    }
    // Old git fallback (< 2.38): three-way textual merge-tree.
    const mb = await git(['merge-base', target, info.branch || 'HEAD'], { cwd: info.repoRoot });
    if (mb.code !== 0) return { clean: false, conflicts: [], baseBranch, ahead, error: mb.stderr.trim() };
    r = await git(['merge-tree', mb.stdout.trim(), target, info.branch || 'HEAD'], { cwd: info.repoRoot });
    const conflicts = [];
    let cur2 = null;
    for (const l of r.stdout.split('\n')) {
      const m = /^\s+(?:our|their|base)\s+\d+ [0-9a-f]+ (.+)$/.exec(l);
      if (m) cur2 = m[1];
      if (/^\+<<<<<<< /.test(l) && cur2) conflicts.push(cur2);
    }
    const uniq = [...new Set(conflicts)];
    return { clean: uniq.length === 0, conflicts: uniq, baseBranch, ahead };
  }

  async land(wt, { strategy = 'merge', into, message } = {}) {
    try {
      const info = await this._info(wt);
      if (!info.branch) return { ok: false, strategy, error: 'worktree is on a detached HEAD' };
      const msg = message || `Land ${info.branch}`;
      // 1. auto-commit dirty work
      if ((await git(['status', '--porcelain'], { cwd: wt })).stdout.trim()) {
        await ok(['add', '-A'], { cwd: wt });
        await ok([...IDENT, 'commit', '-m', message || `dsh-subagent: work from ${info.branch}`], { cwd: wt });
      }
      const { cur, target } = await this._target(info, into);
      if (!cur) return { ok: false, strategy, error: 'target repo is on a detached HEAD' };
      if (target !== cur) return { ok: false, strategy, error: `target repo has '${cur}' checked out, not '${target}'; check it out first` };
      const R = info.repoRoot;
      const abortConflicts = async (abortArgs) => {
        const c = (await git(['diff', '--name-only', '--diff-filter=U'], { cwd: R })).stdout.split('\n').filter(Boolean);
        await git(abortArgs, { cwd: R });
        return c;
      };
      if (strategy === 'merge') {
        const r = await git([...IDENT, 'merge', '--no-ff', '-m', msg, info.branch], { cwd: R });
        if (r.code !== 0) return { ok: false, strategy, conflicts: await abortConflicts(['merge', '--abort']), error: (r.stderr || r.stdout).trim() };
      } else if (strategy === 'squash') {
        const r = await git(['merge', '--squash', info.branch], { cwd: R });
        if (r.code !== 0) return { ok: false, strategy, conflicts: await abortConflicts(['reset', '--merge']), error: (r.stderr || r.stdout).trim() };
        if ((await git(['diff', '--cached', '--quiet'], { cwd: R })).code !== 0) await ok([...IDENT, 'commit', '-m', msg], { cwd: R });
      } else if (strategy === 'cherry-pick') {
        const commits = (await ok(['rev-list', '--reverse', '--no-merges', `${info.base}..${info.branch}`], { cwd: R })).split('\n').filter(Boolean);
        if (commits.length) {
          const r = await git([...IDENT, 'cherry-pick', ...commits], { cwd: R });
          if (r.code !== 0) return { ok: false, strategy, conflicts: await abortConflicts(['cherry-pick', '--abort']), error: (r.stderr || r.stdout).trim() };
        }
      } else if (strategy === 'patch') {
        const patch = (await git(['diff', '--binary', `${info.base}..${info.branch}`], { cwd: R })).stdout;
        if (!patch) return { ok: true, strategy, applied: false };
        const r = await git(['apply', '--binary', '--index', '--3way'], { cwd: R, input: patch });
        if (r.code !== 0) {
          const c = (await git(['diff', '--name-only', '--diff-filter=U'], { cwd: R })).stdout.split('\n').filter(Boolean);
          await git(['reset', '--merge'], { cwd: R });
          return { ok: false, strategy, conflicts: c, error: r.stderr.trim() };
        }
        return { ok: true, strategy, applied: true }; // staged, uncommitted
      } else return { ok: false, strategy, error: `unknown strategy: ${strategy}` };
      return { ok: true, strategy, commit: await ok(['rev-parse', 'HEAD'], { cwd: R }) };
    } catch (e) {
      return { ok: false, strategy, error: e.message };
    }
  }

  async cleanup(wt, { deleteBranch = true, force = false } = {}) {
    const info = await this._info(wt);
    await ok(['worktree', 'remove', ...(force ? ['--force'] : []), wt], { cwd: info.repoRoot });
    if (deleteBranch && info.branch) {
      await git(['branch', '-D', info.branch], { cwd: info.repoRoot });
      await git(['config', '--unset', baseKey(info.branch)], { cwd: info.repoRoot });
    }
    await git(['worktree', 'prune'], { cwd: info.repoRoot });
  }

  async list(repo) {
    const top = await repoTop(repo);
    const out = await ok(['worktree', 'list', '--porcelain'], { cwd: top });
    const res = [];
    for (const block of out.split('\n\n')) {
      const o = {};
      for (const l of block.split('\n')) { const [k, ...v] = l.split(' '); o[k] = v.join(' '); }
      if (o.branch?.startsWith('refs/heads/dsh/')) res.push({ path: o.worktree, branch: o.branch.slice(11), head: o.HEAD });
    }
    return res;
  }
}

const _d = new WorktreeManager();
export const create = (o) => _d.create(o);
export const status = (p) => _d.status(p);
export const diff = (p, o) => _d.diff(p, o);
export const mergeCheck = (p, o) => _d.mergeCheck(p, o);
export const land = (p, o) => _d.land(p, o);
export const cleanup = (p, o) => _d.cleanup(p, o);
export const list = (r) => _d.list(r);
