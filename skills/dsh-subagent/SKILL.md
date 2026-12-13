---
name: dsh-subagent
description: Run DeepSeek Harness (dsh) subagents from Antigravity via the dsh-subagent MCP server - connect to a running `dsh web`, choose models/providers/reasoningEffort, define subagent types, invoke single or parallel agents, steer them, wait without polling, and review/land git-worktree changes. Use when the user wants dsh/DeepSeek subagents, a specific dsh model, live Web UI visibility, or parallel isolated coding agents.
---

# dsh-subagent runbook

Tools (server `dsh-subagent`): `dsh_status`, `dsh_connect`, `list_models`, `configure_models`, `monitor_subagents`, `define_type`, `list_types`, `invoke`, `batch_invoke`, `send_message`, `respond_interaction`, `wait_subagents`, `inspect_subagent`, `manage_subagents`, `worktree`.
Every `agent` argument accepts an agentId or a unique name.

## 1. Connect & Default Backend
1. `dsh_status` → `{mcode:{ok,cliPath,version}, zcode:{ok,cliPath,version}, web:{ok,url}, headless:{ok,bin,version}, defaultBackend, allowBackendFallback, monitorUrl, activeAgents}`.
2. **Respect `defaultBackend` and `allowBackendFallback`**: omit `backend` on `invoke`/`batch_invoke` unless the user explicitly asks to override it. The server uses `defaultBackend` (configured in the **DSH Models** UI / `configure_models {defaultBackend, allowBackendFallback}` or `DSH_BACKEND`/`DSH_ALLOW_FALLBACK` env). When `allowBackendFallback` is `false`, unavailability or errors on `defaultBackend` fail fast instead of falling back to another backend.
3. `defaultBackend === "mcode"` and `mcode.ok` is true (or `zcode` with `zcode.ok` true): ready immediately via local ACP / app-server (no extra auth needed). Do **not** try `headless` first or prompt for a `dsh web` launch URL.
4. `web.ok` true: agents appear live in `dsh web` and results carry a `webUrl`.
5. Only when `defaultBackend` is `web` (or `auto` intending live Web UI) and `dsh web` is running but unauthenticated: ask the user for the launch URL printed by `dsh web`, then `dsh_connect {launchUrl:"<url>"}`. Never bypass auth or read credential files.

## 2. Models & Allowlist Config
- By default, only `opendesign/deepseek-v4.1-flash` and `opendesign/deepseek-v4.1-flash-eco` (**default model**) are enabled (saved in `~/.dsh-subagent/config.json`, or override via `DSH_ENABLED_MODELS`). The default `reasoningEffort` is **`max`**.
- **Strongly recommended:** set `reasoningEffort: "max"` for problem-solving and coding tasks with either `deepseek-v4.1-flash` or `deepseek-v4.1-flash-eco`. Only use `high`, `medium`, or `low` when the task explicitly does not require strong capability (for example lightweight lookups).
- `list_models {backend?, includeDisabled?}` → returns enabled models by default; pass `includeDisabled: true` to view the full `dsh` catalog.
- `configure_models` → opens the interactive **DSH Models** MCP App UI (also in the sidebar / side-pane "+" menu) to check/uncheck enabled models, toggle `allowAllModels`, pick `defaultModel`, or `reset: true` back to the 2 default models.
- Pass `provider`, `model`, `reasoningEffort` (`low|medium|high|max`, default `max`) to `invoke`/`batch_invoke`/`define_type`. Disabled models are rejected unless enabled in config.
- Mid-session: `manage_subagents {action:"set_model", agent, provider?, model?, reasoningEffort?}`. Headless applies it next turn. Side effect: on the web backend, selecting a model may also change the user's `dsh web` default selection; mention it if relevant.

## 3. Types
- `list_types` shows built-ins: `general`, `explorer` (read-only research), `coder` (worktree), `reviewer` (read-only diff review), `debugger`, `tester`, `planner`, `fast` (cheap model) plus custom ones. All built-ins default to `permissionMode: "danger-full-access"` (full access without manual approval popups; override with `permissionMode` if needed) and instruct agents to work autonomously unless genuinely blocked.
- `define_type {name, description, systemPrompt, provider?, model?, reasoningEffort?, permissionMode?, isolation?:"none"|"worktree", readOnly?}`; persisted across sessions.

## 4. Dispatch
- Single: `invoke {prompt, type?, name?, mode?:"async"|"sync", cwd?, isolation?, provider?, model?, reasoningEffort?, backend?, turnTimeoutSeconds?, timeoutSeconds?, addDirs?[]}`. Async returns `{agentId, webUrl, state}`; sync adds `finalText`, `usage`. `turnTimeoutSeconds` defaults to `0` (unlimited per-turn execution, configurable via `configure_models` or `DSH_TURN_TIMEOUT_SECONDS`); `timeoutSeconds` (default `600`) only bounds waiting.
- Parallel: `batch_invoke {tasks:[{prompt, type?, name?, model?, ...}], mode?, maxParallel?}` → `{agents:[...]}`.
- Prompts must be self-contained (goal, paths, constraints, output format). Give names for easy reference.
- Always share `monitorUrl` (local real-time SSE dashboard for all backends) and/or `webUrl` (`dsh web`), plus `resumeCommand` (`mcode --session <id>`) when running on `mcode`.

## 5. Steer, continue, and answer interactive prompts
- `send_message {agent, message, interrupt?}`:
  - idle/done agent → starts a new turn (multi-turn continuation, context kept);
  - running + `interrupt:true` → steer immediately (headless: abort+resume);
  - running + `interrupt:false` → queued for after the current turn;
  - `input-required` + single plain `ask_user_question` → automatically answers that question and resumes tracking the original turn (fails fast with pending details on multi-question, `multiSelect`, `plan-review`, or `approval/request`).
- `respond_interaction {agent, answers?, answer?, decision?, action?, eventId?, callId?, kind?, reason?, wait?}`:
  - When a `dsh web` session pauses on `input-required` (or has a timed `continued` question), `wait_subagents` / `wait-cli.mjs` / `inspect_subagent` surface `pendingInteractions` with exact `questions`, `options`, `intent`, or `approval/request` details (`toolName`, `reason`).
  - Routine technical/in-scope `ask_user_question`: answer directly via `respond_interaction` (e.g. `answer: "Option A"` or `answers: [{ id, selected, custom? }]`) to settle the tool call and resume the original turn seamlessly (`wait` defaults to `false`).
  - **Safety boundary**: for `approval/request` (permission escalations), `plan-review`, destructive choices, or ambiguous product decisions, ask the human user first (or share `webUrl` for Web UI confirmation) before calling `respond_interaction` with `decision` / `answers`.
  - If the human already confirmed in `dsh web` UI, calling `inspect_subagent` / `wait_subagents` / `respond_interaction` automatically reconciles state back to `running` or `done`.

## 6. Wait and observe
- **Real-time monitor (`monitor_subagents` & `monitorUrl`)**: call `monitor_subagents` (or open **DSH Monitor** in the Antigravity side-pane / sidebar) for a live auto-refreshing panel showing active subagents, streaming output, tool calls, token usage, and cancel/kill/steer controls. Every server also hosts a local SSE dashboard at `monitorUrl` (returned by `dsh_status`, `invoke`, and `monitor_subagents`).
- **Event-driven background waiter (recommended in Antigravity)**: `node ~/.gemini/config/plugins/dsh-subagent/src/wait-cli.mjs --agent <id|name,...> [--session <id,...>] [--mode all|any]` — run via background `run_command` (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 900`) and end your turn. It subscribes to `dsh web`'s `session/wait` long-poll (or `fs.watch` on headless) with 0 polling and exits immediately on completion (including surfacing `pendingInteractions` on `input-required`), triggering Antigravity's reactive wakeup with 0 idle tokens and no 180s MCP timeout.
- `wait_subagents {agents?, mode?:"any"|"all", timeoutSeconds?=600}` → `{done:[results], pending:[ids], timedOut}`. Event-driven MCP tool, best for short tasks (`timeoutSeconds: 120`–`150` in Antigravity). Never tight-loop it.
- `inspect_subagent {agent, events?:n, messages?:bool}` for a one-off look (state, last text, `pendingInteractions`, tool calls, tokens, model, `webUrl`). Never loop it.
- `manage_subagents` actions: `list`, `status`, `inspect`, `cancel`, `kill`, `kill_all`, `set_model`, `archive`, `cleanup`.

## 7. Safe parallel coding (git worktrees)
1. `invoke`/`batch_invoke` with `workspace:"worktree"` per task (or type `coder`), optionally passing `worktreeProvider` (`"auto"` default | `"dsh"` | `"local"`), `worktreeFrom`, `worktreeName`. On `dsh web` with `forge-bundle`, `"auto"` uses `dsh`'s native `forgePanel/requestWorktree` (`<repo>/.agents/worktrees/<name>`, visible in `dsh web`'s Change requests & worktrees panel), falling back to `~/.dsh-subagent/worktrees/` if unavailable or on `headless`.
2. `wait_subagents` (resolves native worktree path automatically on turn completion).
3. `worktree {action:"status", agent}` then `{action:"diff", agent}`; review (optionally via a `reviewer` agent) and summarize for the user. Also supports `{action:"bases", agent, query?}` and `{action:"restore", agent}` on `dsh web`.
4. `{action:"merge_check", agent}` → `{clean, conflicts}`. If conflicts, `send_message` the agent to rebase/resolve.
5. After user-appropriate approval: `{action:"land", agent, strategy:"merge"|"squash"|"cherry-pick"|"patch", message?}` (dirty changes auto-committed first).
6. `{action:"cleanup", agent}` removes worktree and branch.

## 8. Troubleshooting
| Symptom | Fix |
|---|---|
| `dsh_status` web not ok / 401 / 403 | `dsh web` unauthenticated: ask user for launch URL → `dsh_connect`. Else headless fallback is used. |
| Both backends not ok | Check `dsh` on PATH / `DSH_BIN`; ask user to start `dsh web`. |
| Agent state `input-required` / `pendingInteractions` | Inspect `pendingInteractions`: answer routine in-scope `ask_user_question` via `respond_interaction` (or `send_message` for a single plain question), or ask the human / share `webUrl` for `approval`, `plan-review`, or product ambiguity. |
| `gateway/interactions-forbidden` on `$events` | Stored auth cookie used `interactions=none`: ask user for `dsh web` launch URL and re-run `dsh_connect` (obtains a v1 browser cookie). |
| Worktree create fails: not a git repo | Falls back to shared cwd; run writers serially or `git init` with user consent. |
| Agent `error` after restart | Running agents with a dead backend become `error`; re-`invoke` or `send_message` to resume. |
| Unexpected model in the Web UI | `set_model`/`selectModel` may alter the web default; re-select there. |
| Debug a tool | `node <plugin>/src/mcp-server.mjs --cli <tool> '<json>'`. |
