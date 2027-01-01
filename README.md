<div align="center">

<img src="./docs/assets/banner.svg" alt="Session Shuttle Banner" width="100%" />

<p align="center">
  <a href="https://github.com/lemonorangeapple/Session-Shuttle/actions/workflows/ci.yml"><img src="https://github.com/lemonorangeapple/Session-Shuttle/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D%2018-339933?logo=nodedotjs&logoColor=white" alt="Node.js >= 18" />
  <img src="https://img.shields.io/badge/dependencies-0-34d399" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/MCP-2024--11--05-38bdf8" alt="MCP Protocol" />
  <img src="https://img.shields.io/badge/E2EE-X25519%20%2B%20AES--256--GCM%20%2B%20Ed25519-818cf8" alt="E2EE" />
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License" /></a>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="./README.en.md">English</a>
</p>

<p align="center">
  <strong>零运行时依赖、端到端加密的 AI 编程 Agent 会话交接 MCP Server。</strong><br/>
  交接的是 <strong>session 本身</strong>，而不是远程桌面 —— 电脑关机也能在手机 dsh-Go 上继续干活，反向亦然。
</p>

<p align="center">
  <a href="#发给-agent-帮你安装">一键让 Agent 安装</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#完整使用指南">使用指南</a> ·
  <a href="#整体架构">整体架构</a> ·
  <a href="#mcp-工具速查">工具速查</a> ·
  <a href="#安全原则">安全原则</a> ·
  <a href="./docs/PROTOCOL.md">协议文档</a> ·
  <a href="./CONTRIBUTING.md">参与贡献</a>
</p>

</div>

---

## 为什么需要 Session Shuttle？

不同 AI 编程 Agent 的插件 API、会话存储和数据库各不相同，但 **OpenCode、Claude Code、Codex、DeepSeek Harness（DSH / dsh-Go）** 都共同支持 **MCP** 标准。

**Session Shuttle** 只做一件事：把你干到一半的 Agent session 状态打包成**已签名、端到端加密**的交接包，通过**局域网一次性二维码**或**零知识加密中转服务**递交给另一台设备。项目源码始终靠 Git 同步，不随交接包传输，真正做到**本地优先、明文不出设备、零依赖开箱即用**。

## 整体架构

```mermaid
flowchart LR
  subgraph Desktop["桌面端（Windows / macOS / Linux）"]
    DA["Agent<br/>OpenCode · Claude Code · Codex"]
    SM["Session Shuttle MCP<br/>src/server.mjs"]
    CR["加密与签名<br/>X25519 · AES-256-GCM · Ed25519"]
    DA <--> SM
    SM --> CR
  end

  subgraph Transport["加密传输（全程仅密文）"]
    QR["局域网一次性 HTTP + 二维码<br/>128-bit 令牌 · TTL 过期"]
    RL["自托管零知识中转<br/>src/relay.mjs · 8 位取件码"]
  end

  subgraph Mobile["手机端 / 另一台设备"]
    MM["Session Shuttle MCP<br/>验签 · 解密 · 路径映射"]
    MA["Agent<br/>dsh-Go · Claude Code · Codex · OpenCode"]
    MM <--> MA
  end

  CR --> QR --> MM
  CR --> RL --> MM
```

## 核心特性

| 能力 | 说明 |
|---|---|
| **零运行时依赖** | 仅使用 Node.js 内置模块（`node:crypto`、`node:http`、`node:zlib`、`node:sqlite`），无需 `npm install`。 |
| **端到端加密与签名** | 临时 X25519 ECDH + HKDF-SHA256 + AES-256-GCM（或 `scrypt` 口令模式），配合 Ed25519 签名与 `~/.shuttle/contacts.json` 联系人验签。 |
| **局域网二维码 & 零知识中转** | 内置零依赖 ISO/IEC 18004 QR 码编码器（终端 ASCII + SVG data URL）；单文件中转服务拒收明文，取件一次即删。 |
| **无常驻离线队列** | 中转服务器不可达时，加密交接包自动记录到 `~/.shuttle/outbox/queue.json`，下次通过 `shuttle_outbox` 重试。 |
| **跨系统路径映射** | 通过 `~/.shuttle/config.json` 的 `path_map` 自动替换 Windows（`C:\...`）、JSON 转义（`C:\\...`）和 POSIX（`C:/...`）三种路径形态。 |
| **Git 一致性检查** | 自动检测 `ok` / `behind` / `ahead` / `diverged` / `dirty` 状态；默认绝不改代码，仅在显式 `apply=true` 且 `apply_diff=true` 时才应用 diff。 |
| **OpenCode 子会话树** | 动态探测 OpenCode SQLite 数据库（`node:sqlite`）递归导出子会话；schema 变化或 Node 18/20 环境下自动优雅降级。 |
| **自动压缩与早段裁剪** | 超过 1 MB 自动 `gzip` 压缩后再加密/传输；可选 `summarize_old` 截断早期消息中过长的 tool 输出。 |
| **跨 Agent 归一化兜底** | 同家支持原生导出/恢复，跨家或无原生 CLI 时自动退化为 `### role` 分段的 Markdown 上下文，交接不断链。 |

## 发给 Agent 帮你安装

不想手动配路径？直接复制下面这段话发给你正在使用的 Agent（OpenCode / Claude Code / Codex / DSH / dsh-Go），它会帮你自动克隆、自检并写好 MCP 配置：

```text
请帮我安装并接入 Session Shuttle MCP（仓库：https://github.com/lemonorangeapple/Session-Shuttle）：

1. 检查本地 Node.js 版本（要求 >= 18，OpenCode SQLite 子会话树建议 >= 22）；如未安装请先提示我。
2. 将仓库克隆到一个长期保留的目录（如 ~/Session-Shuttle；如果已存在则 git pull 更新）。
3. 进入 <克隆目录>/session-shuttle，运行 node test/smoke.mjs 确认输出 SMOKE PASS（零运行时依赖，不需要执行 npm install）。
4. 根据你当前所属的 Agent，使用 <克隆目录>/session-shuttle/src/server.mjs 的绝对路径帮我注册名为 session-shuttle 的本地 stdio MCP server：
   - OpenCode：写入 ~/.config/opencode/opencode.json 的 mcp.session-shuttle（type: "local", command: ["node", "<绝对路径>"]）
   - Claude Code：执行 claude mcp add session-shuttle -- node <绝对路径>
   - Codex：写入 ~/.codex/config.toml 的 [mcp_servers.session-shuttle]（command = "node", args = ["<绝对路径>"]）
   - DSH / dsh-Go：在 MCP 配置中添加 { "command": "node", "args": ["<绝对路径>"] }（如已安装 dsh-shuttle，请询问我 CLI 路径并填入 env.DSH_SHUTTLE_CLI）
5. 修改现有配置前先保留原有其他 MCP 项，不要覆盖；绝不要读取或输出 ~/.shuttle/identity.json 中的私钥。
6. 完成后告诉我修改了哪个配置文件，并提示我重载 MCP；无需手动核对公钥指纹，需要配对另一台设备时直接用 shuttle_pair 生成或接受配对码即可。
```

## 快速上手

### 1. 克隆并运行冒烟测试

要求 Node.js >= 18（运行 OpenCode SQLite 子会话树相关测试建议 Node.js >= 22）。

```bash
git clone https://github.com/lemonorangeapple/Session-Shuttle.git
cd Session-Shuttle/session-shuttle
node test/smoke.mjs
# 预期输出: SMOKE PASS
```

### 2. 接入你的 Agent

将下面的 `/path/to/Session-Shuttle` 替换为实际克隆路径即可：

<details open>
<summary><b>OpenCode</b>（<code>~/.config/opencode/opencode.json</code>）</summary>

```json
{
  "mcp": {
    "session-shuttle": {
      "type": "local",
      "command": ["node", "/path/to/Session-Shuttle/session-shuttle/src/server.mjs"]
    }
  }
}
```
</details>

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add session-shuttle -- node /path/to/Session-Shuttle/session-shuttle/src/server.mjs
```
</details>

<details>
<summary><b>Codex</b>（<code>~/.codex/config.toml</code>）</summary>

```toml
[mcp_servers.session-shuttle]
command = "node"
args = ["/path/to/Session-Shuttle/session-shuttle/src/server.mjs"]
```
</details>

<details>
<summary><b>DSH / dsh-Go</b></summary>

```json
{
  "command": "node",
  "args": ["/path/to/Session-Shuttle/session-shuttle/src/server.mjs"],
  "env": {
    "DSH_SHUTTLE_CLI": "/path/to/dsh-shuttle/lib/cli.js"
  }
}
```
</details>

---

## 完整使用指南

### 第一步：两台设备首次配对（配对码，无需手动核对指纹）

#### 方式 A：局域网双向配对（同一 Wi-Fi，一步完成）

1. **电脑端**开启一次性配对服务（`shuttle_pair`）：
   ```json
   { "action": "host", "name": "desktop" }
   ```
   返回 8 位配对码 `pair_code`、一键配对链接 `pair_uri` 以及二维码。

2. **手机端（dsh-Go）**加入配对：
   ```json
   { "action": "join", "code": "<pair_uri>", "name": "phone" }
   ```
   也可以传 `{ "action": "join", "url": "<url>", "pair_code": "XXXX-XXXX", "name": "phone" }`。双方会用配对码加密交换公钥并**自动互加为受信任联系人**（输错 3 次或成功一次后服务立即关闭）。

#### 方式 B：离线 / 跨网络配对码（无需同局域网）

1. **电脑端**生成自带 SHA-256 校验的 `SS1-...` 配对码：
   ```json
   { "action": "create", "name": "desktop" }
   ```
2. **手机端**直接粘贴配对码即可自动校验并添加联系人：
   ```json
   { "action": "accept", "code": "SS1-..." }
   ```
   返回值里的 `reply_code` 发回电脑端再执行一次 `accept`，即完成双向配对。

> 私钥始终只保存在本机 `~/.shuttle/identity.json`（权限 `0600`）。如需高安全人工核对指纹，仍可手动使用 `shuttle_identity` + `shuttle_contacts`。

---

### 第二步：场景一 —— 局域网扫码交接（同一 Wi-Fi）

1. **电脑端打包并加密**（`shuttle_pack`）：
   ```json
   {
     "agent": "opencode",
     "project_dir": "C:\\Users\\dev\\my-repo",
     "note": "单测还剩 auth.test.js 没修，接着查",
     "encrypt_to_contact": "phone"
   }
   ```
   产物会以**密文信封**形式落盘到 `~/.shuttle/outbox/`，返回 `bundle_path`。
   > 如果两台设备还没加联系人，也可以改用 `"passphrase": "你的临时口令"` 进行口令加密。

2. **电脑端启动一次性下载链接和二维码**（`shuttle_serve`）：
   ```json
   {
     "bundle_path": "<上一步返回的 bundle_path>",
     "ttl_minutes": 30
   }
   ```
   返回局域网 `url`（含 128-bit 随机令牌，下载一次即失效）、终端可扫的 `qr_ascii` 和 `qr_svg_data_url`。

3. **手机端扫码接收并导入**（`shuttle_receive`）：
   ```json
   {
     "url": "<扫码得到的 url>",
     "target_agent": "dsh",
     "project_dir": "/home/dsh/my-repo",
     "apply": true
   }
   ```
   接收端会自动：下载密文到 `~/.shuttle/inbox/` → Ed25519 验签并确认发送方 → 内存解密 → 自动解压 → 应用 `path_map` → 检查 Git 一致性 → 导入目标 Agent（或返回归一化 Markdown 上下文）。

---

### 第三步：场景二 —— 跨网络加密中转与离线队列

当电脑和手机不在同一局域网时，可在任意云服务器或内网穿透主机上启动单文件中转服务：

```bash
node session-shuttle/src/relay.mjs --port 8787 --host 0.0.0.0 --ttl 1800
```

- 中转服务端**强制拒绝明文**（仅接受 `shuttle_encrypted: 1`），仅在内存中存放密文，取件一次或过期即销毁。
- **电脑端上传**（`shuttle_send_relay`）：
  ```json
  {
    "bundle_path": "<已加密交接包路径>",
    "relay_url": "https://relay.example.com"
  }
  ```
  成功会返回 8 位一次性取件码 `code`（如 `7K9M2P4X`）和 `expires_at`。
- **手机端取件**（`shuttle_fetch_relay`）：
  ```json
  {
    "code": "7K9M2P4X",
    "relay_url": "https://relay.example.com",
    "target_agent": "dsh",
    "project_dir": "/home/dsh/my-repo",
    "apply": true
  }
  ```
- **离线队列**（`shuttle_outbox`）：如果上传时中转不可达，包会自动留在离线队列里。网络恢复后调用：
  ```json
  { "action": "list" }
  { "action": "retry" }
  ```

---

### 第四步：跨系统路径映射与 Git 一致性

1. **配置路径映射**：在接收端的 `~/.shuttle/config.json` 中写入：
   ```json
   {
     "path_map": [
       {
         "from": "C:\\Users\\dev\\my-repo",
         "to": "/home/dsh/my-repo"
       }
     ]
   }
   ```
   解包或调用 `shuttle_context` 时，会自动替换会话中的字面量路径、JSON 转义双反斜杠路径和正斜杠路径。

2. **Git 一致性检查**：传入 `project_dir` 后，结果里的 `git_check.status` 会报告：
   - `ok`：两边 HEAD 一致，可直接继续。
   - `behind`：本机落后，提示先 `git pull`。
   - `ahead`：本机领先于交接包。
   - `diverged`：分支分叉，给出切新分支或手动合并的建议。
   - `local_dirty: true`：工作区有未提交改动，提醒先 `git stash` 或提交。
   - **关于未提交 diff**：默认 `apply_diff: false` 不会改动你的代码；只有显式传入 `apply: true` 且 `apply_diff: true` 时才会执行 `git apply`。

---

### 第五步：密钥轮换、历史查询与锁屏自动 Pack

- **密钥轮换**：`shuttle_identity { "rotate": true }` 会重新生成 X25519 + Ed25519 密钥对，并把旧身份备份为 `~/.shuttle/identity.<timestamp>.json`。
- **交接历史**：`shuttle_history { "limit": 20, "direction": "pack" }` 查询 `~/.shuttle/history.jsonl`（绝不包含私钥、口令或明文对话）。
- **只看上下文不导入**：`shuttle_context { "bundle_path": "..." }` 仅在内存中验签、解密并返回 Markdown 对话、留言和 Git 状态。
- **锁屏自动 pack**：项目不内置常驻守护进程，Windows / macOS / Linux 的系统级触发器配方见 [`docs/TRIGGERS.md`](./docs/TRIGGERS.md)。

---

## MCP 工具速查

| 工具名 | 作用 | 关键参数 |
|---|---|---|
| `shuttle_pack` | 导出、归一化、压缩、签名并加密会话交接包 | `agent`, `session_id?`, `session_file?`, `project_dir?`, `note?`, `encrypt_to_contact?`, `encrypt_to?`, `passphrase?`, `summarize_old?` |
| `shuttle_serve` | 启动局域网一次性 HTTP 下载链接（128-bit 令牌）并返回 ASCII / SVG 二维码 | `bundle_path`, `port?`, `ttl_minutes?` |
| `shuttle_receive` | 从一次性 URL 下载交接包，验签、解密并按目标 Agent 导入 | `url`, `target_agent`, `project_dir?`, `apply?`, `apply_diff?`, `passphrase?` |
| `shuttle_unpack` | 解包本地交接包（路径映射、Git 检查、可选导入） | `bundle_path`, `target_agent`, `project_dir?`, `apply?`, `apply_diff?`, `passphrase?` |
| `shuttle_context` | 返回归一化 Markdown 对话、留言、Git 状态及验签结果 | `bundle_path`, `passphrase?` |
| `shuttle_identity` | 查看本机公钥与指纹，或 `rotate: true` 轮换密钥并备份 | `rotate?` |
| `shuttle_contacts` | 管理受信任设备联系人（`add` / `list` / `remove`） | `action`, `name?`, `public_key?`, `sign_public_key?` |
| `shuttle_pair` | 用配对码快速建立信任，无需手动核对指纹（`create`/`accept` 离线 `SS1-...`；`host`/`join` 局域网双向配对） | `action`, `code?`, `name?`, `url?`, `pair_code?`, `ttl_minutes?` |
| `shuttle_list` | 列出指定 Agent 最近的本地 session | `agent` |
| `shuttle_send_relay` | 上传加密信封到中转服务（不可达时自动加入离线队列） | `bundle_path`, `relay_url`, `ttl_minutes?` |
| `shuttle_fetch_relay` | 使用 8 位一次性取件码从中转服务取回并解包 | `code`, `relay_url`, `target_agent`, `project_dir?`, `apply?`, `apply_diff?`, `passphrase?` |
| `shuttle_outbox` | 查看、重试或移除离线待发队列项 | `action?`, `id?` |
| `shuttle_history` | 查询 `~/.shuttle/history.jsonl` 交接元数据 | `limit?`, `direction?`, `agent?` |

## Agent 兼容性

| Agent | 导出方式 | 导入方式 | 冒烟测试 | 真机验证 |
|---|---|---|---|---|
| `opencode` | `opencode session export`（1.x 回退 `opencode export`）+ SQLite 子会话树 | `opencode session import`（主+子会话） | 已通过 | 待真机验证 |
| `claude-code` | `~/.claude/projects/**/*.jsonl` | 写回 JSONL 并提示 `claude --resume <id>` | 已通过 | 待真机验证 |
| `codex` | `~/.codex/sessions/**/*.jsonl` | 写回 JSONL 并提示 `codex resume <id>` | 已通过 | 待真机验证 |
| `dsh` | `~/.dsh/sessions/**/*.jsonl` 或 `session_file` | `DSH_SHUTTLE_CLI` 或归一化 Markdown 兜底 | 已通过 | 待真机验证（含鸿蒙 dsh-Go） |
| `antigravity` | `~/.gemini/antigravity/brain/**` 或 `session_file` | 归一化 Markdown 兜底 | 已通过 | 待真机验证 |
| `gemini-cli` | `~/.gemini/tmp/**` 或 `session_file` | 归一化 Markdown 兜底 | 已通过 | 待真机验证 |
| `qwen-code` | `~/.qwen/sessions/**` 或 `session_file` | 归一化 Markdown 兜底 | 已通过 | 待真机验证 |
| `generic` | `session_file` | 归一化 Markdown 兜底 | 已通过 | — |

## 安全原则

- 私钥仅存放于 `~/.shuttle/identity.json`（`0600`），永不出现在工具返回值、日志、bundle 或历史记录中。
- 加密信封在**解密前**先做 Ed25519 验签：未知发送方明确警告，篡改密文或签名直接拒绝。
- 中转服务强制校验 `shuttle_encrypted === 1`，取件后立即删除。
- 所有外部命令均通过 `execFileSync` 数组参数调用，不拼接 shell 字符串。
- 完整威胁模型与漏洞上报流程见 [`SECURITY.md`](./SECURITY.md)。

## 文档索引

- [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) — 模块边界、E2EE 交接时序图、双层适配与降级策略
- [`docs/PROTOCOL.md`](./docs/PROTOCOL.md) — Bundle v1、加密信封 v1、Ed25519 签名与 Relay HTTP API 规范
- [`docs/TRIGGERS.md`](./docs/TRIGGERS.md) — Windows / macOS / Linux 锁屏自动 pack 触发器配方
- [`session-shuttle/SPEC.md`](./session-shuttle/SPEC.md) — 原始完整实现规格说明
- [`CHANGELOG.md`](./CHANGELOG.md) — 版本变更记录
- [`README.en.md`](./README.en.md) — English Documentation

## 路线图

- [x] **阶段 A** — 信任层：联系人、公钥指纹、Ed25519 签名验签、密钥轮换
- [x] **阶段 B** — 体验无缝化：内置 QR 码、`path_map`、Git 检查与可选 `apply_diff`、OpenCode SQLite 子会话树、gzip 压缩
- [x] **阶段 C** — 跨网络：单文件加密中转、8 位一次性取件码、离线队列
- [x] **阶段 D（核心）** — Claude Code / Codex / DSH 原生导入适配器与多 Agent 归一化
- [ ] **阶段 D（验收）** — 各家 Agent 真机 `resume` / 续聊验证记录
- [ ] **阶段 E** — npm 发布 `session-shuttle-mcp`、提交 MCP 注册表、鸿蒙 dsh-Go 真机验证

## 参与贡献与许可证

欢迎提交 Issue 或 PR！提交前请阅读 [`CONTRIBUTING.md`](./CONTRIBUTING.md) 与 [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md)。

本项目基于 [MIT License](./LICENSE) 开源。