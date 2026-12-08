# Antigravity × Kimi Code 协同插件 (`kimi-collaborator`)

面向 Google Antigravity 的 Kimi Code 协同插件与右侧 Aux Pane 控制台，与现有 `/codex` 插件物理隔离、互不干扰。

## 一期范围

- **单入口 `/kimi`**：按工作区自动记住上次选用的模型（新项目默认 `kimi-code/k3.1-pro`，动态读取 `~/.kimi-code/config.toml` 全部云端与本地模型）。
- **分级把关**：首次大需求/改架构由 Gemini 先出方案拍板再执行；已拍板后的小修小补直接派给 Kimi 执行并由 Gemini 复核。
- **安全边界**：默认 `--yolo` 权限（控制台可切 `--auto`），派活前记录 Git 基线并拦截同目录并发 Kimi 进程。
- **右侧 Kimi 控制台**：单文件内联前端，支持切换模型与权限、按项目置顶历史会话、原位续聊、轮询查看实时步骤与 `git diff --stat`、中断任务、以及一键「仅用 Antigravity」交接。

## 目录分档

```text
Antigravity-GLM-KIMI/
├── PLAN.md                      # 一期完整实施计划
├── assets/                      # 插件图标等静态资源
├── rules/                       # 互斥路由、会话锁定与极速直连规则 (AGENTS.md)
├── skills/kimi/                 # /kimi 协同技能与 CLI 派活/钩子脚本
│   └── scripts/                 # kimi-lib.mjs / run-kimi.mjs / telemetry-hook.mjs
├── sidecars/kimi-console/       # 右侧 Aux Pane 控制台 (sidecar.json / server.mjs / handoff.mjs / index.html)
└── scripts/                     # 环境体检 (doctor.sh) 与严格校验安装脚本 (install.sh)
```

详细设计与验收标准见 [PLAN.md](./PLAN.md)。
