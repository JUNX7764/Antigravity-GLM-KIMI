# 命令行与本地调试

这份手册面向插件开发和排查；第一次使用请从 [README](../README.md) 开始。侧车、状态文件、派活流程、接口和升级实现见 [实现方案](IMPLEMENTATION.md)。

v0.4.0 增加 `recommend` 及 `--execution normal|swarm|tower`。高级模式使用独立 KAP 服务，权限、档位和历史恢复以 [协作与验收指南](COLLABORATION.md) 为准。

所有模式都对 CLI 及子进程启用[工作区写入限制](COLLABORATION.md#写入范围)。缺少可执行的隔离工具时返回 `WRITE_FENCE`。协作任务可用 `--budget <整数>` 和 `--budget-basis net|total`。触发预算保护时检查 `KAP_BUDGET`、`run.team.budgetUsed` 和 `run.team.usageIncomplete`，不要自动重试或增加预算。

## 普通模式的权限、思考档位与停止任务

**权限档位默认是 `auto`**（全自动，不拦截高危动作）。另一个档位是 `yolo`（常规修改自动执行，高危动作拦截）。

**按 CLI 能力适配**。派活脚本会探测当前 Kimi CLI 的 `-p` 非交互模式是否接受 `--yolo` / `--auto`：

- 支持时，控制台显示权限选择器，`yolo` 和 `auto` 都能选。
- 不支持时，控制台隐藏选择器。当前对话、目标项目或命令行指定的 `yolo` 会拦截派活。征得用户同意后可在 `run` 上加 `--allow-auto`，仅对本次生效。长期改用 `auto` 请在控制台核对会话并确认保存。

**思考档位**。模型在 `config.toml` 中声明 `support_efforts` 后，控制台会列出可选档位。已开启思考时，Kimi CLI 2.9.0 及以上可使用任务独立设置。插件优先使用可用的 CLI 参数或环境变量。对忽略这些参数的 OpenAI 兼容线路（如 Kimi CLI 2.10.0 下的本地 Qwen），新会话使用独立配置，全局配置保持不变。CLI 更新后会自动重新检测。

**历史会话换档**。如果 CLI 会沿用原档位，控制台让你选择继续原会话，或用新档位新开会话。点击「应用配置并同步」后才保存选择，原会话保留。命令行使用 `--effort default` 清除记住的档位并沿用原设置，或在派活时用 `--new-session --effort xhigh` 新开会话（以模型声明的档位为准）。继承的设置无法应用时会提示。明确指定的有效档位无法独立应用时，脚本会在派活前拦截。

**停止任务**。终端执行 `stop` 须指定工作区、对话 ID、任务 ID 中至少一项，同时提供多个条件时须全部匹配。只有单独执行 `stop --all` 才会停止所有受管任务。面板只停止所选任务。进程归属或退出结果无法确认时返回 `STOP_UNCONFIRMED`，请查询状态后再决定是否重试。停止过程中仍可查询其他任务。

**绑定与续聊**。派活前复核目录、模型线路、权限和续聊授权。线路变更或老绑定缺少线路信息时需要重新核对并应用配置。控制台保留搜索前的选择，选择不兼容的历史时需要明确新开或强制续聊。强制续聊确认只对同一对话、目录、会话和目标线路下一次成功启动有效。重新同步配置不会续签。安装或回滚期间暂停派活。

## 命令行参考

以下示例从插件根目录执行。使用前把工作区路径、对话 ID 和模型替换为实际值；只有模型支持相应档位时再使用 `--effort`。

```sh
node skills/kimi/scripts/run-kimi.mjs bind --conv-id "conv-<对话ID>" "/绝对路径/工作区" \
  --model "kimi-code/k3.1-pro"

node skills/kimi/scripts/run-kimi.mjs run "/绝对路径/工作区" --conv-id "conv-<对话ID>" \
  --prompt "只读检查 README 的安装说明是否完整"

node skills/kimi/scripts/run-kimi.mjs status "/绝对路径/工作区" --conv-id "conv-<对话ID>"
node skills/kimi/scripts/run-kimi.mjs stop --workspace "/绝对路径/工作区" --conv-id "conv-<对话ID>" --run-id "<任务ID>"
node skills/kimi/scripts/run-kimi.mjs show-session "实际会话ID" --turns 4
node skills/kimi/scripts/run-kimi.mjs bind --conv-id "conv-<对话ID>" --clear
```

脚本向 stdout 输出一个 JSON，退出码含义：`0` 成功，`1` Kimi 运行失败或被中断，`2` 参数错误，`3` 派活前被拦截，`4` 内部错误。`run` 也支持 `--effort`、`--session`、`--force-resume`、`--new-session`、`--timeout` 和 `--prompt-file`。另有 `--allow-concurrent` 跳过并发拦截（不建议）和 `--allow-auto` 仅本次降级为 `auto`。

### 限时与续跑

`--timeout` 控制总时限，默认 7200 秒。`--idle-timeout` 控制无进展时限，默认 1200 秒。分别传 0 可关闭对应时限。两项均接受不超过 604800 的非负整数秒。宿主取消等待、监督进程退出后，普通模式的计时器停止，仍可查询和停止 Kimi。Swarm 和 Tower 的后台进程会在轮询时自行核对时限。等待接口响应、重连或 Git 操作可能延迟停止。

可以给长时间不输出的构建单独放宽无进展时限，或对已中断任务使用原对话 ID 和状态查询返回的任务 ID。

```sh
node skills/kimi/scripts/run-kimi.mjs run "/绝对路径/工作区" --conv-id "conv-<对话ID>" \
  --idle-timeout 3600 --prompt "执行已确认的构建和测试"
node skills/kimi/scripts/run-kimi.mjs run "/绝对路径/工作区" --conv-id "conv-<对话ID>" \
  --resume-run "run-<任务ID>"
```

续跑与 `--prompt`、`--model`、`--force-resume` 等覆盖选项互斥。原任务已被替换、会话或线路有变化、权限拦截时，不会重新派活。续跑会生成新的任务 ID。后台命令有异常时检查 `run.background` 和 `run.warnings`，CLI 正常返回仅代表主进程正常结束。工具被拒或写入被拦截时，插件仍会返回失败，`run.intercepted` 为真，检查 `run.interceptions` 和 `run.team.issues`。

## 独立调试与测试

侧车默认只在 Antigravity 宿主内启动。本机调试要显式打开只监听回环地址的服务：

```sh
KIMI_CONSOLE_STANDALONE=1 PORT=18766 node sidecars/kimi-console/server.mjs
```

然后访问 `http://127.0.0.1:18766/`，按 Ctrl-C 停止。独立服务只接受回环 Host 与同源 Origin，控制台 POST 会携带 `X-Kimi-Console-Request: 1`；直接调用 API 的脚本也需带这个请求头。独立模式下控制台无法向宿主对话发消息，生成的文本会被复制出来。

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

体检脚本默认探测 `http://127.0.0.1:8001/v1/models`；仅在使用其他本地端点时设置 `KIMI_LOCAL_ENDPOINT`。

回归测试用 Node 自带测试运行器：

```sh
node --test tests/*.test.mjs
```

普通命令未设置浏览器环境时会跳过浏览器用例。完整验收请把下面的路径换成本机实际路径再执行。

```sh
PLAYWRIGHT_CORE="/absolute/path/to/playwright-core/index.mjs" \
CHROME_PATH="/absolute/path/to/Chrome" bash scripts/test-full.sh
```

浏览器回归要求全部通过且零跳过。

## 发版前验收

在 macOS 的 Git 检出目录中，使用 Node.js 24、Git、系统 `trash`、Chrome 和 Playwright。把 `KIMI_BIN` 指向真实可执行文件。本地一键验收不会安装插件、上传或发版。

```sh
PLAYWRIGHT_CORE="/absolute/path/to/playwright-core/index.mjs" \
CHROME_PATH="/absolute/path/to/Chrome" \
KIMI_BIN="$HOME/.kimi-code/bin/kimi" bash scripts/test-release.sh --clean
```

开发时可省略 `--clean`，此时检查当前文件、Git 是否已跟踪以及控制台能否组装，允许尚未提交的修改。正式验收加上 `--clean`，同时拦截未提交的修改。单独运行 `node scripts/check-release.mjs` 可快速查漏。已安装的副本没有 Git 元数据，体检只检查文件和页面。

GitHub Actions 在拉取请求、推送到 main、推送以 v 开头的标签或手动触发时，先检查干净检出并运行 Chromium 回归。标签和手动触发还会在 [macOS 运行器](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) 上按 [Kimi 官方校验清单](https://code.kimi.com/kimi-code/binaries/2.11.0/manifest.json) 固定 CLI 2.11.0。下载文件通过 SHA-256 和版本校验后再运行 KAP。模型服务只在本机回环地址应答，不需要云端密钥。服务端模型质量、实际账单和桌面审批仍需单独验收。
