# kimi-collaborator 实现方案与逻辑路径（当前源码）

v0.5.2 保留以下普通执行流程。Swarm 与 Tower 通过后台任务进程连接本机 KAP，独立会话、权限与成果管理详见 [协作与验收指南](COLLABORATION.md)。除运行中的任务与待清理副本外，任务历史仍保留最近 30 项。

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

另有 `hooks.json`（注册一个钩子）、`scripts/`（体检、安装准备与校验）和 `tests/`（回归测试）。

## 2. 总体架构

```mermaid
flowchart TD
    U[用户] -->|输入 /kimi| AGY[Antigravity 对话]
    AGY -->|读取| RULE[rules/AGENTS.md 触发与锁定规则]
    AGY -->|按需读取| SKILL[skills/kimi/SKILL.md 四阶段流程]
    U -->|点胶囊打开右侧面板| SC[侧车 server.mjs + 网页]
    SC -->|/api/bind 等| RUN[run-kimi.mjs]
    AGY -->|run_command 调用| RUN
    RUN -->|普通模式| KIMI[kimi CLI -p stream-json]
    RUN -->|Swarm 和 Tower| TEAM[collaboration-runner.mjs]
    TEAM -->|HTTP 和 WebSocket| KAP[kimi web 本地服务]
    TEAM -->|写入协作记录| SNAP[antigravity-teams]
    SC -->|读取协作记录| SNAP
    RUN <-->|读写| ST[(~/.kimi-code/antigravity-kimi-status.json)]
    RUN -->|读| CFG[(~/.kimi-code/config.toml)]
    KIMI -->|写| SESS[(Kimi 会话 wire.jsonl)]
    SC -->|读| ST
    SC -->|读| SESS
    HOOK[PreInvocation 钩子 telemetry-hook.mjs] -->|读| ST
    HOOK -->|注入一行播报| AGY
```

控制台、派活脚本和钩子共享任务索引 `~/.kimi-code/antigravity-kimi-status.json`。协作详情、操作指令和回执保存在 `antigravity-teams/<runId>/`。普通任务通过日志补采，Tower 还会按运行编号、会话和时间核对交付记录。丢失或不匹配的记录不能用于确认应用。

## 3. 目录与职责

```text
plugin.json                      插件清单
hooks.json                       只注册 PreInvocation 钩子（超时 5 秒）
rules/AGENTS.md                  /kimi 触发、单会话锁定、三种响应分支
skills/kimi/SKILL.md             阶段 0 绑定 → 1 把关 → 2 派活 → 3 复核
skills/kimi/scripts/
  kimi-lib.mjs                   公共入口、任务状态、并发与进程恢复
  runtime.mjs                    路径、CLI 查找与通用工具
  model-config.mjs               TOML 与模型、思考档位解析
  sessions.mjs                   历史会话与上下文读取
  run-progress.mjs               事件流与进度
  workspace-git.mjs              Git 基线、文件变更与统计
  effort.mjs                     档位能力探测、会话判断与任务配置隔离
  run-kimi.mjs                   派活脚本：run / status / stop / bind / show-session
  run-patches.mjs                工作区文件快照与改动摘要
  task-events.mjs                任务事件、后台命令状态与活动摘要
  collaboration.mjs              模式、模型池、工具结果与 CLI 用量
  meter-profile.mjs              校验原始模型线路与临时配置
  metering.mjs                   预留并发额度、解析回执并核对归属
  request-meter.mjs              限定本次模型的回环转发及中断收尾
  write-fence.mjs                CLI 及子进程写入范围与临时运行目录
  oauth-refresh.mjs              协调任务内续期与 Kimi 的账号锁
  oauth-usage.mjs                隔离调用官方账号接口，完成或超时后关闭本机服务
  collaboration-runner.mjs       后台协作进程、审批和验收
  kap-client.mjs                 本机 KAP 通信与重连
  tower-workspace.mjs            源码预检、隔离副本与补丁应用
  update-check.mjs               版本检查
  update-plugin.mjs              就地升级
  telemetry-hook.mjs             任务完成播报钩子
sidecars/kimi-console/
  sidecar.json                   声明：node server.mjs，界面挂右侧面板
  server.mjs                     HTTP 服务与 /api/* 路由
  history-worker.mjs             历史查询、预览、绑定、交接
  team-api.mjs                   协作历史、派活、控制与成果管理
  maintenance.mjs                每次协作维护请求使用独立子进程
  workspace-operations.mjs       操作登记、项目互斥、写入前复核与收口
  storage.mjs                    归属核对、逻辑大小统计与手动回收
  page.mjs                       核对模板标记并在本机组装单页
  index.html / console.css / console.js   页面、样式和交互入口
  configuration.js / conversation.js     配置与会话
  run-panel.js / team.js / storage.js    任务、协作与存储
  updates.js / changes.js                升级与工作区改动
  activity.mjs                   任务活动与会话进度
  diff.mjs                       文件差异与按需加载
  handoff.mjs                    「仅用 Antigravity」交接文本
scripts/doctor.sh                只读体检
scripts/install.sh               准备 → 严格校验 → 安装 → 核对并复验 → 启用
scripts/prepare-install.mjs      生成本机命令路径并核对安装文件
scripts/check-release.mjs        交付文件、Git 跟踪与内联页面检查
scripts/test-full.sh             全量回归，检查测试结果无跳过
scripts/test-release.sh          一次运行文件检查、全量回归和 KAP 集成验证
scripts/test-kap.mjs             真实本机 CLI 与模拟模型服务的集成验证
scripts/test-oauth.mjs           真实 CLI 与回环模拟账号的续期、并发及隔离验证
scripts/verify-agy.mjs           核对宿主输出与插件任务回执
.github/workflows/regression.yml Chromium 回归，版本标签和手动运行增加 macOS KAP 验证
tests/                           node --test 回归测试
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
9. 解析模型声明的档位与历史会话里的思考设置，供 `effort.mjs` 选择生效方式。

## 4. 状态文件结构

`~/.kimi-code/antigravity-kimi-status.json`（权限 0600，临时文件加 rename 原子写入）：

| 字段 | 内容 |
| --- | --- |
| `workspaceDefaults` | 按工作区记住的模型、权限档位、思考档位（项目记忆） |
| `conversations` | 按 `conv-<对话ID>` 存工作区、模型、权限、档位、会话 ID、绑定修订号及可选的单次续聊确认 |
| `runs` | 按优先级保留 30 条，额外保护活动任务、正在处理的项目记录和未清理的各 Tower 副本最新记录 |
| `workspaceOperations` | 正在进行的应用或清理操作，包含进程号、任务、对话、项目、操作标识和开始时间 |
| `activeRun` / `lastRun` | 当前任务 / 最近一次任务 |
| `cliCapabilities` | 探测到的 Kimi CLI 能力（是否支持 `-p` 加 `--yolo`） |

状态索引首次不存在时按空状态初始化。文件无法解析、记录结构异常或版本不兼容时，保留原文并停止写入和升级。长时间持锁的进程仍存活时，其他进程只能等待或超时返回。

普通任务日志使用 `<runId>.stream.jsonl`、`.stderr.log` 和 `.patches.json`。轮换目标为最近 90 个普通日志文件，额外保护仍在运行的任务。系统废纸篓不可用时保留超龄日志并提示，下次再试。升级状态保存在 `antigravity-kimi-update-status.json`，钩子播报标记单独保存。

应用和清理先用短锁登记项目，再在锁外执行副本检查、Git 比较、补丁预检、统计和回收。实际写入前重新核对操作标识、任务快照、绑定版本与升级状态。最后在最新状态上写回结果并撤销登记。进程异常退出后，失效的登记不会占住项目。其他项目可以同时写入，安装或回滚会等待所有项目空闲。操作意外中断时应先核对磁盘和 Git 实际状态，不会自动重放补丁。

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
    I --> J[10 加锁复核并发，登记任务 starting]
    J --> K[11 准备子进程环境，锁内复核停止请求和续聊确认]
    K --> L[12 spawn kimi 独立进程组，输出写日志文件]
    L --> M[13 每 250ms 跟踪日志，400ms 节流落盘进度]
    M --> N[14 收口：退出码、耗时、git status、diff --stat、改动文件]
    N --> O[15 记录结果，保留任务期间用户新选的配置，输出 JSON]
```

实际启动的命令：

```text
kimi [-S <sessionId>] -m <alias> [--yolo|--auto] -p "<prompt>" --output-format stream-json
```

几个关键实现细节：

- **永远显式传 `-m`**：不依赖本机的 `default_model`。
- **权限适配**：启动前实测当前 CLI 的 `-p` 模式是否接受 `--yolo`/`--auto`（Kimi CLI 2.9.0 不支持 `--yolo`）。不支持时保留已选或继承的 `yolo`，按此档位派活返回 `PERMISSION_UNSUPPORTED`。经用户同意后可加 `--allow-auto`，仅本次生效。跨项目切换时隐藏的权限控件不能覆盖目标项目设置。
- **输出写文件而不是管道**：Kimi 用 `detached: true` 在独立进程组里跑，stdout/stderr 直接写日志文件。监督脚本被杀（比如 AGY 取消了等待）时，Kimi 仍会跑完。之后下一次 `status`/`run`/`stop` 调用会按日志把结果补采为 `done`。
- **思考档位**按显式参数、绑定、项目记忆的顺序选择。`--effort default` 清除已记住的档位。无法应用的继承值会被忽略并提示。显式选择的有效档位无法应用时会触发 `EFFORT_ISOLATION_UNSUPPORTED`。
- **能力检测**按 CLI 可执行文件签名缓存，文件更换后重新检测。先检查原生档位参数能否通过 `-p` 校验。对声明档位的 OpenAI 兼容线路，插件在临时目录启动独立 CLI，用虚拟模型和本机回环接口检查实际请求中的档位。新会话能传递档位时，再用模拟回复验证续聊是否也能换档。检测不使用用户的模型服务。控制台刷新能力时会保留未提交的选择。
- **任务配置**优先采用可用的原生参数或子进程变量 `KIMI_MODEL_THINKING_EFFORT`，清除父进程遗留的同名变量。需要独立配置的新会话使用私有的 `KIMI_CODE_HOME`，仅在配置副本中设置 `thinking.effort` 和目标模型已有的 `default_effort`。目录权限为 `0700`，配置为 `0600`，会话和锁仍指向原目录。任务结束后清空副本并将临时目录移入废纸篓。异常中断后，后续操作会核对进程和文件身份再回收。独立配置创建失败时返回 `EFFORT_CONFIG_FAILED`，不会改写全局配置。
- **历史会话**从 `profile.bind` 和后续 `config.update` 读取原档位。若 CLI 会沿用会话记录，选到不同档位或缺少原记录时必须明确选择沿用原设置或新开会话。控制台选择新会话只改草稿。命令行使用 `run --new-session --effort <档位>`。
- **账号续期**。v0.5.2 按 Kimi CLI 2.11.0 的文件锁行为处理默认 `managed:kimi-code` 账号。任务需要续期时先等待私有锁，独立进程使用临时 HOME 和回环服务调用 `GET /api/v1/oauth/usage`。官方 CLI 在共享账号锁内复核、续期和原子保存。插件核对凭据文件身份变化后释放私有锁，任务重读凭据继续执行。计量使用的本机地址通过只读链接对应原账号。插件不从任务目录回写凭据，不自动重放任务。账号拒绝续期会停止任务并提示核对登录。宿主取消等待后仍维持续期，强制杀死监督进程后无法保证后续续期。更换 CLI 版本时需重新执行续期测试。

- **启动前核验**。登记和启动时在任务状态锁内复核对话修订号、权限与安装状态。启动前再次核对全局及任务配置的目标线路、CLI 签名和续聊记录的文件标识。绑定缺少线路信息时提示重新应用。核验失败时清除临时占位，保留原绑定。
- **跨模型续聊**。控制台保留已选历史，要求明确选择新开或强制续聊。直接用命令行绑定不兼容的历史时默认新开并提示。`bind --force-resume` 在模型不同或来源无法确认时保存一次确认，限定对话、工作区、会话和目标模型线路。记录模型别名、提供商、模型 ID、端点等字段组合的摘要，避免同名模型换端点后沿用旧授权。下一次匹配的派活在锁内复核，成功创建子进程才消费确认。启动前被拦截可重试，控制台原位同步只能引用尚未消费的原确认，切换目标或解除绑定会使其失效。`run --force-resume` 仍可单次明确指定。
- **并发双重检测**：派活前用进程扫描检测一次，登记任务时在文件锁内再核对一次，避免两个派活同时通过。
- **中断与超时**。`stop` 至少需要一个有效范围，多个范围取交集，`--all` 须单独使用。核对进程归属后发 SIGTERM，3 秒未退出时重新核验，通过后才发 SIGKILL，再等待最多 1.5 秒。无法确认返回 `STOP_UNCONFIRMED`，保留重试和超时保护。进程已退出但仍在整理结果时返回 `pending`。默认总时限 2 小时，无进展时限 20 分钟。心跳不算进展。到点后锁内复查延期，再按同样路径停止，记录 `timeoutReason`。监督进程退出后，普通模式的计时器失效。Swarm 和 Tower 在后台轮询中继续核对时限。完成补采时只恢复修订号仍匹配的绑定。
- **进度解读**：`applyStreamEvent` 把 Kimi 的 stream-json 事件转成步骤、工具调用数、最终回复、被权限策略拦截的记录和 API 错误。

退出码：`0` 成功，`1` Kimi 运行失败/中断/超时，`2` 参数错误，`3` 派活前被拦截，`4` 内部错误。stdout 恒为一个 JSON。

### 5.3 路径 C：复核与收尾

`run` 的 JSON 已带 `run.git.status`、`diffStat`、`changedFiles`、`finalMessage`、耗时，AGY 不用再重跑 git 命令。AGY 要做：

1. 对照任务红线检查改动是否越界。
2. 用大白话汇报：做好了什么、动了哪里、稳不稳。
3. 由用户选：验收、继续微调（原位续聊，最多 3 轮）、或「仅用 Antigravity」。

普通模式下，Kimi 的指令里默认禁止 `git commit`/`push`/`reset --hard`/`checkout --`，保留工作区改动供终审。

### 5.4 路径 D：任务完成播报（钩子）

`hooks.json` 注册 `PreInvocation` 钩子，每次 AGY 开始新一轮前执行 `telemetry-hook.mjs`：

1. 从 stdin 读载荷，取用户最新输入。
2. 出现 `codex` 字样或是裸 `/kimi` 就静默。
3. 状态文件不存在就静默。
4. 在状态文件里找 5 分钟内刚结束、归属当前对话（或同工作区的终端手动任务）、且还没播报过的任务。
5. 先加锁写播报标记，再注入执行结果、模型、耗时、改动和回复摘要。Git 状态不可读时不报告零改动。Tower 单独标示副本成果和应用状态。

任何异常都只输出 `{}`，不会打断对话。

### 5.5 路径 E：右侧控制台

`sidecar.json` 声明启动 `node server.mjs`，界面挂在右侧面板。`server.mjs` 的行为：

- 检测到宿主环境变量（`ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN`、`ANTIGRAVITY_SIDECAR_WEB_PORT`）时，通过 `sidecar_sdk` 注册页面和 API。
- 否则只有设置 `KIMI_CONSOLE_STANDALONE=1` 才启动，只监听 `127.0.0.1`（默认 18766），请求体上限 64KB。独立服务校验回环 Host 和同源 Origin，POST 还须携带 `X-Kimi-Console-Request: 1`，阻止其他网页触发状态变更。
- 每次请求页面都会读取模板，内联 `console.css`、`console.js`、`team.js` 和版本号。旧后台无法注入协作脚本时，页面提示重载插件。

API 路由：

| 路由 | 作用 |
| --- | --- |
| `GET /api/options` | 模型分组、默认值、权限选项和子模型池。展示地址仅返回协议、主机和端口，线路校验仍使用完整配置 |
| `GET /api/sessions` | 当前项目优先，支持搜索、查看全部和 `limit` / `offset` 分页。省略 `limit` 兼容原有完整列表 |
| `GET /api/session-preview` | 默认只读预览最近几轮问答。传入 `view=activity` 后，核对当前绑定或任务及工作区，按轮返回协作记录 |
| `GET /api/status` | 对话绑定、项目记忆、运行中任务；按 convId 隔离，不会看到别的对话的任务 |
| `GET /api/diff` | 传 `runId` 获取当前任务，省略时获取全部未提交改动。控制台使用 `lazy=1`，展开时附加 `file`。旧客户端仍可一次读取最多 80 份补丁，合计 128 KiB |
| `GET /api/health` | 并行检查 `kimi doctor config` 与本地 `8001` 端点。同时请求时复用进行中的检查 |
| `POST /api/tower/check` | 预检仓库，返回分支、提交、权限和候选目录或具体阻拦原因 |
| `POST /api/bind` | 见路径 A。Tower 核对前端传入的预检分支和提交 |
| `GET /api/team` | 按当前对话、工作区和运行编号获取协作详情 |
| `POST /api/team/start` | 仅桌面端注册，核对当前绑定版本、执行模式和主模型后派活 |
| `POST /api/team/control` | 发送补充要求、单项停止、问题或审批答复，等待后台回执 |
| `POST /api/team/manage` | 查看 Diff、确认应用，或通过 `trash-preview` 预览后确认回收指定副本 |
| `POST /api/storage` | 按项目与对话统计快照、指令与回执、独立副本，返回可清理项的确认摘要 |
| `POST /api/storage/clean` | 校验归属、绑定版本、任务编号和预览摘要后将指定协作详情移入废纸篓 |
| `POST /api/extend` | 核验工作区、对话、任务 ID 和原截止时间，延长 15 分钟，重复请求失效 |
| `POST /api/continue` | 检查上一项中断任务，生成供宿主发送的续跑请求，真正派活前重复校验 |
| `POST /api/stop` | 按工作区、对话和任务 ID 定位，兼容同目录无对话 ID 的终端任务 |
| `POST /api/handoff` | 生成交接文本并解除绑定（见 5.6） |
| `GET /api/update`、`POST /api/update/start`、`GET /api/update/status` | 版本检查与升级（见 5.7） |

前端轮询 `/api/status` 时始终传入宿主目录。服务端优先采用本对话已绑定的工作区，并分别返回 `hostWorkspace` 和 `workspace`。任务、历史、停止和 Diff 跟随生效目录。尚未提交的历史选择只影响下一次绑定或交接的目标。解除绑定后恢复宿主目录。

首次读取 CLI 能力或可执行文件变化时，控制台使用独立的临时工作线程探测。同一可执行文件的并发请求共享探测结果。检查结束后重新读取任务状态，避免把检查前已过期的结果返回给页面。慢速历史读取、能力探测和环境体检都可以与停止请求并行。

`history-worker.mjs` 在工作线程中处理列表、预览、绑定、交接和 Git Diff，读取历史期间仍可查询任务状态。控制台每页取 30 条，优先保留已选会话。列表快照最多复用 30 秒，索引变化或手动刷新会重新读取。最近使用的 512 条摘要和模型信息按会话文件与配置文件签名失效。绑定和停止复用 `run-kimi.mjs` 的命令行实现。停止使用异步子进程，等待期间仍可查询状态。搜索只过滤可见列表，原选择不变，交接沿用选定的会话。

协作记录通过 `activity.mjs` 读取主 Agent 的 `wire.jsonl`。工作线程按 `turn.prompt` 建立字节偏移索引，最多缓存 4 个会话的轮次信息。省略 `turnId` 时读取最新一轮，指定时只读所选区间。最新一轮随运行状态轮询，文件和任务均未变化时返回 `unchanged`。当前任务还没有会话文件时，临时显示带提示的日志摘要。

- 按写入顺序保留可见文本、追问和工具调用，按 `toolCallId` 匹配可能逆序返回的结果。对 `Agent`、`AgentSwarm`、`AskUserQuestion` 单独展示收发内容。后台提交回执和错误按调用结果显示。普通工具仅展示关键参数、耗时、状态及部分错误摘要。
- 对照会话 ID、工作区、对话 ID 和任务起止时间识别派活来源。任务索引通常保留最近 30 条，另保留受保护任务。无法匹配的老记录显示中性称呼。主窗口未传给 Kimi 的原始聊天和模型思考内容均不采集。
- 单轮最多显示 2,000 个事件，正文总预算 1,048,576 个字符，单条消息最多 524,288 个字符，子任务返回最多 65,536 个字符，工具参数摘要最多 2,048 个字符。超限内容会标记省略。原有历史预览和交接仍使用 `readWireTurns`。

任务状态按 `parentToolCallId` 对应 Bash 回执与 `task.started`、`task.terminated`。上下文估算取最近一条 `usageScope=turn` 的输入、缓存读写与输出之和，除以该模型的配置上限。不同请求的用量不累加。

任务 Diff 以起始 HEAD 和未提交文件指纹为基线。派活前已有改动的小文本在内存中限量暂存，单文件上限 256 KiB，总计 4 MiB。结束后只为其中本次涉及的文件保留限量差异，按任务写入日志目录下权限为 0600 的 `.patches.json` 文件。普通文件按需对比起始提交，结束后又编辑过的文件只提示状态。旧任务、取消等待后补采的任务可能缺少补丁。目录外文件和符号链接不读取正文。

### 5.6 路径 F：「仅用 Antigravity」交接

1. `handoff.mjs` 的 `buildHandoff` 保留最初任务、追加要求、最近 4 轮用户问答、验证命令结果和最后回复，附本次任务与当前工作区改动。后台通知不占用用户问答名额。
2. 拼成一段「请接手以下 Kimi 会话，后续不再调用 Kimi」的文本。
3. 工作线程生成交接内容后，在锁内复核绑定修订号，再调用 `clearConversation` 解除绑定。若期间重新绑定，返回 HTTP 409 并保留新绑定。已绑定的目录被移走时也可退出协同。
4. 控制台将文本发给 AGY。消息发送失败时显示已解除绑定的提示，并提供可手动复制的交接原文。

命令行等价：`run-kimi.mjs bind --conv-id conv-<ID> --clear`。AGY 必须在命令返回 `ok: true` 后才告诉用户已退出。

### 5.7 路径 G：版本检查与一键升级

检查（`update-check.mjs`）：

- 并行检查 GitHub `JUNX7764/Antigravity-GLM-KIMI` 的 Releases 和 Tags，选较新的稳定版。同版本优先用 Release。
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
    D --> E[核对发布资产和校验文件，逐跳检查下载地址]
    E --> F[下载 tar.gz]
    F --> G[有 SHA256 文件则强制校验]
    G --> H[解压，校验 plugin.json 名称与版本一致]
    H --> I[生成本机安装副本并严格校验]
    I --> M{持任务状态锁复核无活动任务?}
    M -->|否| X3[终止升级并提示稍后重试]
    M -->|是| N[标记 installing]
    N --> J[备份旧插件目录]
    J --> K[安装、逐文件核对、严格复验并启用]
    K --> L[清缓存，状态 done]
    K -. 失败 .-> R[回滚旧插件，状态 failed]
```

控制台在升级前重新查询发布信息。版本、下载地址或校验文件变化后需重新确认。下载和跳转每一跳都要符合允许的来源。升级器核对已安装版本，在下载与备份后复核安装目录标识和清单内容，发生变化便中止。下载时可启动任务。升级进程进入安装阶段前复核活动任务，安装和回滚完成前拦截新派活。前端轮询 `/api/update/status`，在启用完成后显示成功。备份中断时保留原安装目录。回滚失败时保留旧插件备份，并在错误消息中显示恢复路径。

## 6. 安装与体检

- `scripts/doctor.sh`：只读，不安装不改配置。检查脚本语法、Node 版本、`kimi` 与 `agy` 是否在 PATH、`kimi doctor config`、`config.toml` 模型、本地端点（默认 `http://127.0.0.1:8001/v1/models`，可用 `KIMI_LOCAL_ENDPOINT` 改）。有 FAIL 退出码为 1。
- `scripts/install.sh` 与新版升级器共用 `prepare-install.mjs`。在临时副本中为规则和技能生成本机绝对路径，排除 `.git`、`.github`、`.tmp`、依赖目录、`.env` 及其变体、日志和备份文件。先运行 `agy plugin validate --strict`，安装后比对清单和文件内容，再复验并启用。源码和下载归档保持原样。
- 体检使用 `agy plugin list --json` 核对安装状态，无法解析清单时提示无法确认。

## 7. 安全与可靠性设计汇总

| 关注点 | 做法 |
| --- | --- |
| 两个 Agent 改同一目录 | 并发检测（含上下级目录）加锁内二次核对 |
| 会话串台 | 核对目录、模型和目标线路。控制台要求明确选择，跨模型确认限一次使用 |
| 等待被取消 | Kimi 独立进程组、日志落文件、事后补采 |
| 状态文件损坏 | 临时文件加 rename 原子写，文件锁，权限 0600 |
| 不同项目争用档位配置 | 全局 `config.toml` 只读，单独向每个任务传递档位 |
| 多对话互相干扰 | 按对话隔离任务，控制台核对目录和归属后按任务 ID 停止 |
| 升级风险 | 域名白名单、SHA256、清单校验、`validate --strict`、失败回滚、有任务时拒绝 |
| 会话 ID 路径穿越 | `isValidSessionId` 严格校验 |
| 钩子出错 | 一律输出 `{}`，不阻断对话 |
| 侧车暴露面 | 独立模式只监听 127.0.0.1，必须显式设置环境变量，并校验 Host、Origin 与 POST 防伪请求头 |

## 8. 已知限制

- 裸 `/kimi` 仍无法让右侧面板自动展开，需要用户点胶囊。
- Kimi CLI 2.9.0 的 `-p` 模式不支持 `--yolo`，权限实际只有 `auto`。
- 任务级档位需要模型声明可选档位并开启思考。没有原生档位参数时需要 Kimi CLI 2.9.0 及以上。CLI 2.10.0 的 OpenAI 兼容线路可以通过独立配置为新会话指定档位，续聊沿用已保存的值。最终推理行为由模型服务决定。
- 旧版升级器不会渲染绝对命令路径。首次升级后可按说明使用相对路径，运行新版安装脚本或再用新版升级器后生成本机路径。
- CLI 没有只读的登录态检查，健康检查里 `login` 恒为 `unknown`。
- 浏览器回归用例需要设置 `PLAYWRIGHT_CORE` 和 `CHROME_PATH`，否则自动跳过。

## 9. 测试

运行 `node --test tests/*.test.mjs` 可检查非浏览器路径。完整验收按 [CLI 手册](CLI.md#发版前验收) 设置浏览器和 CLI 路径后运行 `bash scripts/test-release.sh --clean`。

| 文件 | 覆盖 |
| --- | --- |
| `kimi-lib.test.mjs` | TOML 解析、状态文件、会话读取、档位校验 |
| `kimi-run.test.mjs` | 派活、并行档位、单次续聊确认、停止范围、退出码 |
| `kimi-stop.test.mjs` | 停止失败与重试、超时保护、异步查询、慢退出 |
| `kimi-console.test.mjs` | 侧车 API、跨目录绑定、分页缓存、Diff、浏览器交互 |
| `kimi-team.test.mjs` | 协作模式、用量、重连、Tower 预检与回执核对 |
| `kimi-meter.test.mjs` | 限额、并发、流式与非流式回执、取消、缺失和线路校验 |
| `kimi-fence.test.mjs` | 实际文件操作、子进程、符号链接及原项目写入保护 |
| `kimi-install.test.mjs` | 本机路径渲染、安装副本和文件一致性校验 |
| `kimi-update.test.mjs` | 版本比较、白名单、校验、回滚、升级和派活互斥 |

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
