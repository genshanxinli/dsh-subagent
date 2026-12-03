import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import DshWebClient from '../src/dsh-web-client.mjs';
import DshHeadlessClient from '../src/dsh-headless-client.mjs';
import { WorktreeManager, git } from '../src/worktree-manager.mjs';
import { SubagentManager } from '../src/subagent-manager.mjs';
import { createMcpServer } from '../src/mcp-server.mjs';

let tmp, fakeDsh, webPatch, repo, server, baseUrl;
const sessions = new Map();

function startMockWebServer() {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && ((url.pathname === '/' && url.searchParams.has('token')) || url.pathname === '/connect')) {
        if (url.searchParams.get('token') !== 'test-tok') {
          res.writeHead(401);
          res.end('unauthorized');
          return;
        }
        res.writeHead(url.pathname === '/' ? 303 : 302, {
          location: url.pathname === '/' ? './' : './api/remote.mux',
          'set-cookie': 'dsh-auth-test=valid-cookie; Path=/; HttpOnly',
        });
        res.end();
        return;
      }

      if (req.headers.cookie !== 'dsh-auth-test=valid-cookie') {
        res.writeHead(401);
        res.end('missing cookie');
        return;
      }

      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const args = body?.payload?.args?.request || body?.payload?.args || {};
      const ok = (value) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value } }));
      };

      switch (url.pathname) {
        case '/api/session/modelCatalog':
          return ok({
            default: { provider: 'opendesign', model: 'deepseek-v4.1-flash-eco' },
            routableProviders: ['opendesign'],
            groups: [{
              id: 'opendesign',
              name: 'OpenDesign',
              models: [
                { id: 'deepseek-v4.1-flash-eco', name: 'Flash Eco', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' } },
                { id: 'deepseek-reasoner', name: 'Reasoner', reasoning: { efforts: [{ id: 'medium' }, { id: 'high' }], defaultEffort: 'high' } },
              ],
            }],
            failures: [],
          });
        case '/api/session/create': {
          const sid = args.sessionId || `sess-${sessions.size + 1}`;
          sessions.set(sid, { sid, records: [], cursor: 0, model: null });
          return ok({ sessionId: sid });
        }
        case '/api/session/selectModel': {
          const s = sessions.get(args.sessionId);
          if (s) s.model = { provider: args.provider, model: args.model, reasoningEffort: args.reasoningEffort };
          return ok({ selected: s?.model || args });
        }
        case '/api/permissionPresets/set':
          return ok({ currentValue: args.preset });
        case '/api/session/rename':
          return ok({ title: args.title });
        case '/api/session/prompt': {
          const s = sessions.get(args.sessionId);
          const t = Date.now();
          s.records.push(
            { type: 'event', seq: 1, time: t, event: { type: 'turn/start', seq: 1, data: {} } },
            { type: 'event', seq: 2, time: t, event: { type: 'tool/call', seq: 2, data: { callId: 'c1', name: 'read_file', arguments: '{"path":"README.md"}' } } },
            { type: 'event', seq: 3, time: t, event: { type: 'tool/result', seq: 3, data: { message: { toolCallId: 'c1', content: 'ok' } } } },
            { type: 'event', seq: 4, time: t, event: { type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'web-done' }] }, usage: { inputTokens: 12, outputTokens: 6 } } } },
            { type: 'event', seq: 5, time: t, event: { type: 'turn/end', seq: 5, data: { reason: 'completed' } } },
          );
          s.cursor = 5;
          return ok({ accepted: true });
        }
        case '/api/session/wait': {
          const s = sessions.get(args.sessionId);
          const recs = (s?.records || []).filter((r) => r.seq > (args.afterSeq ?? -1));
          return ok({ reason: 'idle', state: { running: false, cursor: s?.cursor ?? 0 }, output: { records: recs, truncated: false } });
        }
        case '/api/session/page': {
          const sid = args.address?.sessionId;
          const s = sessions.get(sid);
          return ok({ records: s?.records || [], cursor: s?.cursor ?? 0 });
        }
        case '/api/session/state': {
          const s = sessions.get(args.sessionId);
          return ok({ running: false, active: false, queue: 0, pendingInput: [], cursor: s?.cursor ?? 0 });
        }
        default:
          res.writeHead(404);
          res.end('unknown');
      }
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({ srv, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

before(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'integ-')));
  const started = await startMockWebServer();
  server = started.srv;
  baseUrl = started.url;

  webPatch = path.join(tmp, 'cordis.patch.yml');
  await fs.writeFile(webPatch, `- id: llm-pi-ai\n  config:\n    providers:\n      open-design:\n        api: openai-responses\n        baseURL: https://example.invalid\n        models:\n          deepseek-reasoner:\n            name: Reasoner\n            reasoningEfforts:\n              medium: {}\n              high: {}\n`);

  fakeDsh = path.join(tmp, 'fake-dsh');
  await fs.writeFile(fakeDsh, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('dsh 0.2.3-fake'); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => input += d);
process.stdin.on('end', () => {
  const sid = args.includes('--session-id') ? args[args.indexOf('--session-id') + 1] : 'hl-real-1';
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'session', sessionId: sid, cwd: process.cwd() });
  emit({ type: 'status', phase: 'turn_start', turn: 1 });
  const slow = input.includes('SLOW_TURN');
  const fs = require('node:fs');
  const path = require('node:path');
  if (input.includes('CREATE_FILE')) {
    fs.writeFileSync(path.join(process.cwd(), 'feature.txt'), 'implemented\\n');
  }
  const delay = slow ? 400 : 20;
  const timer = setTimeout(() => {
    emit({ type: 'text', text: 'hl-reply:' + input.trim().slice(-12) });
    emit({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 21, outputTokens: 9 } });
    emit({ type: 'status', phase: 'turn_end', turn: 1, reason: 'completed' });
    emit({ type: 'final', sessionId: sid, reason: 'completed', text: 'hl-reply:' + input.trim().slice(-12) });
    process.exit(0);
  }, delay);
  process.on('SIGTERM', () => { clearTimeout(timer); process.exit(143); });
});
`, { mode: 0o755 });

  repo = path.join(tmp, 'repo');
  await fs.mkdir(repo);
  await git(['init', '-q', '-b', 'main'], { cwd: repo });
  await git(['config', 'user.name', 't'], { cwd: repo });
  await git(['config', 'user.email', 't@t'], { cwd: repo });
  await fs.writeFile(path.join(repo, 'base.txt'), 'init\n');
  await git(['add', '-A'], { cwd: repo });
  await git(['commit', '-qm', 'init'], { cwd: repo });
});

after(async () => {
  server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

function makeRealMcp(opts = {}) {
  const home = path.join(tmp, 'home');
  const web = new DshWebClient({ baseUrl, authFile: path.join(home, 'auth.json') });
  const headless = new DshHeadlessClient({ bin: fakeDsh, home, webProfileDir: path.dirname(webPatch) });
  const worktrees = new WorktreeManager({ root: path.join(home, 'worktrees') });
  const manager = new SubagentManager({ home, backends: { web, headless }, worktrees, ...opts });
  return createMcpServer({ manager });
}

test('integration: web connect -> status -> invoke -> wait -> inspect', async () => {
  const mcp = makeRealMcp({ modelConfig: { allowAllModels: true } });
  const conn = await mcp.callTool('dsh_connect', { launchUrl: `${baseUrl}/?token=test-tok` });
  assert.equal(conn.ok, true);

  const st = await mcp.callTool('dsh_status', {});
  assert.equal(st.web.ok, true);
  assert.equal(st.headless.ok, true);

  const inv = await mcp.callTool('invoke', {
    prompt: 'inspect repo',
    name: 'web-worker',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
    backend: 'web',
  });
  assert.equal(inv.backend, 'web');
  assert.ok(inv.webUrl.includes(baseUrl));

  const waited = await mcp.callTool('wait_subagents', { agents: ['web-worker'], mode: 'all' });
  assert.equal(waited.done[0].state, 'done');
  assert.equal(waited.done[0].finalText, 'web-done');

  const insp = await mcp.callTool('inspect_subagent', { agent: 'web-worker', messages: true });
  assert.equal(insp.toolCalls.length, 1);
  assert.deepEqual(insp.usage, { inputTokens: 12, outputTokens: 6 });
});

test('integration: headless + worktree + usage + set_model + interrupt steer + diff/land/cleanup', async () => {
  const mcp = makeRealMcp({ modelConfig: { allowAllModels: true } });
  const inv = await mcp.callTool('invoke', {
    prompt: 'SLOW_TURN CREATE_FILE',
    name: 'hl-coder',
    type: 'coder',
    cwd: repo,
    workspace: 'worktree',
    backend: 'headless',
    model: 'deepseek-reasoner',
  });
  assert.equal(inv.backend, 'headless');
  assert.ok(inv.worktree?.path);

  // Mid-turn model switch + interrupt steer (verifies no cancelled clobber race!)
  const sw = await mcp.callTool('manage_subagents', {
    action: 'set_model',
    agent: 'hl-coder',
    reasoningEffort: 'high',
  });
  assert.equal(sw.model.reasoningEffort, 'high');

  await new Promise((r) => setTimeout(r, 40));
  await mcp.callTool('send_message', { agent: 'hl-coder', message: 'CREATE_FILE FAST_FINISH', interrupt: true });

  const waited = await mcp.callTool('wait_subagents', { agents: ['hl-coder'], mode: 'all', timeoutSeconds: 10 });
  assert.equal(waited.done[0].state, 'done');
  assert.match(waited.done[0].finalText, /FAST_FINISH/);
  assert.deepEqual(waited.done[0].usage, { inputTokens: 21, outputTokens: 9 });

  const diff = await mcp.callTool('worktree', { action: 'diff', agent: 'hl-coder' });
  assert.match(diff.patch, /\+implemented/);

  const landed = await mcp.callTool('worktree', { action: 'land', agent: 'hl-coder', strategy: 'merge', message: 'land hl' });
  assert.equal(landed.ok, true);
  assert.equal(await fs.readFile(path.join(repo, 'feature.txt'), 'utf8'), 'implemented\n');

  await mcp.callTool('worktree', { action: 'cleanup', agent: 'hl-coder' });
});

test('integration: batch_invoke parallel fan-out + wait_subagents(all)', async () => {
  const mcp = makeRealMcp();
  const batch = await mcp.callTool('batch_invoke', {
    tasks: [
      { prompt: 'task-a', name: 'b1', backend: 'headless' },
      { prompt: 'task-b', name: 'b2', backend: 'headless' },
    ],
    mode: 'async',
  });
  assert.equal(batch.agents.length, 2);
  const waited = await mcp.callTool('wait_subagents', { agents: ['b1', 'b2'], mode: 'all', timeoutSeconds: 10 });
  assert.equal(waited.done.length, 2);
  assert.ok(waited.done.every((d) => d.state === 'done'));
});
