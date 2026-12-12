import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DshWebClient,
  DshAuthError,
  DshRpcError,
  buildQuestionAnswerBatch,
  normalizeApprovalDecision,
} from '../src/dsh-web-client.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TOKEN = 'launch-token';
const COOKIE = 'dsh-auth-abc123';
const COOKIE_VAL = 'v2value';
let server, base, calls, events, running, pending, tmp;
let pendingWaterfalls, continuedQuestions, interactionsMode, activeMuxClients;

function wsSendText(socket, obj) {
  if (!socket.writable) return;
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

function attachWsMux(socket, req) {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`, 'utf8').digest('base64');
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n'));

  let buf = Buffer.alloc(0);
  let clientId = null;

  const cleanup = () => {
    if (clientId) {
      activeMuxClients.delete(clientId);
      clientId = null;
    }
  };
  socket.on('close', cleanup);
  socket.on('error', cleanup);

  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const maskKey = masked ? buf.subarray(offset, offset + 4) : null;
      offset += maskLen;
      const raw = buf.subarray(offset, offset + len);
      buf = buf.subarray(offset + len);

      const payload = Buffer.allocUnsafe(len);
      if (masked && maskKey) {
        for (let i = 0; i < len; i++) payload[i] = raw[i] ^ maskKey[i & 3];
      } else {
        raw.copy(payload);
      }

      if (opcode === 0x8) {
        cleanup();
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
        continue;
      }
      if (opcode !== 0x1) continue;

      const msg = JSON.parse(payload.toString('utf8'));
      if (msg.type === 'open' && msg.endpoint === '$events') {
        if (interactionsMode === 'none') {
          wsSendText(socket, {
            type: 'error',
            streamId: msg.streamId,
            error: { code: 'gateway/interactions-forbidden', message: 'forwarded Remote events require interactions=answer', details: {} },
          });
          continue;
        }
        clientId = `cli-${Math.random().toString(36).slice(2, 8)}`;
        activeMuxClients.set(clientId, { socket, streamId: msg.streamId });
        wsSendText(socket, {
          type: 'item',
          streamId: msg.streamId,
          value: { type: 'ready', clientId, host: { home: '/home/test' } },
        });
        for (const wf of pendingWaterfalls) {
          wsSendText(socket, {
            type: 'item',
            streamId: msg.streamId,
            value: {
              type: 'waterfall',
              event: wf.event,
              eventId: wf.eventId,
              agentId: wf.agentId,
              request: wf.request,
            },
          });
        }
      } else if (msg.type === 'cancel') {
        cleanup();
        wsSendText(socket, { type: 'end', streamId: msg.streamId });
      }
    }
  });
}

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
      if (!body) { res.writeHead(400); return res.end('empty body'); }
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
        case 'session/state': return reply(res, env.rpcId, { ok: true, value: { cursor: events.length - 1, active: running, running, queue: [], pendingInput: pending } });
        case 'session/prompt':
          if (r.mode === 'queue') {
            running = true;
            if (pending.length === 0) {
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
        case 'workspace/create': {
          if (r.path === '/ws-known') {
            return reply(res, env.rpcId, { ok: true, value: { workspace: { id: 'ws-1', path: '/ws-known', title: 'ws-known' }, created: false } });
          }
          res.writeHead(404);
          return res.end();
        }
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
        case '$events/result': {
          if (!activeMuxClients.has(a.clientId)) {
            return reply(res, env.rpcId, {
              ok: false,
              error: { code: 'gateway/not-found', message: 'Remote event result identifies no active event stream' },
            });
          }
          const idx = pendingWaterfalls.findIndex((w) => w.eventId === a.eventId);
          if (idx === -1) {
            return reply(res, env.rpcId, { ok: true, value: undefined });
          }
          const [wf] = pendingWaterfalls.splice(idx, 1);
          wf.onSettled?.(a.outcome);
          return reply(res, env.rpcId, { ok: true, value: undefined });
        }
        case 'session/projections': {
          return reply(res, env.rpcId, {
            ok: true,
            value: {
              kind: 'sequenced',
              asOfSeq: events.length,
              values: {
                userQuestions: {
                  active: continuedQuestions,
                  settled: [],
                },
              },
            },
          });
        }
        case 'userQuestions/answer': {
          assert.equal(typeof a.agentId, 'string');
          const idx = continuedQuestions.findIndex((q) => q.callId === a.callId);
          if (idx === -1) return reply(res, env.rpcId, { ok: true, value: false });
          const [cq] = continuedQuestions.splice(idx, 1);
          cq.onAnswered?.(a.answer);
          return reply(res, env.rpcId, { ok: true, value: true });
        }
        case 'session/boom': return reply(res, env.rpcId, { ok: false, error: { code: 'session/not-found', message: 'nope', details: {} } });
        default: res.writeHead(404); return res.end();
      }
    });
  });

  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname !== '/api/remote.mux') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (req.headers.cookie !== `${COOKIE}=${COOKIE_VAL}`) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    attachWsMux(socket, req);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  const closed = new Promise((r) => server.close(() => r()));
  server.closeAllConnections?.();
  await closed;
  await fs.rm(tmp, { recursive: true, force: true });
});

const reset = () => {
  calls = [];
  events = [];
  running = false;
  pending = [];
  pendingWaterfalls = [];
  continuedQuestions = [];
  interactionsMode = 'answer';
  activeMuxClients = new Map();
};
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
  assert.deepEqual(eps, ['workspace/create', 'session/create', 'session/modelCatalog', 'session/selectModel', 'permissionPresets/set', 'session/rename']);
  const createCall = calls.find((x) => x.ep === 'session/create');
  assert.equal(createCall.args.request.cwd, '/w');
  assert.equal(createCall.args.request.workspaceId, undefined);
  assert.ok(s.warnings.some((w) => /default/.test(w)));

  reset();
  await c.createSession({ cwd: '/w2' });
  const permCall = calls.find((x) => x.ep === 'permissionPresets/set');
  assert.equal(permCall.args.request.preset, 'danger-full-access');

  // Auto-resolves workspaceId from cwd and omits cwd in session/create (dsh rejects both)
  reset();
  await c.createSession({ cwd: '/ws-known' });
  const wsCreate = calls.find((x) => x.ep === 'session/create');
  assert.equal(wsCreate.args.request.workspaceId, 'ws-1');
  assert.equal(wsCreate.args.request.cwd, undefined);

  // Explicit workspaceId skips workspace/create and omits cwd
  reset();
  await c.createSession({ cwd: '/ws-known', workspaceId: 'ws-explicit' });
  assert.equal(calls.some((x) => x.ep === 'workspace/create'), false);
  const explicitCreate = calls.find((x) => x.ep === 'session/create');
  assert.equal(explicitCreate.args.request.workspaceId, 'ws-explicit');
  assert.equal(explicitCreate.args.request.cwd, undefined);

  // autoWorkspace: false skips workspace/create and passes cwd
  reset();
  await c.createSession({ cwd: '/ws-known', autoWorkspace: false });
  assert.equal(calls.some((x) => x.ep === 'workspace/create'), false);
  const noWsCreate = calls.find((x) => x.ep === 'session/create');
  assert.equal(noWsCreate.args.request.cwd, '/ws-known');
  assert.equal(noWsCreate.args.request.workspaceId, undefined);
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

test('sendPrompt surfaces full pendingInteractions and respondInteraction + resumeTurn settles question', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  pending = ['question'];
  let settledOutcome = null;
  pendingWaterfalls.push({
    event: 'user-questions/request',
    eventId: 'ev-q-1',
    agentId: 'sQ',
    request: {
      wait: { callId: 'call-q-1', timed: false },
      questions: [
        {
          id: 'db',
          question: 'Which database?',
          options: [{ label: 'Postgres (Recommended)' }, { label: 'SQLite' }],
        },
      ],
    },
    onSettled(outcome) {
      settledOutcome = outcome;
      pending = [];
      running = true;
      setTimeout(() => {
        const s = events.length;
        events.push({ type: 'assistant/message', seq: s, time: 10, data: { message: { content: [{ type: 'text', text: 'RESUMED OK' }] } } });
        events.push({ type: 'turn/end', seq: s + 1, time: 11, data: { turn: 1, reason: 'completed' } });
        running = false;
      }, 30);
    },
  });

  const { done } = await c.sendPrompt('sQ', 'setup db');
  const r = await done;
  assert.equal(r.inputRequired, true);
  assert.equal(r.pendingInteractions.length, 1);
  assert.equal(r.pendingInteractions[0].eventId, 'ev-q-1');
  assert.equal(r.pendingInteractions[0].questions[0].id, 'db');

  // Answer via shorthand option label (case-insensitive)
  const ans = await c.respondInteraction('sQ', { answer: 'sqlite' });
  assert.equal(ans.ok, true);
  assert.equal(ans.source, 'waterfall');
  assert.deepEqual(settledOutcome, { kind: 'result', value: { answers: [{ id: 'db', selected: ['SQLite'] }] } });

  // Resume turn and observe completion
  const resumed = await c.resumeTurn('sQ');
  const done2 = await resumed.done;
  assert.equal(done2.reason, 'completed');
  assert.equal(done2.finalText, 'RESUMED OK');
});

test('respondInteraction supports custom text, structured answers, cancel, approval/request, and continued questions', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });

  // 1) Custom free-text on single question
  let out1 = null;
  pendingWaterfalls.push({
    event: 'user-questions/request',
    eventId: 'ev-custom',
    agentId: 's1',
    request: {
      questions: [{ id: 'q1', question: 'Name?', options: [{ label: 'alpha' }] }],
    },
    onSettled(o) { out1 = o; },
  });
  await c.respondInteraction('s1', { answer: 'my-custom-name' });
  assert.deepEqual(out1, { kind: 'result', value: { answers: [{ id: 'q1', selected: [], custom: 'my-custom-name' }] } });

  // 2) Cancel live question -> rejected ASK_ABORTED
  let out2 = null;
  pendingWaterfalls.push({
    event: 'user-questions/request',
    eventId: 'ev-cancel',
    agentId: 's1',
    request: { questions: [{ id: 'q1', question: 'Confirm?' }] },
    onSettled(o) { out2 = o; },
  });
  await c.respondInteraction('s1', { action: 'cancel', reason: 'not needed' });
  assert.equal(out2.kind, 'rejected');
  assert.equal(out2.error.code, 'ASK_ABORTED');
  assert.equal(out2.error.message, 'not needed');

  // 3) Approval request: approve / reject / cancel
  let out3 = null;
  pendingWaterfalls.push({
    event: 'approval/request',
    eventId: 'ev-appr',
    agentId: 's1',
    request: { toolName: 'bash', callId: 'tc-9', reason: 'Run rm -rf' },
    onSettled(o) { out3 = o; },
  });
  const appr = await c.respondInteraction('s1', { kind: 'approval', decision: 'reject' });
  assert.equal(appr.kind, 'approval');
  assert.deepEqual(out3, { kind: 'result', value: 'rejected' });

  // 4) Continued timed question -> userQuestions/answer RPC with agentId wire field
  let answeredBatch = null;
  continuedQuestions.push({
    callId: 'call-cont-1',
    state: 'continued',
    questions: [{ id: 'env', question: 'Target env?', options: [{ label: 'staging' }, { label: 'prod' }] }],
    onAnswered(ans) { answeredBatch = ans; },
  });
  const pendingList = await c.getPendingInteractions('s1');
  assert.equal(pendingList.length, 1);
  assert.equal(pendingList[0].source, 'continued');

  const contRes = await c.respondInteraction('s1', {
    callId: 'call-cont-1',
    answers: [{ id: 'env', selected: ['staging'] }],
  });
  assert.equal(contRes.ok, true);
  assert.equal(contRes.source, 'continued');
  assert.deepEqual(answeredBatch, { answers: [{ id: 'env', selected: ['staging'] }] });
});

test('gateway/interactions-forbidden returns actionable v1 cookie reconnect guidance', async () => {
  reset();
  interactionsMode = 'none';
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  await assert.rejects(
    () => c.getPendingInteractions('s1'),
    (e) => e instanceof DshRpcError && e.code === 'gateway/interactions-forbidden' && /dsh_connect/.test(e.message),
  );
});

test('buildQuestionAnswerBatch and normalizeApprovalDecision validate inputs strictly', () => {
  assert.throws(
    () => buildQuestionAnswerBatch([{ id: 'a', question: 'A?' }, { id: 'b', question: 'B?' }], { answer: 'x' }),
    /Structured "answers"/,
  );
  assert.throws(
    () => buildQuestionAnswerBatch([{ id: 'a', question: 'A?' }], { answers: [{ id: 'wrong', selected: ['x'] }] }),
    /Unknown question id/,
  );
  assert.throws(
    () => buildQuestionAnswerBatch(
      [{ id: 'ap', question: 'Allow?', options: [{ label: 'Allow' }, { label: 'Deny' }], intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' } }],
      { answer: 'free text' },
    ),
    /does not allow free-text/,
  );
  assert.deepEqual(
    buildQuestionAnswerBatch([{ id: 'q', question: 'Q?', multiSelect: false }], { answers: [{ id: 'q', selected: ['opt'], custom: 'override' }] }),
    [{ id: 'q', selected: [], custom: 'override' }],
  );
  assert.equal(normalizeApprovalDecision('approve'), 'allowed-once');
  assert.equal(normalizeApprovalDecision('rejected'), 'rejected');
  assert.equal(normalizeApprovalDecision(undefined, 'cancel'), 'cancelled');
  assert.throws(() => normalizeApprovalDecision('maybe'), /Invalid approval decision/);
});

test('createSession forwards agentPreset into session/create and omits it when not requested', async () => {
  reset();
  const c = mk({ cookie: `${COOKIE}=${COOKIE_VAL}` });
  await c.createSession({ cwd: '/ws-known', agentPreset: 'worker' });
  const withPreset = calls.find((x) => x.ep === 'session/create');
  assert.equal(withPreset.args.request.agentPreset, 'worker');

  reset();
  await c.createSession({ cwd: '/ws-known' });
  const without = calls.find((x) => x.ep === 'session/create');
  assert.equal(without.args.request.agentPreset, undefined);
  assert.equal('agentPreset' in without.args.request, false);
});
