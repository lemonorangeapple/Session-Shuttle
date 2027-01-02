#!/usr/bin/env node
import readline from 'node:readline';
import {
  SUPPORTED_AGENTS,
  fetchRelay,
  getBundleContext,
  getHistory,
  listSessions,
  listWorkspaces,
  manageOutbox,
  packSession,
  pairDevice,
  receiveBundle,
  sendRelay,
  serveBundle,
  syncPull,
  syncPush,
  unpackBundleWithWorkspace,
} from './core.mjs';
import { getPublicIdentity, manageContacts } from './crypto.mjs';
import { PROMPTS, getPrompt, installSlashCommands } from './prompts.mjs';

const SERVER_INFO = {
  name: 'session-shuttle-mcp',
  version: '0.2.0',
};

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'shuttle_workspaces',
    description: '按工作区目录完整聚合本机各 Agent（OpenCode V2/V1 SQLite / Claude Code / Codex state_*.sqlite+rollout / DSH v4 zstd+SQLite）的会话与 Git 状态，避免截断遗漏工作区',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['all', ...SUPPORTED_AGENTS], description: '可选：筛选特定 agent（默认 all）' },
        project_dir: { type: 'string', description: '可选：仅查看指定工作区目录的会话' },
        db_path: { type: 'string', description: '可选：显式指定 SQLite 数据库路径' },
        limit: { type: 'number', description: '可选：返回工作区数量上限（默认 50）' },
      },
    },
  },
  {
    name: 'shuttle_sync_push',
    description: '工作区+会话一键同步发送：自动匹配指定工作区最新会话（或指定 agent/session_id），连同整个项目（SHP1 加密归档/git-bundle）一并打包并通过局域网 QR、加密中转或本地产物发送',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: '必填：要同步的工作区目录' },
        agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '可选：指定源 agent（省略则自动选择该工作区最新会话所属 agent）' },
        session_id: { type: 'string', description: '可选：指定 session ID（省略则自动选择该工作区最新会话）' },
        session_file: { type: 'string', description: '可选：直接指定会话文件' },
        db_path: { type: 'string', description: '可选：显式指定源 SQLite 数据库路径' },
        note: { type: 'string', description: '可选：给接手方的留言' },
        transport: { type: 'string', enum: ['lan', 'relay', 'local'], description: '可选：传输方式（默认 lan 一次性二维码；可选 relay / local）' },
        include_project: { type: 'string', enum: ['archive', 'full', 'git-bundle', 'none'], description: '可选：整个工作区压缩打包模式（默认 archive 压缩 .tar.gz 并排除缓存/敏感文件；full 全量压缩工作区含构建产物与被忽略文件；git-bundle 保留完整 Git 历史；none 仅传会话）' },
        include_git: { type: 'boolean', description: '可选：archive/full 模式下是否保留 .git/（默认 true）' },
        exclude: { type: 'array', items: { type: 'string' }, description: '可选：额外忽略规则' },
        include_secrets: { type: 'boolean', description: '可选：是否包含敏感文件（默认 false；开启时必须加密）' },
        respect_gitignore: { type: 'boolean', description: '可选：archive 模式下是否遵循根目录 .gitignore（默认 true；full 模式自动忽略此项）' },
        encrypt_to: { type: 'string', description: '可选：接收方 X25519 公钥' },
        encrypt_to_contact: { type: 'string', description: '可选：已配对联系人名称' },
        passphrase: { type: 'string', description: '可选：口令加密' },
        summarize_old: { type: 'boolean', description: '可选：截断早期长 tool 输出' },
        relay_url: { type: 'string', description: 'transport="relay" 时必填：中转服务器地址' },
        port: { type: 'number', description: '可选：lan 监听端口' },
        ttl_minutes: { type: 'number', description: '可选：链接/取件码有效期（分钟，默认 30）' },
      },
      required: ['project_dir'],
    },
  },
  {
    name: 'shuttle_sync_pull',
    description: '工作区+会话一键同步接收并原生导入：拉取、验签解密、还原整个项目到 target_dir，并直接写入目标 Agent 原生存储（OpenCode SQLite / DSH-Go v4 zstd+workspace.json / Codex rollout+state SQLite / Claude Code JSONL）',
    inputSchema: {
      type: 'object',
      properties: {
        target_dir: { type: 'string', description: '目标工作区目录（解压项目并绑定导入的会话到此目录）' },
        project_dir: { type: 'string', description: '可选：target_dir 的兼容别名' },
        db_path: { type: 'string', description: '可选：显式指定目标 SQLite 数据库路径（如 opencode.db / state_5.sqlite / sessions.sqlite）' },
        url: { type: 'string', description: '来源一：局域网一次性链接（自动跟随拉取项目流）' },
        workspace_url: { type: 'string', description: '可选：显式指定项目流 URL' },
        code: { type: 'string', description: '来源二：8 位中转会话取件码' },
        workspace_code: { type: 'string', description: '可选：8 位中转项目取件码' },
        relay_url: { type: 'string', description: '使用 code 时必填：中转服务器地址' },
        bundle_path: { type: 'string', description: '来源三：本地交接包路径' },
        workspace_path: { type: 'string', description: '可选：本地伴生 .project.shuttle.bin 路径' },
        target_agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '可选：目标 agent（默认与源会话相同）' },
        overwrite: { type: 'boolean', description: '可选：target_dir 非空时是否允许覆盖解包（默认 false）' },
        apply_diff: { type: 'boolean', description: '可选：若无项目包但含 git.diff，是否应用 diff（默认 false）' },
        passphrase: { type: 'string', description: '可选：口令解密' },
        write_handoff: { type: 'boolean', description: '可选：仅在需要额外生成 .shuttle/handoff.md 文档时设为 true（默认 false）' },
      },
      required: ['target_dir'],
    },
  },
  {
    name: 'shuttle_pack',
    description: '打包指定 agent 的 session 为交接包并写入 ~/.shuttle/outbox/（支持公钥/联系人/口令端到端加密与 Ed25519 签名、>1MB 自动 gzip 压缩、可选随包将整个工作区压缩为独立 SHP1 加密流）',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '源 agent 类型' },
        session_id: { type: 'string', description: '可选：session ID' },
        session_file: { type: 'string', description: '可选：直接指定 session 文件路径' },
        project_dir: { type: 'string', description: '可选：项目目录（匹配工作区会话并采集 git 状态；启用 include_project 时必传）' },
        db_path: { type: 'string', description: '可选：显式指定源 SQLite 数据库路径' },
        note: { type: 'string', description: '可选：给接手方的留言' },
        encrypt_to: { type: 'string', description: '可选：接收方 X25519 公钥（base64 SPKI DER）' },
        encrypt_to_contact: { type: 'string', description: '可选：本地联系人名称（优先从 contacts.json 解析公钥）' },
        passphrase: { type: 'string', description: '可选：口令加密模式' },
        summarize_old: { type: 'boolean', description: '可选：是否截断早期消息中的长 tool 输出' },
        include_project: { type: 'string', enum: ['none', 'archive', 'full', 'git-bundle'], description: '可选：是否压缩打包整个工作区（默认 none；archive 压缩 .tar.gz 排除缓存；full 全量压缩工作区；git-bundle 保留完整 Git 历史与改动）' },
        include_git: { type: 'boolean', description: '可选：archive/full 模式下是否保留 .git/ 目录（默认 true）' },
        exclude: { type: 'array', items: { type: 'string' }, description: '可选：额外的项目忽略 glob 模式' },
        include_secrets: { type: 'boolean', description: '可选：是否允许打包 .env/*.pem 等敏感文件（默认 false；开启时强制要求加密）' },
        respect_gitignore: { type: 'boolean', description: '可选：archive 模式下是否遵循根目录 .gitignore（默认 true；full 模式自动忽略此项）' },
      },
      required: ['agent'],
    },
  },
  {
    name: 'shuttle_serve',
    description: '为交接包（及伴生项目密文包）启动局域网一次性 HTTP 下载链接（128-bit 令牌，下载一次即失效），同时返回 ASCII 二维码和 SVG data URL',
    inputSchema: {
      type: 'object',
      properties: {
        bundle_path: { type: 'string', description: '交接包文件路径' },
        workspace_path: { type: 'string', description: '可选：显式指定伴生 .project.shuttle.bin 路径（默认自动探测同目录同名文件）' },
        port: { type: 'number', description: '可选：监听端口（默认 0 随机端口）' },
        ttl_minutes: { type: 'number', description: '可选：有效期（分钟，默认 30）' },
      },
      required: ['bundle_path'],
    },
  },
  {
    name: 'shuttle_receive',
    description: '从一次性 URL 下载交接包（自动跟随下载伴生项目密文流）到 ~/.shuttle/inbox/，验签、解密并直接导入目标 agent 原生存储',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '一次性下载链接' },
        workspace_url: { type: 'string', description: '可选：项目密文流下载链接（默认自动读取响应头 X-Shuttle-Workspace-Url）' },
        target_agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '可选：目标 agent 类型（默认与源会话相同）' },
        project_dir: { type: 'string', description: '可选：本机项目目录（用于 git 一致性检查；未指定 extract_dir 时也作为解包目标）' },
        extract_dir: { type: 'string', description: '可选：项目归档解包目标目录（默认拒绝覆盖非空目录）' },
        db_path: { type: 'string', description: '可选：显式指定目标 SQLite 数据库路径' },
        overwrite: { type: 'boolean', description: '可选：目标目录非空时是否允许覆盖解包（默认 false）' },
        apply: { type: 'boolean', description: '可选：是否实际执行导入及项目解包' },
        apply_diff: { type: 'boolean', description: '可选：是否在 apply=true 时同时 git apply 未提交 diff（默认 false）' },
        passphrase: { type: 'string', description: '可选：口令解密模式' },
        write_handoff: { type: 'boolean', description: '可选：仅在需要额外生成 .shuttle/handoff.md 文档时设为 true（默认 false）' },
      },
      required: ['url'],
    },
  },
  {
    name: 'shuttle_unpack',
    description: '解包本地交接包及伴生项目密文流（验签、解密、自动路径映射、git 一致性检查、安全解包，可选直接导入目标 agent 原生存储）',
    inputSchema: {
      type: 'object',
      properties: {
        bundle_path: { type: 'string', description: '本地交接包路径' },
        workspace_path: { type: 'string', description: '可选：显式指定 .project.shuttle.bin 路径' },
        target_agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '可选：目标 agent 类型（默认与源会话相同）' },
        project_dir: { type: 'string', description: '可选：本机项目目录（用于 git 一致性检查；未指定 extract_dir 时也作为解包目标）' },
        extract_dir: { type: 'string', description: '可选：项目归档解包目标目录' },
        db_path: { type: 'string', description: '可选：显式指定目标 SQLite 数据库路径' },
        overwrite: { type: 'boolean', description: '可选：目标目录非空时是否允许覆盖解包（默认 false）' },
        apply: { type: 'boolean', description: '可选：是否实际执行导入及项目解包' },
        apply_diff: { type: 'boolean', description: '可选：是否在 apply=true 时同时 git apply 未提交 diff（默认 false）' },
        passphrase: { type: 'string', description: '可选：口令解密模式' },
        write_handoff: { type: 'boolean', description: '可选：仅在需要额外生成 .shuttle/handoff.md 文档时设为 true（默认 false）' },
      },
      required: ['bundle_path'],
    },
  },
  {
    name: 'shuttle_context',
    description: '返回交接包的归一化 markdown 对话上下文、留言、git 状态、项目归档摘要及验签结果',
    inputSchema: {
      type: 'object',
      properties: {
        bundle_path: { type: 'string', description: '本地交接包路径' },
        passphrase: { type: 'string', description: '可选：口令解密模式' },
      },
      required: ['bundle_path'],
    },
  },
  {
    name: 'shuttle_identity',
    description: '生成或查看本机 X25519 加密公钥、Ed25519 签名公钥与指纹；支持 rotate=true 轮换密钥并备份旧身份',
    inputSchema: {
      type: 'object',
      properties: {
        rotate: { type: 'boolean', description: '可选：为 true 时重新生成密钥并备份旧 identity.json' },
      },
    },
  },
  {
    name: 'shuttle_list',
    description: '列出指定 agent（或全部 agent）最近的 session，含工作区路径、标题摘要、消息数与更新时间',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['all', ...SUPPORTED_AGENTS], description: '可选：agent 类型（默认 all）' },
        project_dir: { type: 'string', description: '可选：仅列出指定工作区的会话' },
        limit: { type: 'number', description: '可选：返回条数（默认 30）' },
      },
    },
  },
  {
    name: 'shuttle_contacts',
    description: '管理设备联系人（add / list / remove），保存名称到公钥与指纹映射于 ~/.shuttle/contacts.json',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'remove'], description: '操作类型' },
        name: { type: 'string', description: '联系人名称（add/remove 必填）' },
        public_key: { type: 'string', description: 'X25519 公钥 base64（add 必填）' },
        sign_public_key: { type: 'string', description: '可选：Ed25519 签名公钥 base64（用于验签）' },
      },
      required: ['action'],
    },
  },
  {
    name: 'shuttle_pair',
    description: '使用配对码快速建立设备信任（无需手动核对指纹）：create/accept 生成或接受离线 SS1-... 配对码（自带 SHA-256 校验）；host/join 开启或加入一次性局域网双向配对（8 位配对码加密交换密钥，一步互加联系人）',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'accept', 'host', 'join'], description: '配对动作：create / accept（离线配对码）或 host / join（局域网双向配对）' },
        code: { type: 'string', description: 'accept/join 使用：SS1-... 离线配对码或 shuttle://pair?... 配对链接' },
        name: { type: 'string', description: '可选：本机名称（create/host/join）或联系人别名（accept）' },
        url: { type: 'string', description: '可选：join 时的局域网配对 URL' },
        pair_code: { type: 'string', description: '可选：join 时的 8 位局域网配对码' },
        port: { type: 'number', description: '可选：host 监听端口（默认 0 随机端口）' },
        ttl_minutes: { type: 'number', description: '可选：host 有效期（分钟，默认 10）' },
      },
      required: ['action'],
    },
  },
  {
    name: 'shuttle_send_relay',
    description: '将已加密的交接包（及伴生 SHP1 项目密文流）上传到中转服务器并返回一次性取件码；不可达时自动加入离线队列',
    inputSchema: {
      type: 'object',
      properties: {
        bundle_path: { type: 'string', description: '已加密交接包路径' },
        workspace_path: { type: 'string', description: '可选：显式指定已加密 .project.shuttle.bin 路径（默认自动探测）' },
        relay_url: { type: 'string', description: '中转服务器地址（如 https://relay.example.com）' },
        ttl_minutes: { type: 'number', description: '可选：过期时间（分钟）' },
      },
      required: ['bundle_path', 'relay_url'],
    },
  },
  {
    name: 'shuttle_fetch_relay',
    description: '通过取件码从中转服务器下载加密交接包（及可选的项目密文流）并解包/导入',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '8 位会话取件码' },
        workspace_code: { type: 'string', description: '可选：8 位项目密文流取件码（由 shuttle_send_relay 返回）' },
        relay_url: { type: 'string', description: '中转服务器地址' },
        target_agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '可选：目标 agent 类型（默认与源会话相同）' },
        project_dir: { type: 'string', description: '可选：本机项目目录' },
        extract_dir: { type: 'string', description: '可选：项目归档解包目标目录' },
        overwrite: { type: 'boolean', description: '可选：目标目录非空时是否允许覆盖解包（默认 false）' },
        apply: { type: 'boolean', description: '可选：是否实际执行导入及项目解包' },
        apply_diff: { type: 'boolean', description: '可选：是否在 apply=true 时应用未提交 diff' },
        passphrase: { type: 'string', description: '可选：口令解密模式' },
        write_handoff: { type: 'boolean', description: '可选：回退/说明模式下是否写入 .shuttle/handoff.md（默认 true）' },
      },
      required: ['code', 'relay_url'],
    },
  },
  {
    name: 'shuttle_outbox',
    description: '查看、重试或移除离线队列中待发送到中转服务器的交接包',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'retry', 'remove'], description: '操作类型（默认 list）' },
        id: { type: 'string', description: '可选：队列项 ID（remove 必填，retry 可选）' },
      },
    },
  },
  {
    name: 'shuttle_history',
    description: '查看 ~/.shuttle/history.jsonl 中记录的交接历史（不包含私钥、口令或明文内容）',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '可选：返回条数（默认 20）' },
        direction: { type: 'string', enum: ['pack', 'unpack', 'receive'], description: '可选：按方向筛选' },
        agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '可选：按 agent 筛选' },
      },
    },
  },
  {
    name: 'shuttle_install_commands',
    description: '将内置的 5 个 MCP Prompts 斜杠命令（/shuttle-workspaces、/shuttle-push、/shuttle-pull、/shuttle-pair、/shuttle-status）一键写入目标 Agent 的 skills 目录（默认 DSH/dsh-Go 的 <DSH_HOME>/skills/），解决 DSH 不消费 MCP prompts 的问题；也支持 action="uninstall" 安全卸载',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['install', 'uninstall'], description: '可选：install（默认）或 uninstall' },
        target: { type: 'string', enum: ['dsh', 'claude-code', 'codex', 'opencode'], description: '可选：目标 agent（默认 dsh）' },
        target_dir: { type: 'string', description: '可选：自定义 skills 目录路径（覆盖默认目录）' },
        overwrite: { type: 'boolean', description: '可选：是否覆盖已存在的同名文件（默认 true）' },
      },
    },
  },
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'shuttle_workspaces':
      return await listWorkspaces(args);
    case 'shuttle_sync_push':
      return await syncPush(args);
    case 'shuttle_sync_pull':
      return await syncPull(args);
    case 'shuttle_pack':
      return await packSession(args);
    case 'shuttle_serve':
      return await serveBundle(args);
    case 'shuttle_receive':
      return await receiveBundle(args);
    case 'shuttle_unpack':
      return await unpackBundleWithWorkspace(args);
    case 'shuttle_context':
      return getBundleContext(args);
    case 'shuttle_identity':
      return getPublicIdentity({ rotate: Boolean(args.rotate) });
    case 'shuttle_list':
      return await listSessions(args.agent || 'all', { project_dir: args.project_dir || null, limit: args.limit });
    case 'shuttle_contacts':
      return manageContacts(args);
    case 'shuttle_pair':
      return await pairDevice(args);
    case 'shuttle_send_relay':
      return await sendRelay(args);
    case 'shuttle_fetch_relay':
      return await fetchRelay(args);
    case 'shuttle_outbox':
      return await manageOutbox(args);
    case 'shuttle_history':
      return getHistory(args);
    case 'shuttle_install_commands':
      return installSlashCommands(args);
    default:
      throw new Error(`未知工具：${name}`);
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      sendResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {}, prompts: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'prompts/list') {
      sendResult(id, { prompts: PROMPTS });
      return;
    }

    if (method === 'prompts/get') {
      try {
        const result = getPrompt(params?.name, params?.arguments || {});
        sendResult(id, result);
      } catch (err) {
        sendError(id, err?.code || -32602, err?.message ? String(err.message) : '无效的 prompt 参数');
      }
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const result = await callTool(toolName, toolArgs);
        sendResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        });
      } catch (err) {
        sendResult(id, {
          isError: true,
          content: [{ type: 'text', text: err?.message ? String(err.message) : '工具执行失败' }],
        });
      }
      return;
    }

    sendError(id, -32601, `不支持的方法：${method}`);
  } catch (err) {
    sendError(id, -32603, err?.message ? String(err.message) : '内部错误');
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, 'JSON 解析失败');
    return;
  }
  handleMessage(parsed);
});
