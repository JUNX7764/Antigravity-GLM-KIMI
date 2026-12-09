# kimi-collaborator 实现方案与逻辑路径（v0.1.2）

## 1. 结论先行

这是一个 Antigravity（下称 AGY）插件，让 AGY 和 Kimi Code CLI 在一个对话里分工：

- AGY 负责聊需求、定方案、验收。
- Kimi Code CLI 负责改代码、出初稿、自测。
- 两者通过一个本地脚本 `run-kimi.mjs` 和一个状态文件连接，右侧的「Kimi 控制台」是同一套脚本的图形界面。

整个插件由 5 类东西组成，全部是 Node 内置模块，零 npm 依赖：

| 组成 | 文件 | 作用 |
| --- | --- | --- |
| 插件清单 | `plugin.json` | 名称、版本、建议提示词 |
| 规则 | `rules/AGENTS.md` | 告诉 AGY 什么时候介入 `/kimi`、怎么响应、怎么退出 |
| 技能 | `skills/kimi/SKILL.md` | 告诉 AGY 协同的四个阶段该做什么 |
| 脚本 | `skills/kimi/scripts/*.mjs` | 派活、状态、会话读取、更新、遥测钩子 |
| 侧车 | `sidecars/kimi-console/` | 右侧控制台：一个本地 HTTP 服务加网页 |

另有 `hooks.json`（注册一个钩子）、`scripts/doctor.sh`（只读体检）、`scripts/install.sh`（校验、安装、启用）、`tests/`（4 个测试文件）。

## 2. 总体架构

```mermaid
flowchart TD
    U[用户] -->|输入 /kimi| AGY[Antigravity 对话]
    AGY -->|读取| RULE[rules/AGENTS.md 触发与锁定规则]
    AGY -->|按需读取| SKILL[skills/kimi/SKILL.md 四阶段流程]
    U -->|点胶囊打开右侧面板| SC[侧车 server.mjs + 网页]
    SC -->|/api/bind 等| RUN[run-kimi.mjs]
    AGY -->|run_command 调用| RUN
    RUN -->|spawn 独立进程组| KIMI[kimi CLI -p stream-json]
    RUN <-->|读写| ST[(~/.kimi-code/antigravity-kimi-status.json)]
    RUN -->|读| CFG[(~/.kimi-code/config.toml)]
    KIMI -->|写| SESS[(Kimi 会话 wire.jsonl)]
    SC -->|读| ST
    SC -->|读| SESS
    HOOK[PreInvocation 钩子 telemetry-hook.mjs] -->|读| ST
    HOOK -->|注入一行播报| AGY
```

关键设计点：**状态文件是唯一的共享数据源**。侧车、派活脚本、钩子互不直接通信，都通过 `~/.kimi-code/antigravity-kimi-status.json` 读写，所以任何一方重启或被杀都不影响其他方。

## 3. 目录与职责

```text
plugin.json                      插件清单
hooks.json                       只注册 PreInvocation 钩子（超时 5 秒）
rules/AGENTS.md                  /kimi 触发、单会话锁定、三种响应分支
skills/kimi/SKILL.md             阶段 0 绑定 → 1 把关 → 2 派活 → 3 复核
skills/kimi/scripts/
  kimi-lib.mjs      (2300 行)    公共库
  run-kimi.mjs      (1168 行)    派活脚本：run / status / stop / bind / show-session
  update-check.mjs  (374 行)     版本检查
  update-plugin.mjs (422 行)     就地升级
  telemetry-hook.mjs (196 行)    任务完成播报钩子
sidecars/kimi-console/
  sidecar.json                   声明：node server.mjs，界面挂右侧面板
  server.mjs        (421 行)     HTTP 服务与 /api/* 路由
  index.html / console.css / console.js   前端三件套，由 server 内联成单页
  handoff.mjs                    「仅用 Antigravity」交接文本
scripts/doctor.sh                只读体检
scripts/install.sh               validate --strict → install → enable
tests/                           node --test，60 个用例
```

`kimi-lib.mjs` 的主要能力：

1. 用自带的 TOML 解析器读 `~/.kimi-code/config.toml`，区分云端和本地模型，读取 `support_efforts`。
2. 读历史会话：优先 `kimi session list --all --json`，失败降级读 `session_index.jsonl`。
3. 原子读写状态文件，带文件锁（`withFileLock`、`updateStatus`）。
4. 同工作区并发检测（状态文件 + `ps` + `lsof` + 会话锁文件）。
5. 解析会话的 `wire.jsonl`：取最近几轮问答、判断会话上次用的模型。
6. 解读 Kimi 的 `stream-json` 事件，维护进度步骤、日志、拦截、API 错误。
7. Git 快照、改动文件比对。
8. 收口遗留任务（`reconcileRuns`）。
9. 安全改写 `config.toml` 的 `[thinking].effort`。

## 4. 状态文件结构

`~/.kimi-code/antigravity-kimi-status.json`（权限 0600，临时文件加 rename 原子写入）：

| 字段 | 内容 |
| --- | --- |
| `workspaceDefaults` | 按工作区记住的模型、权限档位、思考档位（项目记忆） |
| `conversations` | 按 `conv-<对话ID>` 存的绑定：工作区、模型、权限、档位、会话 ID |
| `runs` | 最近最多 30 个任务的完整记录（状态、步骤、日志、git、耗时等） |
| `activeRun` / `lastRun` | 当前任务 / 最近一次任务 |
| `cliCapabilities` | 探测到的 Kimi CLI 能力（是否支持 `-p` 加 `--yolo`） |

其他文件：任务日志在 `~/.kimi-code/` 下的日志目录（`<runId>.stream.jsonl`、`.stderr.log`，最多保留 60 个）；升级状态在 `antigravity-kimi-update-status.json`；钩子的播报标记在单独的 announced 文件。

## 5. 核心逻辑路径

### 5.1 路径 A：用户敲 `/kimi` 并完成绑定（主流程）

```mermaid
sequenceDiagram
    participant U as 用户
    participant AGY as AGY
    participant C as 控制台网页
    participant S as server.mjs
    participant R as run-kimi.mjs bind
    U->>AGY: /kimi（裸命令）
    AGY-->>U: 回复带「Kimi 控制台」胶囊
    U->>C: 打开右侧面板，选模型/权限/档位/会话
    C->>S: POST /api/bind
    S->>R: 子进程 bind --conv-id --workspace --model ...
    R-->>S: JSON：binding、model、notices、warnings
    S->>S: 读所选会话最近 4 轮，拼消息
    S-->>C: message = "/kimi [表单已选] [控制台已同步] ..."
    C->>AGY: 把 message 发进对话
    AGY-->>U: 单轮确认：项目/模型/权限/会话 + 进度概述，问下一步
```

`rules/AGENTS.md` 里定义了三种响应分支：

| 消息内容 | AGY 的动作 |
| --- | --- |
| 含 `[表单已选]` 和 `[控制台已同步]` | 不读文件、不跑命令，直接确认并询问下一步（最快路径） |
| 只有 `[表单已选]` | 降级：AGY 自己执行 `run-kimi.mjs bind`，需要时再 `show-session` |
| 裸 `/kimi` | 只回一句引导和胶囊，不弹问题卡片 |

锁定规则：绑定后本对话内不用再敲 `/kimi`；再敲一次表示要重新选；说「仅用 Antigravity」或「结束协同」才解除。与 `/codex` 严格互斥。

`bind` 内部（`cmdBind`）做的事：校验模型存在、校验权限与 CLI 能力、如果带 `--session` 就做跨模型一致性检查、解析思考档位，然后写入 `conversations[conv-xxx]` 和 `workspaceDefaults`。

### 5.2 路径 B：派活（`run-kimi.mjs run`）

AGY 按 SKILL.md 阶段 1 先分级：

| 档位 | 情形 | 做法 |
| --- | --- | --- |
| A | 大需求、跨模块、改架构、数据迁移、删除类 | 先出方案，停下等用户拍板，拍板前不得调用 `run` |
| B | 已拍板范围内的小修、补测试 | 直接派活，做完复核 |
| C | 本地写作模型 | AGY 先定大纲和素材，一次性交给本地模型 |

`cmdRun` 的执行顺序（每一步失败都以退出码 3 返回 `blocked.code`）：

```mermaid
flowchart TD
    A[1 解析工作区 + 加载 config.toml] --> B[2 选模型：--model 或对话绑定，缺失则 MODEL_REQUIRED]
    B --> C[3 校验指令：--prompt / --prompt-file，超 512KB 拦截]
    C --> D[4 确认 kimi 已安装]
    D --> E[5 权限档位：--permission → 绑定 → 项目记忆]
    E --> F[6 思考档位：--effort → 绑定 → 项目记忆，模型不支持则置空]
    F --> G[7 会话：--session 或绑定会话，做跨模型防串台]
    G --> H[8 并发检测：同工作区含上下级目录有 Kimi 进程则 CONCURRENT_KIMI]
    H --> I[9 Git 基线：git status + 脏文件指纹]
    I --> J[10 把档位写进 config.toml 的 thinking.effort]
    J --> K[11 加锁登记任务 starting，再核对一次并发]
    K --> L[12 spawn kimi 独立进程组，输出写日志文件]
    L --> M[13 每 250ms 跟踪日志，400ms 节流落盘进度]
    M --> N[14 收口：退出码、耗时、git status、diff --stat、改动文件]
    N --> O[15 写回任务记录、项目记忆、对话绑定，输出 JSON]
```

实际启动的命令：

```text
kimi [-S <sessionId>] -m <alias> [--yolo|--auto] -p "<prompt>" --output-format stream-json
```

几个关键实现细节：

- **永远显式传 `-m`**：不依赖本机的 `default_model`。
- **权限适配**：启动前实测当前 CLI 的 `-p` 模式是否接受 `--yolo`/`--auto`（Kimi CLI 2.9.0 不支持 `--yolo`）。不支持时，控制台隐藏权限选择器，一律按 `auto`。显式要求 `yolo` 会被 `PERMISSION_UNSUPPORTED` 拦住，要先征得用户同意，再加 `--allow-auto`。
- **输出写文件而不是管道**：Kimi 用 `detached: true` 在独立进程组里跑，stdout/stderr 直接写日志文件。监督脚本被杀（比如 AGY 取消了等待）时，Kimi 仍会跑完。之后下一次 `status`/`run`/`stop` 调用会按日志把结果补采为 `done`。
- **防串台**：目标模型和会话上次用的模型不一致（尤其云端与本地之间切换）时，自动新开会话并在 `notices` 里说明；只有加 `--force-resume` 才强行续聊。
- **并发双重检测**：派活前用进程扫描检测一次，登记任务时在文件锁内再核对一次，避免两个派活同时通过。
- **中断与超时**：`stop` 先 SIGTERM，3 秒不退再 SIGKILL；`--timeout` 到点走同样的停止路径，状态记为 `timeout`。
- **进度解读**：`applyStreamEvent` 把 Kimi 的 stream-json 事件转成步骤、工具调用数、最终回复、被权限策略拦截的记录和 API 错误。

退出码：`0` 成功，`1` Kimi 运行失败/中断/超时，`2` 参数错误，`3` 派活前被拦截，`4` 内部错误。stdout 恒为一个 JSON。

### 5.3 路径 C：复核与收尾

`run` 的 JSON 已带 `run.git.status`、`diffStat`、`changedFiles`、`finalMessage`、耗时，AGY 不用再重跑 git 命令。AGY 要做：

1. 对照任务红线检查改动是否越界。
2. 用大白话汇报：做好了什么、动了哪里、稳不稳。
3. 由用户选：验收、继续微调（原位续聊，最多 3 轮）、或「仅用 Antigravity」。

Kimi 的指令里默认禁止 `git commit`/`push`/`reset --hard`/`checkout --`，保留工作区改动供终审。

### 5.4 路径 D：任务完成播报（钩子）

`hooks.json` 注册 `PreInvocation` 钩子，每次 AGY 开始新一轮前执行 `telemetry-hook.mjs`：

1. 从 stdin 读载荷，取用户最新输入。
2. 出现 `codex` 字样或是裸 `/kimi` 就静默。
3. 状态文件不存在就静默。
4. 在状态文件里找 5 分钟内刚结束、归属当前对话（或同工作区的终端手动任务）、且还没播报过的任务。
5. 先加锁写播报标记（宁可漏报不重复报），再注入一行：「Kimi 执行完成 · 模型 · 耗时 · N 个文件改动 · 回复摘要」。

任何异常都只输出 `{}`，不会打断对话。

### 5.5 路径 E：右侧控制台

`sidecar.json` 声明启动 `node server.mjs`，界面挂在右侧面板。`server.mjs` 的行为：

- 检测到宿主环境变量（`ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_SIDECAR_WEB_PORT`）时，通过 `sidecar_sdk` 注册页面和 API。
- 否则只有设置 `KIMI_CONSOLE_STANDALONE=1` 才启动，只监听 `127.0.0.1`（默认 18766），请求体上限 64KB。
- `index.html` 里有占位符，服务启动时把 `console.css`、`console.js` 和版本号内联进去，输出一个单页。

API 路由：

| 路由 | 作用 |
| --- | --- |
| `GET /api/options` | 模型分组、默认值、权限选项 |
| `GET /api/sessions` | 历史会话列表（当前项目优先、可搜索、可看全部） |
| `GET /api/session-preview` | 只读预览最近几轮问答（校验会话 ID 防目录穿越） |
| `GET /api/status` | 对话绑定、项目记忆、运行中任务；按 convId 隔离，不会看到别的对话的任务 |
| `GET /api/diff` | 文件级增删行数加 unified diff（总预算 128KB，最多 80 个文件取补丁，未跟踪文件读前 32KB 生成预览） |
| `GET /api/health` | `kimi doctor config` 与本地 `8001` 端点探测 |
| `POST /api/bind` | 见路径 A |
| `POST /api/stop` | 只停本对话的任务；停别的对话的任务会被拒绝 |
| `POST /api/handoff` | 生成交接文本并解除绑定（见 5.6） |
| `GET /api/update`、`POST /api/update/start`、`GET /api/update/status` | 版本检查与升级（见 5.7） |

前端 `console.js` 约 1300 行，三个标签页：配置与会话、任务与对话、改动 Diff。前端轮询 `/api/status` 刷新进度，用 `convId` 作为作用域。

侧车本身不执行业务逻辑：`bind`/`stop` 都是用 `spawnSync` 调 `run-kimi.mjs`，保证脚本行为与命令行一致。

### 5.6 路径 F：「仅用 Antigravity」交接

1. `handoff.mjs` 的 `buildHandoff` 读当前绑定会话最近 4 轮问答、上次模型，加当前 `git status` 改动文件清单。
2. 拼成一段「请接手以下 Kimi 会话，后续不再调用 Kimi」的文本。
3. `server.mjs` 的 `handoff()` 调用 `clearConversation` 删掉对话绑定。
4. 文本发给 AGY，AGY 此后自己处理，不再调 Kimi。

命令行等价：`run-kimi.mjs bind --conv-id conv-<ID> --clear`。AGY 必须在命令返回 `ok: true` 后才告诉用户已退出。

### 5.7 路径 G：版本检查与一键升级

检查（`update-check.mjs`）：

- 默认查 GitHub `JUNX7764/Antigravity-GLM-KIMI` 的 Releases，没有再退回 Tags。
- 用 semver 比较，只认稳定版；结果缓存 24 小时；失败静默。
- 前端平时只在版本号按钮右上角挂 6px 小点；点版本号才强制刷新。

升级（`update-plugin.mjs`，由 `server.mjs` 以 `detached` 子进程拉起，侧车重启不会打断）：

```mermaid
flowchart TD
    A[点击 立即升级] --> B{有 Kimi 任务在跑?}
    B -->|是| X1[409 拒绝]
    B -->|否| C{已有升级进程存活?}
    C -->|是| X2[返回 alreadyRunning]
    C -->|否| D[强制检查最新版本，目标必须更高]
    D --> E[下载地址白名单校验：github.com / codeload / objects.githubusercontent]
    E --> F[下载 tar.gz]
    F --> G[有 SHA256 文件则强制校验]
    G --> H[解压，校验 plugin.json 名称与版本一致]
    H --> I[agy plugin validate --strict]
    I --> J[备份旧插件目录]
    J --> K[agy plugin install + enable]
    K --> L[清缓存，状态 done]
    K -. 失败 .-> R[回滚旧插件，状态 failed]
```

前端轮询 `/api/update/status`，展示 准备 → 下载 → 校验 → 安装 四个阶段。

## 6. 安装与体检

- `scripts/doctor.sh`：只读，不安装不改配置。检查脚本语法、Node 版本、`kimi` 与 `agy` 是否在 PATH、`kimi doctor config`、`config.toml` 模型、本地端点（默认 `http://127.0.0.1:8001/v1/models`，可用 `KIMI_LOCAL_ENDPOINT` 改）。有 FAIL 退出码为 1。
- `scripts/install.sh`：`agy plugin validate --strict` → `agy plugin install` → `agy plugin enable kimi-collaborator`。
- 已知问题：记忆里记录过 doctor 对已安装插件同时报「同名冲突」和「尚未安装」的误报，结论不能代表真实安装状态。

## 7. 安全与可靠性设计汇总

| 关注点 | 做法 |
| --- | --- |
| 两个 Agent 改同一目录 | 并发检测（含上下级目录）加锁内二次核对 |
| 会话串台 | 模型一致性校验，不一致自动新开会话 |
| 等待被取消 | Kimi 独立进程组、日志落文件、事后补采 |
| 状态文件损坏 | 临时文件加 rename 原子写，文件锁，权限 0600 |
| 改 `config.toml` | 只改 `[thinking].effort` 一行，其余逐字保留，带锁 |
| 多对话互相干扰 | 任务按 convId 隔离，停止只作用于本对话 |
| 升级风险 | 域名白名单、SHA256、清单校验、`validate --strict`、失败回滚、有任务时拒绝 |
| 会话 ID 路径穿越 | `isValidSessionId` 严格校验 |
| 钩子出错 | 一律输出 `{}`，不阻断对话 |
| 侧车暴露面 | 独立模式只监听 127.0.0.1，且必须显式设置环境变量 |

## 8. 已知限制

- 裸 `/kimi` 仍无法让右侧面板自动展开，需要用户点胶囊。
- Kimi CLI 2.9.0 的 `-p` 模式不支持 `--yolo`，权限实际只有 `auto`。
- CLI 没有只读的登录态检查，健康检查里 `login` 恒为 `unknown`。
- 浏览器回归用例需要设置 `PLAYWRIGHT_CORE` 和 `CHROME_PATH`，否则自动跳过。

## 9. 测试

`node --test tests/*.test.mjs`，共 60 个用例：

| 文件 | 覆盖 |
| --- | --- |
| `kimi-lib.test.mjs` | TOML 解析、状态文件、会话读取、档位写回 |
| `kimi-run.test.mjs` | 派活流程、拦截、退出码 |
| `kimi-console.test.mjs` | 侧车 API、diff、前端（浏览器用例可跳过） |
| `kimi-update.test.mjs` | 版本比较、白名单、校验、回滚 |

## 10. 调试环境变量

| 变量 | 作用 |
| --- | --- |
| `KIMI_CONSOLE_STANDALONE=1` | 允许脱离宿主启动侧车 |
| `PORT` | 独立调试端口，默认 18766 |
| `KIMI_COLLABORATOR_STATE_HOME` | 状态文件目录（隔离测试用） |
| `KIMI_CODE_HOME` | Kimi 配置与会话目录，默认 `~/.kimi-code` |
| `KIMI_BIN` | 指定 `kimi` 路径 |
| `KIMI_LOCAL_ENDPOINT` | doctor 探测的本地模型端点 |
| `KIMI_UPDATE_REPO` / `KIMI_UPDATE_API_BASE` / `KIMI_UPDATE_ARCHIVE_BASE` | 更新源 |
| `KIMI_UPDATE_CHECK=0` | 关闭后台自动检查 |
| `KIMI_PLUGIN_INSTALL_DIR` / `KIMI_UPDATE_AGY_BIN` | 升级目标目录与 `agy` 路径 |
