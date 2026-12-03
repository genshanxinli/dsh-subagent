# dsh-subagent (DeepSeek Harness subagents)

MCP server `dsh-subagent` drives the user's `dsh` (DeepSeek Harness) as subagents. Core tools:
`dsh_status`, `dsh_connect`, `list_models`, `configure_models`, `define_type`, `list_types`, `invoke`, `batch_invoke`, `send_message`, `wait_subagents`, `inspect_subagent`, `manage_subagents`, `worktree`.
Full runbook: skill `dsh-subagent`.

## Prefer these tools when
- The user names a DeepSeek Harness model/provider/`reasoningEffort` (`low|medium|high|max`).
- The user wants to reuse their running `dsh web` and watch subagents live in the Web UI.
- Work fans out in parallel (`batch_invoke`) or is cheap/long/noisy (use type `fast`/`explorer`).
- Writing agents need git isolation plus diff/land review.

Otherwise use Antigravity's native subagents.

## Workflow
1. `dsh_status` once per session (web vs headless; headless fallback is automatic).
2. Pick a type (`list_types`; built-ins: `general`, `explorer`, `coder`, `reviewer`, `debugger`, `tester`, `planner`, `fast`) and optionally a model (`list_models`). By default only `opendesign/deepseek-v4.1-flash` (default) and `opendesign/deepseek-v4.1-flash-eco` are enabled; use `configure_models` (or the "DSH Models" UI panel) to enable/disable models or change the default.
3. `invoke` (async default; `mode:"sync"` for short tasks) or `batch_invoke` for N independent tasks.
4. Give every subagent a self-contained prompt: goal, paths, constraints, expected concise output.
5. **Share the returned `webUrl` with the user** so they can watch live.
6. Wait with one `wait_subagents` call (`mode:"all"` or `"any"`, `timeoutSeconds: 120`–`150` to stay under Antigravity's ~180s MCP tool-call limit). If it returns `timedOut:true` and the host provides `schedule`, do **not** chain another `wait_subagents` immediately: schedule a one-shot timer (`schedule(DurationSeconds: 180..300, Prompt: "Check dsh-subagent <names/ids> and continue")`) and **end your turn** so you sleep at 0 tokens. On wakeup, check `manage_subagents(action:"status")` (or a short `wait_subagents`) and re-schedule (backing off up to `300`–`600s`) if still running.
7. Steer with `send_message` (`interrupt:true` redirects a running agent; `false` queues; idle agent starts a new turn).

## Hygiene (critical)
- **Never poll `inspect_subagent` or tight-loop `wait_subagents`**: run one initial `wait_subagents` (`timeoutSeconds <= 150` in Antigravity to avoid 180s MCP drops); if `timedOut:true`, switch to native `schedule` and end your turn (0 tokens) instead of chaining back-to-back `wait_subagents` calls. `wait_subagents(timeoutSeconds)` only caps one wait call (never aborts the agent); per-turn execution is unlimited by default (`turnTimeoutSeconds: 0`), and default `permissionMode` is `danger-full-access` (full permissions, no manual approval prompts). Inspect only for a one-off peek or debugging.
- Parallel agents that write files: `workspace:"worktree"`/`isolation:"worktree"` (default for `coder`). Never let two agents edit the same checkout. On `dsh web`, `worktreeProvider:"auto"` (default) uses `dsh`'s native `forgePanel/requestWorktree` (`<repo>/.agents/worktrees/`) and falls back to local git worktree if unavailable.
- Review before merging: `worktree(action:"diff")` → `merge_check` → `land` (`strategy`: `merge|squash|cherry-pick|patch`) → `cleanup`. Show the diff summary to the user; do not land unreviewed work.
- `dsh web` running but unauthenticated: ask the user for their `dsh web` launch URL, then `dsh_connect`. Never bypass, guess, or scrape credentials/tokens.
- State `input-required`/approval wait: tell the user to approve in the Web UI, or `send_message`; don't spin.
- `manage_subagents(action:"set_model")` changes a running agent's model; `cancel`/`kill`/`archive`/`cleanup` end them. Clean up finished worktrees.
- Non-git cwd: worktree isolation falls back to the shared cwd; run writers serially there.
- Keep returned reports concise; summarize for the user rather than pasting raw output.
