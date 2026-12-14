# Antigravity × Kimi Code 协同插件

Antigravity 负责聊清需求、把关方案和验收，Kimi Code CLI 负责改代码、出初稿和自测。在 Antigravity 对话里输入 `/kimi`，再点回复里的「Kimi 控制台」打开右侧面板。本文对应当前仓库，已发布版本的功能可能有所不同。

## 核心特性

- **右侧三标签页控制台**。「配置与会话」选模型、权限档位、思考档位和历史会话；「任务与对话」看实时进度，按轮次回看派活、回复和工具操作；「改动 Diff」看文件级增删行数和 unified diff 预览。
- **按项目自动记忆模型**。每个工作区记住上次用的模型、权限档位和思考档位。新项目优先显示 `kimi-code/k3.1-pro`。未配置该模型时，控制台预选第一个可用模型，点击应用后完成绑定。
- **思考档位按任务隔离**。支持切换的模型可为不同项目分别选择档位。并行派活时，每个子进程使用自己的设置，全局 `config.toml` 保持原样。
- **历史会话分页和预览**。每页加载 30 条，搜索覆盖全部匹配的会话。预览只读本地记录，不耗模型额度。跨模型默认新开会话，勾选「强制续聊」仅确认下一次匹配的派活。启动前被拦截时保留这次确认。
- **跨目录绑定**。绑定其他目录的会话后，任务、历史、停止操作、改动和交接都跟随绑定目录。只浏览其他会话不会切换正在监看的项目。解除绑定后，面板回到宿主工作区。
- **多对话任务隔离与并发拦截**。控制台显示本对话的任务和同目录中未指定对话的终端任务。停止时会核对发起对话和任务 ID。派活前会检测同一工作区（含上下级目录）是否已有 Kimi 进程，命中就拒绝，避免两个 Agent 互相覆盖改动。
- **一键切回「仅用 Antigravity」**。点底部按钮或直接说这句话，插件会把最近的历史进展和当前 Git 改动整理成一段交接文本发给 Antigravity，并解除当前对话的绑定。如果消息发送失败，控制台会保留交接原文，方便手动复制。
- **任务不会因为等待被取消而丢**。Kimi 在独立进程组里运行，输出写日志文件；即使这次等待被结束，Kimi 仍会跑完，之后用状态查询补采结果。
- **零 npm 依赖**。插件脚本只用 Node 内置模块，装好 Node 就能跑。
- **低调的版本更新提示**。顶栏常驻版本号按钮，打开控制台时静默检查 GitHub，结果缓存 24 小时，有新版本只在按钮右上角挂一个 6px 小点，不弹窗打扰。点版本号才会打开弹窗并强制检查：有新版本时展示「当前 → 最新」与更新说明，点「立即升级」就在弹窗里看进度（准备 → 下载 → 校验 → 安装）。升级由脱离当前进程组的独立脚本执行，侧车重启不会打断；安装失败自动回滚旧插件。有 Kimi 任务在跑时会拒绝升级。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| Node.js | 18 或以上 |
| Kimi Code CLI | `kimi` 在 PATH 中（通常在 `~/.kimi-code/bin`），并且 `kimi doctor config` 通过 |
| Kimi 配置 | `~/.kimi-code/config.toml` 存在，至少配置一个 `[models.*]` |
| Antigravity CLI | `agy` 在 PATH 中 |
| 可选工具 | `git`（Git 基线与改动摘要）、`lsof`（同工作区并发检测）、`curl`（本地模型端点探测） |

本地模型默认走 `http://127.0.0.1:8001/v1/models`，体检脚本可以用 `KIMI_LOCAL_ENDPOINT` 改这个地址。

## 快速安装

```sh
git clone https://github.com/JUNX7764/Antigravity-GLM-KIMI.git
cd Antigravity-GLM-KIMI

# 1. 只读体检：不安装、不启用、不改任何配置，有 FAIL 时退出码为 1
bash scripts/doctor.sh

# 2. 严格校验插件清单
agy plugin validate --strict "$PWD"

# 3. 安装并启用
bash scripts/install.sh
```

`scripts/install.sh` 会安装并启用插件。脚本按当前用户的安装目录生成一份临时副本，在安装前后严格校验并核对文件内容，源码保持原样。只做开发调试时可跳过安装。

新版安装脚本和升级器会把命令写成可供 Always Allow 识别的绝对路径。用旧版升级器首次更新的用户仍能按技能说明从插件根目录执行相对路径命令。如需立即生成绝对路径，可从新版源码运行安装脚本。

## 快速上手

1. 在 Antigravity 对话里输入 `/kimi`，点回复中的「Kimi 控制台」胶囊打开右侧面板。
2. 在「配置与会话」里选模型（可按全部 / 云端 / 本地筛选）、权限档位、思考档位，以及新开独立会话还是接续某条历史会话，然后点「应用配置并同步」。
3. 绑定之后这个对话自动锁定，后续普通消息不用再敲 `/kimi`，直接提需求即可。再次输入 `/kimi` 表示要重新换模型、档位或会话。
4. 大需求和架构调整由 Antigravity 先出方案并停下等拍板；已拍板范围内的小修直接派给 Kimi，做完由 Antigravity 复核。
5. 运行中在「任务与对话」看进度、回看协作记录或停止任务，在「改动 Diff」看当前工作区的未提交改动，包含派活前就存在的改动。
6. 说「仅用 Antigravity」或「结束协同」解除绑定；想换项目或模型就再敲一次 `/kimi`。

### 如何看「任务与对话」

右边是 Antigravity 发给 Kimi 的任务，左边是 Kimi 的回复和操作。默认看最新一轮，点轮次可以回看同一会话的历史，不会改变绑定。长任务书可以展开，复制按钮会复制消息原文。

- **全部**按发生顺序穿插消息和操作。长任务会收起中间的部分，点「此前」展开。点操作行能看文件、命令、耗时和结果状态。
- **对话**只看消息，包括 Kimi 记录中的提问、补充要求、子 Agent 派活和返回内容。**操作**逐条列出工具调用。底部的「任务日志」保留当前任务最近 60 条日志。
- 记录来自本机 Kimi 会话和插件任务状态。只有能匹配 Antigravity 派活的消息才会显示其名称，其余提问标为「发起方」。你和 Antigravity 在主窗口里单独聊、没有传给 Kimi 的内容不会出现在这里。

## 工作原理

一句话：Antigravity 管「做什么、做得对不对」，Kimi Code CLI 管「怎么做」。两边不直接对话，而是通过一个派活脚本和一份本地状态文件交接，所以任何一方重启或被中断，都不会丢任务。

### 总体架构

```mermaid
flowchart LR
    U(["用户"]) -->|"/kimi"| AGY["Antigravity 对话"]
    AGY -.->|"读取"| RULE["规则 + 技能<br/>何时介入、怎么分工"]
    U -->|"点开右侧面板"| SC["Kimi 控制台<br/>本地侧车服务"]
    SC -->|"绑定 / 停止"| RUN["派活脚本<br/>run-kimi.mjs"]
    AGY -->|"派活 / 查状态"| RUN
    RUN ==>|"独立进程组启动"| KIMI["Kimi Code CLI"]
    RUN <-->|"读写"| ST[("状态文件<br/>绑定 · 任务 · 项目记忆")]
    SC -->|"只读"| ST
    KIMI -->|"写"| SESS[("Kimi 会话记录")]
    SC -->|"只读预览"| SESS
    HOOK["PreInvocation 钩子"] -->|"任务完成时<br/>注入一行播报"| AGY
    HOOK -->|"读"| ST
```

三个要点：

- **状态文件是唯一的共享数据源**。控制台、派活脚本、钩子互不直接通信，各自读写同一个文件（临时文件加 rename 原子写，带文件锁）。
- **控制台不含业务逻辑**。它点「应用配置」「停止」时，调用的就是命令行里同一个派活脚本，界面和命令行行为一致。
- **Kimi 在独立进程组里运行，输出写日志文件而不是管道**。派活脚本被结束后 Kimi 仍会跑完，之后用状态查询补采结果。

### 核心流程：从 `/kimi` 到验收

```mermaid
sequenceDiagram
    actor U as 用户
    participant A as Antigravity
    participant C as 控制台
    participant R as 派活脚本
    participant K as Kimi CLI
    U->>A: /kimi
    A-->>U: 回复带控制台入口
    U->>C: 选模型、权限、思考档位、历史会话
    C->>R: bind
    R-->>C: 绑定写入状态文件
    C->>A: 「已同步」消息，对话自动锁定
    Note over A: 大需求先出方案，等用户拍板
    A->>R: run（任务指令）
    R->>K: 启动并跟踪日志
    K-->>R: 改代码、自测
    R-->>A: 退出码、改动文件、diff 统计、最终回复
    A-->>U: 复核后汇报：做了什么、动了哪里、稳不稳
```

Antigravity 对需求分三档处理：首次大需求、跨模块和架构调整，先出方案并**停下等拍板，拍板前不会派活**；已拍板范围内的小修，直接派给 Kimi 再复核；本地写作模型则先定好大纲和素材，一次性交付。

### 派活路径：run 之前的 6 道关卡

`run-kimi.mjs run` 启动 Kimi 之前，会依次过下面这些检查。任何一关不过，都以退出码 `3` 返回 `blocked.code`，Kimi 不会被启动。

```mermaid
flowchart TD
    S(["run 收到任务"]) --> G1{"模型存在？<br/>没传则用对话绑定"}
    G1 -->|"否"| B1["MODEL_REQUIRED<br/>MODEL_NOT_FOUND"]
    G1 -->|"是"| G2{"权限档位可用？<br/>CLI 不支持 yolo 时"}
    G2 -->|"否"| B2["PERMISSION_UNSUPPORTED<br/>需先征得用户同意"]
    G2 -->|"是"| G3{"会话模型变更<br/>且尚未确认？"}
    G3 -->|"是"| N1["自动新开会话防串台"]
    G3 -->|"否"| GE
    N1 --> GE{"明确选择的档位<br/>能独立生效？"}
    GE -->|"否"| BE["EFFORT_ISOLATION_UNSUPPORTED"]
    GE -->|"是或沿用原设置"| G4{"同工作区<br/>已有 Kimi 进程？"}
    G4 -->|"是"| B3["CONCURRENT_KIMI"]
    G4 -->|"否"| P1["记录 Git 基线"]
    P1 --> P2["加锁复核并发并登记任务"]
    P2 --> P3["复核续聊确认并启动 Kimi<br/>仅向子进程传入档位，输出写日志"]
    P3 --> P4["每 250ms 跟踪日志<br/>400ms 节流落盘进度"]
    P4 --> P5["收口：退出码、耗时<br/>git status、diff、改动文件"]
    P5 --> E(["输出 JSON，Antigravity 复核"])
```

实际执行的命令形如：

```text
kimi [-S <会话ID>] -m <模型> [--auto] -p "<任务指令>" --output-format stream-json
```

这套设计解决的是四类实际问题：

| 问题 | 做法 |
| --- | --- |
| 两个 Agent 同时改一个目录 | 派活前扫描进程，登记任务时在锁内再核对一次，含上下级目录 |
| 云端和本地模型的会话串台 | 对比会话上次用的模型，不一致就新开会话，确认要续聊才勾「强制续聊」 |
| 等待被取消导致任务丢失 | Kimi 独立运行，日志落文件，下次调用按日志补采结果 |
| 不知道 Kimi 到底改了什么 | 派活前后分别记录 Git 状态和 HEAD。任务摘要同时列出工作区状态变化和两次 HEAD 之间的净改动；「改动 Diff」标签仍只展示未提交改动。 |

### 更多细节

完整的实现方案、状态文件结构、API 路由、一键升级流程和安全设计，见 [docs/IMPLEMENTATION.md](docs/IMPLEMENTATION.md)。

## 思考档位与权限机制

**权限档位默认是 `auto`**（全自动，不拦截高危动作）。另一个档位是 `yolo`（常规修改自动执行，高危动作拦截）。

**按 CLI 能力适配**。派活脚本会探测当前 Kimi CLI 的 `-p` 非交互模式是否接受 `--yolo` / `--auto`：

- 支持时，控制台显示权限选择器，`yolo` 和 `auto` 都能选。
- 不支持时，控制台隐藏权限选择器，一律按 `auto` 运行。旧的项目记忆里没显式指定权限的 `yolo` 会迁移成 `auto` 并给出提示；显式传 `--permission yolo` 仍会被拦截，需要先征得用户同意，再加 `--allow-auto` 重跑，或用 `bind --permission auto` 让该项目记住。

**思考档位**。模型在 `config.toml` 中声明 `support_efforts` 后，控制台会列出可选档位。已开启思考时，Kimi CLI 2.9.0 及以上可使用任务独立设置。插件优先使用可用的 CLI 参数或环境变量。对忽略这些参数的 OpenAI 兼容线路（如 Kimi CLI 2.10.0 下的本地 Qwen），新会话使用独立配置，全局配置保持不变。CLI 更新后会自动重新检测。

**历史会话换档**。如果 CLI 会沿用原档位，控制台让你选择继续原会话，或用新档位新开会话。点击「应用配置并同步」后才保存选择，原会话保留。命令行使用 `--effort default` 清除记住的档位并沿用原设置，或在派活时用 `--new-session --effort xhigh` 新开会话（以模型声明的档位为准）。继承的设置无法应用时会提示。明确指定的有效档位无法独立应用时，脚本会在派活前拦截。

**停止任务**。终端执行 `stop` 须指定工作区、对话 ID、任务 ID 中至少一项，同时提供多个条件时须全部匹配。只有单独执行 `stop --all` 才会停止所有受管任务。面板只停止所选任务。

**命令行等价写法**（`skills/kimi/scripts/run-kimi.mjs`）：

```sh
node skills/kimi/scripts/run-kimi.mjs bind --conv-id "conv-<对话ID>" "/绝对路径/工作区" \
  --model "kimi-code/k3.1-pro" --permission auto --effort <档位>

node skills/kimi/scripts/run-kimi.mjs run "/绝对路径/工作区" --conv-id "conv-<对话ID>" \
  --prompt "<任务指令>" [--effort <档位>] [--session <会话ID>] [--force-resume] \
  [--new-session] [--timeout <秒>] [--prompt-file <指令文件>]

node skills/kimi/scripts/run-kimi.mjs status "/绝对路径/工作区" --conv-id "conv-<对话ID>"
node skills/kimi/scripts/run-kimi.mjs stop --workspace "/绝对路径/工作区" --conv-id "conv-<对话ID>" --run-id "<任务ID>"
node skills/kimi/scripts/run-kimi.mjs show-session <会话ID> --turns 4
node skills/kimi/scripts/run-kimi.mjs bind --conv-id "conv-<对话ID>" --clear
```

脚本向 stdout 输出一个 JSON，退出码含义：`0` 成功，`1` Kimi 运行失败或被中断，`2` 参数错误，`3` 派活前被拦截，`4` 内部错误。另有 `--allow-concurrent` 跳过并发拦截（不建议）和 `--allow-auto` 仅本次降级为 `auto`。

## 独立调试与测试

侧车默认只在 Antigravity 宿主内启动。本机调试要显式打开只监听回环地址的服务：

```sh
KIMI_CONSOLE_STANDALONE=1 PORT=18766 node sidecars/kimi-console/server.mjs
```

然后访问 `http://127.0.0.1:18766/`，按 Ctrl-C 停止。独立模式下控制台无法向宿主对话发消息，生成的文本会被复制出来。

隔离调试用到的环境变量：

| 变量 | 作用 |
| --- | --- |
| `KIMI_CONSOLE_STANDALONE` | 设为 `1` 才允许脱离宿主启动侧车 |
| `PORT` | 独立调试端口，默认 18766 |
| `KIMI_COLLABORATOR_STATE_HOME` | 插件状态文件所在目录，默认 `~/.kimi-code`（状态文件是 `antigravity-kimi-status.json`） |
| `KIMI_CODE_HOME` | Kimi 配置与会话所在目录 |
| `KIMI_BIN` | 指定 `kimi` 可执行文件路径 |
| `KIMI_LOCAL_ENDPOINT` | 体检脚本探测的本地模型端点 |
| `KIMI_UPDATE_REPO` | 更新检查的目标仓库，默认 `JUNX7764/Antigravity-GLM-KIMI` |
| `KIMI_UPDATE_API_BASE` | 更新检查的 API 基址，默认 `https://api.github.com` |
| `KIMI_UPDATE_ARCHIVE_BASE` | 归档包基址，默认 `https://github.com` |
| `KIMI_UPDATE_CHECK` | 设为 `0` 关闭后台自动检查（手动点版本号仍可检查） |
| `KIMI_PLUGIN_INSTALL_DIR` | 已安装插件目录，默认 `~/.gemini/config/plugins/kimi-collaborator` |
| `KIMI_UPDATE_AGY_BIN` | 指定升级时使用的 `agy` 可执行文件路径 |

回归测试用 Node 自带测试运行器：

```sh
node --test tests/*.test.mjs
```

浏览器回归用例需要同时设置 `PLAYWRIGHT_CORE` 和 `CHROME_PATH`，没设置时自动跳过。

## 目录结构

```text
├── plugin.json                     插件清单：名称、显示名、版本、建议提示词
├── hooks.json                      只注册 PreInvocation 遥测钩子
├── assets/logo.svg
├── docs/IMPLEMENTATION.md          完整实现方案与逻辑路径
├── rules/AGENTS.md                 /kimi 的触发、单会话锁定与退出规则
├── skills/kimi/SKILL.md            协同流程说明：绑定、把关、派活、复核
├── skills/kimi/scripts/
│   ├── kimi-lib.mjs                公共库：config.toml 解析、状态文件、Git 快照、会话读取、并发检测
│   ├── effort.mjs                  档位能力检测、续聊判断、独立配置与回收
│   ├── run-kimi.mjs                派活脚本：bind / run / stop / status / show-session
│   ├── update-check.mjs            版本更新检查：semver 比较、Releases/Tags、24 小时缓存
│   ├── update-plugin.mjs           就地一键升级：白名单校验、SHA256、备份与失败回滚
│   └── telemetry-hook.mjs          PreInvocation 钩子
├── sidecars/kimi-console/
│   ├── sidecar.json                侧车清单：node server.mjs，界面挂在右侧面板
│   ├── server.mjs                  侧车服务与 /api/* 路由，把前端三个文件内联成单页
│   ├── history-worker.mjs          后台读取会话、分页、缓存摘要、绑定和交接
│   ├── activity.mjs                按轮读取 Kimi 消息，配对工具调用与返回结果
│   ├── index.html                  控制台页面模板
│   ├── console.css                 控制台样式
│   ├── console.js                  控制台交互逻辑
│   └── handoff.mjs                 「仅用 Antigravity」交接文本生成
├── scripts/doctor.sh               只读环境体检
├── scripts/install.sh              严格校验、安装并启用
├── scripts/prepare-install.mjs     生成当前用户的安装副本，核对安装内容
├── tests/
│   ├── kimi-lib.test.mjs
│   ├── kimi-run.test.mjs
│   ├── kimi-install.test.mjs
│   ├── kimi-update.test.mjs
│   └── kimi-console.test.mjs
└── .gitignore
```
