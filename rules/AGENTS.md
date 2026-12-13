# dsh-subagent (DeepSeek Harness subagents)

MCP server `dsh-subagent` drives the user's subagent backends (`mcode`, `zcode`, `dsh web`, `dsh headless`). Core tools:
`dsh_status`, `dsh_connect`, `list_models`, `configure_models`, `monitor_subagents`, `define_type`, `list_types`, `invoke`, `batch_invoke`, `send_message`, `respond_interaction`, `wait_subagents`, `inspect_subagent`, `manage_subagents`, `worktree`.
Full runbook: skill `dsh-subagent`.

## Prefer these tools when
- The user names an `mcode`/`zcode`/DeepSeek Harness model, provider, or `reasoningEffort` (`low|medium|high|max`).
- The user wants live subagent progress visibility via **DSH Monitor** (`monitor_subagents`), the local SSE `monitorUrl`, or `dsh web`.
- Work fans out in parallel (`batch_invoke`) or is cheap/long/noisy (use type `fast`/`explorer`).
- Writing agents need git isolation plus diff/land review.

Otherwise use Antigravity's native subagents.

## Model & reasoning defaults
- Default model: `opendesign/deepseek-v4.1-flash-eco`; default `reasoningEffort`: `max`.
- Strongly recommend `reasoningEffort: "max"` for problem-solving and coding with either `opendesign/deepseek-v4.1-flash` or `opendesign/deepseek-v4.1-flash-eco`. Only set `high`, `medium`, or `low` when the task explicitly does not require strong capability (for example lightweight `explorer`/`fast` lookups).

## Workflow
1. `dsh_status` once per session to see `defaultBackend` (`mcode` / `zcode` / `auto` / `web` / `headless`), `allowBackendFallback`, `monitorUrl`, and backend availability.
   - **Respect `defaultBackend` and `allowBackendFallback`**: do NOT override `backend` on `invoke`/`batch_invoke` unless the user explicitly asks for a specific backend. When `allowBackendFallback` is `false` (strict mode, e.g. `DSH_ALLOW_FALLBACK=0`), backend errors surface directly without silently falling back to another backend.
   - Only ask the user for a `dsh web` launch URL when `defaultBackend` is `web` (or `auto` with no other working backend) and `web` is unauthenticated; when `defaultBackend` is `mcode` (`mcode.ok` true) or `zcode` (`zcode.ok` true), dispatch directly without prompting for `dsh web` auth.
2. Pick a type (`list_types`; built-ins: `general`, `explorer`, `coder`, `reviewer`, `debugger`, `tester`, `planner`, `fast`) and optionally a model (`list_models`). By default only `opendesign/deepseek-v4.1-flash` and `opendesign/deepseek-v4.1-flash-eco` (default) are enabled, with `reasoningEffort` defaulting to `max`; use `configure_models` (or the "DSH Models" UI panel) to enable/disable models, change the default model, switch `defaultBackend`, or toggle `allowBackendFallback`.
3. `invoke` (async default; `mode:"sync"` for short tasks) or `batch_invoke` for N independent tasks.
4. Give every subagent a self-contained prompt: goal, paths, constraints, expected concise output.
5. **Share live progress links with the user**: share the returned `monitorUrl` (local SSE dashboard for all backends) and/or `webUrl` (`dsh web`), plus `resumeCommand` (`mcode --session <id>`) when on `mcode`, or open `monitor_subagents` (the **DSH Monitor** MCP App panel) so the user can watch live streaming progress and tool calls.
6. **Event-driven wait (0 tokens, instant wakeup in Antigravity)**:
   - Preferred (no 180s MCP timeout, instant wakeup on completion): launch `run_command` in the background (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 900`) running `node ~/.gemini/config/plugins/dsh-subagent/src/wait-cli.mjs --agent <name1,name2> --mode all` and **end your turn**. When the dsh turn finishes (or hits `input-required`/`error`), `wait-cli.mjs` receives the `session/wait` event, prints the JSON summary (including `pendingInteractions`), and exits immediately—Antigravity wakes you up right away at 0 token cost.
   - Short tasks (`< 2 min`) or hosts without background `run_command`: use one `wait_subagents` call (`mode:"all"` or `"any"`, `timeoutSeconds: 120`–`150`). Never chain back-to-back `wait_subagents` calls.
7. Steer & interactive prompts: `send_message` (`interrupt:true` redirects a running agent; `false` queues; idle agent starts a new turn; on `input-required`, auto-answers a single plain `ask_user_question`). Use `respond_interaction` for structured `answers`, `plan-review`, `approval/request`, or timed `continued` questions (`wait` defaults to `false`).

## Hygiene (critical)
- **Never poll `inspect_subagent` or tight-loop `wait_subagents`**: for long tasks in Antigravity, prefer background `run_command` with `node ~/.gemini/config/plugins/dsh-subagent/src/wait-cli.mjs --agent <names> --mode all` (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 900`) and end your turn (0 tokens, instant event wakeup without 180s MCP drops or timer blind spots). For short tasks, one `wait_subagents(timeoutSeconds <= 150)` is fine. `wait_subagents(timeoutSeconds)` only caps one wait call (never aborts the agent); per-turn execution is unlimited by default (`turnTimeoutSeconds: 0`), and default `permissionMode` is `danger-full-access` (full permissions, no manual approval prompts). Inspect only for a one-off peek or debugging.
- Parallel agents that write files: `workspace:"worktree"`/`isolation:"worktree"` (default for `coder`). Never let two agents edit the same checkout. On `dsh web`, `worktreeProvider:"auto"` (default) uses `dsh`'s native `forgePanel/requestWorktree` (`<repo>/.agents/worktrees/`) and falls back to local git worktree if unavailable.
- Review before merging: `worktree(action:"diff")` → `merge_check` → `land` (`strategy`: `merge|squash|cherry-pick|patch`) → `cleanup`. Show the diff summary to the user; do not land unreviewed work.
- `dsh web` running but unauthenticated: ask the user for their `dsh web` launch URL, then `dsh_connect`. Never bypass, guess, or scrape credentials/tokens.
- State `input-required` / `pendingInteractions`: answer routine technical `ask_user_question` via `respond_interaction` (or `send_message` for a single plain question) to resume the original turn; for `approval/request`, `plan-review`, destructive choices, or requirement ambiguity, ask the human user (or share `webUrl` for Web UI confirmation) before answering; don't spin.
- `manage_subagents(action:"set_model")` changes a running agent's model; `cancel`/`kill`/`archive`/`cleanup` end them. Clean up finished worktrees.
- Non-git cwd: worktree isolation falls back to the shared cwd; run writers serially there.
- Keep returned reports concise; summarize for the user rather than pasting raw output.
