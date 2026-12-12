import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  ZcodeAppServerClient,
  mapPermissionModeToZcode,
  mapProviderFromZcode,
  mapProviderToZcode,
  parseZcodeProviderModels,
  resolveZcodeCli,
} from '../src/zcode-client.mjs';

let tmp;
let fakeCli;
let fakeProviderCfg;
let fakeBuiltinCfg;
let logFile;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-client-test-'));
  logFile = path.join(tmp, 'calls.jsonl');
  fakeBuiltinCfg = path.join(tmp, 'zcode-builtin.json');
  fs.writeFileSync(fakeBuiltinCfg, JSON.stringify({ providers: [] }));

  fakeProviderCfg = path.join(tmp, 'provider_config.json');
  fs.writeFileSync(
    fakeProviderCfg,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providers: [
          {
            providerId: 'custom:opendesign',
            name: 'OpenDesign',
            models: [
              { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
              { id: 'deepseek-v4.1-flash-eco', name: 'DeepSeek V4.1 Flash Eco' },
              { id: 'glm-5.4', name: 'GLM 5.4' },
            ],
          },
          {
            providerId: 'zai',
            name: 'Z.ai',
            models: [{ id: 'glm-4.7', name: 'GLM 4.7' }],
          },
        ],
      },
    }),
  );

  // Mock zcode.cjs implementing the ZCode Protocol NDJSON app-server
  fakeCli = path.join(tmp, 'fake-zcode.cjs');
  fs.writeFileSync(
    fakeCli,
    `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');

const logPath = process.env.FAKE_ZCODE_LOG;
const log = (entry) => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n');
};

if (process.argv.includes('--version') || process.argv.includes('-v')) {
  process.stdout.write('0.18.4-fake\\n');
  process.exit(0);
}

if (process.argv[2] !== 'app-server') {
  process.stderr.write('expected app-server\\n');
  process.exit(2);
}

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const sessions = new Map();
let seq = 0;
let pendingCreate = null;

// Emit startup ready
send({ method: 'startup/storageState', params: { phase: 'checking', sequence: 1 } });
send({ method: 'startup/storageState', params: { phase: 'ready', sequence: 2 } });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  log(msg);

  // Reverse RPC response from client
  if (msg.id === 'server-prefs-1' && pendingCreate) {
    const req = pendingCreate;
    pendingCreate = null;
    if (!msg.result || typeof msg.result.nativeSearchEnhancementsEnabled !== 'boolean') {
      send({ id: req.id, error: { code: -32603, message: 'nativeSearchEnhancementsEnabled boolean required' } });
      return;
    }
    const sid = 'sess_fake_' + (++seq);
    sessions.set(sid, {
      sessionId: sid,
      mode: 'build',
      model: { providerId: 'custom:opendesign', modelId: 'deepseek-v4.1-flash', options: { reasoningLevel: 'low' } },
      messages: [],
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0 },
      status: 'idle',
      timer: null,
    });
    send({
      id: req.id,
      result: {
        session: {
          sessionId: sid,
          mode: 'build',
          model: { providerId: 'custom:opendesign', modelId: 'deepseek-v4.1-flash' },
          status: 'idle',
        },
        projection: { status: 'idle', mode: 'build', turnCount: 0, totalTokenCount: 0 },
      },
    });
    return;
  }

  const { id, method, params = {} } = msg;
  if (method === 'session/create') {
    if (!params.workspace || !params.workspace.workspacePath) {
      send({ id, error: { code: -32602, message: 'workspace required' } });
      return;
    }
    pendingCreate = { id, params };
    send({
      id: 'server-prefs-1',
      method: 'session/requestRuntimePreferences',
      params: { sessionId: 'pending', scope: 'runtime-materialization' },
    });
    return;
  }

  if (method === 'session/subscribe') {
    if (!params.deliveryKind) {
      send({ id, error: { code: -32602, message: 'deliveryKind required' } });
      return;
    }
    send({ id, result: { subscribed: true } });
    return;
  }

  if (method === 'session/setMode') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ id, error: { code: -32004, message: 'unknown session' } });
    s.mode = params.mode;
    send({ id, result: { session: { sessionId: s.sessionId, mode: s.mode, model: s.model } } });
    return;
  }

  if (method === 'session/setModel') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ id, error: { code: -32004, message: 'unknown session' } });
    if (!params.model?.options?.reasoningLevel) {
      send({ id, error: { code: -32603, message: 'Reasoning level is required' } });
      return;
    }
    s.model = params.model;
    send({ id, result: { session: { sessionId: s.sessionId, mode: s.mode, model: s.model } } });
    return;
  }

  if (method === 'session/setThoughtLevel') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ id, error: { code: -32004, message: 'unknown session' } });
    send({ id, result: { ok: true } });
    return;
  }

  if (method === 'session/send') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ id, error: { code: -32004, message: 'unknown session' } });
    if (params.content === '__CRASH__') {
      process.exit(1);
    }
    const turnId = 'turn_' + (++seq);
    s.status = 'running';
    s.messages.push({ info: { role: 'user' }, parts: [{ type: 'text', text: params.content }] });
    send({ id, result: { accepted: true, sessionId: s.sessionId, stateRevision: seq } });
    send({ method: 'state.updated', params: { sessionId: s.sessionId, patch: { status: 'running' } } });
    send({ method: 'v4/telemetry/event', params: { sessionId: s.sessionId, turnId, kind: 'turn.started' } });

    const delay = params.content.includes('__SLOW__') ? 800 : 25;
    s.timer = setTimeout(() => {
      s.timer = null;
      if (params.content.includes('__FAIL__')) {
        s.status = 'idle';
        send({ method: 'v4/telemetry/event', params: { sessionId: s.sessionId, turnId, kind: 'turn.terminal', status: 'error', error: { message: 'boom' } } });
        return;
      }
      const reply = 'zcode-reply:' + params.content;
      s.messages.push({ info: { role: 'assistant' }, parts: [{ type: 'text', text: reply }] });
      s.usage.inputTokens += 100;
      s.usage.outputTokens += 20;
      s.usage.totalTokens += 120;
      s.status = 'idle';
      send({ method: 'session/event', params: { sessionId: s.sessionId, event: { type: 'tool_call_start', toolName: 'Read', callId: 'tc1' } } });
      send({ method: 'session/event', params: { sessionId: s.sessionId, event: { type: 'tool_call_end', toolName: 'Read', callId: 'tc1', status: 'done' } } });
      send({ method: 'v4/telemetry/event', params: { sessionId: s.sessionId, turnId, kind: 'stream.chunk', channel: 'text', text: reply } });
      send({ method: 'v4/telemetry/event', params: { sessionId: s.sessionId, turnId, kind: 'usage.delta', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } });
      send({ method: 'v4/telemetry/event', params: { sessionId: s.sessionId, turnId, kind: 'turn.terminal', status: 'success' } });
    }, delay);
    return;
  }

  if (method === 'session/stop') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ id, error: { code: -32004, message: 'unknown session' } });
    if (s.timer) {
      clearTimeout(s.timer);
      s.timer = null;
      s.status = 'idle';
      send({ method: 'v4/telemetry/event', params: { sessionId: s.sessionId, kind: 'turn.terminal', status: 'aborted' } });
    }
    send({ id, result: { stopped: true } });
    return;
  }

  if (method === 'session/messages') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ id, error: { code: -32004, message: 'unknown session' } });
    send({ id, result: { messages: s.messages } });
    return;
  }

  if (method === 'session/usage') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ id, error: { code: -32004, message: 'unknown session' } });
    send({ id, result: { sessionId: s.sessionId, ...s.usage } });
    return;
  }

  if (method === 'session/lifecycle/getState') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ id, error: { code: -32004, message: 'unknown session' } });
    send({ id, result: { sessionId: s.sessionId, state: 'ready' } });
    return;
  }

  if (method === 'session/close') {
    const s = sessions.get(params.sessionId);
    if (s?.timer) clearTimeout(s.timer);
    sessions.delete(params.sessionId);
    send({ id, result: { closed: true } });
    return;
  }

  send({ id, error: { code: -32601, message: 'Method not found: ' + method } });
});
`,
    { mode: 0o755 },
  );
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function mkClient(extra = {}) {
  return new ZcodeAppServerClient({
    cliPath: fakeCli,
    builtinConfigPath: fakeBuiltinCfg,
    personalConfigPath: fakeProviderCfg,
    env: { FAKE_ZCODE_LOG: logFile },
    ...extra,
  });
}

test('helper mappers: provider alias and permission mode', () => {
  assert.equal(mapProviderToZcode('opendesign'), 'custom:opendesign');
  assert.equal(mapProviderToZcode('custom:opendesign'), 'custom:opendesign');
  assert.equal(mapProviderToZcode('zai'), 'zai');
  assert.equal(mapProviderFromZcode('custom:opendesign'), 'opendesign');
  assert.equal(mapProviderFromZcode('zai'), 'zai');
  assert.equal(mapPermissionModeToZcode('danger-full-access'), 'yolo');
  assert.equal(mapPermissionModeToZcode('auto'), 'yolo');
  assert.equal(mapPermissionModeToZcode('workspace-write'), 'edit');
  assert.equal(mapPermissionModeToZcode('read-only'), 'plan');
  assert.equal(mapPermissionModeToZcode('guarded'), 'guarded');
});

test('parseZcodeProviderModels extracts models and normalizes custom:opendesign', () => {
  const models = parseZcodeProviderModels(fakeProviderCfg);
  assert.equal(models.length, 4);
  assert.deepEqual(
    models.map((m) => `${m.provider}/${m.model}`),
    [
      'opendesign/deepseek-v4.1-flash',
      'opendesign/deepseek-v4.1-flash-eco',
      'opendesign/glm-5.4',
      'zai/glm-4.7',
    ],
  );
  assert.deepEqual(parseZcodeProviderModels('/nonexistent/provider_config.json'), []);
});

test('parseZcodeProviderModels supports ZCode v2 providerConfigRules and manualProviderModelRules', () => {
  const v2Path = path.join(tmp, 'provider_config_v2.json');
  fs.writeFileSync(
    v2Path,
    JSON.stringify({
      schemaVersion: 2,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: 'custom:opendesign',
              providerName: 'OpenDesign',
              enabled: true,
              config: {
                personalModelIds: ['deepseek-v4.1-flash', 'glm-5.4', 'disabled-model'],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [],
          manualProviderModelRules: [
            {
              providerId: 'custom:opendesign',
              modelId: 'deepseek-v4.1-flash',
              config: {
                enabled: true,
                optionSpecs: {
                  reasoningLevel: { values: ['off', 'low', 'medium', 'high', 'max'] },
                },
              },
            },
            {
              providerId: 'custom:opendesign',
              modelId: 'disabled-model',
              config: { enabled: false },
            },
          ],
        },
      },
    }),
  );
  const models = parseZcodeProviderModels(v2Path);
  assert.deepEqual(
    models.map((m) => `${m.provider}/${m.model}`),
    ['opendesign/deepseek-v4.1-flash', 'opendesign/glm-5.4'],
  );
  assert.deepEqual(models[0].reasoningEfforts, ['off', 'low', 'medium', 'high', 'max']);
});

test('listModels fallback exposes opendesign flash models with max reasoning effort', async () => {
  const c = new ZcodeAppServerClient({
    cliPath: fakeCli,
    builtinConfigPath: fakeBuiltinCfg,
    personalConfigPath: path.join(tmp, 'missing-provider-config.json'),
  });
  const models = await c.listModels();
  assert.deepEqual(models.map((m) => m.model), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-eco']);
  for (const m of models) assert.ok(m.reasoningEfforts.includes('max'), `${m.model} missing max`);
});

test('resolveZcodeCli respects preferredPath and available() reports status', async () => {
  assert.equal(resolveZcodeCli(fakeCli), fakeCli);
  const c = mkClient();
  const av = await c.available();
  assert.equal(av.ok, true);
  assert.equal(av.version, '0.18.4-fake');
  assert.equal(av.cliPath, fakeCli);

  const missing = new ZcodeAppServerClient({ cliPath: '/nonexistent/zcode.cjs', autoDiscover: false });
  const av2 = await missing.available();
  assert.equal(av2.ok, false);
  await c.destroy();
});

test('full lifecycle: createSession, sendPrompt streaming, messages, usage, setModel, close', async () => {
  const c = mkClient();
  try {
    const models = await c.listModels();
    assert.equal(models.length, 4);

    const s = await c.createSession({
      cwd: tmp,
      provider: 'opendesign',
      model: 'deepseek-v4.1-flash-eco',
      reasoningEffort: 'low',
      permissionMode: 'danger-full-access',
    });
    assert.match(s.sessionId, /^sess_fake_/);
    assert.deepEqual(s.model, {
      provider: 'opendesign',
      model: 'deepseek-v4.1-flash-eco',
      reasoningEffort: 'low',
    });

    const events = [];
    const { done } = await c.sendPrompt(s.sessionId, 'hello zcode', { onEvent: (e) => events.push(e) });
    const res = await done;
    assert.equal(res.reason, 'completed');
    assert.equal(res.finalText, 'zcode-reply:hello zcode');
    assert.equal(res.usage.totalTokens, 120);
    assert.ok(events.some((e) => e.type === 'tool_call' && e.status === 'started'));
    assert.ok(events.some((e) => e.type === 'tool_call' && e.status === 'done'));
    assert.ok(events.some((e) => e.type === 'text' && e.delta.includes('zcode-reply:hello zcode')));

    const st = await c.getState(s.sessionId);
    assert.equal(st.state, 'idle');
    assert.equal(st.lastText, 'zcode-reply:hello zcode');

    const msgs = await c.getMessages(s.sessionId, { limit: 10 });
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].role, 'assistant');
    assert.equal(msgs[1].text, 'zcode-reply:hello zcode');

    const updated = await c.setModel(s.sessionId, {
      provider: 'opendesign',
      model: 'glm-5.4',
      reasoningEffort: 'high',
    });
    assert.equal(updated.model, 'glm-5.4');
    assert.equal(updated.reasoningEffort, 'high');

    const closed = await c.close(s.sessionId);
    assert.equal(closed.closed, true);
  } finally {
    await c.destroy();
  }
});

test('error turn, abort, steer, and process crash auto-recovery', async () => {
  const c = mkClient();
  try {
    const s = await c.createSession({ cwd: tmp, provider: 'opendesign', model: 'deepseek-v4.1-flash' });

    // Error turn
    const errRes = await (await c.sendPrompt(s.sessionId, '__FAIL__')).done;
    assert.equal(errRes.reason, 'error');
    assert.match(errRes.error, /boom/);

    // Abort in-flight turn
    const slow = await c.sendPrompt(s.sessionId, '__SLOW__');
    await new Promise((r) => setTimeout(r, 40));
    await c.abort(s.sessionId);
    const aborted = await slow.done;
    assert.equal(aborted.reason, 'aborted');

    // Steer stops and sends new prompt
    const slow2 = await c.sendPrompt(s.sessionId, '__SLOW__2');
    await new Promise((r) => setTimeout(r, 40));
    await c.steer(s.sessionId, 'steered prompt');
    await slow2.done;

    // Crash recovery: app-server exits unexpectedly, next createSession respawns cleanly
    const crashed = await c.sendPrompt(s.sessionId, '__CRASH__');
    const crashRes = await crashed.done;
    assert.equal(crashRes.reason, 'error');

    const s2 = await c.createSession({ cwd: tmp, provider: 'opendesign', model: 'deepseek-v4.1-flash' });
    const okRes = await (await c.sendPrompt(s2.sessionId, 'after crash')).done;
    assert.equal(okRes.reason, 'completed');
    assert.equal(okRes.finalText, 'zcode-reply:after crash');
  } finally {
    await c.destroy();
  }
});
