# Session Shuttle MCP

> 本地优先、零运行时依赖、端到端加密的 AI 编程 Agent **Session 交接** MCP Server。
> 把电脑上干到一半的 session 无缝衔接到手机 dsh-Go（或另一台电脑）继续做，**不是远程遥控**（电脑可关机）。

## 特性

- **零运行时依赖**：仅使用 Node.js 内置模块（Node >= 18，OpenCode 子会话 SQLite 直读需支持 `node:sqlite` 的 Node 22+）。
- **端到端加密 & 签名**：
  - X25519 + HKDF-SHA256 + AES-256-GCM 公钥加密信封（或 scrypt 口令模式）。
  - Ed25519 签名与验签：自动识别本地联系人中的受信任设备，未知发送方明确警告，篡改密文或签名直接拒绝。
  - 联系人管理（`shuttle_contacts`）、公钥指纹核对、密钥轮换与备份（`shuttle_identity { rotate: true }`）。
- **无缝体验**：
  - `shuttle_serve` 局域网一次性 HTTP 下载链接（128-bit 令牌，下载一次即失效）+ 内置零依赖 QR 码（ASCII + SVG data URL）。
  - `path_map` 路径映射（兼容 Windows 反斜杠、JSON 转义双反斜杠、POSIX 正斜杠）。
  - git 一致性检查（一致 / 落后 / 领先 / 分叉 / dirty），默认不自动修改代码；仅在显式 `apply=true` 且 `apply_diff=true` 时执行 `git apply`。
  - OpenCode SQLite 子会话树递归打包与导入（探查 schema 失败时自动降级）。
  - 超过 1MB 自动 gzip 压缩；支持 `summarize_old` 截断早期长 tool 输出。
- **跨网络加密中转**：
  - 单文件自托管中转服务 [`src/relay.mjs`](./src/relay.mjs)，只存密文、8 位一次性取件码、过期自动失效。
  - 离线队列（`shuttle_outbox`）：中转不可达时自动留存队列，下次调用重试。
- **交接历史**：`~/.shuttle/history.jsonl` 与 `shuttle_history`（永不记录私钥、口令或明文内容）。

## 快速开始

### 1. 运行冒烟测试

```bash
cd session-shuttle
node test/smoke.mjs
# 输出: SMOKE PASS
```

### 2. 四家 Agent 一行接入配置

#### OpenCode (`~/.config/opencode/opencode.json`)

```json
{
  "mcp": {
    "session-shuttle": {
      "type": "local",
      "command": ["node", "/path/to/session-shuttle/src/server.mjs"]
    }
  }
}
```

#### Claude Code

```bash
claude mcp add session-shuttle -- node /path/to/session-shuttle/src/server.mjs
```

#### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.session-shuttle]
command = "node"
args = ["/path/to/session-shuttle/src/server.mjs"]
```

#### DSH / dsh-Go

在 MCP 配置中添加 stdio server：

```json
{
  "command": "node",
  "args": ["/path/to/session-shuttle/src/server.mjs"],
  "env": {
    "DSH_SHUTTLE_CLI": "/path/to/dsh-shuttle/lib/cli.js"
  }
}
```

发布到 npm 后，可将 `node /path/to/session-shuttle/src/server.mjs` 替换为 `npx -y session-shuttle-mcp`。

## 加密与配对工作流（配对码，无需手动核对指纹）

1. **局域网双向配对（同一 Wi-Fi，一步完成）**：
   - 电脑端：`shuttle_pair { action: "host", name: "desktop" }` → 得到 8 位配对码 / `pair_uri` 与二维码。
   - 手机端：`shuttle_pair { action: "join", code: "<pair_uri>", name: "phone" }`（或传 `url` + `pair_code`）→ 双方通过配对码加密交换公钥并自动互加联系人。
2. **离线 / 跨网络配对码**：
   - 电脑端：`shuttle_pair { action: "create", name: "desktop" }` → 得到自带 SHA-256 校验的 `SS1-...` 配对码（及二维码）。
   - 手机端：`shuttle_pair { action: "accept", code: "SS1-..." }` → 自动校验并添加联系人，同时返回 `reply_code` 供电脑端反向添加。
   > 高安全场景下仍可选用 `shuttle_identity` + `shuttle_contacts` 人工核对指纹。
3. 电脑打包：`shuttle_pack { agent: "opencode", project_dir: "...", encrypt_to_contact: "phone" }`。
4. 传输：
   - **局域网**：`shuttle_serve { bundle_path }` → 手机扫码后 `shuttle_receive`。
   - **跨网络**：先启动 `node src/relay.mjs --port 8787`，然后电脑 `shuttle_send_relay`，手机 `shuttle_fetch_relay`。
5. 密钥轮换：`shuttle_identity { rotate: true }` 会生成新密钥并将旧身份备份为 `~/.shuttle/identity.<timestamp>.json`。

## 路径映射配置 (`~/.shuttle/config.json`)

```json
{
  "path_map": [
    {
      "from": "C:\\Users\\dev\\repo",
      "to": "/home/dsh/repo"
    }
  ]
}
```

导入或查看上下文时，会自动替换 `raw`、`children[].raw`、`transcript_markdown` 中的字面量、JSON 转义双反斜杠及正斜杠路径。

## 自托管加密中转服务

```bash
node src/relay.mjs --port 8787 --host 0.0.0.0 --ttl 1800
```

- `POST /relay`：仅接受 `{ "shuttle_encrypted": 1, ... }` 密文信封，返回 `{ code, expires_at }`（明文请求会被 400 拒绝）。
- `GET /relay/:code`：返回原始密文并立即删除（一次性取件码，过期返回 404）。
- `GET /health`：健康检查。

## 锁屏自动 Pack 触发器说明（不内置守护进程）

### Windows 任务计划程序

1. 创建基本任务，触发器选择「在工作站锁定时」（或事件查看器 `Microsoft-Windows-Winlogon` ID `4800`）。
2. 操作选择运行脚本：`node -e "import('./src/core.mjs').then(m => m.packSession({ agent: 'opencode', project_dir: 'C:\\repo', encrypt_to_contact: 'phone' }))"`。

### macOS `launchd`

使用 `~/Library/LaunchAgents/com.shuttle.autopack.plist` 监听锁屏通知或定时执行上述 pack 命令（`StartInterval`），按需配合 `encrypt_to_contact` 避免明文落盘。

### Linux (`systemd` / `logind`)

通过 `dbus-monitor` 监听 `org.freedesktop.login1.Session.Lock` 信号触发单次 pack 脚本。

## Agent 兼容性表

| Agent | 导出 | 导入 | 自动化冒烟测试 | 真机验证状态 |
|---|---|---|---|---|
| `opencode` | `opencode session export`（1.x 回退 `opencode export`）+ SQLite 子会话树 | `opencode session import`（主+子） | 已通过（SQLite 子会话树与降级） | 待真机验证 |
| `claude-code` | `~/.claude/projects/**/*.jsonl` | 写回 JSONL 并返回 `claude --resume <id>` | 已通过（临时 `CLAUDE_HOME`） | 待真机验证 |
| `codex` | `~/.codex/sessions/**/*.jsonl` | 写回 JSONL 并返回 `codex resume <id>` | 已通过（临时 `CODEX_HOME`） | 待真机验证 |
| `dsh` | `~/.dsh/sessions/**/*.jsonl` 或 `session_file` | `DSH_SHUTTLE_CLI` 或归一化兜底 | 已通过（mock CLI 与兜底） | 待真机验证（含鸿蒙 dsh-Go） |
| `antigravity` | `~/.gemini/antigravity/brain/**` 或 `session_file` | 归一化 `transcript_markdown` | 已通过 | 待真机验证 |
| `gemini-cli` | `~/.gemini/tmp/**` 或 `session_file` | 归一化 `transcript_markdown` | 已通过 | 待真机验证 |
| `qwen-code` | `~/.qwen/sessions/**` 或 `session_file` | 归一化 `transcript_markdown` | 已通过 | 待真机验证 |
| `generic` | `session_file` | 归一化 `transcript_markdown` | 已通过 | — |

## 安全原则

- 私钥（`~/.shuttle/identity.json`）权限固定 `0600`，永不出现在工具返回值、日志、bundle 或历史记录中。
- 口令永不落盘、永不写入历史记录。
- 所有外部命令均通过 `execFileSync` 数组参数调用，不拼接 shell 字符串。
- 所有工具错误均以 MCP `isError: true` 中文文本返回，不向用户抛堆栈。
