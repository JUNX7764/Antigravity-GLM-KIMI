# Antigravity × Kimi Code 协同插件（一期）实施计划

## 1. 目标与已拍板核心决策

在 `/Users/Chester/Documents/GitHub/Antigravity-GLM-KIMI` 中，从零构建一套面向 Google Antigravity 的 **Kimi Code 协同插件（`kimi-collaborator`）**，包含命令协同底座与右侧 Aux Pane 前端控制台。

基于本机实测（`kimi` CLI `2.9.0`、`~/.kimi-code/config.toml`、`codex-collaborator` 现有插件实现）与方案对齐，一期已拍板以下 **5 项核心决策**：

1. **单入口 + 按项目自动记忆模型**：只保留 `/kimi` 一个主入口（不拆 `/write`），按工作区路径自动记住上次选用的模型（例如代码仓库记住云端编码模型、Obsidian 写作目录记住本地 `Splash/local-qwen4u`）。
2. **分级把关**：首次大需求或改架构前，必须由 Gemini 先出方案、等用户拍板后再调 Kimi；已拍板后的小修小补、返工微调可直接派给 Kimi，做完后由 Gemini 复核。
3. **安全优先（默认 `--yolo` + 并发拦截）**：默认权限档位为 `--yolo`（常规修改自动，高危动作拦截），控制台支持一键切换 `--auto`；派活前记录 Git 基线，同目录若已有 Kimi 进程在运行则拦截提醒。
4. **默认模型与防串台**：新项目首次默认选用 `kimi-code/k3.1-pro`（本机 `config.toml` 共配齐 16 个云端/本地模型，派活时强制显式传入 `-m`）；切换模型（尤其云端↔本地）时默认新开独立会话防串台，控制台保留「强制续聊」手动开关。
5. **简洁控制面板风格**：右侧 Aux Pane 对齐 `/codex` 风格，浅灰底、白卡片、1px 细边框、墨色文字、无紫蓝渐变、无 Emoji；4 区紧凑布局，长日志默认折叠可展开。

---

## 2. 整体架构与数据流

对齐 `codex-collaborator` 已验证的架构——**由 Agent 调用统一 Node 派活脚本执行 `kimi` CLI，通过本地状态文件与 Sidecar 控制台解耦通信**，避免 Antigravity `SidecarApp` 路由限制和全局工具钩子误伤。

```mermaid
flowchart LR
    U["用户"] -->|"输入 /kimi"| Hook["PreInvocation Hook<br/>(0-LLM 秒回胶囊)"]
    U -->|"操作右侧面板"| UI["Kimi 控制台 (Aux Pane)<br/>单文件 index.html"]
    UI <-->|"window.sidecar.fetch<br/>(1s 轮询状态 / API)"| Server["Sidecar 后端<br/>server.mjs (SidecarApp)"]
    UI -->|"window.sidecar.agent.sendMessage<br/>(应用配置 / 原位续聊 / 仅用 Antigravity)"| AGY["Antigravity (Gemini)<br/>需求对齐 · 分级把关 · 验收"]
    AGY -->|"派活执行"| Runner["派活脚本 run-kimi.mjs<br/>并发检查 · Git基线 · stream-json · Diff"]
    Runner -->|"spawn kimi -m ... --yolo/--auto --output-format stream-json"| CLI["Kimi Code CLI 2.9.0"]
    Runner <-->|"原子读写状态/日志/PID/项目记忆"| State["~/.kimi-code/<br/>antigravity-kimi-status.json"]
    Server <-->|"读取状态 / 写入绑定 / kill PID"| State
    Server -->|"读取 16 个模型列表"| Config["~/.kimi-code/config.toml"]
    Server -->|"kimi session list --json<br/>+ wire.jsonl 摘要"| Sessions["~/.kimi-code/sessions/"]
```

---

## 3. 仓库目录结构

目标仓库：`/Users/Chester/Documents/GitHub/Antigravity-GLM-KIMI`

```text
Antigravity-GLM-KIMI/
├── PLAN.md                                      # 本实施计划
├── plugin.json                                  # 插件清单（name: kimi-collaborator）
├── hooks.json                                   # PreInvocation 零 Token 极速钩子
├── README.md                                    # 安装与使用说明
├── assets/
│   └── logo.svg                                 # 简洁黑白几何图标（无渐变）
├── rules/
│   └── AGENTS.md                                # 与 /codex 互斥路由、会话锁定与极速直连规则
├── skills/
│   └── kimi/
│       ├── SKILL.md                             # /kimi 分级把关协同规范（编码与本地写作统一入口）
│       └── scripts/
│           ├── kimi-lib.mjs                     # 公共库（config.toml 解析、会话读取、项目记忆、原子读写）
│           ├── run-kimi.mjs                     # 统一派活脚本（并发拦截/Git基线/stream-json/Diff/中断清理）
│           └── telemetry-hook.mjs               # PreInvocation 钩子（裸 /kimi 秒回胶囊 + 完工横幅）
├── sidecars/
│   └── kimi-console/
│       ├── sidecar.json                         # Aux Pane 挂载配置
│       ├── server.mjs                           # SidecarApp 后端（JSON API + standalone 调试）
│       ├── handoff.mjs                          # wire.jsonl 历史对话提取与交接摘要压缩
│       └── index.html                           # 单文件窄栏前端 UI（CSS/JS 内联，零依赖）
└── scripts/
    ├── doctor.sh                                # 本机环境体检（kimi/config/8001/agy/node）
    └── install.sh                               # 严格校验并安装插件（agy plugin validate --strict）
```

---

## 4. 分模块详细设计

### 4.1 插件清单、钩子与路由规则

- **`plugin.json`**：
  - `name`: `"kimi-collaborator"`
  - `displayName`: `"Antigravity × Kimi Code 协同 (/kimi)"`
  - `version`: `"1.0.0"`
  - `logo`: `"assets/logo.svg"`
  - `suggestedPrompts`:
    - `"/kimi"`
    - `"/kimi 先聊清需求定方案，拍板后交给 Kimi 执行并把关"`
    - `"/kimi 导入 Kimi 历史并转交 Antigravity 继续"`
- **`hooks.json` + `skills/kimi/scripts/telemetry-hook.mjs`**：
  - 仅注册 `PreInvocation` 钩子（超时 5 秒），**日常普通消息直接输出 `{}` 零开销放行**。
  - 裸输入 `/kimi`（未携带 `[表单已选]`）时，0-LLM 直接返回右侧面板胶囊并终止本轮 LLM 调用：
    `请在右侧 [Kimi 控制台](sidecar://kimi-collaborator/kimi-console/) 中选择模型、权限档位与历史会话，点击「应用配置」即可开始。`
  - 若检测到最近 5 分钟内有刚完成的 Kimi 任务且未播报，附带 1 行耗时与改动文件数提示。
- **`rules/AGENTS.md`**：
  1. **默认静默**：未显式触发 `/kimi` 或点名 Kimi 时，完全忽略本规则，由 Antigravity 原生处理。
  2. **与 `/codex` 严格互斥**：收到 `/codex` 或点名 Codex 时绝不介入；收到 `/kimi` 时仅走本插件；用户只说“交给外部模型”但未指明工具时，必须反问确认。
  3. **单会话锁定与极速直连**：
     - 同一对话首次选完配置后自动锁定，后续普通消息无需再敲 `/kimi`，直到收到「仅用 Antigravity」或「结束协同」才解除。
     - 若消息同时包含 `/kimi [表单已选]` 与 `[控制台已同步]`，不额外调 `read_file` 或 `run_command`，单轮直接确认绑定模型、权限、项目、会话与历史进度，并询问下一步任务。

### 4.2 公共库与派活执行底座（`skills/kimi/scripts/`）

- **`kimi-lib.mjs`**（纯 Node 内置模块，零第三方依赖）：
  - `parseKimiConfig()`：读取 `$KIMI_CODE_HOME/config.toml`（默认 `~/.kimi-code/config.toml`），解析 `[providers.*]` 与 `[models.*]`，提取 `alias`、`displayName`、`provider`、`baseUrl`、`maxContextSize`、`supportEfforts`、`defaultEffort`，自动标注 `isLocal`（`baseUrl` 命中 `127.0.0.1` / `localhost`）。
  - `listKimiSessions()`：调用 `kimi session list --all --json`，按 `updatedAt` 降序返回；CLI 异常时降级读取 `session_index.jsonl`（正确合并 `deleted: true` 墓碑行）。
  - `readStatus()` / `writeStatusAtomic()`：原子读写 `~/.kimi-code/antigravity-kimi-status.json`，保存三类状态：
    - `workspaceDefaults`：按工作区路径记住上次使用的 `{ model, permissionMode }`（新项目无记录时回退 `kimi-code/k3.1-pro` + `--yolo`）。
    - `conversations`：按 `conversationId` 隔离的当前锁定配置与会话 ID。
    - `activeRun` / `lastRun`：运行中 PID/PGID、工作区、精简日志尾行、耗时、退出码与 `git diff --stat`。
- **`run-kimi.mjs`**（子命令：`run`、`status`、`stop`、`bind`、`show-session`）：
  - **并发写锁检查**：派活前检测同工作区是否已有正在运行的 `kimi` 任务（查 `activeRun` 存活 PID 以及系统同目录 `kimi` 进程 / 锁文件），命中时拒绝并发写入并返回清晰提示。
  - **模型校验**：校验 `-m <model>` 在 `config.toml` 中存在（**严禁省略 `-m`**，避免受本机 `default_model = "Splash/local-qwen4u"` 影响）。
  - **Git 基线记录**：检查目标目录是否为 Git 仓库并记录派活前 `git status --short`。
  - **跨模型防串台保护**：传入 `--session <id>` 且未传 `--force-resume` 时，读取该会话 `wire.jsonl` 最近一条 `turn.ended.replyModel`；若与目标模型不一致（尤其云端↔本地切换），自动改用新开会话并提示。
  - **CLI 调用格式**：
    - 新任务：`kimi -m "<alias>" --yolo -p "<prompt>" --output-format stream-json`（切 `--auto` 时替换权限参数）
    - 原位续聊：`kimi -S "<sessionId>" -m "<alias>" --yolo -p "<prompt>" --output-format stream-json`
  - **实时流式状态落盘**：按行解析 `stream-json` stdout，节流（400ms）更新当前步骤、工具名、最近 60 条精简日志、已耗时与捕获到的 `sessionId`。若触发 `--yolo` 拦截中断，输出明确提示引导用户切 `--auto` 重试或由 Gemini 接管。
  - **安全中断与清理**：`detached: true` 独立进程组，中断时先发 `SIGTERM`，3 秒未退出发 `SIGKILL`，杜绝残留僵尸进程。
  - **派活后收口**：收集退出码、耗时、`git status --short`、`git diff --stat`，写回状态文件并输出精简结构化报告供 Gemini 复核。

### 4.3 协同技能（`skills/kimi/SKILL.md`）

定义 `/kimi` 分级把关协同 SOP：
1. **需求对齐与分级把关（仅 Gemini）**：
   - 首次大需求、多文件改架构或高风险改动：必须先梳理边界、文件清单与验收点，**等用户拍板后再调用 `run-kimi.mjs`**。
   - 已拍板方案内的返工、小修小补、文案微调：无需重复打断确认，整理明确指令后直接派给 Kimi。
   - 使用本地写作模型（`isLocal: true`）时：由 Gemini 先定清晰大纲与素材，再单次交给本地模型出初稿，减少多轮工具调用超时。
2. **派活执行**：调用 `node <pluginDir>/skills/kimi/scripts/run-kimi.mjs run ...`，等待完成并读取结构化结果。
3. **二次复核（仅 Gemini）**：核对 `git diff --stat`、退出状态与关键改动，向用户汇报并由用户决定验收、继续微调或「仅用 Antigravity」收尾。

### 4.4 右侧前端控制台 Sidecar（`sidecars/kimi-console/`）

- **`sidecar.json`**：`has_web_ui: true`，挂载 `SIDECAR_UI_ENTRYPOINT_AUX_PANE`，标题 `Kimi 控制台`。
- **`handoff.mjs`**：读取会话目录 `agents/main/wire.jsonl` 中的 `context.append_message` 与 `turn.ended`：
  - 原位续聊模式：抽取最近 4 轮精简问答，供控制台写入同步上下文。
  - 「仅用 Antigravity」模式：生成结构化交接包（会话标题、工作目录、上次模型、最近进展摘要、当前 Git 改动清单）并解锁 Kimi 绑定。
- **`server.mjs`**：基于 `sidecar_sdk`（`SidecarApp`）运行；支持 `KIMI_CONSOLE_STANDALONE=1` 本地 HTTP 调试（默认端口 `18766`）。暴露接口：
  - `GET /`：返回单文件 `index.html`
  - `GET /api/status`：当前对话绑定、项目记忆默认值、运行中任务状态、增量日志、耗时与健康缓存
  - `GET /api/options`：按 Provider 分组的 16 个模型列表、默认项与权限档位
  - `GET /api/sessions`：历史会话列表（按 `workspace` 自动置顶当前项目，附带上次使用的模型信息）
  - `GET /api/diff`：当前工作区 `git status --short` 与 `git diff --stat`
  - `GET /api/health`：实时探测 Kimi 登录态与本地 `8001` 端点 `/v1/models` 连通性
  - `POST /api/bind`：写入当前对话绑定与该项目目录的模型记忆，并返回精简历史摘要供 `sendMessage` 直连
  - `POST /api/handoff`：生成「仅用 Antigravity」交接包并解除绑定
  - `POST /api/stop`：按记录的进程组中断运行中的 `kimi` 子进程
- **`index.html`**（单文件内联 HTML/CSS/JS，零外部依赖）：
  - 引入 `<script src="/preload.js"></script>`，请求走 `window.sidecar.fetch`（独立模式回退 `fetch`），监听 `getWorkspaceUris()` / `onWorkspaceChange()`。
  - **视觉规范**：浅灰底（`#F5F6F8`）、纯白卡片（`#FFFFFF`）、1px 细边框（`#E2E5EA`）、墨色文字（`#1F2329`）、无紫蓝渐变、无 Emoji 装饰，兼顾宿主暗色主题变量兜底。
  - **4 区紧凑窄栏布局（简洁控制面板风格）**：
    1. **顶部配置与健康栏**：当前锁定状态、Kimi 登录态与本地 `8001` 连通圆点、刷新按钮；按 Provider 分组的模型下拉框（标注 `[云端]`/`[本地]` + 上下文大小）、权限分段开关（默认 `--yolo` / 可切 `--auto`）、只读显示该模型在 `config.toml` 中的思考深度配置。
    2. **项目与历史会话区（可折叠）**：「新开独立会话」选项、搜索框、当前项目置顶的会话列表（标题、项目名、更新时间、上次模型）；切换模型与所选会话不一致时默认自动切回「新开独立会话」，并提供可勾选的「强制续聊」选项。
    3. **状态、精简步骤与改动摘要区**：运行中 1 秒轮询展示当前步骤、耗时与「停止任务」按钮（完整日志默认折叠可展开）；结束后展示退出状态、耗时与 `git diff --stat` 改动文件清单。
    4. **底部固定操作栏**：主按钮「应用配置 / 原位续聊」、次按钮「仅用 Antigravity」。

### 4.5 环境体检与一键安装（`scripts/`）

- **`scripts/doctor.sh`**：检查 Node（≥ 18）、`kimi --version`、`kimi doctor config`、`config.toml` 模型数量与默认模型提醒、本地 `http://127.0.0.1:8001/v1/models` 连通性（2 秒超时）、`agy --version` 与插件冲突检测。
- **`scripts/install.sh`**：运行 `agy plugin validate --strict .`，零警告通过后执行 `agy plugin install .` 与 `agy plugin enable kimi-collaborator`。

---

## 5. 编码前待验证项（Phase 1 最小实测）

1. **`--yolo` 非交互拦截行为**：实测一次 `kimi -p ... --yolo --output-format stream-json` 触发高危拦截时的退出码与 JSON 事件字段，确保 `run-kimi.mjs` 和前端能给出清晰可操作的提示。
2. **同目录并发检测精度**：核实 `~/.kimi-code/locks` 与进程 cwd 信息，确保准确拦截同目录并发运行的 Kimi 进程而不误拦其他目录任务。

---

## 6. 分阶段实施路线与验收清单

| 阶段 | 核心交付物 | 验收标准 |
| --- | --- | --- |
| **Phase 1：命令、路由与派活底座** | `plugin.json`、`hooks.json`、`rules/AGENTS.md`、`skills/kimi/SKILL.md`、`kimi-lib.mjs`、`run-kimi.mjs`、`telemetry-hook.mjs`、`scripts/doctor.sh` | 1. `doctor.sh` 全部检查项通过；2. `kimi-lib.mjs` 准确解析 16 个模型并支持按项目记忆；3. 裸 `/kimi` 钩子 0-LLM 秒回胶囊，普通消息返回 `{}`；4. 实测 `--yolo` 行为、并发拦截与防串台生效，与 `/codex` 互不干扰 |
| **Phase 2：右侧前端控制台与安装** | `sidecars/kimi-console/`（`sidecar.json`、`server.mjs`、`handoff.mjs`、`index.html`）、`assets/logo.svg`、`README.md`、`scripts/install.sh` | 1. 独立模式（`KIMI_CONSOLE_STANDALONE=1`）验证全部 API 与窄栏 UI 正常渲染；2. `agy plugin validate --strict .` 退出码 0 且零警告；3. 安装后在 Antigravity 跑通按项目记忆切模型、原位续聊、轮询进度/Diff、中断与「仅用 Antigravity」交接 |
