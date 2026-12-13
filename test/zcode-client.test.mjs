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
    syncTasksIndex: false,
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

async function createFakeZcodeTasksDb(dbPath) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE hosts (
      host_id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    INSERT INTO hosts (host_id, name) VALUES ('local', 'local');
    CREATE TABLE projects (
      project_id TEXT PRIMARY KEY,
      host_id TEXT NOT NULL,
      name TEXT NOT NULL,
      name_overridden INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 0,
      pinned_at INTEGER,
      deleted INTEGER NOT NULL DEFAULT 0,
      deleted_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE project_roots (
      project_id TEXT NOT NULL,
      root_path TEXT NOT NULL,
      position INTEGER NOT NULL,
      is_primary INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(project_id, root_path)
    );
    CREATE TABLE tasks (
      workspace_key TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      workspace_identity TEXT,
      task_id TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      task_status TEXT,
      provider TEXT,
      mode TEXT NOT NULL DEFAULT 'build',
      model TEXT,
      migration_source TEXT,
      forked_from_task_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      unread_at INTEGER,
      last_unread_at INTEGER NOT NULL DEFAULT 0,
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      title_overridden INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL DEFAULT '{}',
      searchable_text TEXT NOT NULL DEFAULT '',
      cron_automation_id TEXT,
      off_peak_task_id TEXT,
      host_id TEXT,
      root_path TEXT,
      project_id TEXT,
      execution_directories TEXT,
      sort_order INTEGER,
      cli_title TEXT,
      handoff_pending INTEGER NOT NULL DEFAULT 0,
      cli_title_source TEXT,
      cli_created_at INTEGER,
      cli_updated_at INTEGER,
      cli_last_outcome TEXT,
      cli_deleted INTEGER,
      worktree_root TEXT,
      unarchived_at INTEGER,
      PRIMARY KEY (workspace_key, task_id)
    );
  `);
  db.close();
}

test('tasks-index.sqlite sync: creates, updates status/model/error, matches project, and degrades cleanly', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = path.join(tmp, 'tasks-index.sqlite');
  const defaultWs = path.join(tmp, 'default-ws');
  await createFakeZcodeTasksDb(dbPath);

  const c = mkClient({
    syncTasksIndex: true,
    tasksIndexPath: dbPath,
    defaultWorkspacePath: defaultWs,
  });

  try {
    // 1. Default workspace fallback when no project matches cwd
    const s1 = await c.createSession({
      cwd: tmp,
      title: '[fast] greet-user',
      provider: 'opendesign',
      model: 'deepseek-v4.1-flash-eco',
      reasoningEffort: 'low',
      permissionMode: 'danger-full-access',
    });

    const readRow = (taskId) => {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        return db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
      } finally {
        db.close();
      }
    };

    let row = readRow(s1.sessionId);
    assert.ok(row, 'expected task row to be inserted on createSession');
    assert.equal(row.workspace_key, tmp);
    assert.equal(row.workspace_path, tmp);
    assert.equal(row.root_path, tmp);
    assert.equal(row.project_id, null);
    assert.equal(row.title, '[fast] greet-user');
    assert.equal(row.task_status, 'running');
    assert.equal(row.provider, 'glm');
    assert.equal(row.mode, 'yolo');
    assert.equal(row.model, 'custom:opendesign/deepseek-v4.1-flash-eco');
    assert.equal(row.host_id, 'local');
    assert.equal(row.worktree_root, null);
    assert.equal(row.title_overridden, 1);
    assert.equal(row.cli_title_source, 'custom');
    const meta1 = JSON.parse(row.meta_json);
    assert.equal(meta1.taskId, s1.sessionId);
    assert.equal(meta1.workspacePath, tmp);
    assert.equal(meta1.titleOverridden, true);
    assert.equal(meta1.model, 'custom:opendesign/deepseek-v4.1-flash-eco');

    // 2. Completed turn updates task_status, cli_last_outcome, and searchable_text
    const res1 = await (await c.sendPrompt(s1.sessionId, 'say hello')).done;
    assert.equal(res1.reason, 'completed');
    row = readRow(s1.sessionId);
    assert.equal(row.task_status, 'completed');
    assert.equal(row.cli_last_outcome, 'completed');
    assert.match(row.searchable_text, /zcode-reply:say hello/);
    assert.ok(row.updated_at >= row.created_at);

    // 3. setModel updates model column and meta_json
    await c.setModel(s1.sessionId, { provider: 'opendesign', model: 'glm-5.4', reasoningEffort: 'high' });
    row = readRow(s1.sessionId);
    assert.equal(row.model, 'custom:opendesign/glm-5.4');
    assert.equal(JSON.parse(row.meta_json).model, 'custom:opendesign/glm-5.4');

    // 4. Error turn updates task_status and cli_last_outcome to error
    const errRes = await (await c.sendPrompt(s1.sessionId, '__FAIL__')).done;
    assert.equal(errRes.reason, 'error');
    row = readRow(s1.sessionId);
    assert.equal(row.task_status, 'error');
    assert.equal(row.cli_last_outcome, 'error');

    // 5. Project match when cwd is inside a registered project root
    const projRoot = path.join(tmp, 'my-repo');
    const subDir = path.join(projRoot, 'packages', 'app');
    fs.mkdirSync(subDir, { recursive: true });
    const dbW = new DatabaseSync(dbPath);
    const now = Date.now();
    dbW.prepare('INSERT INTO projects (project_id, host_id, name, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('proj_1', 'local', 'my-repo', 0, now, now);
    dbW.prepare('INSERT INTO project_roots (project_id, root_path, position, is_primary) VALUES (?, ?, ?, ?)').run('proj_1', projRoot, 0, 1);
    dbW.close();

    const s2 = await c.createSession({
      cwd: subDir,
      title: '[coder] fix-bug',
      provider: 'opendesign',
      model: 'deepseek-v4.1-flash',
    });
    const row2 = readRow(s2.sessionId);
    assert.ok(row2);
    assert.equal(row2.project_id, 'proj_1');
    assert.equal(row2.root_path, projRoot);
    assert.equal(row2.workspace_key, subDir);
    assert.equal(row2.workspace_path, subDir);
  } finally {
    await c.destroy();
  }

  // 6. Non-existent DB path is a safe no-op (never creates DB or throws)
  const missingDb = path.join(tmp, 'does-not-exist.sqlite');
  const c2 = mkClient({ syncTasksIndex: true, tasksIndexPath: missingDb });
  try {
    const s3 = await c2.createSession({ cwd: tmp, title: 'noop' });
    const r3 = await (await c2.sendPrompt(s3.sessionId, 'hi')).done;
    assert.equal(r3.reason, 'completed');
    assert.equal(fs.existsSync(missingDb), false);
  } finally {
    await c2.destroy();
  }
});
