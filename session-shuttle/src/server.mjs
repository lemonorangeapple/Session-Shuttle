#!/usr/bin/env node
import readline from 'node:readline';
import {
  SUPPORTED_AGENTS,
  fetchRelay,
  getBundleContext,
  getHistory,
  listSessions,
  manageOutbox,
  packSession,
  pairDevice,
  receiveBundle,
  sendRelay,
  serveBundle,
  unpackBundle,
} from './core.mjs';
import { getPublicIdentity, manageContacts } from './crypto.mjs';

const SERVER_INFO = {
  name: 'session-shuttle-mcp',
  version: '0.2.0',
};

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'shuttle_pack',
    description: '打包指定 agent 的 session 为交接包并写入 ~/.shuttle/outbox/（支持公钥/联系人/口令端到端加密与 Ed25519 签名，>1MB 自动 gzip 压缩）',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '源 agent 类型' },
        session_id: { type: 'string', description: '可选：session ID' },
        session_file: { type: 'string', description: '可选：直接指定 session 文件路径' },
        project_dir: { type: 'string', description: '可选：项目目录（用于采集 git 状态与 diff）' },
        note: { type: 'string', description: '可选：给接手方的留言' },
        encrypt_to: { type: 'string', description: '可选：接收方 X25519 公钥（base64 SPKI DER）' },
        encrypt_to_contact: { type: 'string', description: '可选：本地联系人名称（优先从 contacts.json 解析公钥）' },
        passphrase: { type: 'string', description: '可选：口令加密模式' },
        summarize_old: { type: 'boolean', description: '可选：是否截断早期消息中的长 tool 输出' },
      },
      required: ['agent'],
    },
  },
  {
    name: 'shuttle_serve',
    description: '为交接包启动局域网一次性 HTTP 下载链接（128-bit 令牌，下载一次即失效），同时返回 ASCII 二维码和 SVG data URL',
    inputSchema: {
      type: 'object',
      properties: {
        bundle_path: { type: 'string', description: '交接包文件路径' },
        port: { type: 'number', description: '可选：监听端口（默认 0 随机端口）' },
        ttl_minutes: { type: 'number', description: '可选：有效期（分钟，默认 30）' },
      },
      required: ['bundle_path'],
    },
  },
  {
    name: 'shuttle_receive',
    description: '从一次性 URL 下载交接包到 ~/.shuttle/inbox/，验签、解密并按目标 agent 解包/导入',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '一次性下载链接' },
        target_agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '目标 agent 类型' },
        project_dir: { type: 'string', description: '可选：本机项目目录（用于 git 一致性检查）' },
        apply: { type: 'boolean', description: '可选：是否实际执行导入' },
        apply_diff: { type: 'boolean', description: '可选：是否在 apply=true 时同时 git apply 未提交 diff（默认 false）' },
        passphrase: { type: 'string', description: '可选：口令解密模式' },
      },
      required: ['url', 'target_agent'],
    },
  },
  {
    name: 'shuttle_unpack',
    description: '解包本地交接包（验签、解密、路径映射、git 一致性检查，可选导入目标 agent）',
    inputSchema: {
      type: 'object',
      properties: {
        bundle_path: { type: 'string', description: '本地交接包路径' },
        target_agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '目标 agent 类型' },
        project_dir: { type: 'string', description: '可选：本机项目目录（用于 git 一致性检查）' },
        apply: { type: 'boolean', description: '可选：是否实际执行导入' },
        apply_diff: { type: 'boolean', description: '可选：是否在 apply=true 时同时 git apply 未提交 diff（默认 false）' },
        passphrase: { type: 'string', description: '可选：口令解密模式' },
      },
      required: ['bundle_path', 'target_agent'],
    },
  },
  {
    name: 'shuttle_context',
    description: '返回交接包的归一化 markdown 对话上下文、留言、git 状态及验签结果',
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
    description: '列出指定 agent 最近的 session',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: SUPPORTED_AGENTS, description: 'agent 类型' },
      },
      required: ['agent'],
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
    description: '将已加密的交接包上传到中转服务器并返回 8 位一次性取件码；不可达时自动加入离线队列',
    inputSchema: {
      type: 'object',
      properties: {
        bundle_path: { type: 'string', description: '已加密交接包路径' },
        relay_url: { type: 'string', description: '中转服务器地址（如 https://relay.example.com）' },
        ttl_minutes: { type: 'number', description: '可选：过期时间（分钟）' },
      },
      required: ['bundle_path', 'relay_url'],
    },
  },
  {
    name: 'shuttle_fetch_relay',
    description: '通过 8 位取件码从中转服务器下载加密交接包并解包/导入',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', description: '8 位取件码' },
        relay_url: { type: 'string', description: '中转服务器地址' },
        target_agent: { type: 'string', enum: SUPPORTED_AGENTS, description: '目标 agent 类型' },
        project_dir: { type: 'string', description: '可选：本机项目目录' },
        apply: { type: 'boolean', description: '可选：是否实际执行导入' },
        apply_diff: { type: 'boolean', description: '可选：是否在 apply=true 时应用未提交 diff' },
        passphrase: { type: 'string', description: '可选：口令解密模式' },
      },
      required: ['code', 'relay_url', 'target_agent'],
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
];

async function callTool(name, args = {}) {
  switch (name) {
    case 'shuttle_pack':
      return await packSession(args);
    case 'shuttle_serve':
      return await serveBundle(args);
    case 'shuttle_receive':
      return await receiveBundle(args);
    case 'shuttle_unpack':
      return unpackBundle(args);
    case 'shuttle_context':
      return getBundleContext(args);
    case 'shuttle_identity':
      return getPublicIdentity({ rotate: Boolean(args.rotate) });
    case 'shuttle_list':
      return await listSessions(args.agent);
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
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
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
