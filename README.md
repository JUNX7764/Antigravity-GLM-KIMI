# Antigravity × Kimi Code 协同插件

在 Antigravity 中使用 `/kimi` 打开右侧控制台，选择 Kimi 模型、权限档位与历史会话；由 Antigravity 对齐需求和验收，Kimi 执行任务。插件与 `/codex` 路由互斥。

## 安装与体检

需要 Node.js 18 或以上、Kimi Code CLI、有效的 `~/.kimi-code/config.toml` 及 Antigravity CLI。先运行只读体检：

```sh
bash scripts/doctor.sh
agy plugin validate --strict "$PWD"
```

确认准备安装后，运行 `scripts/install.sh`。脚本先进行严格校验，成功后安装并启用 `kimi-collaborator`。它会修改宿主插件环境；开发和调试不需要运行该脚本。

## 使用

1. 在 Antigravity 对话中输入 `/kimi`，点击回复里的「Kimi 控制台」胶囊。
2. 在控制台选择模型、权限及新会话或历史会话，点击「应用配置 / 原位续聊」。配置按当前项目记忆，当前对话绑定后可继续直接提需求。
3. 大需求和架构调整先由 Antigravity 整理方案并等待拍板，已拍板范围内的小修由 Kimi 执行，之后由 Antigravity 复核。
4. 运行时可查看进度、展开日志或停止任务；选择「仅用 Antigravity」会将最近历史及当前 Git 改动交接给 Antigravity，并解除当前对话绑定。

切换到与历史会话不同的模型时默认新开会话，可明确勾选「强制续聊」。默认权限为 `auto`（全自动，不拦截高危动作）。Kimi CLI 2.9.0 的 `-p` 非交互模式不接受 `--yolo`，控制台因此隐藏权限选择器；未显式指定权限的旧 yolo 记忆会迁移为 auto 并提示。显式请求 `--permission yolo` 时仍会拦截，需确认后加 `--allow-auto`。

### 思考档位

模型在 `config.toml` 里声明了 `support_efforts` 时，控制台会出现「思考档位」分段开关（切换模型时自动重算可选项，不支持的模型会禁用并提示）。档位随绑定写入对话记录与项目记忆；派活启动 Kimi 之前，脚本会用带锁的原子写回把档位同步到 `config.toml` 的 `[thinking].effort`，只改这一行，其余配置、格式与注释逐字保留。模型没有 `support_efforts` 时档位置空，`config.toml` 不会被改动。命令行等价写法：`run-kimi.mjs bind|run … --effort <档位>`。

## 独立调试

侧车默认只在 Antigravity 宿主内启动。本机调试可显式开启仅监听回环地址的服务：

```sh
KIMI_CONSOLE_STANDALONE=1 PORT=18766 node sidecars/kimi-console/server.mjs
```

访问 `http://127.0.0.1:18766/`；独立模式无法向宿主对话发送消息，会复制生成的文本。独立模式下可用 `KIMI_COLLABORATOR_STATE_HOME` 指向隔离目录，以免调试影响正式绑定；`KIMI_CODE_HOME` 可指定 Kimi 配置和会话所在目录。按 Ctrl-C 停止服务。

健康检查会检测 CLI 配置和本地 `127.0.0.1:8001/v1/models`，CLI 没有可靠的只读登录状态接口时显示登录状态未知。状态文件默认位于 `~/.kimi-code/antigravity-kimi-status.json`。

## 目录结构

```text
├── plugin.json / hooks.json
├── assets/logo.svg
├── rules/AGENTS.md
├── skills/kimi/SKILL.md
├── skills/kimi/scripts/       # 公共库、派活脚本、遥测钩子
├── sidecars/kimi-console/     # 侧车清单、服务、交接摘要、单文件控制台
├── scripts/doctor.sh          # 只读环境体检
├── scripts/install.sh         # 严格校验、安装并启用
└── PLAN.md                    # 原始设计记录
```
