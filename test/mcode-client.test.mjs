import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  McodeAcpClient,
  mapPermissionModeToMcode,
  mapProviderToMcode,
  mapProviderFromMcode,
  parseMcodeSessionModels,
  resolveMcodeCli,
} from '../src/mcode-client.mjs';

const FAKE_ACP_SCRIPT = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let seq = 0;
const sessions = new Map();

const MODELS = [
  {
    modelId: 'minimax/MiniMax-M4',
    name: 'M4',
    description: 'MiniMax M4',
    _meta: {
      'minimax-code/model': {
        providerId: 'minimax',
        modelId: 'MiniMax-M4',
        providerName: 'MiniMax',
        contextLimit: 400000,
        thinking: { effortOptions: ['low', 'medium', 'high', 'max'] },
      },
    },
  },
  {
    modelId: 'custom_provider:opendesign/deepseek-v4.1-flash-eco',
    name: 'deepseek-v4.1-flash-eco',
    description: 'OpenDesign',
    _meta: {
      'minimax-code/model': {
        providerId: 'custom_provider:opendesign',
        modelId: 'deepseek-v4.1-flash-eco',
        providerName: 'OpenDesign',
        contextLimit: 1048000,
        thinking: { effortOptions: ['off', 'low', 'medium', 'high', 'max'] },
      },
    },
  },
];

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params = {} } = msg;

  // Handle response to server->client permission request
  if (!method && id !== undefined) {
    const waiter = sessions.get('__perm_' + id);
    if (waiter) {
      sessions.delete('__perm_' + id);
      waiter(msg.result);
    }
    return;
  }

  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'minimax-code', title: 'MiniMax Code', version: '0.8.8-test' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, close: {} } },
      },
    });
  }

  if (method === 'session/new') {
    const sid = 'mvs_test_' + (++seq);
    sessions.set(sid, {
      sessionId: sid,
      cwd: params.cwd || process.cwd(),
      modelId: 'custom_provider:opendesign/deepseek-v4.1-flash-eco',
      permissionMode: 'bypassPermissions',
      thinkingEffort: 'max',
      cancelled: false,
      activePromptId: null,
    });
    return send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId: sid,
        models: {
          currentModelId: 'custom_provider:opendesign/deepseek-v4.1-flash-eco',
          availableModels: MODELS,
        },
        configOptions: [
          { id: 'permissionMode', name: 'Permission mode', currentValue: 'bypassPermissions' },
          { id: 'thinkingEffort', name: 'Thinking effort', currentValue: 'max' },
        ],
      },
    });
  }

  if (method === 'session/set_model') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found' } });
    if (params.modelId && params.modelId.includes('bad-model')) {
      return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Model selection is not advertised.' } });
    }
    s.modelId = params.modelId;
    return send({ jsonrpc: '2.0', id, result: { models: { currentModelId: s.modelId } } });
  }

  if (method === 'session/set_config_option') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found' } });
    if (params.configId === 'permissionMode') s.permissionMode = params.value;
    if (params.configId === 'thinkingEffort') s.thinkingEffort = params.value;
    return send({ jsonrpc: '2.0', id, result: { configOptions: [] } });
  }

  if (method === 'session/prompt') {
    const s = sessions.get(params.sessionId);
    if (!s) return send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'Session not found' } });
    const text = (params.prompt || []).map((p) => p.text || '').join('');
    s.cancelled = false;
    s.activePromptId = id;

    if (text.includes('CRASH_NOW')) {
      process.exit(2);
    }

    if (text.includes('TRIGGER_ERROR')) {
      return send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'MiniMax Code Runtime failed: boom' } });
    }

    if (text.includes('ASK_PERM')) {
      const permReqId = 'perm_' + (++seq);
      sessions.set('__perm_' + permReqId, (res) => {
        const chosen = res?.outcome?.optionId || 'none';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: s.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm=' + chosen } },
          },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });
      });
      return send({
        jsonrpc: '2.0',
        id: permReqId,
        method: 'session/request_permission',
        params: {
          sessionId: s.sessionId,
          toolCall: { toolCallId: 'tc_perm', title: 'bash', name: 'bash' },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    }

    if (text.includes('HANG_FOREVER')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc_hang', title: 'sleep', name: 'bash', status: 'in_progress' },
        },
      });
      return;
    }

    // Normal streaming turn
    setTimeout(() => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'read_file', name: 'read_file', status: 'pending', rawInput: { path: 'a.txt' } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.sessionId,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'completed', rawOutput: 'ok' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'from mcode! [' + s.modelId + ']' } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: s.sessionId,
          update: { sessionUpdate: 'usage_update', used: 120, size: 1048000 },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedReadTokens: 40 },
        },
      });
    }, 15);
    return;
  }

  if (method === 'session/cancel') {
    const s = sessions.get(params.sessionId);
    if (s && s.activePromptId != null) {
      const pid = s.activePromptId;
      s.activePromptId = null;
      s.cancelled = true;
      send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (method === 'session/close') {
    sessions.delete(params.sessionId);
    return send({ jsonrpc: '2.0', id, result: {} });
  }

  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
});
`;

async function createFakeMcodeBin() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcode-fake-'));
  const scriptPath = path.join(dir, 'fake-acp.mjs');
  const binPath = path.join(dir, 'mcode');
  await fs.writeFile(scriptPath, FAKE_ACP_SCRIPT, 'utf8');
  await fs.writeFile(
    binPath,
    `#!/usr/bin/env bash\nif [ "$1" = "acp" ]; then exec "${process.execPath}" "${scriptPath}"; fi\necho "0.8.8-test"\n`,
    { mode: 0o755 },
  );
  return { dir, binPath };
}

test('helper mappers: provider alias and permission mode', () => {
  assert.equal(mapProviderToMcode('opendesign'), 'custom_provider:opendesign');
  assert.equal(mapProviderToMcode('custom_provider:opendesign'), 'custom_provider:opendesign');
  assert.equal(mapProviderToMcode('minimax'), 'minimax');
  assert.equal(mapProviderFromMcode('custom_provider:opendesign'), 'opendesign');
  assert.equal(mapProviderFromMcode('minimax'), 'minimax');

  assert.equal(mapPermissionModeToMcode('bypass'), 'bypassPermissions');
  assert.equal(mapPermissionModeToMcode('full'), 'bypassPermissions');
  assert.equal(mapPermissionModeToMcode('auto'), 'auto');
  assert.equal(mapPermissionModeToMcode('default'), 'default');
  assert.equal(mapPermissionModeToMcode(undefined), 'bypassPermissions');
});

test('parseMcodeSessionModels normalizes custom_provider:opendesign and minimax models', () => {
  const models = parseMcodeSessionModels([
    {
      modelId: 'minimax/MiniMax-M4',
      name: 'M4',
      description: 'MiniMax M4',
      _meta: { 'minimax-code/model': { providerId: 'minimax', modelId: 'MiniMax-M4', contextLimit: 400000, thinking: { effortOptions: ['low', 'max'] } } },
    },
    {
      modelId: 'custom_provider:opendesign/deepseek-v4.1-flash-eco',
      name: 'deepseek-v4.1-flash-eco',
      description: 'OpenDesign',
      _meta: { 'minimax-code/model': { providerId: 'custom_provider:opendesign', modelId: 'deepseek-v4.1-flash-eco', contextLimit: 1048000 } },
    },
  ]);

  assert.equal(models.length, 2);
  assert.equal(models[0].provider, 'minimax');
  assert.equal(models[0].model, 'MiniMax-M4');
  assert.equal(models[0].contextWindow, 400000);
  assert.equal(models[1].provider, 'opendesign');
  assert.equal(models[1].model, 'deepseek-v4.1-flash-eco');
  assert.equal(models[1].contextWindow, 1048000);
});

test('resolveMcodeCli respects preferredPath and available() reports status', async () => {
  const { dir, binPath } = await createFakeMcodeBin();
  try {
    assert.equal(resolveMcodeCli(binPath, { autoDiscover: false }), binPath);
    const client = new McodeAcpClient({ cliPath: binPath, autoDiscover: false });
    const av = await client.available();
    assert.equal(av.ok, true);
    assert.equal(av.cliPath, binPath);
    await client.destroy();

    const missing = new McodeAcpClient({ cliPath: path.join(dir, 'nope'), autoDiscover: false });
    const avMissing = await missing.available();
    assert.equal(avMissing.ok, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('full lifecycle: listModels, createSession, sendPrompt streaming, permission auto-approve, messages, usage, setModel, close', async () => {
  const { dir, binPath } = await createFakeMcodeBin();
  const client = new McodeAcpClient({ cliPath: binPath, autoDiscover: false });
  try {
    const models = await client.listModels();
    assert.equal(models.length, 2);
    assert.equal(models[0].provider, 'minimax');
    assert.equal(models[1].provider, 'opendesign');

    const created = await client.createSession({
      cwd: dir,
      provider: 'opendesign',
      model: 'deepseek-v4.1-flash-eco',
      reasoningEffort: 'high',
      permissionMode: 'bypass',
      title: 'test-mcode',
    });
    assert.match(created.sessionId, /^mvs_test_/);
    assert.equal(created.model.provider, 'opendesign');
    assert.equal(created.model.model, 'deepseek-v4.1-flash-eco');

    const events = [];
    const { done } = await client.sendPrompt(created.sessionId, 'say hello', {
      onEvent: (ev) => events.push(ev),
    });
    const res = await done;
    assert.equal(res.reason, 'completed');
    assert.match(res.finalText, /Hello from mcode!/);
    assert.equal(res.usage.inputTokens, 100);
    assert.equal(res.usage.outputTokens, 20);
    assert.equal(res.usage.totalTokens, 120);
    assert.ok(events.some((e) => e.type === 'reasoning'));
    assert.ok(events.some((e) => e.type === 'tool_call' && e.status === 'started' && e.name === 'read_file'));
    assert.ok(events.some((e) => e.type === 'tool_call' && e.status === 'done'));
    assert.ok(events.some((e) => e.type === 'text' && e.delta.includes('Hello')));
    assert.ok(events.some((e) => e.type === 'turn_end' && e.reason === 'completed'));

    // Auto-approve permission requests
    const permTurn = await client.sendPrompt(created.sessionId, 'ASK_PERM');
    const permRes = await permTurn.done;
    assert.equal(permRes.reason, 'completed');
    assert.equal(permRes.finalText, 'perm=allow-always');

    const state = await client.getState(created.sessionId);
    assert.equal(state.state, 'idle');
    assert.equal(state.turnCount, 2);

    const msgs = await client.getMessages(created.sessionId);
    assert.ok(msgs.length >= 4);
    assert.equal(msgs[msgs.length - 1].role, 'assistant');

    const switched = await client.setModel(created.sessionId, {
      provider: 'minimax',
      model: 'MiniMax-M4',
      reasoningEffort: 'medium',
    });
    assert.equal(switched.provider, 'minimax');
    assert.equal(switched.model, 'MiniMax-M4');

    const closed = await client.close(created.sessionId);
    assert.equal(closed.closed, true);
  } finally {
    await client.destroy();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('error turn, abort, steer, and process crash auto-recovery', async () => {
  const { dir, binPath } = await createFakeMcodeBin();
  const client = new McodeAcpClient({ cliPath: binPath, autoDiscover: false });
  try {
    const { sessionId } = await client.createSession({ cwd: dir });

    // Error turn
    const errTurn = await client.sendPrompt(sessionId, 'TRIGGER_ERROR');
    const errRes = await errTurn.done;
    assert.equal(errRes.reason, 'error');
    assert.match(errRes.error, /boom/);

    // Abort hanging turn
    const hangTurn = await client.sendPrompt(sessionId, 'HANG_FOREVER');
    await new Promise((r) => setTimeout(r, 30));
    await client.abort(sessionId);
    const abortRes = await hangTurn.done;
    assert.equal(abortRes.reason, 'aborted');

    // Steer hanging turn
    const hang2 = await client.sendPrompt(sessionId, 'HANG_FOREVER');
    await new Promise((r) => setTimeout(r, 30));
    const steered = await client.steer(sessionId, 'new instruction');
    const hang2Res = await hang2.done;
    assert.equal(hang2Res.reason, 'aborted');
    const steerRes = await steered.done;
    assert.equal(steerRes.reason, 'completed');
    assert.match(steerRes.finalText, /Hello from mcode!/);

    // Crash auto-recovery: crashing process settles active turn with error and next createSession respawns
    const crashTurn = await client.sendPrompt(sessionId, 'CRASH_NOW');
    const crashRes = await crashTurn.done;
    assert.equal(crashRes.reason, 'error');

    const recovered = await client.createSession({ cwd: dir });
    assert.match(recovered.sessionId, /^mvs_test_/);
    const okTurn = await client.sendPrompt(recovered.sessionId, 'after crash');
    const okRes = await okTurn.done;
    assert.equal(okRes.reason, 'completed');
  } finally {
    await client.destroy();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
