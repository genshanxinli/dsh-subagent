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
| 代码隔离 | 共享工作区 | `dsh` 原生 worktree（`forgePanel/requestWorktree`）+ 本地回退 + diff / merge_check / land |
| 自定义类型 | `define_subagent` | `define_type`（持久化） |
| 无限执行与完全权限 | `turnTimeoutSeconds: 0` + `danger-full-access` | 默认不限时且免手动点授权（支持随时覆盖） |

## 连接 dsh web
1. 运行 `dsh_status` 查看 web / headless 状态。
2. 若 `dsh web` 未认证：把 `dsh web` 启动时打印的 launch URL 提供给 agent，调用 `dsh_connect` 换取持久化签名 Cookie（默认 30 天有效，重启 `dsh web` 后仍可继续使用）；或设置环境变量 `DSH_WEB_LAUNCH_URL` / `DSH_WEB_COOKIE`。插件不会绕过认证。
3. web 不可用时 `DSH_BACKEND=auto` 自动使用 `dsh headless`（无 Web UI）。

## 模型白名单与可视化配置页面（DSH Models）
- 默认**仅启用** `opendesign/deepseek-v4.1-flash` 和 `opendesign/deepseek-v4.1-flash-eco`（**默认模型**），避免意外调用高价模型。默认 `reasoningEffort` 为 `max`；求解与编码任务强烈建议使用 `max`，仅在明确不需要强能力时使用 `high`、`medium` 或 `low`。
- 可通过以下任一方式随时勾选启用更多模型或修改默认模型（配置持久化至 `~/.dsh-subagent/config.json`）：
  1. 在 Antigravity 左侧边栏或辅助栏 `+` 菜单打开 **DSH Models** 交互式勾选界面（或在对话中调用 `configure_models`）；
  2. 直接让 agent 调用 `configure_models`（如 `enabledModels`、`defaultModel`、`allowAllModels`、`reset: true`）。

## MCP 工具列表
| 工具 | 作用 |
|---|---|
| `dsh_status` | 检查 web/headless 可用性与活跃 agent 数 |
| `dsh_connect` | 用 launch URL / cookie 连接 `dsh web` |
| `list_models` | 列出已启用模型（传 `includeDisabled: true` 可查看全量目录） |
| `configure_models` | 打开交互式 **DSH Models** 配置页，或直接修改启用模型与默认模型 |
| `define_type` | 定义自定义 subagent 类型 |
| `list_types` | 列出内置 (`general` `explorer` `coder` `reviewer` `debugger` `tester` `planner` `fast`) 与自定义类型 |
| `invoke` | 启动单个 subagent（async / sync） |
| `batch_invoke` | 并行启动多个 subagent |
| `send_message` | 续聊 / 引导（`interrupt: true/false`）；挂起单题普通提问时可自动代答 |
| `respond_interaction` | 代答/结算 `ask_user_question`、`continued` 计时问题、`plan-review` 或 `approval/request`，并续接原 turn |
| `wait_subagents` | 事件驱动等待（`any` / `all`），挂起时透出 `pendingInteractions` 详情 |
| `inspect_subagent` | 一次性查看进度、挂起交互详情、工具调用、token |
| `manage_subagents` | `list` `status` `inspect` `cancel` `kill` `kill_all` `set_model` `archive` `cleanup` |
| `worktree` | `diff` `status` `merge_check` `land` `cleanup` `bases` `restore` |

典型流程：`dsh_status` → `invoke`/`batch_invoke(tasks[].workspace: "worktree")` → 把 `webUrl` 发给用户 → `wait_subagents`（若遇 `input-required` 可用 `respond_interaction` 代答并续接） → `worktree diff` → `merge_check` → `land` → `cleanup`。详见 [SKILL.md](skills/dsh-subagent/SKILL.md)。

## 环境变量 Environment
| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_WEB_URL` | `http://127.0.0.1:3080` | `dsh web` 地址 |
| `DSH_WEB_LAUNCH_URL` | – | 用户提供的带 token 启动 URL |
| `DSH_WEB_TOKEN` | – | 启动 token |
| `DSH_WEB_COOKIE` | – | 已认证 cookie |
| `DSH_BIN` | `dsh` | dsh 可执行文件 |
| `DSH_SUBAGENT_HOME` | `~/.dsh-subagent` | 状态、类型、`config.json`、worktree 目录 |
| `DSH_ENABLED_MODELS` | `opendesign/deepseek-v4.1-flash,opendesign/deepseek-v4.1-flash-eco` | 无 `config.json` 时的初始启用模型（`*` 表示全部） |
| `DSH_TURN_TIMEOUT_SECONDS` | `0` | 无 `config.json` 时的默认单轮执行超时秒数（`0` = 不限时；`wait_subagents` 的 `timeoutSeconds` 仅限制单次等待，不中止任务） |
| `DSH_BACKEND` | `auto`（当前 `mcp_config.json` 临时设为 `zcode`） | `auto` / `web` / `headless` / `zcode` |
| `ZCODE_CLI` | 自动探测 | `zcode.cjs` 路径（默认自动探测 AppImage 挂载点或 `PATH`） |
| `ZCODE_NODE_BIN` | `process.execPath` | 启动 `zcode.cjs app-server` 使用的 Node 路径 |

## CLI 调试模式
```bash
node src/mcp-server.mjs --cli dsh_status
node src/mcp-server.mjs --cli list_types
node src/mcp-server.mjs --cli invoke '{"prompt":"hello","mode":"sync"}'
```

## 接入 Gemini Web（`gemini.google.com`）与 Gemini CLI
- **Gemini CLI（stdio）**：在配置中添加 stdio MCP server 即可：
  ```json
  {
    "mcpServers": {
      "dsh-subagent": {
        "command": "node",
        "args": ["/home/lin/.gemini/config/plugins/dsh-subagent/src/mcp-server.mjs"]
      }
    }
  }
  ```
- **Gemini Web（Streamable HTTP + OAuth 2.1 + PKCE）**：内置零依赖远程服务端（`src/http-mcp-server.mjs` + `src/oauth-server.mjs`）：
  ```bash
  node src/remote-cli.mjs init --port 8797 --public-url https://<host>.<tailnet>.ts.net:8443
  node src/remote-cli.mjs install-service
  tailscale funnel --bg --https=8443 8797
  ```
  在 Gemini 的 **Connected Apps → Custom Apps** 中填入 `https://<host>.<tailnet>.ts.net:8443/mcp`，OAuth 授权页输入 `init` 打印的口令即可完成登录。

## 测试与 UI 构建
```bash
npm run build:ui  # 重新打包 ui/models-app.html
npm test          # node --test test/ ；真实 dsh 的 e2e 需设置 DSH_E2E=1
```
