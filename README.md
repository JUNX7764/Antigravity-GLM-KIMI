# Antigravity × Kimi Code

在 Antigravity 里定方案，把改代码和自测交给 Kimi Code CLI。完成后回到同一个对话验收：谁派的任务、Kimi 做了什么、工作区改了哪些文件，都可以在右侧控制台查看。

[安装](#安装) · [第一次派活](#第一次派活) · [工作原理](#工作原理) · [使用排查](#使用排查) · [发布记录](https://github.com/JUNX7764/Antigravity-GLM-KIMI/releases)

**控制台预览：** 绑定会话 → 查看派活与回复 → 展开文件 Diff。

![Kimi 控制台演示：配置会话、查看 README 示例任务、展开改动 Diff](assets/console-demo.gif)

*动图取自独立模式的真实控制台，任务和会话均为演示数据。宿主中的 `/kimi` 入口见下方步骤。*

## v0.5.2 多 Agent 协作

修复了 Kimi Code 在任务中续期时可能出现的 `runtime/credentials/… EPERM`。使用官方账号时，插件按需调用独立的 Kimi 进程续期，执行任务的进程和工具仍不能改写登录凭据。若续期被拒，请在 Kimi Code 核对登录状态，然后回到原对话选择「继续上次任务」。

> **升级前请检查环境。** 本版在所有执行模式中限制文件写入，macOS 需要系统自带的 `sandbox-exec`，Linux 需要可运行的 `bubblewrap`。缺少隔离能力时会停止派活。升级前请等正在执行的任务结束，升级后重新打开控制台。

在 Antigravity 输入 `/kimi`，打开控制台，选执行模式并应用。Gemini 负责确认需求与最终验收。能并行处理的任务会收到模式建议，未经选择不会自动切换模式。

| 执行模式 | 适合的任务 | 结果位置 |
| --- | --- | --- |
| 普通（默认） | 修改一个问题、写作、串行开发 | 当前工作区 |
| Swarm | 批量分析、分组检查、交叉审查 | 当前工作区，避免并行编辑同一文件 |
| Tower（实验） | 多模块开发、独立分支与审查 | 独立 Git 副本，验收后才应用至原项目 |

**新入口在「任务与对话」**。桌面端已绑定 Swarm 或 Tower 后，也可以点击「侧栏派活」填写任务并单次确认。新预算默认不计缓存读取，旧的非零预算保留原口径。选择本对话的协作历史，展开子 Agent 查看要求、工具、模型、结果和用量。可回答问题、审批、补充要求、停止单项或全部。失败后可把指定项的重试请求交回 Gemini。Tower 还可查看每项任务、依赖、审查意见和最终 Diff。请先检查成果，再决定应用或把整个副本移入废纸篓。

若宿主打开的是文档目录，选择 Tower 后可以在「执行目录」单独指定源码仓库。先核对路径、分支、提交和权限，再应用配置。绑定生效后，任务、历史和改动都跟随选定仓库，宿主目录保持不变。

**查看与清理占用**　在「任务与对话」的协作区或顶部「环境健康」中打开「协作存储」。查看当前对话在这个项目留下的快照、指令与回执、独立副本。选中具体记录、核对范围并确认后才会移入废纸篓。详见[存储说明](docs/COLLABORATION.md#协作存储)。

高级模式建议 Node.js 24 和 Kimi Code CLI 2.11.0。Swarm 的并发数是上限，Tower 的并发数是建议值。协作任务通过临时本机端口向原模型服务商发请求，按回执核对用量。设置预算后，转发前先预留额度，超出范围或无法核实时停止派发。服务商计费以其账单为准。首次使用请读 [协作与验收指南](docs/COLLABORATION.md)。

## 安装

需要 Node.js 18+、Antigravity CLI（`agy`）和已配置的 Kimi Code CLI（`kimi`）。把两个 CLI 放进 PATH，确保 `kimi doctor config` 通过，且 `~/.kimi-code/config.toml` 至少有一个 `[models.*]`。建议在 Git 工作区使用，方便看改动。

```sh
git clone https://github.com/JUNX7764/Antigravity-GLM-KIMI.git
cd Antigravity-GLM-KIMI
bash scripts/doctor.sh
agy plugin validate --strict "$PWD"
bash scripts/install.sh
```

先跑体检和严格校验，遇到报错先处理再继续；体检不会安装、启用或修改配置。最后一条命令为当前用户安装并启用插件。本文按仓库当前源码编写，旧版本界面和功能可能不同。

## 第一次派活

> **先确认权限再派活。** 本插件默认使用 `auto`，不会替你拦截高危动作。插件里的 `yolo` 档位才会拦截这类动作。如果当前 Kimi CLI 不支持 `yolo`，插件会保留已有设置并拦住派活。你可以明确同意仅这次使用 `auto`，或在控制台确认并保存为项目设置。不接受 `auto` 就先别派活。首次建议用没有敏感内容的试验仓库。

所有模式都限制 CLI 和子进程的文件写入。macOS 需要 `sandbox-exec`，Linux 需要可运行的 `bubblewrap`。除专用运行目录外，普通和 Swarm 只能写当前工作区，Tower 只能写独立副本。此限制不隔离文件读取和网络。看到「待复核」时，先检查被拒绝、被拦截或失败的工具调用。

1. **打开控制台。** 在 Antigravity 对话里输入 `/kimi`，点回复里的「Kimi 控制台」。
2. **绑定会话。** 在「配置与会话」选模型、权限和思考档位（以界面实际提供的选项为准）。第一次建议新开会话，再点「应用配置并同步」。
3. **给一个范围明确的小任务。** 例如：「把示例项目 README 的安装步骤改成编号清单，只改这个文件，改完告诉我动了哪几行。」绑定后直接发普通消息即可。大需求、跨模块或架构调整由 Antigravity 先出方案，等你确认再派活。
4. **看记录，再验收。** 在「任务与对话」检查回复和后台命令结果。到「改动 Diff」核对本次任务，切换「全部未提交」可查看整个工作区。
5. **结束或切换。** 说「仅用 Antigravity」或「结束协同」后解除绑定；要重新选模型、权限或会话，再输入 `/kimi`。

## 控制台里能看到什么

- **配置与会话**：按工作区记住模型、权限和思考档位；可搜索和预览本地历史，不消耗模型额度。浏览和搜索历史不会切换绑定。续聊时会核对工作区、模型和线路。若旧绑定缺少线路信息，需在控制台核对后重新应用配置。
- **任务与对话**：按轮次和发生顺序查看消息、操作与任务日志。可切到「对话」或「操作」过滤。记录来自本机 Kimi 会话和插件状态，没有传给 Kimi 的 Antigravity 主对话不会出现在这里。
- **改动 Diff** 默认查看当前会话最近一次已结束任务涉及的文件，包括任务期间的提交。展开文件才读取补丁。运行中或没有任务基线时显示工作区。非 Git 目录会标明未统计。

### 长任务和中断恢复

- 默认总时限 2 小时。连续 20 分钟没有新回复或工具事件时会停止。执行测试、编译等长时间没有输出的任务时，可在任务页点「延长 15 分钟」。时限按插件收到的进展计算，安静运行的命令也可能触发无进展时限。
- 在原对话点「继续上次任务」，Antigravity 会沿用原会话，先核对已有改动，再接着做。仅对有可核验会话的中断或失败任务提供该入口。切换过模型、线路或绑定后，需先核对历史记录。
- 有后台命令失败、停止或没有返回结束记录时，任务会标为「待复核」。到协作记录中展开操作可查看状态和退出码。
- 任务页按最近一次主会话用量估算上下文，达到 85% 时提示。缺少用量或模型上限时不显示比例。「环境」里显示实际调用的 Kimi CLI 版本。
- 点「仅用 Antigravity」时，交接包含最初要求、后续补充、最近问答、验证记录和改动。长消息保留首尾。

如果等待被取消，已启动的 Kimi 任务可能还在运行。重新查进度即可；要真正停止它，在面板停止所选任务。同一工作区（含父子目录）已有 Kimi 进程时，插件会拦截新的派活，避免互相覆盖。

## 工作原理

### 1. 谁负责什么

Antigravity 负责定方案和验收，Kimi Code CLI 负责执行。右侧控制台是配置和观察入口；它和 Antigravity 都调用同一个派活脚本。

```mermaid
---
config:
  flowchart:
    nodeSpacing: 24
    rankSpacing: 31
    padding: 11
---
flowchart TD
    A["Antigravity<br/>定方案 · 派活 · 验收"]
    C["右侧 Kimi 控制台<br/>配置 · 进度 · Diff"]
    R["派活脚本<br/>run-kimi.mjs"]
    K["Kimi Code CLI<br/>改代码 · 自测"]
    S[("插件状态<br/>绑定 · 任务 · 项目记忆")]
    L[("Kimi 本机会话")]

    A -->|"派活 / 查状态"| R
    C -->|"绑定 / 停止"| R
    R -->|"独立进程组启动"| K
    R -->|"保存状态"| S
    C -.->|"读取进度"| S
    K -->|"写会话记录"| L
    C -.->|"读取历史"| L

    classDef host fill:#eaf2ff,stroke:#5476ad,color:#162a46
    classDef execution fill:#e8f6ef,stroke:#44816b,color:#164734
    classDef local fill:#f5f1fc,stroke:#8468ad,color:#3d2a55
    class A,C host
    class R,K execution
    class S,L local
```

虚线表示读取本地记录。宿主的 `PreInvocation` 钩子也读任务状态，在后续对话轮次中补一条完成摘要。Kimi 的输出另写日志；取消等待不等于停止任务，之后可以重新查询结果。

### 2. 从 `/kimi` 到验收

先绑定，再派活，最后回到同一个对话验收。大需求先确认方案；已确认范围内的小修可以直接派发。

```mermaid
---
config:
  flowchart:
    rankSpacing: 24
    padding: 10
---
flowchart TD
    U["1 · 你输入 /kimi"]
    C["2 · 控制台绑定会话<br/>选择模型、权限和思考档位"]
    A["3 · Antigravity 定方案并派活<br/>大需求先等你确认"]
    K["4 · Kimi 执行并自测"]
    V["5 · Antigravity 复核<br/>汇报结果和改动"]

    U --> C --> A --> K --> V

    classDef setup fill:#eaf2ff,stroke:#5476ad,color:#162a46
    classDef execution fill:#e8f6ef,stroke:#44816b,color:#164734
    class U,C,A,V setup
    class K execution
```

<details>
<summary>展开完整时序：控制台、插件和 Kimi 怎样交接</summary>

```mermaid
---
config:
  sequence:
    mirrorActors: false
    actorMargin: 34
    messageMargin: 28
---
sequenceDiagram
    autonumber
    actor U as 用户
    participant A as Antigravity
    participant P as 插件
    participant K as Kimi CLI

    U->>A: 输入 /kimi
    A-->>U: 返回控制台入口
    U->>P: 选模型、权限、思考档位和会话
    P->>A: 保存绑定并同步到对话
    U->>A: 提出任务
    opt 首次大需求、跨模块或架构调整
        A-->>U: 给出方案，暂停派活
        U->>A: 确认方案
    end
    A->>P: 派发已确认范围内的任务
    P->>K: 检查通过后启动
    K-->>P: 写入日志和最终回复
    P-->>A: 返回退出状态和改动摘要
    A-->>U: 复核并汇报
```

</details>

使用本地写作模型时，Antigravity 先准备大纲和素材。绑定后不必重复输入 `/kimi`；需要重选时再输一次，想结束协同就说「仅用 Antigravity」。

### 3. 派活前检查什么

沿实线看正常流程；虚线是会拦下派活的常见情况。

```mermaid
---
config:
  flowchart:
    nodeSpacing: 24
    rankSpacing: 31
    padding: 11
---
flowchart TD
    A["1 · 准备任务<br/>工作区、模型、指令、CLI"]
    B["2 · 校验权限<br/>CLI 支持所选权限"]
    C["3 · 确定会话与思考档位<br/>跨模型默认新开会话"]
    D["4 · 检查并发<br/>检查同目录及其上下级"]
    E["5 · 记录 Git 基线<br/>加锁复核并发和续聊确认"]
    F["6 · 启动并收口<br/>独立运行 · 结束汇总"]
    X["拦截：不启动 Kimi<br/>调整后重试"]

    A --> B --> C --> D --> E --> F
    B -.->|"权限不支持"| X
    C -.->|"档位无法独立生效"| X
    D -.->|"已有任务"| X

    classDef check fill:#eaf2ff,stroke:#5476ad,color:#162a46
    classDef ready fill:#e8f6ef,stroke:#44816b,color:#164734
    classDef blocked fill:#fff1e9,stroke:#b56c43,color:#613414
    class A,B,C,D,E check
    class F ready
    class X blocked
```

- **防串台**：不同模型默认不沿用同一会话；「强制续聊」只确认下一次匹配的派活。可独立应用的思考档位只影响该任务，不改全局配置。
- **防覆盖**：派活前检查一次，登记任务时在锁内再复核一次。没有 Git 时，不把缺失的改动统计当成零。
- **分清两种改动**。「本次任务」比较派活前后，同一时段其他程序的编辑也可能被计入。「全部未提交」以当前 Git 工作区为准。基线不完整、文件过大或内容已变化时，可能只能显示文件名。

想看错误码、日志采集、会话恢复或升级细节，见[完整实现方案](docs/IMPLEMENTATION.md)。

## 使用排查

| 遇到的问题 | 先做什么 |
| --- | --- |
| `/kimi` 没有控制台入口 | 重新运行 `bash scripts/doctor.sh`，确认 CLI 在 PATH 中、插件已安装并启用。 |
| 选不到模型或档位 | 检查 Kimi 配置；思考档位取决于模型和 CLI。明确选择的档位无法独立生效时，插件会在派活前拦截。 |
| 换模型后如何续接历史 | 请在控制台选择新会话，或核对目标线路后明确勾选「强制续聊」。确认只对下一次匹配的派活有效。 |
| 有新版提示 | 点顶栏版本号查看说明。有任务在运行时先等任务结束；升级失败会自动回滚。 |

## 开发与维护

- [实现方案](docs/IMPLEMENTATION.md)：状态文件、架构、派活流程、接口和升级机制。
- [命令行与本地调试](docs/CLI.md)：权限与档位细节、命令示例、独立侧车和回归测试。
