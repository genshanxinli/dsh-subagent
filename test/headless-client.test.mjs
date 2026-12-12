import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DshHeadlessClient, resolveDshBin, parseWebProfileModels, buildHeadlessPatchYaml } from '../src/dsh-headless-client.mjs';
import DefaultExport from '../src/dsh-headless-client.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hl-test-'));
const argsLog = path.join(tmp, 'args.jsonl');
const web = path.join(tmp, 'web');
fs.mkdirSync(web);
fs.writeFileSync(path.join(web, 'cordis.patch.yml'), `# c
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: opendesign
    model: m-two
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      open-design:
        apiKeyEnv: K1
        models:
          - id: m-one
            name: M One
            reasoningEfforts:
              off: null
              high: high
          - id: m-two
            input:
              - text
      other:
        apiKeyEnv: K2
        models:
          - id: m-three
            reasoningEfforts:
              low: low
- id: subagent
  config:
    x: 1
`);

const fake = path.join(tmp, 'dsh');
fs.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('dsh 9.9.9'); process.exit(0); }
let stdin = ''; process.stdin.setEncoding('utf8');
process.stdin.on('data', d => stdin += d);
process.stdin.on('end', () => {
  const pi = a.indexOf('--patch');
  const patch = pi >= 0 ? fs.readFileSync(a[pi + 1], 'utf8') : null;
  fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args: a, stdin, cwd: process.cwd(), patch }) + '\\n');
  const mode = stdin.trim();
  const sidIdx = a.indexOf('--session-id');
  if (sidIdx >= 0 && a[sidIdx + 1] !== 'session-abc') { console.log(JSON.stringify({type:'error', message:'unknown session'})); process.exit(1); }
  const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
  process.stderr.write('dsh: diag line\\n');
  if (mode === 'hang') { out({type:'session', sessionId:'session-abc', cwd: process.cwd()}); process.on('SIGTERM', () => process.exit(143)); setInterval(()=>{}, 1000); return; }
  if (mode === 'stubborn') { out({type:'session', sessionId:'session-abc', cwd: process.cwd()}); process.on('SIGTERM', () => {}); setInterval(()=>{}, 1000); return; }
  if (mode === 'fail') { process.stderr.write('boom\\n'); process.exit(2); }
  if (mode === 'structured-err') { out({type:'session', sessionId:'session-abc', cwd: process.cwd()}); out({type:'final', sessionId:'session-abc', reason:{kind:'error', error:{message:'missing api key', code:'MISSING_CREDENTIAL'}}, text:''}); process.exit(1); }
  out({type:'session', sessionId:'session-abc', cwd: process.cwd()});
  out({type:'status', phase:'turn_start', turn:1});
  process.stdout.write('not json garbage\\n');
  out({type:'thinking', text:'hmm'});
  out({type:'tool_call', callId:'c1', tool:'bash', input:{cmd:'ls'}});
  out({type:'tool_result', callId:'c1', status:'completed', result:'file'});
  out({type:'tool_call', callId:'c2', tool:'bash', input:{}});
  out({type:'tool_result', callId:'c2', status:'error', error:'bad'});
  out({type:'text', text:'hello '});
  // split a line across writes
  const l = JSON.stringify({type:'status', phase:'step_end', turn:1, step:1, usage:{inputTokens:10, outputTokens:5}}) + '\\n';
  process.stdout.write(l.slice(0, 20)); setTimeout(() => { process.stdout.write(l.slice(20));
    out({type:'final', sessionId:'session-abc', reason:'completed', text:'done: ' + mode});
    process.exit(0); }, 30);
});
`, { mode: 0o755 });

const mk = () => new DshHeadlessClient({ bin: fake, home: path.join(tmp, 'home'), webProfileDir: web });
const lines = () => fs.readFileSync(argsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const reset = () => fs.rmSync(argsLog, { force: true });

test('exports', () => {
  assert.equal(DefaultExport, DshHeadlessClient);
  assert.equal(new DshHeadlessClient().kind, 'headless');
});

test('resolveDshBin', () => {
  assert.equal(resolveDshBin(fake), fake);
  assert.equal(resolveDshBin('/nonexistent/dsh') === '/nonexistent/dsh', false);
  assert.doesNotThrow(() => resolveDshBin(null));
});

test('available caches version', async () => {
  const c = mk();
  const a = await c.available();
  assert.equal(a.ok, true);
  assert.equal(a.version, 'dsh 9.9.9');
  const bad = new DshHeadlessClient({ bin: '/nonexistent/zzz' });
  const saved = process.env.PATH; process.env.PATH = '/nonexistent';
  try {
    const r = await bad.available();
    if (!r.ok) assert.ok(r.reason);
  } finally { process.env.PATH = saved; }
});

test('parseWebProfileModels on fixture', () => {
  const r = parseWebProfileModels(path.join(web, 'cordis.patch.yml'));
  assert.deepEqual(r.models.map((m) => `${m.provider}/${m.model}`), ['open-design/m-one', 'open-design/m-two', 'other/m-three']);
  assert.equal(r.models[0].name, 'M One');
  assert.deepEqual(r.models[0].reasoningEfforts, ['off', 'high']);
  assert.deepEqual(r.defaultModel, { provider: 'opendesign', model: 'm-two' });
  assert.equal(r.models[1].default, true);
  assert.match(r.llmPiAiBlock, /^- id: llm-pi-ai/);
  assert.ok(!r.llmPiAiBlock.includes('id: subagent'));
  assert.deepEqual(parseWebProfileModels('/nonexistent/x.yml').models, []);
});

test('never reads credentials files', () => {
  const p = path.join(tmp, '.credentials.yaml');
  fs.writeFileSync(p, '- id: llm-pi-ai\n  config: {}\n');
  assert.equal(parseWebProfileModels(p).llmPiAiBlock, null);
});

test('buildHeadlessPatchYaml', () => {
  const y = buildHeadlessPatchYaml({ provider: 'open-design', model: 'm-one', reasoningEffort: 'high', webPatchPath: path.join(web, 'cordis.patch.yml') });
  assert.match(y, /^- id: agent-default-model/);
  assert.match(y, /reasoningEffort: "high"/);
  assert.match(y, /- id: llm-pi-ai/);
  const aliased = buildHeadlessPatchYaml({ provider: 'opendesign', model: 'm-two', webPatchPath: path.join(web, 'cordis.patch.yml') });
  assert.match(aliased, /provider: "open-design"/);
  assert.equal(buildHeadlessPatchYaml({ webPatchPath: '/nonexistent' }), '[]\n');
});

test('listModels from web patch and fallback', async () => {
  assert.equal((await mk().listModels()).length, 3);
  const c = new DshHeadlessClient({ bin: fake, webProfileDir: '/nonexistent' });
  const m = await c.listModels();
  assert.ok(m.length >= 1 && m[0].model);
});

test('real web patch parses and dsh --dump-config accepts generated overlay', async (t) => {
  const real = path.join(os.homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml');
  const bin = resolveDshBin();
  if (!fs.existsSync(real) || !bin) return t.skip('no real dsh');
  const r = parseWebProfileModels(real);
  if (!r.llmPiAiBlock || r.models.length === 0) return t.skip('profile has no llm-pi-ai provider block');
  assert.ok(r.llmPiAiBlock && r.models.length > 0);
  const yml = path.join(tmp, 'real.yml');
  fs.writeFileSync(yml, buildHeadlessPatchYaml({ provider: r.models[0].provider, model: r.models[0].model, reasoningEffort: 'high', webPatchPath: real }));
  const out = execFileSync(bin, ['--profile', 'headless', '--patch', yml, '--dump-config'], { encoding: 'utf8', timeout: 60000 });
  assert.match(out, new RegExp(`model: ${r.models[0].model.replace(/\./g, '\\.')}`));
  assert.match(out, /providers:/);
});

test('two turns: fresh session then resume with captured id; args, stdin, events', async () => {
  reset();
  const c = mk();
  const cwd = fs.realpathSync(tmp);
  const { sessionId } = await c.createSession({ cwd, provider: 'open-design', model: 'm-one', reasoningEffort: 'high', addDirs: ['/a', '/b'], permissionMode: 'auto', approvalPolicy: 'never' });
  const evs = [];
  const { turnId, done } = await c.sendPrompt(sessionId, 'first "quoted" $prompt\nline2', { onEvent: (e) => evs.push(e) });
  assert.ok(turnId);
  const r = await done;
  assert.equal(r.finalText, 'done: first "quoted" $prompt\nline2'.replace(/\n/g, '\n'));
  assert.equal(r.reason, 'completed');
  assert.equal(r.dshSessionId, 'session-abc');
  assert.equal(r.exitCode, 0);
  assert.match(r.stderr, /diag line/);
  const types = evs.map((e) => e.type);
  for (const t of ['status', 'reasoning', 'tool_call', 'text', 'usage', 'turn_end']) assert.ok(types.includes(t), t);
  assert.deepEqual(evs.filter((e) => e.type === 'tool_call').map((e) => e.status), ['started', 'done', 'started', 'error']);
  assert.equal(evs.find((e) => e.status === 'error').output, 'bad');
  assert.equal(evs.find((e) => e.type === 'usage').inputTokens, 10);
  assert.equal(evs.find((e) => e.type === 'usage').usage.outputTokens, 5);
  assert.equal(evs.find((e) => e.type === 'text').delta, 'hello ');
  const l1 = lines()[0];
  assert.equal(l1.stdin, 'first "quoted" $prompt\nline2');
  assert.equal(l1.cwd, cwd);
  assert.ok(!l1.args.includes('--session-id'));
  assert.deepEqual(l1.args.slice(0, 2), ['--profile', 'headless']);
  assert.equal(l1.args.indexOf('--patch'), 2);
  assert.ok(l1.args.indexOf('--patch') < l1.args.indexOf('--json'));
  assert.equal(l1.args.at(-1), '-');
  assert.equal(l1.args[l1.args.indexOf('--permission-mode') + 1], 'auto');
  assert.equal(l1.args[l1.args.indexOf('--approval-policy') + 1], 'never');
  assert.deepEqual(l1.args.filter((_, i, a) => a[i - 1] === '--add-dir'), ['/a', '/b']);
  assert.match(l1.patch, /model: "m-one"/);
  assert.match(l1.patch, /llm-pi-ai/);

  await (await c.sendPrompt(sessionId, 'second')).done;
  const l2 = lines()[1];
  assert.equal(l2.args[l2.args.indexOf('--session-id') + 1], 'session-abc');
  const st = await c.getState(sessionId);
  assert.equal(st.state, 'idle');
  assert.equal(st.turnCount, 2);
  assert.equal(st.lastText, 'done: second');
  assert.equal(st.toolCalls, 4);
  const msgs = await c.getMessages(sessionId);
  assert.equal(msgs.length, 4);
  assert.equal((await c.getMessages(sessionId, { limit: 1 })).length, 1);
});

test('setModel applies to next turn patch', async () => {
  reset();
  const c = mk();
  const { sessionId } = await c.createSession({ cwd: tmp, provider: 'open-design', model: 'm-one' });
  await c.setModel(sessionId, { model: 'm-two', reasoningEffort: 'low' });
  await (await c.sendPrompt(sessionId, 'x')).done;
  assert.match(lines()[0].patch, /model: "m-two"[\s\S]*reasoningEffort: "low"/);
  assert.equal((await c.getState(sessionId)).model.model, 'm-two');
});

test('non-zero exit produces error event and result', async () => {
  const c = mk();
  const { sessionId } = await c.createSession({ cwd: tmp });
  const evs = [];
  const r = await (await c.sendPrompt(sessionId, 'fail', { onEvent: (e) => evs.push(e) })).done;
  assert.equal(r.exitCode, 2);
  assert.equal(r.reason, 'error');
  assert.match(r.stderr, /boom/);
  assert.ok(evs.some((e) => e.type === 'error' && /code 2/.test(e.message)));
  assert.equal((await c.getState(sessionId)).state, 'error');
});

test('structured final.reason error object surfaces clear message', async () => {
  const c = mk();
  const { sessionId } = await c.createSession({ cwd: tmp });
  const evs = [];
  const r = await (await c.sendPrompt(sessionId, 'structured-err', { onEvent: (e) => evs.push(e) })).done;
  assert.equal(r.exitCode, 1);
  assert.equal(r.reason, 'error');
  assert.equal(r.error, 'missing api key');
  assert.ok(evs.some((e) => e.type === 'error' && e.message === 'missing api key'));
  assert.equal((await c.getState(sessionId)).state, 'error');
});

test('abort sends SIGTERM', async () => {
  const c = mk();
  const { sessionId } = await c.createSession({ cwd: tmp });
  const { done } = await c.sendPrompt(sessionId, 'hang');
  await new Promise((r) => setTimeout(r, 400));
  await c.abort(sessionId);
  const r = await done;
  assert.equal(r.reason, 'aborted');
  assert.equal((await c.getState(sessionId)).state, 'aborted');
});

test('timeout kills child (SIGTERM, then SIGKILL for stubborn)', async () => {
  const c = mk();
  const { sessionId } = await c.createSession({ cwd: tmp });
  let r = await (await c.sendPrompt(sessionId, 'hang', { timeoutMs: 400 })).done;
  assert.equal(r.reason, 'timeout');
  const t0 = Date.now();
  r = await (await c.sendPrompt(sessionId, 'stubborn', { timeoutMs: 300 })).done;
  assert.equal(r.reason, 'timeout');
  assert.ok(Date.now() - t0 >= 2800);
});

test('steer on running aborts and runs new text; steer on idle starts turn', async () => {
  reset();
  const c = mk();
  const { sessionId } = await c.createSession({ cwd: tmp });
  const first = await c.sendPrompt(sessionId, 'hang');
  await new Promise((r) => setTimeout(r, 400));
  const second = await c.steer(sessionId, 'redirect');
  assert.equal((await first.done).reason, 'aborted');
  assert.equal((await second.done).finalText, 'done: redirect');
  const idle = await c.steer(sessionId, 'idle-steer');
  assert.equal((await idle.done).finalText, 'done: idle-steer');
});

test('close terminates active child and forgets session', async () => {
  const c = mk();
  const { sessionId } = await c.createSession({ cwd: tmp });
  const { done } = await c.sendPrompt(sessionId, 'hang');
  await new Promise((r) => setTimeout(r, 300));
  await c.close(sessionId);
  assert.equal((await done).reason, 'aborted');
  await assert.rejects(() => c.getState(sessionId), /unknown session/);
});

test('createSession defaults to danger-full-access and approvalPolicy never', async () => {
  reset();
  const c = mk();
  const { sessionId } = await c.createSession({ cwd: tmp });
  await (await c.sendPrompt(sessionId, 'perm-check')).done;
  const l = lines()[0];
  assert.ok(l.args.includes('--permission-mode'));
  assert.equal(l.args[l.args.indexOf('--permission-mode') + 1], 'danger-full-access');
  assert.equal(l.args[l.args.indexOf('--approval-policy') + 1], 'never');
});

test('cleanup', () => { fs.rmSync(tmp, { recursive: true, force: true }); });
