# dsh-subagent

让 Antigravity 通过 MCP 把 **DeepSeek Harness (`dsh`)** 当作 subagent 来调度：可复用正在运行的 `dsh web`（在 Web UI 里实时观看），也可自动回退到 `dsh headless`。零依赖，纯 Node ESM。

## 安装 Installation
1. 需要 Node ≥ 20 和已安装的 `dsh`（在 PATH，或设置 `DSH_BIN`）。
2. 插件目录：`~/.gemini/config/plugins/dsh-subagent/`（含 `plugin.json`、`mcp_config.json`、`rules/`、`skills/`）。
3. 在 Antigravity 的 Plugins Manager 启用，重启会话；MCP server 名为 `dsh-subagent`。

## 与 Antigravity 原生 subagent 对比
| 特性 | 原生 subagent | dsh-subagent |
|---|---|---|
| 模型 | Antigravity 模型 | 任意 dsh provider/model/`reasoningEffort` |
| 实时可视化 | 对话内 | `dsh web` Web UI (`webUrl`) |
| 并行 fan-out | 支持 | `batch_invoke` + `maxParallel` |
| 代码隔离 | 共享工作区 | git worktree + diff / merge_check / land |
| 自定义类型 | `define_subagent` | `define_type`（持久化） |
| 免轮询等待 | 内置 | `wait_subagents` |

## 连接 dsh web
1. 运行 `dsh_status` 查看 web / headless 状态。
2. 若 `dsh web` 未认证：把 `dsh web` 启动时打印的 launch URL 提供给 agent，调用 `dsh_connect`；或设置环境变量 `DSH_WEB_LAUNCH_URL` / `DSH_WEB_COOKIE`。插件不会绕过认证。
3. web 不可用时 `DSH_BACKEND=auto` 自动使用 `dsh headless`（无 Web UI）。

## 12 个 MCP 工具
| 工具 | 作用 |
|---|---|
| `dsh_status` | 检查 web/headless 可用性与活跃 agent 数 |
| `dsh_connect` | 用 launch URL / cookie 连接 `dsh web` |
| `list_models` | 列出 provider、model、reasoningEfforts |
| `define_type` | 定义自定义 subagent 类型 |
| `list_types` | 列出内置 (`general` `explorer` `coder` `reviewer` `debugger` `tester` `planner` `fast`) 与自定义类型 |
| `invoke` | 启动单个 subagent（async / sync） |
| `batch_invoke` | 并行启动多个 subagent |
| `send_message` | 续聊 / 引导（`interrupt: true/false`） |
| `wait_subagents` | 事件驱动等待（`any` / `all`） |
| `inspect_subagent` | 一次性查看进度、工具调用、token |
| `manage_subagents` | `list` `status` `inspect` `cancel` `kill` `set_model` `archive` `cleanup` |
| `worktree` | `diff` `status` `merge_check` `land` `cleanup` |

典型流程：`dsh_status` → `invoke`/`batch_invoke(workspace: worktree)` → 把 `webUrl` 发给用户 → `wait_subagents` → `worktree diff` → `merge_check` → `land` → `cleanup`。详见 [SKILL.md](skills/dsh-subagent/SKILL.md)。

## 环境变量 Environment
| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_WEB_URL` | `http://127.0.0.1:3080` | `dsh web` 地址 |
| `DSH_WEB_LAUNCH_URL` | – | 用户提供的带 token 启动 URL |
| `DSH_WEB_TOKEN` | – | 启动 token |
| `DSH_WEB_COOKIE` | – | 已认证 cookie |
| `DSH_BIN` | `dsh` | dsh 可执行文件 |
| `DSH_SUBAGENT_HOME` | `~/.dsh-subagent` | 状态、类型、worktree 目录 |
| `DSH_BACKEND` | `auto` | `auto` / `web` / `headless` |

## CLI 调试模式
```bash
node src/mcp-server.mjs --cli dsh_status
node src/mcp-server.mjs --cli list_types
node src/mcp-server.mjs --cli invoke '{"prompt":"hello","mode":"sync"}'
```

## 测试 Tests
```bash
npm test      # node --test test/ ；真实 dsh 的 e2e 需设置 DSH_E2E=1
```
