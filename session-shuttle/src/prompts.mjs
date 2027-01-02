import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROMPTS = [
  {
    name: 'shuttle-workspaces',
    description: '列出本机所有 Agent 的工作区、会话数、子会话数、存储后端与 Git 状态，方便选择要同步的工作区',
    arguments: [
      {
        name: 'agent',
        description: '可选：筛选特定 agent（all / opencode / claude-code / codex / dsh）',
        required: false,
      },
      {
        name: 'project_dir',
        description: '可选：仅查看指定工作区目录',
        required: false,
      },
    ],
  },
  {
    name: 'shuttle-push',
    description: '将选定工作区连同对应会话压缩并加密推送（默认 archive .tar.gz + 局域网二维码；支持 full 全量压缩 / git-bundle / relay 中转）',
    arguments: [
      {
        name: 'project_dir',
        description: '可选：要推送的工作区目录（省略则先调用 shuttle_workspaces 让用户选择）',
        required: false,
      },
      {
        name: 'transport',
        description: '可选：传输方式（lan / relay / local，默认 lan）',
        required: false,
      },
      {
        name: 'include_project',
        description: '可选：工作区压缩模式（archive / full / git-bundle / none，默认 archive）',
        required: false,
      },
      {
        name: 'contact',
        description: '可选：已配对联系人名称（用于端到端加密）',
        required: false,
      },
      {
        name: 'relay_url',
        description: '可选：transport="relay" 时必填的中转服务地址',
        required: false,
      },
      {
        name: 'note',
        description: '可选：给接手方的留言',
        required: false,
      },
    ],
  },
  {
    name: 'shuttle-pull',
    description: '接收加密工作区与会话，解压还原后直接写入目标 Agent 原生存储（OpenCode SQLite / DSH-Go v4 zstd / Codex state SQLite / Claude Code JSONL）',
    arguments: [
      {
        name: 'source',
        description: '可选：局域网 URL、8 位中转取件码，或本地 bundle_path',
        required: false,
      },
      {
        name: 'target_dir',
        description: '可选：解压还原并绑定会话的目标工作区目录',
        required: false,
      },
      {
        name: 'target_agent',
        description: '可选：目标 agent（opencode / dsh / codex / claude-code；默认与源会话相同）',
        required: false,
      },
      {
        name: 'relay_url',
        description: '可选：使用中转取件码时必填的中转地址',
        required: false,
      },
      {
        name: 'workspace_code',
        description: '可选：使用中转时的 8 位项目包取件码',
        required: false,
      },
    ],
  },
  {
    name: 'shuttle-pair',
    description: '使用配对码快速建立双端信任（局域网双向配对 host/join 或离线配对码 create/accept），无需手动核对公钥指纹',
    arguments: [
      {
        name: 'mode',
        description: '可选：host / join / create / accept（默认根据是否提供 code 自动判断）',
        required: false,
      },
      {
        name: 'code',
        description: '可选：SS1-... 离线配对码或 shuttle://pair?... 局域网配对链接',
        required: false,
      },
      {
        name: 'name',
        description: '可选：本机名称或联系人别名',
        required: false,
      },
    ],
  },
  {
    name: 'shuttle-status',
    description: '查看本机 Session Shuttle 身份指纹、已配对联系人、离线待发队列与最近交接历史（绝不输出私钥或口令）',
    arguments: [],
  },
];

function buildPromptText(name, args = {}) {
  if (name === 'shuttle-workspaces') {
    const agent = args.agent || 'all';
    const filter = args.project_dir ? `，project_dir: "${args.project_dir}"` : '';
    return [
      `请执行 Session Shuttle 工作区扫描工作流：`,
      `1. 调用 \`shuttle_workspaces\`（参数：agent: "${agent}"${filter}）。`,
      `2. 用简洁表格展示所有发现的工作区：目录、所属 Agent、存储后端（如 sqlite:v2 / dsh:v4:zstd / codex:rollout+sqlite）、顶层会话数、子会话数、Git 分支/dirty 状态、最近更新时间。`,
      `3. 询问用户要推送哪一个工作区（以及是否需要 \`archive\` / \`full\` / \`git-bundle\` 压缩模式）。`,
    ].join('\n');
  }

  if (name === 'shuttle-push') {
    const lines = [
      `请执行 Session Shuttle「工作区压缩 + 会话加密推送」工作流：`,
      args.project_dir
        ? `1. 目标工作区：\`${args.project_dir}\`。`
        : `1. 未指定 \`project_dir\`，请先调用 \`shuttle_workspaces\` 列出可用工作区，让用户选择后再继续。`,
      args.contact
        ? `2. 加密联系人：\`${args.contact}\`。`
        : `2. 先调用 \`shuttle_contacts(action="list")\` 检查已配对联系人；若无联系人，先引导用户使用 \`shuttle_pair\` 配对或改用临时口令 \`passphrase\`。`,
      `3. 调用 \`shuttle_sync_push\`：`,
      `   - \`transport\`: "${args.transport || 'lan'}"`,
      `   - \`include_project\`: "${args.include_project || 'archive'}"（默认压缩 .tar.gz 并排除缓存/敏感文件；如需全量含构建产物可改用 "full"）`,
      ...(args.relay_url ? [`   - \`relay_url\`: "${args.relay_url}"`] : []),
      ...(args.note ? [`   - \`note\`: "${args.note}"`] : []),
      `4. 完成后清晰展示：`,
      `   - 局域网模式：\`url\` 与 \`qr_ascii\` 二维码，并提醒**切勿用 curl 试探一次性下载链接**（下载一次即失效）。`,
      `   - 中转模式：\`code\` 与 \`workspace_code\`（以及 \`expires_at\`）。`,
      `5. 绝不要读取或输出私钥（identity.json）或明文口令。`,
    ];
    return lines.join('\n');
  }

  if (name === 'shuttle-pull') {
    const lines = [
      `请执行 Session Shuttle「接收工作区 + 原生直写导入」工作流：`,
      args.source
        ? `1. 同步来源：\`${args.source}\`（自动识别 http URL / 8 位中转码 / 本地文件路径）。`
        : `1. 先向用户确认同步来源：局域网一次性 URL、中转 8 位取件码（需同时提供 relay_url 和可选 workspace_code），或本地 bundle_path。`,
      args.target_dir
        ? `2. 目标工作区目录：\`${args.target_dir}\`。`
        : `2. 向用户确认解压并绑定会话的目标工作区目录 \`target_dir\`。`,
      `3. 调用 \`shuttle_sync_pull\`（${[
        args.target_agent ? `target_agent: "${args.target_agent}"` : 'target_agent 默认与源会话相同',
        args.relay_url ? `relay_url: "${args.relay_url}"` : null,
        args.workspace_code ? `workspace_code: "${args.workspace_code}"` : null,
      ].filter(Boolean).join('，')}）：`,
      `   - 默认直接写入目标 Agent 原生存储（OpenCode SQLite V2/V1、DSH-Go v4 分帧 zstd + workspace.json、Codex rollout + state_*.sqlite、Claude Code JSONL），默认不生成 \`.shuttle/handoff.md\`。`,
      `   - 若在 DSH-Go 子沙箱环境中遇到 \`HOME\` 重定向导致解密失败，提醒或使用 \`HOME=/root\` 执行。`,
      `   - **不要先用 curl 试探一次性局域网链接**。`,
      `4. 完成后汇报：验签结果、解压目录、原生导入模式与 \`session_id\`、恢复命令（若目标为 DSH-Go，提醒重启 DSH-Go 使新会话生效）。`,
    ];
    return lines.join('\n');
  }

  if (name === 'shuttle-pair') {
    const mode = args.mode || (args.code ? (String(args.code).startsWith('shuttle://pair') ? 'join' : 'accept') : 'host');
    return [
      `请执行 Session Shuttle 设备配对工作流（免手动核对公钥指纹）：`,
      `1. 调用 \`shuttle_pair\`（action: "${mode}"${args.code ? `, code: "${args.code}"` : ''}${args.name ? `, name: "${args.name}"` : ''}）。`,
      `2. 局域网双向配对（host/join）：把返回的 \`pair_uri\`（或 \`url\` + 8 位 \`pair_code\`）及二维码发给对方即可一步互加联系人。`,
      `3. 离线配对码（create/accept）：把 \`SS1-...\` 配对码发给对方执行 \`accept\`，并将 \`reply_code\` 回传完成双向配对。`,
      `4. 绝不要输出 \`identity.json\` 中的私钥。`,
    ].join('\n');
  }

  if (name === 'shuttle-status') {
    return [
      `请检查并汇总当前 Session Shuttle 状态：`,
      `1. 调用 \`shuttle_identity\` 获取本机公钥指纹（绝不读取或打印私钥）。`,
      `2. 调用 \`shuttle_contacts(action="list")\` 查看已配对联系人。`,
      `3. 调用 \`shuttle_outbox(action="list")\` 查看离线待发队列。`,
      `4. 调用 \`shuttle_history(limit=10)\` 查看最近 10 条交接记录。`,
      `5. 用简洁中文清单汇总输出。`,
    ].join('\n');
  }

  const err = new Error(`未知提示词 / 斜杠命令：${name}`);
  err.code = -32602;
  throw err;
}

export function getPrompt(name, args = {}) {
  const def = PROMPTS.find((p) => p.name === name);
  if (!def) {
    const err = new Error(`未知提示词 / 斜杠命令：${name}`);
    err.code = -32602;
    throw err;
  }
  return {
    description: def.description,
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: buildPromptText(name, args),
        },
      },
    ],
  };
}

const GENERATED_MARKER = '<!-- generated-by: session-shuttle-mcp -->';

function resolveSkillsDir(target, targetDir) {
  if (targetDir) return path.resolve(targetDir);
  if (target === 'dsh') {
    return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'skills');
  }
  if (target === 'claude-code') {
    return path.join(process.env.CLAUDE_HOME || path.join(os.homedir(), '.claude'), 'skills');
  }
  if (target === 'codex') {
    return path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'skills');
  }
  if (target === 'opencode') {
    return path.join(process.env.OPENCODE_CONFIG_DIR || path.join(os.homedir(), '.config', 'opencode'), 'skills');
  }
  throw new Error(`不支持的目标 agent：${target}（可选：dsh / claude-code / codex / opencode）`);
}

function renderSkillMarkdown(promptDef) {
  const body = buildPromptText(promptDef.name, {});
  const argsSection =
    Array.isArray(promptDef.arguments) && promptDef.arguments.length > 0
      ? [
          '',
          '## 可选参数（在对话中直接说明即可）',
          ...promptDef.arguments.map((a) => `- \`${a.name}\`：${a.description}`),
        ].join('\n')
      : '';
  return [
    '---',
    `name: ${promptDef.name}`,
    `description: ${JSON.stringify(promptDef.description)}`,
    '---',
    '',
    GENERATED_MARKER,
    '',
    `# /${promptDef.name}`,
    '',
    body,
    argsSection,
    '',
  ].join('\n');
}

export function installSlashCommands({
  action = 'install',
  target = 'dsh',
  target_dir = null,
  overwrite = true,
} = {}) {
  if (action !== 'install' && action !== 'uninstall') {
    throw new Error(`不支持的 action：${action}（可选：install / uninstall）`);
  }
  if (!['dsh', 'claude-code', 'codex', 'opencode'].includes(target)) {
    throw new Error(`不支持的目标 agent：${target}（可选：dsh / claude-code / codex / opencode）`);
  }

  const skillsDir = resolveSkillsDir(target, target_dir);
  const commands = [];

  if (action === 'install') {
    fs.mkdirSync(skillsDir, { recursive: true });
    for (const p of PROMPTS) {
      const cmdDir = path.join(skillsDir, p.name);
      const skillFile = path.join(cmdDir, 'SKILL.md');
      if (fs.existsSync(skillFile) && !overwrite) {
        commands.push({ name: p.name, path: skillFile, status: 'skipped' });
        continue;
      }
      fs.mkdirSync(cmdDir, { recursive: true });
      fs.writeFileSync(skillFile, renderSkillMarkdown(p), 'utf8');
      commands.push({ name: p.name, path: skillFile, status: 'installed' });
    }
    return {
      action,
      target,
      skills_dir: skillsDir,
      commands,
      message: `已在 ${skillsDir} 生成 ${commands.filter((c) => c.status === 'installed').length} 个 / 命令（${PROMPTS.map((p) => '/' + p.name).join('、')}）。在 ${target} 对话框输入 / 即可看到。`,
    };
  }

  // uninstall: only delete directories containing the generated marker
  for (const p of PROMPTS) {
    const cmdDir = path.join(skillsDir, p.name);
    const skillFile = path.join(cmdDir, 'SKILL.md');
    if (!fs.existsSync(skillFile)) {
      commands.push({ name: p.name, path: skillFile, status: 'absent' });
      continue;
    }
    const content = fs.readFileSync(skillFile, 'utf8');
    if (!content.includes(GENERATED_MARKER)) {
      commands.push({ name: p.name, path: skillFile, status: 'skipped_custom' });
      continue;
    }
    fs.rmSync(cmdDir, { recursive: true, force: true });
    commands.push({ name: p.name, path: skillFile, status: 'removed' });
  }
  return {
    action,
    target,
    skills_dir: skillsDir,
    commands,
    message: `已从 ${skillsDir} 移除 ${commands.filter((c) => c.status === 'removed').length} 个由 Session Shuttle 生成的 / 命令。`,
  };
}
