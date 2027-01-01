# Session Shuttle MCP — 完整实现规格（供其他 agent 接手完成）

> 本文档是自包含规格：背景、已完成部分、待完成部分、接口契约、验收标准。
> 接手 agent 按阶段顺序实现，每阶段跑通验收再进下一阶段。不要推翻已完成部分的设计。

## 0. 背景与目标

- Windows 11 开发（OpenCode / Claude Code / Codex / Antigravity / DeepSeek Harness），手机 Android（OnePlus Turbo 6V）跑 dsh-Go（DeepSeek Harness 的跨端客户端，手机本机运行 DSH 引擎，也支持鸿蒙）。
- 需求：把电脑上 agent 干到一半的 **session 本身**无缝衔接到手机 agent 继续做，**不是远程遥控**（电脑可关机）。反向亦然。
- 形态决策：**做成 MCP server**，不做各 agent 插件。理由：MCP 是 OpenCode / Claude Code / Codex / DSH 共同标准，一份实现通吃；插件 API 每家不同。
- 原则：本地优先、零运行时依赖、明文不出设备、项目代码靠 git 同步（不随交接包传输）、每阶段可运行产物 + 冒烟测试验收。

## 1. 现状

代码放在 `session-shuttle/`（Node >= 18，零依赖，ESM）：

```
session-shuttle/
├── package.json          # name: session-shuttle-mcp, bin: src/server.mjs
├── README.md             # 四家 agent 接入配置 + 加密说明
├── SPEC.md               # 本文档
├── src/
│   ├── server.mjs        # MCP stdio server（手写 JSON-RPC，无 SDK）
│   ├── core.mjs          # 打包/传输/导入/归一化
│   ├── crypto.mjs        # 端到端加密 / 签名 / 联系人 / 压缩
│   ├── qr.mjs            # 零依赖 QR 码（ASCII + SVG data URL）
│   └── relay.mjs         # 极简加密中转 HTTP 服务（单文件）
└── test/smoke.mjs        # 冒烟测试，node test/smoke.mjs 输出 SMOKE PASS
```

## 2. 阶段概览

- **阶段 A：加密补全（信任层）**：联系人管理、公钥指纹、Ed25519 签名与验签、密钥轮换。
- **阶段 B：体验无缝化**：QR 二维码、路径映射、git 一致性检查与可选 diff 应用、OpenCode SQLite 子会话树、gzip 压缩与长会话早期 tool 输出截断。
- **阶段 C：跨网络**：单文件加密中转服务、`shuttle_send_relay` / `shuttle_fetch_relay`、离线队列 `shuttle_outbox`。
- **阶段 D：多 agent 原生导入补全**：Claude Code / Codex JSONL 写回、DSH 导出/导入、Antigravity / Gemini CLI / Qwen Code 适配与归一化。
- **阶段 E：自动化与分发**：npm 包元数据、交接历史 `shuttle_history`、锁屏自动 pack 触发器文档、鸿蒙端验证记录占位。

## 3. 接口与兼容约束

- bundle 格式只许加字段，不许改已有字段语义；破坏性变更升 `shuttle_bundle` 版本并保留旧版读取。
- 信封格式同理，`shuttle_encrypted` 版本管理。
- 零运行时依赖是硬约束（Node 内置模块除外）。
- 所有工具错误以 MCP isError 文本返回中文说明，不抛栈给用户。
- 私钥、口令永不出现在工具返回值、日志、bundle 中。
- Windows 路径兼容：命令调用用 execFile 数组参数，不拼 shell 字符串。
