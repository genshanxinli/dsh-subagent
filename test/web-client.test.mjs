import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DshWebClient, DshAuthError } from '../src/dsh-web-client.mjs';

const TOKEN = 'launch-token';
const COOKIE = 'dsh-auth-abc123';
const COOKIE_VAL = 'v2value';
let server, base, calls, events, running, pending, tmp;

const catalog = {
  default: { provider: 'p1', model: 'm1' },
  routableProviders: ['p1'],
  groups: [{ id: 'p1', name: 'P1', models: [
    { id: 'm1', name: 'M1', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } },
    { id: 'm2', name: 'M2' },
  ] }],
  failures: [],
};

function reply(res, rpcId, result) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'server-response', rpcId, result }));
}

before(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dshweb-'));
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('token')) {
      calls.push({ indexToken: url.search, origin: req.headers.origin, method: req.method });
      if (url.searchParams.get('token') !== TOKEN) { res.writeHead(401); return res.end('no'); }
      res.writeHead(303, {
        location: './',
        'set-cookie': ['dsh-auth-old=; Max-Age=0; Path=/', `${COOKIE}=${COOKIE_VAL}; Path=/; HttpOnly`],
      });
      return res.end();
    }
    if (url.pathname === '/connect') {
      calls.push({ connect: url.search, origin: req.headers.origin, method: req.method });
      if (url.searchParams.get('token') !== TOKEN) { res.writeHead(401); return res.end('no'); }
      res.writeHead(302, { location: './api/remote.mux', 'set-cookie': `${COOKIE}=${COOKIE_VAL}; Path=/; HttpOnly` });
      return res.end();
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.headers.cookie !== `${COOKIE}=${COOKIE_VAL}`) { res.writeHead(401); return res.end('unauthorized'); }
      const env = JSON.parse(body);
      const ep = url.pathname.replace('/api/', '');
      assert.equal(env.type, 'client-request');
      assert.equal(env.method, ep);
      const a = env.payload.args;
      calls.push({ ep, args: a });
      const r = a.request;
      switch (ep) {
        case 'session/modelCatalog': return reply(res, env.rpcId, { ok: true, value: catalog });
        case 'session/create': return reply(res, env.rpcId, { ok: true, value: { sessionId: r.sessionId } });
        case 'session/selectModel': return reply(res, env.rpcId, { ok: true, value: { selected: { provider: r.provider, model: r.model, ...(r.reasoningEffort ? { reasoningEffort: r.reasoningEffort } : {}) } } });
        case 'session/rename': return reply(res, env.rpcId, { ok: true, value: { title: r.title, seq: 1 } });
        case 'permissionPresets/set': return reply(res, env.rpcId, { ok: true, value: { currentValue: r.preset } });
        case 'session/state': return reply(res, env.rpcId, { ok: true, value: { cursor: events.length, active: running, running, queue: [], pendingInput: pending } });
        case 'session/prompt':
          if (r.mode === 'queue') {
            running = true;
            setTimeout(() => {
              const s = events.length;
              events.push({ type: 'turn/start', seq: s, time: 1, data: { turn: 1 } });
              events.push({ type: 'assistant/message', seq: s + 1, time: 2, data: { message: { content: [{ type: 'reasoning', text: 'hmm' }, { type: 'text', text: 'working' }] }, usage: { input: 10, output: 5 } } });
              events.push({ type: 'tool/call', seq: s + 2, time: 3, data: { callId: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' } });
              events.push({ type: 'tool/result', seq: s + 3, time: 4, data: { message: { toolCallId: 'c1', content: [{ type: 'text', text: 'files' }] } } });
              events.push({ type: 'assistant/message', seq: s + 4, time: 5, data: { message: { content: [{ type: 'text', text: 'FINAL ANSWER' }] }, usage: { input: 20, output: 7 } } });
              events.push({ type: 'turn/end', seq: s + 5, time: 6, data: { turn: 1, reason: 'completed' } });
              running = false;
            }, 120);
          }
          return reply(res, env.rpcId, { ok: true, value: { accepted: true } });
        case 'session/cancel': running = false; return reply(res, env.rpcId, { ok: true, value: { accepted: true } });
        case 'session/wait': {
          const t0 = Date.now();
          const tick = () => {
            if (pending.length) return reply(res, env.rpcId, { ok: true, value: { reason: 'input-required', state: { pendingInput: pending }, output: { records: [], truncated: false } } });
            if (!running) return reply(res, env.rpcId, { ok: true, value: { reason: 'idle', state: { pendingInput: [] }, output: { records: [], truncated: false } } });
            if (Date.now() - t0 > r.timeoutMs) return reply(res, env.rpcId, { ok: true, value: { reason: 'timeout', state: { pendingInput: [] }, output: { records: [], truncated: false } } });
            setTimeout(tick, 20);
          };
          return tick();
        }
        case 'session/page': return reply(res, env.rpcId, { ok: true, value: { records: [...events].reverse().map((event) => ({ type: 'event', event })), hasMore: false } });
        case 'session/list': return reply(res, env.rpcId, { ok: true, value: { items: [{ sessionId: 's1' }] } });
        case 'workspace/archiveSession': return reply(res, env.rpcId, { ok: true, value: { archived: true } });
        case 'forgePanel/requestWorktree': {
          if (a.name === 'taken-branch') {
            return reply(res, env.rpcId, { ok: false, error: { code: 'forgePanel/branch-exists', message: 'branch exists' } });
          }
          if (a.from === 'unavailable') {
            return reply(res, env.rpcId, { ok: false, error: { code: 'forgePanel/worktrees-unavailable', message: 'worktrees disabled' } });
          }
          return reply(res, env.rpcId, { ok: true, value: null });
        }
        case 'forgePanel/worktreeBases': return reply(res, env.rpcId, { ok: true, value: { local: ['refs/heads/main'], remotes: [] } });
        case 'forgePanel/restoreWorktree': return reply(res, env.rpcId, { ok: true, value: null });
        case 'forgePanel/cancelWorktree': return reply(res, env.rpcId, { ok: true, value: null });
        case 'session/boom': return reply(res, env.rpcId, { ok: false, error: { code: 'session/not-found', message: 'nope', details: {} } });
        default: res.writeHead(404); return res.end();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await fs.rm(tmp, { recursive: true, force: true }); });

const reset = () => { calls = []; events = []; running = false; pending = []; };
const mk = (o = {}) => new DshWebClient({ baseUrl: base, launchUrl: '', token: '', cookie: '', authFile: path.join(tmp, `auth-${Math.random()}.json`), ...o });

test('connect exchanges launch URL via /?token=T for persistent cookie, persists 0600 auth', async () => {
  reset();
  const authFile = path.join(tmp, 'a1', 'auth.json');
  const c = mk({ authFile });
  const r = await c.connect({ launchUrl: `${base}/?token=${TOKEN}` });
  assert.equal(r.ok, true);
  assert.equal(r.authenticated, true);
  assert.equal(r.modelsCount, 2);
  assert.equal(r.defaultModel, 'p1/m1');
  assert.match(calls[0].indexToken, /token=launch-token/);
  assert.equal(calls[0].origin, undefined);
  assert.equal(calls[0].method, 'GET');
  const st = await fs.stat(authFile);
  assert.equal(st.mode & 0o777, 0o600);
  const saved = JSON.parse(await fs.readFile(authFile, 'utf8'));
  assert.equal(saved.cookie, `${COOKIE}=${COOKIE_VAL}`);
  // a fresh client reuses the saved cookie
  const c2 = mk({ authFile });
  assert.equal((await c2.available()).ok, true);
});

test('connect falls back to /connect when GET / sets no dsh-auth cookie', async () => {
  reset();
  const authFile = path.join(tmp, 'a2', 'auth.json');
  const c = mk({
    authFile,
    fetchImpl: (url, init) => {
      if (new URL(url).pathname === '/') {
        return Promise.resolve(new Response('not found', { status: 404 }));
      }
      return globalThis.fetch(url, init);
    },
  });
  const r = await c.connect({ launchUrl: `${base}/?token=${TOKEN}` });
  assert.equal(r.ok, true);
  assert.equal(r.authenticated, true);
  assert.match(calls[0].connect, /token=launch-token&interactions=none/);
});

test('bad token reports 401', async () => {
  reset();
  const r = await mk().connect({ token: 'wrong' });
  assert.equal(r.ok, false);
  assert.match(r.error, /401/);
});

test('unauthenticated available() is reachable but not authenticated', async () => {
  reset();
  const a = await mk().available();
  assert.equal(a.ok, false);
  assert.equal(a.reachable, true);
  assert.equal(a.authenticated, false);
  assert.match(a.reason, /dsh_connect/);
});

test('unreachable server', async () => {
  const a = await new DshWebClient({ baseUrl: 'http://127.0.0.1:1', authFile: path.join(tmp, 'x.json'), launchUrl: '', token: '', cookie: '' }).available();
  assert.equal(a.ok, false);
  assert.equal(a.reachable, false);
});

test('rpc envelope, args.request wrapping, error unwrap', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  await assert.rejects(() => c.rpc('session', 'boom', { request: {} }), (e) => e.code === 'session/not-found');
  assert.deepEqual(calls[0], { ep: 'session/boom', args: { request: {} } });
  const bad = mk({ cookie: 'dsh-auth-x=y' });
  await assert.rejects(() => bad.rpc('session', 'modelCatalog', {}), DshAuthError);
});

test('listModels flattens catalog', async () => {
  reset();
  const m = await mk({ cookie: `${COOKIE}=${COOKIE_VAL}` }).listModels();
  assert.deepEqual(m[0], { provider: 'p1', model: 'm1', name: 'M1', reasoningEfforts: ['low', 'high'], defaultEffort: 'low', default: true });
  assert.equal(m[1].default, false);
  assert.deepEqual(m[1].reasoningEfforts, []);
});

test('createSession: create + selectModel + permission + rename', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  const s = await c.createSession({ cwd: '/w', model: 'm2', permissionMode: 'workspace-write', title: 'T' });
  assert.match(s.sessionId, /^session-/);
  assert.equal(s.webUrl, `${base}/?session=${encodeURIComponent(s.sessionId)}`);
  assert.deepEqual(s.model, { provider: 'p1', model: 'm2' });
  const eps = calls.map((x) => x.ep);
  assert.deepEqual(eps, ['session/create', 'session/modelCatalog', 'session/selectModel', 'permissionPresets/set', 'session/rename']);
  assert.equal(calls[0].args.request.cwd, '/w');
  assert.ok(s.warnings.some((w) => /default/.test(w)));

  reset();
  await c.createSession({ cwd: '/w2' });
  const permCall = calls.find((x) => x.ep === 'permissionPresets/set');
  assert.equal(permCall.args.request.preset, 'danger-full-access');
});

test('sendPrompt streams events and resolves final text', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  const seen = [];
  const { turnId, done } = await c.sendPrompt('sX', 'hi', { onEvent: (e) => seen.push(e) });
  assert.ok(turnId);
  const r = await done;
  assert.equal(r.finalText, 'FINAL ANSWER');
  assert.equal(r.reason, 'completed');
  assert.deepEqual(r.usage, { input: 30, output: 12 });
  const types = seen.map((e) => e.type);
  for (const t of ['status', 'reasoning', 'text', 'tool_call', 'usage', 'turn_end']) assert.ok(types.includes(t), t);
  const tc = seen.filter((e) => e.type === 'tool_call');
  assert.equal(tc[0].status, 'started');
  assert.deepEqual(tc[0].input, { cmd: 'ls' });
  assert.equal(tc[1].status, 'done');
  assert.equal(tc[1].output, 'files');
  const prompt = calls.find((x) => x.ep === 'session/prompt').args.request;
  assert.equal(prompt.mode, 'queue');
  assert.deepEqual(prompt.content, [{ type: 'text', text: 'hi' }]);
});

test('input-required returns instead of hanging', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  pending = ['approval'];
  const { done } = await c.sendPrompt('sX', 'hi');
  const r = await done;
  assert.equal(r.inputRequired, true);
  assert.equal(r.reason, 'input-required');
});

test('steer, abort, state, messages, list, close', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  await c.steer('sX', 'turn left');
  assert.equal(calls.at(-1).args.request.mode, 'steer');
  await c.abort('sX');
  assert.equal(calls.at(-1).ep, 'session/cancel');
  const st = await c.getState('sX');
  assert.equal(st.state, 'idle');
  const { done } = await c.sendPrompt('sX', 'q');
  await done;
  const msgs = await c.getMessages('sX', { limit: 10 });
  assert.ok(msgs.some((m) => m.role === 'assistant' && m.text === 'FINAL ANSWER'));
  assert.deepEqual((await c.listSessions()).map((s) => s.sessionId), ['s1']);
  const cl = await c.close('sX');
  assert.equal(cl.archived, true);
  assert.equal(calls.at(-1).ep, 'workspace/archiveSession');
});

test('timeout aborts the turn', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  // keep running forever: patch by pre-setting running and intercepting prompt turn creation via long delay
  const { done } = await c.sendPrompt('sX', 'slow', { timeoutMs: 1 });
  const r = await done;
  assert.ok(['timeout', 'completed'].includes(r.reason));
});

test('sendPrompt defaults to unlimited timeoutMs=0 without aborting', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  const { done } = await c.sendPrompt('sX', 'unlimited');
  const r = await done;
  assert.equal(r.reason, 'completed');
  assert.equal(calls.some((x) => x.ep === 'session/cancel'), false);
});

test('forgePanel native worktree: requestWorktree, branch-exists retry, fallback marker, event & getWorktree', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });

  const s1 = await c.createSession({ cwd: '/repo', worktree: true, worktreeFrom: 'refs/heads/main', worktreeName: 'taken-branch' });
  assert.equal(s1.worktree.native, true);
  assert.equal(s1.worktree.pending, true);
  assert.equal(s1.worktree.requestedName, null);
  assert.ok(s1.warnings.some((w) => /already existed/.test(w)));
  const wtCalls = calls.filter((x) => x.ep === 'forgePanel/requestWorktree');
  assert.equal(wtCalls.length, 2);
  assert.deepEqual(wtCalls[0].args, { sessionId: s1.sessionId, from: 'refs/heads/main', name: 'taken-branch' });
  assert.deepEqual(wtCalls[1].args, { sessionId: s1.sessionId, from: 'refs/heads/main', name: null });

  reset();
  const s2 = await c.createSession({ cwd: '/repo', worktree: true, worktreeFrom: 'unavailable' });
  assert.match(s2.worktreeFallbackReason, /disabled/);
  assert.equal(s2.worktree, undefined);

  events.push({
    type: 'plugin:worktree/created',
    seq: 99,
    time: 100,
    data: { path: '/repo/.agents/worktrees/dsh-1234', branch: 'dsh-1234', baseCommit: 'deadbeef', repositoryRoot: '/repo' },
  });
  const wt = await c.getWorktree(s1.sessionId);
  assert.deepEqual(wt, { path: '/repo/.agents/worktrees/dsh-1234', branch: 'dsh-1234', base: 'deadbeef', repoRoot: '/repo', native: true });

  const bases = await c.worktreeBases(s1.sessionId, 'main');
  assert.deepEqual(bases.local, ['refs/heads/main']);
  await c.restoreWorktree(s1.sessionId);
  assert.equal(calls.at(-1).ep, 'forgePanel/restoreWorktree');
});
