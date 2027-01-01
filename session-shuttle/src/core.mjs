import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  acceptPairingCode,
  computeBundleSha256,
  createPairingCode,
  decryptOrParseBundle,
  decryptWithPairCode,
  encryptBundle,
  encryptWithPairCode,
  ensureDir,
  generatePairCode,
  getContact,
  getOrCreateIdentity,
  getShuttleHome,
  manageContacts,
  packPlaintextBundle,
} from './crypto.mjs';
import { renderQrAscii, renderQrSvgDataUrl } from './qr.mjs';

export const SUPPORTED_AGENTS = [
  'opencode',
  'claude-code',
  'codex',
  'dsh',
  'antigravity',
  'gemini-cli',
  'qwen-code',
  'generic',
];

const MAX_DIFF_BYTES = 2 * 1024 * 1024; // 2 MB
const activeServers = new Set();

export function closeActiveServers() {
  for (const entry of activeServers) {
    try {
      clearTimeout(entry.timer);
      entry.server.close();
    } catch {
      // ignore
    }
  }
  activeServers.clear();
}

function getOutboxDir() {
  const dir = path.join(getShuttleHome(), 'outbox');
  ensureDir(dir);
  return dir;
}

function getInboxDir() {
  const dir = path.join(getShuttleHome(), 'inbox');
  ensureDir(dir);
  return dir;
}

function getConfigPath() {
  return path.join(getShuttleHome(), 'config.json');
}

function getHistoryPath() {
  return path.join(getShuttleHome(), 'history.jsonl');
}

function getQueuePath() {
  return path.join(getOutboxDir(), 'queue.json');
}

export function loadConfig() {
  const p = getConfigPath();
  if (!fs.existsSync(p)) {
    return { path_map: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return {
      ...parsed,
      path_map: Array.isArray(parsed.path_map) ? parsed.path_map : [],
    };
  } catch {
    return { path_map: [] };
  }
}

export function applyPathMapToText(text, pathMap) {
  if (!text || typeof text !== 'string' || !Array.isArray(pathMap) || pathMap.length === 0) {
    return { text, replaced: 0 };
  }
  let out = text;
  let replaced = 0;

  for (const rule of pathMap) {
    if (!rule || !rule.from || typeof rule.to !== 'string') continue;
    const from = String(rule.from);
    const to = String(rule.to);

    const variants = [];
    // 1. JSON-escaped form first (e.g. C:\\Users\\dev) so it doesn't collide with literal single-backslash
    const escapedFrom = from.replace(/\\/g, '\\\\');
    const escapedTo = to.replace(/\\/g, '\\\\');
    if (escapedFrom !== from) {
      variants.push([escapedFrom, escapedTo]);
    }
    // 2. Literal form
    variants.push([from, to]);
    // 3. Forward-slash normalized form
    const slashFrom = from.replace(/\\/g, '/');
    const slashTo = to.replace(/\\/g, '/');
    if (slashFrom !== from && slashFrom !== escapedFrom) {
      variants.push([slashFrom, slashTo]);
    }

    for (const [needle, repl] of variants) {
      if (!needle) continue;
      if (out.includes(needle)) {
        const parts = out.split(needle);
        replaced += parts.length - 1;
        out = parts.join(repl);
      }
    }
  }
  return { text: out, replaced };
}

export function applyPathMapToBundle(bundle, config = loadConfig()) {
  const pathMap = config.path_map || [];
  if (pathMap.length === 0) {
    return { bundle, replacements: 0 };
  }
  let replacements = 0;
  const rawRes = applyPathMapToText(bundle.raw, pathMap);
  replacements += rawRes.replaced;

  const mdRes = applyPathMapToText(bundle.transcript_markdown, pathMap);
  replacements += mdRes.replaced;

  let children = bundle.children;
  if (Array.isArray(bundle.children)) {
    children = bundle.children.map((child) => {
      const childRaw = applyPathMapToText(child.raw, pathMap);
      replacements += childRaw.replaced;
      return { ...child, raw: childRaw.text };
    });
  }

  return {
    bundle: {
      ...bundle,
      raw: rawRes.text,
      transcript_markdown: mdRes.text,
      ...(children ? { children } : {}),
    },
    replacements,
  };
}

// History (~/.shuttle/history.jsonl)
export function appendHistory(entry) {
  const record = {
    timestamp: new Date().toISOString(),
    direction: entry.direction || 'pack',
    agent: entry.agent || null,
    session_id: entry.session_id || null,
    encryption_mode: entry.encryption_mode || 'none',
    bundle_path: entry.bundle_path || null,
    note: entry.note || null,
  };
  const p = getHistoryPath();
  ensureDir(path.dirname(p));
  fs.appendFileSync(p, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

export function getHistory({ limit = 20, direction, agent } = {}) {
  const p = getHistoryPath();
  if (!fs.existsSync(p)) {
    return { entries: [] };
  }
  const lines = fs
    .readFileSync(p, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const parsed = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      // skip malformed line
    }
  }
  let filtered = parsed;
  if (direction) {
    filtered = filtered.filter((e) => e.direction === direction);
  }
  if (agent) {
    filtered = filtered.filter((e) => e.agent === agent);
  }
  filtered.reverse();
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 20;
  return { entries: filtered.slice(0, max) };
}

// Git helpers
function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function collectGitInfo(projectDir) {
  if (!projectDir || !fs.existsSync(projectDir)) return null;
  try {
    const head = runGit(['rev-parse', 'HEAD'], projectDir).trim();
    const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], projectDir).trim();
    let remote = null;
    try {
      remote = runGit(['remote', 'get-url', 'origin'], projectDir).trim();
    } catch {
      remote = null;
    }
    const status = runGit(['status', '--porcelain'], projectDir).trimEnd();
    const dirty = status.length > 0;
    let diff = '';
    try {
      diff = runGit(['diff'], projectDir);
      if (Buffer.byteLength(diff, 'utf8') > MAX_DIFF_BYTES) {
        diff = Buffer.from(diff, 'utf8').subarray(0, MAX_DIFF_BYTES).toString('utf8') + '\n... [diff truncated at 2MB]';
      }
    } catch {
      diff = '';
    }
    return { head, branch, remote, dirty, status, diff };
  } catch {
    return null;
  }
}

function isGitAncestor(cwd, ancestor, descendant) {
  try {
    runGit(['merge-base', '--is-ancestor', ancestor, descendant], cwd);
    return true;
  } catch {
    return false;
  }
}

export function checkGitConsistency(projectDir, bundleGit, { apply = false, apply_diff = false } = {}) {
  if (!projectDir || !bundleGit || !bundleGit.head) {
    return null;
  }
  const local = collectGitInfo(projectDir);
  if (!local) {
    return {
      status: 'not_a_git_repo',
      message: '目标目录不是有效的 git 仓库，跳过一致性检查',
    };
  }

  let status = 'ok';
  let message = '本机 git HEAD 与交接包一致';
  const suggestions = [];

  if (local.head === bundleGit.head) {
    status = 'ok';
    message = `ok：HEAD 一致（${local.head.slice(0, 8)}）`;
  } else if (isGitAncestor(projectDir, local.head, bundleGit.head)) {
    status = 'behind';
    message = `本机仓库落后于交接包（本机 ${local.head.slice(0, 8)}，交接包 ${bundleGit.head.slice(0, 8)}）`;
    suggestions.push('请先执行 git pull 或同步远端提交后再继续开发');
  } else if (isGitAncestor(projectDir, bundleGit.head, local.head)) {
    status = 'ahead';
    message = `本机仓库领先于交接包（本机 ${local.head.slice(0, 8)}，交接包 ${bundleGit.head.slice(0, 8)}）`;
  } else {
    status = 'diverged';
    message = `警告：本机仓库与交接包分叉（本机 ${local.head.slice(0, 8)}，交接包 ${bundleGit.head.slice(0, 8)}）`;
    suggestions.push('选项1：切换新分支检出交接包 commit（git checkout -b shuttle-resume ' + bundleGit.head.slice(0, 8) + '）');
    suggestions.push('选项2：保留本机当前分支，仅参考对话上下文手动合并更改');
  }

  if (local.dirty) {
    suggestions.push('注意：本机工作区存在未提交改动（dirty），操作前建议先 git stash 或提交');
  }

  let diff_status = null;
  if (bundleGit.diff && bundleGit.diff.trim()) {
    if (apply && apply_diff) {
      try {
        execFileSync('git', ['apply', '--check', '-'], {
          cwd: projectDir,
          input: bundleGit.diff,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        execFileSync('git', ['apply', '-'], {
          cwd: projectDir,
          input: bundleGit.diff,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        diff_status = 'applied';
        message += '；已成功应用 bundle.git.diff';
      } catch (err) {
        diff_status = 'apply_failed';
        suggestions.push(`自动 git apply 失败：${err.message || '补丁冲突'}`);
      }
    } else {
      diff_status = 'available';
      suggestions.push('交接包包含未提交 diff，如需应用请显式传入 apply=true 与 apply_diff=true（或手动 git apply）');
    }
  }

  return {
    status,
    local_head: local.head,
    bundle_head: bundleGit.head,
    local_branch: local.branch,
    bundle_branch: bundleGit.branch,
    local_dirty: local.dirty,
    diff_status,
    message,
    suggestions,
  };
}

// Transcript normalization
function truncateOldText(text, isOld) {
  if (!isOld || typeof text !== 'string') return text;
  if (text.length > 300) {
    return `${text.slice(0, 200)}\n... [早期 tool 输出已截断，原长 ${text.length} 字符]`;
  }
  return text;
}

function formatOpenCodeParts(parts, isOld) {
  if (!Array.isArray(parts)) return '';
  const chunks = [];
  for (const part of parts) {
    if (!part) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      chunks.push(part.text);
    } else if (part.type === 'tool' || part.type === 'tool_use' || part.type === 'tool_result') {
      const name = part.tool || part.name || 'tool';
      let output = '';
      if (typeof part.state?.output === 'string') output = part.state.output;
      else if (typeof part.output === 'string') output = part.output;
      else if (typeof part.content === 'string') output = part.content;
      else if (part.state?.input) output = JSON.stringify(part.state.input);
      output = truncateOldText(output, isOld);
      chunks.push(`[tool:${name}] ${output}`);
    } else if (typeof part.text === 'string') {
      chunks.push(part.text);
    }
  }
  return chunks.join('\n');
}

function formatGenericContent(content, isOld) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const chunks = [];
    for (const block of content) {
      if (typeof block === 'string') {
        chunks.push(block);
      } else if (block && typeof block === 'object') {
        if (block.type === 'text' && typeof block.text === 'string') {
          chunks.push(block.text);
        } else if (block.type === 'tool_use') {
          chunks.push(`[tool_use:${block.name || 'tool'}] ${truncateOldText(JSON.stringify(block.input || {}), isOld)}`);
        } else if (block.type === 'tool_result') {
          const rawOut = typeof block.content === 'string' ? block.content : JSON.stringify(block.content || '');
          chunks.push(`[tool_result] ${truncateOldText(rawOut, isOld)}`);
        } else if (typeof block.text === 'string') {
          chunks.push(block.text);
        }
      }
    }
    return chunks.join('\n');
  }
  if (content && typeof content === 'object') {
    return JSON.stringify(content);
  }
  return '';
}

export function normalizeTranscript(raw, rawFormat, agent, { summarizeOld = false } = {}) {
  const messages = [];

  if (rawFormat === 'json') {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return `### raw\n\n${raw}`;
    }
    const list = Array.isArray(data?.messages) ? data.messages : Array.isArray(data) ? data : [];
    const oldCutoff = summarizeOld ? Math.max(0, list.length - 3) : 0;
    for (let i = 0; i < list.length; i++) {
      const msg = list[i];
      if (!msg || typeof msg !== 'object') continue;
      const isOld = summarizeOld && i < oldCutoff;
      const role = msg.info?.role || msg.role || msg.type || 'message';
      let text = '';
      if (Array.isArray(msg.parts)) {
        text = formatOpenCodeParts(msg.parts, isOld);
      } else if (msg.content !== undefined) {
        text = formatGenericContent(msg.content, isOld);
      } else if (typeof msg.text === 'string') {
        text = msg.text;
      }
      if (text.trim()) {
        messages.push({ role, text: text.trim() });
      }
    }
  } else {
    const lines = String(raw || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const parsed = [];
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line));
      } catch {
        // skip non-JSON lines
      }
    }
    const oldCutoff = summarizeOld ? Math.max(0, parsed.length - 3) : 0;
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      const isOld = summarizeOld && i < oldCutoff;
      const inner = item.message || item.payload || item;
      const role = inner.role || item.role || item.type || 'message';
      let text = '';
      if (inner.content !== undefined) {
        text = formatGenericContent(inner.content, isOld);
      } else if (typeof inner.text === 'string') {
        text = inner.text;
      } else if (item.type === 'tool_result' || item.type === 'function_call_output') {
        text = `[tool_result] ${truncateOldText(String(item.output || item.content || ''), isOld)}`;
      }
      if (text.trim()) {
        messages.push({ role, text: text.trim() });
      }
    }
  }

  if (messages.length === 0) {
    return `### ${agent || 'session'}\n\n${String(raw || '').slice(0, 2000)}`;
  }

  return messages.map((m) => `### ${m.role}\n\n${m.text}`).join('\n\n');
}

// Agent home resolvers (with env overrides for testing)
function getClaudeHome() {
  return process.env.CLAUDE_HOME || path.join(os.homedir(), '.claude');
}

function getCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function getDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function getGeminiHome() {
  return process.env.GEMINI_HOME || path.join(os.homedir(), '.gemini');
}

function getQwenHome() {
  return process.env.QWEN_HOME || path.join(os.homedir(), '.qwen');
}

function getAntigravityHome() {
  return process.env.ANTIGRAVITY_HOME || path.join(os.homedir(), '.gemini', 'antigravity');
}

function findFilesRecursive(dir, predicate, results = []) {
  if (!dir || !fs.existsSync(dir)) return results;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      findFilesRecursive(full, predicate, results);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(full).mtimeMs;
      } catch {
        // ignore
      }
      results.push({ path: full, name: entry.name, mtimeMs });
    }
  }
  return results;
}

function getOpenCodeDbPath() {
  if (process.env.OPENCODE_DB_PATH) {
    return process.env.OPENCODE_DB_PATH;
  }
  try {
    const out = execFileSync('opencode', ['debug', 'paths', 'db'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch {
    // fallback to default path
  }
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

function getTableColumns(db, tableName) {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return rows.map((r) => r.name);
}

export async function exportOpenCodeChildren(mainSessionId) {
  if (!mainSessionId) {
    return { children: [], note: '未提供主 session_id，跳过子会话树导出' };
  }
  const dbPath = getOpenCodeDbPath();
  if (!fs.existsSync(dbPath)) {
    return { children: [], note: `未找到 OpenCode SQLite 数据库（${dbPath}），降级为仅主 session` };
  }

  let sqlite;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    return { children: [], note: '当前 Node 版本不支持 node:sqlite，降级为仅主 session' };
  }

  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name);

    const sessionTable = ['session_v2', 'session', 'sessions'].find((t) => tables.includes(t));
    if (!sessionTable) {
      return { children: [], note: `未识别 OpenCode session 表结构（现有表：${tables.join(', ')}），降级为仅主 session` };
    }

    const sessionCols = getTableColumns(db, sessionTable);
    const idCol = ['id', 'session_id'].find((c) => sessionCols.includes(c));
    const parentCol = ['parent_id', 'parentID', 'parent_session_id'].find((c) => sessionCols.includes(c));
    if (!idCol || !parentCol) {
      return { children: [], note: `表 ${sessionTable} 缺少 id/parent_id 字段，降级为仅主 session` };
    }

    const allRows = db.prepare(`SELECT * FROM ${sessionTable}`).all();
    const byParent = new Map();
    for (const row of allRows) {
      const pid = row[parentCol];
      if (!pid) continue;
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(row);
    }

    // BFS to collect all descendants
    const descendants = [];
    const visited = new Set([mainSessionId]);
    const queue = [mainSessionId];
    while (queue.length > 0) {
      const current = queue.shift();
      const kids = byParent.get(current) || [];
      for (const kid of kids) {
        const kidId = kid[idCol];
        if (!kidId || visited.has(kidId)) continue;
        visited.add(kidId);
        descendants.push(kid);
        queue.push(kidId);
      }
    }

    if (descendants.length === 0) {
      return { children: [], note: null };
    }

    const msgTable = ['session_message', 'message', 'messages'].find((t) => tables.includes(t));
    const partTable = ['part', 'parts', 'message_part'].find((t) => tables.includes(t));
    const msgCols = msgTable ? getTableColumns(db, msgTable) : [];
    const msgSessionCol = ['session_id', 'sessionID'].find((c) => msgCols.includes(c));
    const partCols = partTable ? getTableColumns(db, partTable) : [];
    const partMsgCol = ['message_id', 'messageID'].find((c) => partCols.includes(c));

    const children = [];
    for (const childRow of descendants) {
      const childId = childRow[idCol];
      let raw = null;
      try {
        raw = execFileSync('opencode', ['session', 'export', childId], {
          encoding: 'utf8',
          maxBuffer: 20 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        // Reconstruct JSON from SQLite
        const messages = [];
        if (msgTable && msgSessionCol) {
          const msgRows = db
            .prepare(`SELECT * FROM ${msgTable} WHERE ${msgSessionCol} = ?`)
            .all(childId);
          for (const m of msgRows) {
            let parsedData = m;
            if (typeof m.data === 'string') {
              try {
                parsedData = { ...m, ...JSON.parse(m.data) };
              } catch {
                // keep as-is
              }
            }
            const parts = [];
            if (partTable && partMsgCol && m.id) {
              const partRows = db
                .prepare(`SELECT * FROM ${partTable} WHERE ${partMsgCol} = ?`)
                .all(m.id);
              for (const p of partRows) {
                if (typeof p.data === 'string') {
                  try {
                    parts.push(JSON.parse(p.data));
                    continue;
                  } catch {
                    // keep as-is
                  }
                }
                parts.push(p);
              }
            }
            messages.push({
              info: parsedData,
              ...(parts.length > 0 ? { parts } : {}),
            });
          }
        }
        raw = JSON.stringify({ info: childRow, messages });
      }
      children.push({ session_id: childId, raw });
    }

    return { children, note: null };
  } catch (err) {
    return { children: [], note: `读取 OpenCode SQLite 失败（${err.message}），降级为仅主 session` };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export async function listSessions(agent) {
  if (!SUPPORTED_AGENTS.includes(agent)) {
    throw new Error(`不支持的 agent：${agent}（可选：${SUPPORTED_AGENTS.join(' / ')}）`);
  }

  if (agent === 'opencode') {
    const dbPath = getOpenCodeDbPath();
    if (!fs.existsSync(dbPath)) {
      return { agent, sessions: [], note: `未找到 OpenCode 数据库（${dbPath}）` };
    }
    try {
      const sqlite = await import('node:sqlite');
      const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((r) => r.name);
        const sessionTable = ['session_v2', 'session', 'sessions'].find((t) => tables.includes(t));
        if (!sessionTable) return { agent, sessions: [], note: '未识别 OpenCode session 表' };
        const rows = db.prepare(`SELECT * FROM ${sessionTable} LIMIT 30`).all();
        const sessions = rows.map((r) => ({
          session_id: r.id || r.session_id,
          parent_id: r.parent_id || r.parentID || null,
          title: r.title || null,
        }));
        return { agent, sessions };
      } finally {
        db.close();
      }
    } catch (err) {
      return { agent, sessions: [], note: `读取失败：${err.message}` };
    }
  }

  let dir = null;
  let extPred = (p) => p.endsWith('.jsonl');
  if (agent === 'claude-code') dir = path.join(getClaudeHome(), 'projects');
  else if (agent === 'codex') dir = path.join(getCodexHome(), 'sessions');
  else if (agent === 'dsh') dir = path.join(getDshHome(), 'sessions');
  else if (agent === 'gemini-cli') {
    dir = path.join(getGeminiHome(), 'tmp');
    extPred = (p) => p.endsWith('.json') || p.endsWith('.jsonl');
  } else if (agent === 'qwen-code') {
    dir = path.join(getQwenHome(), 'sessions');
    extPred = (p) => p.endsWith('.json') || p.endsWith('.jsonl');
  } else if (agent === 'antigravity') {
    dir = path.join(getAntigravityHome(), 'brain');
    extPred = (p) => p.endsWith('.jsonl') || p.endsWith('.json');
  } else {
    return { agent, sessions: [], note: 'generic 模式请直接通过 session_file 指定文件' };
  }

  const files = findFilesRecursive(dir, extPred).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 20);
  return {
    agent,
    sessions: files.map((f) => ({
      session_id: path.basename(f.path, path.extname(f.path)),
      path: f.path,
      updated_at: new Date(f.mtimeMs).toISOString(),
    })),
  };
}

function resolveSessionSource(agent, session_id, session_file) {
  if (session_file) {
    if (!fs.existsSync(session_file)) {
      throw new Error(`指定的会话文件不存在：${session_file}`);
    }
    const raw = fs.readFileSync(session_file, 'utf8');
    const rawFormat = session_file.endsWith('.jsonl') ? 'jsonl' : 'json';
    const derivedId = session_id || path.basename(session_file, path.extname(session_file));
    return { raw, rawFormat, source: session_file, sessionId: derivedId };
  }

  if (agent === 'opencode') {
    const args2x = session_id ? ['session', 'export', session_id] : ['session', 'export'];
    try {
      const raw = execFileSync('opencode', args2x, {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let sid = session_id || null;
      if (!sid) {
        try {
          const parsed = JSON.parse(raw);
          sid = parsed.info?.id || parsed.id || null;
        } catch {
          // ignore
        }
      }
      return { raw, rawFormat: 'json', source: `opencode ${args2x.join(' ')}`, sessionId: sid };
    } catch {
      const args1x = session_id ? ['export', session_id] : ['export'];
      try {
        const raw = execFileSync('opencode', args1x, {
          encoding: 'utf8',
          maxBuffer: 20 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { raw, rawFormat: 'json', source: `opencode ${args1x.join(' ')}`, sessionId: session_id || null };
      } catch {
        throw new Error('无法调用 opencode session export，请确认 OpenCode 已安装或改用 session_file 指定导出的 JSON 文件');
      }
    }
  }

  let dir = null;
  let pred = (p) => p.endsWith('.jsonl');
  if (agent === 'claude-code') dir = path.join(getClaudeHome(), 'projects');
  else if (agent === 'codex') dir = path.join(getCodexHome(), 'sessions');
  else if (agent === 'dsh') dir = path.join(getDshHome(), 'sessions');
  else if (agent === 'gemini-cli') {
    dir = path.join(getGeminiHome(), 'tmp');
    pred = (p) => p.endsWith('.json') || p.endsWith('.jsonl');
  } else if (agent === 'qwen-code') {
    dir = path.join(getQwenHome(), 'sessions');
    pred = (p) => p.endsWith('.json') || p.endsWith('.jsonl');
  } else if (agent === 'antigravity') {
    dir = path.join(getAntigravityHome(), 'brain');
    pred = (p) => p.endsWith('.jsonl') || p.endsWith('.json');
  } else {
    throw new Error(`agent=${agent} 需要通过 session_file 指定会话文件`);
  }

  const files = findFilesRecursive(dir, pred).sort((a, b) => b.mtimeMs - a.mtimeMs);
  let target = null;
  if (session_id) {
    target = files.find((f) => path.basename(f.path, path.extname(f.path)) === session_id || f.name.includes(session_id));
  } else {
    target = files[0];
  }
  if (!target) {
    throw new Error(`未在 ${dir} 中找到 ${agent} 会话文件，请使用 session_file 手工指定`);
  }
  const raw = fs.readFileSync(target.path, 'utf8');
  const rawFormat = target.path.endsWith('.jsonl') ? 'jsonl' : 'json';
  const sid = session_id || path.basename(target.path, path.extname(target.path));
  return { raw, rawFormat, source: target.path, sessionId: sid };
}

function safeFileSegment(str) {
  return String(str || 'session').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
}

export async function packSession({
  agent,
  session_id = null,
  session_file = null,
  project_dir = null,
  note = null,
  encrypt_to = null,
  encrypt_to_contact = null,
  passphrase = null,
  summarize_old = false,
}) {
  if (!SUPPORTED_AGENTS.includes(agent)) {
    throw new Error(`不支持的 agent：${agent}（可选：${SUPPORTED_AGENTS.join(' / ')}）`);
  }

  let resolvedEncryptTo = encrypt_to || null;
  if (encrypt_to_contact) {
    const contact = getContact(encrypt_to_contact);
    resolvedEncryptTo = contact.public_key;
  }

  const { raw, rawFormat, source, sessionId } = resolveSessionSource(agent, session_id, session_file);
  const git = collectGitInfo(project_dir);
  const transcript_markdown = normalizeTranscript(raw, rawFormat, agent, { summarizeOld: summarize_old });

  let children = [];
  let children_note = null;
  if (agent === 'opencode') {
    const childResult = await exportOpenCodeChildren(sessionId);
    children = childResult.children || [];
    children_note = childResult.note || null;
  }

  const bundle = {
    shuttle_bundle: 1,
    created_at: new Date().toISOString(),
    source_agent: agent,
    session_id: sessionId || null,
    source,
    project_dir: project_dir || null,
    note: note || null,
    git,
    raw_format: rawFormat,
    raw,
    transcript_markdown,
    ...(children.length > 0 ? { children } : {}),
  };
  bundle.sha256 = computeBundleSha256(bundle);

  const { identity } = getOrCreateIdentity();
  let fileContent;
  let encryption_mode = 'none';
  let compressed = false;

  if (resolvedEncryptTo || passphrase) {
    const enc = encryptBundle(bundle, {
      encryptTo: resolvedEncryptTo,
      passphrase,
      senderIdentity: identity,
    });
    fileContent = JSON.stringify(enc.envelope);
    encryption_mode = enc.mode;
    compressed = enc.compressed;
  } else {
    const plain = packPlaintextBundle(bundle, { senderIdentity: identity });
    fileContent = JSON.stringify(plain.payload);
    encryption_mode = plain.mode;
    compressed = plain.compressed;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `${stamp}-${safeFileSegment(agent)}-${safeFileSegment(sessionId || 'latest')}.shuttle.json`;
  const bundle_path = path.join(getOutboxDir(), fileName);
  fs.writeFileSync(bundle_path, fileContent, 'utf8');

  appendHistory({
    direction: 'pack',
    agent,
    session_id: sessionId || null,
    encryption_mode,
    bundle_path,
    note,
  });

  return {
    bundle_path,
    session_id: sessionId || null,
    source_agent: agent,
    sha256: bundle.sha256,
    encryption_mode,
    encrypted_to_contact: encrypt_to_contact || null,
    compressed,
    children_count: children.length,
    ...(children_note ? { children_note } : {}),
    size_bytes: Buffer.byteLength(fileContent, 'utf8'),
    git_head: git?.head || null,
  };
}

function getLanIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        return net.address;
      }
    }
  }
  return '127.0.0.1';
}

export async function serveBundle({ bundle_path, port = 0, ttl_minutes = 30 }) {
  if (!bundle_path || !fs.existsSync(bundle_path)) {
    throw new Error(`交接包文件不存在：${bundle_path}`);
  }
  const content = fs.readFileSync(bundle_path);
  const token = crypto.randomBytes(16).toString('hex'); // 128-bit token
  const ttlMs = Math.max(Number(ttl_minutes) || 30, 0.001) * 60_000;
  const expiresAt = Date.now() + ttlMs;
  let consumed = false;

  let record;
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method !== 'GET' || reqUrl.pathname !== `/bundle/${token}`) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '链接无效' }));
      return;
    }
    if (consumed || Date.now() >= expiresAt) {
      res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '链接已失效或已过期' }));
      return;
    }
    consumed = true;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': content.length,
      'Cache-Control': 'no-store',
    });
    res.end(content, () => {
      clearTimeout(record.timer);
      activeServers.delete(record);
      server.close();
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });

  const addr = server.address();
  const actualPort = addr.port;
  const lanIp = getLanIp();
  const url = `http://${lanIp}:${actualPort}/bundle/${token}`;
  const local_url = `http://127.0.0.1:${actualPort}/bundle/${token}`;

  const timer = setTimeout(() => {
    consumed = true;
    activeServers.delete(record);
    server.close();
  }, ttlMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  record = { server, timer };
  activeServers.add(record);

  let qr_ascii = null;
  let qr_svg_data_url = null;
  try {
    qr_ascii = renderQrAscii(url);
    qr_svg_data_url = renderQrSvgDataUrl(url);
  } catch {
    // URL too long for QR version 10
  }

  return {
    url,
    local_url,
    expires_at: new Date(expiresAt).toISOString(),
    qr_ascii,
    qr_svg_data_url,
  };
}

function encodeClaudeProjectPath(projectDir) {
  return path.resolve(projectDir).replace(/[:\\/]/g, '-');
}

function performTargetImport({ bundle, target_agent, project_dir, apply }) {
  const warnings = [];
  if (!apply) {
    return {
      imported: false,
      mode: 'preview',
      message: '未启用 apply=true，仅完成校验与上下文解析。如需写入目标 agent，请传入 apply=true。',
      warnings,
    };
  }

  if (target_agent === 'opencode') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-opencode-'));
    try {
      const mainFile = path.join(tmpDir, 'main.json');
      fs.writeFileSync(mainFile, bundle.raw, 'utf8');
      const args = ['session', 'import', mainFile];
      if (project_dir) args.push('--directory', project_dir);
      try {
        execFileSync('opencode', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        const importedChildren = [];
        if (Array.isArray(bundle.children)) {
          for (let i = 0; i < bundle.children.length; i++) {
            const child = bundle.children[i];
            const childFile = path.join(tmpDir, `child-${i}.json`);
            fs.writeFileSync(childFile, child.raw, 'utf8');
            const cArgs = ['session', 'import', childFile];
            if (project_dir) cArgs.push('--directory', project_dir);
            execFileSync('opencode', cArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            importedChildren.push(child.session_id);
          }
        }
        return {
          imported: true,
          mode: 'native',
          message: `已导入 OpenCode 主会话${importedChildren.length > 0 ? `及 ${importedChildren.length} 个子会话` : ''}`,
          imported_children: importedChildren,
          warnings,
        };
      } catch (err) {
        return {
          imported: false,
          mode: 'fallback_markdown',
          message: `OpenCode 原生导入失败（${err.message}），请使用 transcript_markdown 续聊`,
          warnings,
        };
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (target_agent === 'claude-code') {
    if (bundle.raw_format !== 'jsonl') {
      return {
        imported: false,
        mode: 'fallback_markdown',
        message: '源会话不是 JSONL 格式，Claude Code 无法直接写回原生 transcript，已提供归一化 transcript_markdown 续聊。',
        warnings,
      };
    }
    const targetProject = project_dir || bundle.project_dir || process.cwd();
    const encoded = encodeClaudeProjectPath(targetProject);
    const destDir = path.join(getClaudeHome(), 'projects', encoded);
    ensureDir(destDir);
    const sid = safeFileSegment(bundle.session_id || `shuttle-${Date.now()}`);
    const destFile = path.join(destDir, `${sid}.jsonl`);
    fs.writeFileSync(destFile, bundle.raw, 'utf8');
    return {
      imported: true,
      mode: 'native',
      written_path: destFile,
      resume_command: `claude --resume ${sid}`,
      message: `已写回 Claude Code 会话文件，可执行：claude --resume ${sid}`,
      warnings,
    };
  }

  if (target_agent === 'codex') {
    if (bundle.raw_format !== 'jsonl') {
      return {
        imported: false,
        mode: 'fallback_markdown',
        message: '源会话不是 JSONL 格式，Codex 无法直接写回原生 transcript，已提供归一化 transcript_markdown 续聊。',
        warnings,
      };
    }
    const now = new Date();
    const yyyy = String(now.getUTCFullYear());
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const destDir = path.join(getCodexHome(), 'sessions', yyyy, mm, dd);
    ensureDir(destDir);
    const sid = safeFileSegment(bundle.session_id || `shuttle-${Date.now()}`);
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const destFile = path.join(destDir, `rollout-${stamp}-${sid}.jsonl`);
    fs.writeFileSync(destFile, bundle.raw, 'utf8');
    return {
      imported: true,
      mode: 'native',
      written_path: destFile,
      resume_command: `codex resume ${sid}`,
      message: `已写回 Codex 会话文件，可执行：codex resume ${sid}`,
      warnings,
    };
  }

  if (target_agent === 'dsh') {
    const cli = process.env.DSH_SHUTTLE_CLI;
    if (!cli) {
      return {
        imported: false,
        mode: 'instructions',
        message: '未配置环境变量 DSH_SHUTTLE_CLI。请设置后重试，或手动执行：node <dsh-shuttle>/lib/cli.js import --from ' + bundle.source_agent + ' --source <file> --apply；当前可直接使用 transcript_markdown 续聊。',
        warnings,
      };
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-dsh-'));
    try {
      const ext = bundle.raw_format === 'jsonl' ? '.jsonl' : '.json';
      const srcFile = path.join(tmpDir, `source${ext}`);
      fs.writeFileSync(srcFile, bundle.raw, 'utf8');
      const args = [cli, 'import', '--from', bundle.source_agent, '--source', srcFile, '--apply'];
      const output = execFileSync(process.execPath, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      return {
        imported: true,
        mode: 'native',
        message: output || '已通过 dsh-shuttle 导入 DSH 会话',
        warnings,
      };
    } catch (err) {
      return {
        imported: false,
        mode: 'fallback_markdown',
        message: `调用 dsh-shuttle 失败（${err.message}），已降级为归一化 transcript_markdown 续聊`,
        warnings,
      };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  return {
    imported: false,
    mode: 'fallback_markdown',
    message: `${target_agent} 暂使用归一化 transcript_markdown 续聊。`,
    warnings,
  };
}

export function unpackBundle({
  bundle_path,
  target_agent,
  project_dir = null,
  apply = false,
  apply_diff = false,
  passphrase = null,
  _direction = 'unpack',
}) {
  if (!SUPPORTED_AGENTS.includes(target_agent)) {
    throw new Error(`不支持的目标 agent：${target_agent}（可选：${SUPPORTED_AGENTS.join(' / ')}）`);
  }
  if (!bundle_path || !fs.existsSync(bundle_path)) {
    throw new Error(`交接包文件不存在：${bundle_path}`);
  }

  const rawText = fs.readFileSync(bundle_path, 'utf8');
  const { bundle: rawBundle, encryption_mode, compressed, signature_status } = decryptOrParseBundle(rawText, {
    passphrase,
  });

  const { bundle, replacements: path_replacements } = applyPathMapToBundle(rawBundle);
  const git_check = checkGitConsistency(project_dir, bundle.git, { apply, apply_diff });
  const import_result = performTargetImport({ bundle, target_agent, project_dir, apply });

  appendHistory({
    direction: _direction,
    agent: target_agent,
    session_id: bundle.session_id || null,
    encryption_mode,
    bundle_path,
    note: bundle.note || null,
  });

  return {
    source_agent: bundle.source_agent,
    target_agent,
    session_id: bundle.session_id || null,
    note: bundle.note || null,
    encryption_mode,
    compressed,
    signature_status,
    path_replacements,
    children_count: Array.isArray(bundle.children) ? bundle.children.length : 0,
    git_check,
    import_result,
    transcript_markdown: bundle.transcript_markdown,
  };
}

export async function receiveBundle({
  url,
  target_agent,
  project_dir = null,
  apply = false,
  apply_diff = false,
  passphrase = null,
}) {
  if (!url) {
    throw new Error('请提供交接包下载 url');
  }
  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error(`下载交接包失败：${err.message}`);
  }
  if (!res.ok) {
    throw new Error(`下载交接包失败：HTTP ${res.status}（链接可能已失效或过期）`);
  }
  const text = await res.text();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const inboxPath = path.join(getInboxDir(), `${stamp}-received.shuttle.json`);
  fs.writeFileSync(inboxPath, text, 'utf8');

  const result = unpackBundle({
    bundle_path: inboxPath,
    target_agent,
    project_dir,
    apply,
    apply_diff,
    passphrase,
    _direction: 'receive',
  });
  return {
    inbox_path: inboxPath,
    ...result,
  };
}

export function getBundleContext({ bundle_path, passphrase = null }) {
  if (!bundle_path || !fs.existsSync(bundle_path)) {
    throw new Error(`交接包文件不存在：${bundle_path}`);
  }
  const rawText = fs.readFileSync(bundle_path, 'utf8');
  const { bundle: rawBundle, encryption_mode, compressed, signature_status } = decryptOrParseBundle(rawText, {
    passphrase,
  });
  const { bundle, replacements: path_replacements } = applyPathMapToBundle(rawBundle);

  return {
    source_agent: bundle.source_agent,
    session_id: bundle.session_id || null,
    created_at: bundle.created_at,
    note: bundle.note || null,
    git: bundle.git || null,
    encryption_mode,
    compressed,
    signature_status,
    path_replacements,
    children_count: Array.isArray(bundle.children) ? bundle.children.length : 0,
    transcript_markdown: bundle.transcript_markdown,
  };
}

// Relay & Offline queue (Stage C)
function loadQueue() {
  const p = getQueuePath();
  if (!fs.existsSync(p)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveQueue(items) {
  const p = getQueuePath();
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(items, null, 2), 'utf8');
}

function enqueueOffline(bundle_path, relay_url, reason) {
  const queue = loadQueue();
  const id = crypto.randomBytes(6).toString('hex');
  const item = {
    id,
    bundle_path,
    relay_url,
    status: 'pending',
    last_error: reason,
    queued_at: new Date().toISOString(),
    attempts: 1,
  };
  queue.push(item);
  saveQueue(queue);
  return item;
}

export async function sendRelay({ bundle_path, relay_url, ttl_minutes }) {
  if (!bundle_path || !fs.existsSync(bundle_path)) {
    throw new Error(`交接包文件不存在：${bundle_path}`);
  }
  if (!relay_url) {
    throw new Error('请提供 relay_url');
  }
  const content = fs.readFileSync(bundle_path, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error('交接包不是合法 JSON');
  }
  if (!parsed || parsed.shuttle_encrypted !== 1) {
    throw new Error('安全策略拒绝：中转发送仅允许加密信封（shuttle_encrypted: 1），请先加密打包');
  }

  const base = relay_url.replace(/\/+$/, '');
  const postUrl = new URL(`${base}/relay`);
  if (ttl_minutes !== undefined && ttl_minutes !== null) {
    postUrl.searchParams.set('ttl_minutes', String(ttl_minutes));
  }

  let res;
  try {
    res = await fetch(postUrl.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: content,
    });
  } catch (err) {
    const queued = enqueueOffline(bundle_path, relay_url, err.message);
    return {
      sent: false,
      queued: true,
      queue_id: queued.id,
      message: `中转服务器不可达（${err.message}），已加入离线队列等待下次重试`,
    };
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`中转上传失败：HTTP ${res.status} ${errText}`);
  }

  const data = await res.json();
  return {
    sent: true,
    queued: false,
    code: data.code,
    expires_at: data.expires_at,
    relay_url: base,
  };
}

export async function fetchRelay({
  code,
  relay_url,
  target_agent,
  project_dir = null,
  apply = false,
  apply_diff = false,
  passphrase = null,
}) {
  if (!code) throw new Error('请提供 8 位取件码 code');
  if (!relay_url) throw new Error('请提供 relay_url');
  const base = relay_url.replace(/\/+$/, '');
  const url = `${base}/relay/${encodeURIComponent(String(code).trim().toUpperCase())}`;

  let res;
  try {
    res = await fetch(url);
  } catch (err) {
    throw new Error(`连接中转服务器失败：${err.message}`);
  }
  if (!res.ok) {
    throw new Error(`取件失败：HTTP ${res.status}（取件码可能无效或已过期）`);
  }
  const text = await res.text();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const inboxPath = path.join(getInboxDir(), `${stamp}-relay-${safeFileSegment(code)}.shuttle.json`);
  fs.writeFileSync(inboxPath, text, 'utf8');

  const result = unpackBundle({
    bundle_path: inboxPath,
    target_agent,
    project_dir,
    apply,
    apply_diff,
    passphrase,
    _direction: 'receive',
  });
  return {
    inbox_path: inboxPath,
    ...result,
  };
}

export async function manageOutbox({ action = 'list', id = null } = {}) {
  const queue = loadQueue();
  if (action === 'list') {
    return { items: queue };
  }
  if (action === 'remove') {
    if (!id) throw new Error('remove 操作需要提供 id');
    const idx = queue.findIndex((i) => i.id === id);
    if (idx === -1) throw new Error(`未找到队列项：${id}`);
    const [removed] = queue.splice(idx, 1);
    saveQueue(queue);
    return { removed, items: queue };
  }
  if (action === 'retry') {
    const targets = id ? queue.filter((i) => i.id === id) : queue.slice();
    if (id && targets.length === 0) {
      throw new Error(`未找到队列项：${id}`);
    }
    const results = [];
    const remaining = [];
    for (const item of queue) {
      if (!targets.includes(item)) {
        remaining.push(item);
        continue;
      }
      try {
        const res = await sendRelay({
          bundle_path: item.bundle_path,
          relay_url: item.relay_url,
        });
        if (res.sent) {
          results.push({ id: item.id, sent: true, code: res.code, expires_at: res.expires_at });
        } else {
          // remove duplicate queued item created by sendRelay
          const freshQueue = loadQueue();
          const last = freshQueue[freshQueue.length - 1];
          if (last && last.id === res.queue_id) {
            freshQueue.pop();
            saveQueue(freshQueue);
          }
          remaining.push({ ...item, attempts: (item.attempts || 0) + 1, last_error: res.message });
          results.push({ id: item.id, sent: false, error: res.message });
        }
      } catch (err) {
        remaining.push({ ...item, attempts: (item.attempts || 0) + 1, last_error: err.message });
        results.push({ id: item.id, sent: false, error: err.message });
      }
    }
    saveQueue(remaining);
    return { results, remaining };
  }
  throw new Error(`不支持的 outbox 操作：${action}（支持 list / retry / remove）`);
}

function tryRenderQr(content) {
  try {
    return {
      qr_ascii: renderQrAscii(content),
      qr_svg_data_url: renderQrSvgDataUrl(content),
    };
  } catch {
    return { qr_ascii: null, qr_svg_data_url: null };
  }
}

function parsePairUri(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed.startsWith('shuttle://pair')) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('配对链接格式无效');
  }
  const url = parsed.searchParams.get('url');
  const pair_code = parsed.searchParams.get('code');
  if (!url || !pair_code) {
    throw new Error('配对链接缺少 url 或 code 参数');
  }
  return { url, pair_code };
}

async function hostLanPair({ name = null, port = 0, ttl_minutes = 10 } = {}) {
  const hostHome = getShuttleHome();
  const { identity } = getOrCreateIdentity();
  const hostName = (name && String(name).trim()) || os.hostname() || 'desktop';
  const pair_code = generatePairCode(8);
  const ttlMs = Math.max(Number(ttl_minutes) || 10, 0.001) * 60_000;
  const expiresAt = Date.now() + ttlMs;
  const maxAttempts = 3;
  const maxBodyBytes = 16 * 1024;
  let attempts = 0;
  let consumed = false;
  let record;

  const closeServer = () => {
    clearTimeout(record.timer);
    activeServers.delete(record);
    try {
      server.close();
    } catch {
      // ignore
    }
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (req.method !== 'POST' || reqUrl.pathname !== '/pair') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '无效的配对地址' }));
      return;
    }
    if (consumed || Date.now() >= expiresAt) {
      res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: '配对码已使用或已过期' }));
      return;
    }

    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBodyBytes) {
        aborted = true;
        res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '配对请求过大' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      if (consumed || Date.now() >= expiresAt) {
        res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '配对码已使用或已过期' }));
        return;
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '配对请求不是合法 JSON' }));
        return;
      }

      let peer;
      try {
        peer = decryptWithPairCode(body, pair_code);
      } catch {
        attempts += 1;
        if (attempts >= maxAttempts) {
          consumed = true;
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: '配对码错误次数过多，已关闭配对服务' }), closeServer);
        } else {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `配对码不匹配（剩余尝试次数：${maxAttempts - attempts}）` }));
        }
        return;
      }

      let added;
      try {
        const peerName = (peer?.name && String(peer.name).trim()) || 'peer-device';
        const result = manageContacts({
          action: 'add',
          name: peerName,
          public_key: peer.public_key,
          sign_public_key: peer.sign_public_key,
          _home: hostHome,
        });
        added = result.added;
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message || '对方公钥无效' }));
        return;
      }

      consumed = true;
      const responseEnvelope = encryptWithPairCode(
        {
          name: hostName,
          public_key: identity.public_key,
          sign_public_key: identity.sign_public_key,
        },
        pair_code
      );
      const responseBody = JSON.stringify({ ...responseEnvelope, paired_contact: added.name });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(responseBody),
        'Cache-Control': 'no-store',
      });
      res.end(responseBody, closeServer);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });

  const actualPort = server.address().port;
  const lanIp = getLanIp();
  const url = `http://${lanIp}:${actualPort}/pair`;
  const local_url = `http://127.0.0.1:${actualPort}/pair`;
  const pair_uri = `shuttle://pair?url=${encodeURIComponent(url)}&code=${encodeURIComponent(pair_code)}`;

  const timer = setTimeout(() => {
    consumed = true;
    activeServers.delete(record);
    server.close();
  }, ttlMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  record = { server, timer };
  activeServers.add(record);

  const qr = tryRenderQr(pair_uri);
  return {
    mode: 'lan_mutual',
    url,
    local_url,
    pair_code,
    pair_uri,
    expires_at: new Date(expiresAt).toISOString(),
    ...qr,
    message: '已开启一次性局域网配对服务。对方只需提供 pair_uri（或 url + pair_code）执行 shuttle_pair(action="join")，双方即自动互加为受信任联系人，无需手动核对指纹。',
  };
}

async function joinLanPair({ url = null, pair_code = null, code = null, name = null } = {}) {
  const fromUri = parsePairUri(code);
  const targetUrl = fromUri?.url || url;
  const effectivePairCode = fromUri?.pair_code || pair_code;
  if (!targetUrl || !effectivePairCode) {
    throw new Error('join 配对需要提供 pair_uri（通过 code 参数）或同时提供 url 与 pair_code');
  }

  const { identity } = getOrCreateIdentity();
  const localName = (name && String(name).trim()) || os.hostname() || 'peer';
  const reqEnvelope = encryptWithPairCode(
    {
      name: localName,
      public_key: identity.public_key,
      sign_public_key: identity.sign_public_key,
    },
    effectivePairCode
  );

  let res;
  try {
    res = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reqEnvelope),
    });
  } catch (err) {
    throw new Error(`连接配对服务失败：${err.message}`);
  }

  if (!res.ok) {
    let detail = '';
    try {
      const errJson = await res.json();
      detail = errJson?.error ? `：${errJson.error}` : '';
    } catch {
      // ignore
    }
    throw new Error(`配对失败（HTTP ${res.status}）${detail}`);
  }

  const respEnvelope = await res.json();
  const peer = decryptWithPairCode(respEnvelope, effectivePairCode);
  const contactName = (peer?.name && String(peer.name).trim()) || 'host-device';
  const { added } = manageContacts({
    action: 'add',
    name: contactName,
    public_key: peer.public_key,
    sign_public_key: peer.sign_public_key,
  });

  return {
    paired: true,
    mode: 'lan_mutual',
    contact: added,
    message: `已与「${added.name}」自动完成双向配对，双方均已加入联系人列表，无需手动核对指纹。`,
  };
}

export async function pairDevice({
  action = 'create',
  code = null,
  name = null,
  url = null,
  pair_code = null,
  port = 0,
  ttl_minutes = 10,
} = {}) {
  if (action === 'create') {
    const result = createPairingCode({ name });
    const qr = tryRenderQr(result.pairing_code);
    return {
      mode: 'offline_code',
      ...result,
      ...qr,
      message: '已生成配对码。将 pairing_code（或二维码）发给另一台设备，对方执行 shuttle_pair(action="accept", code=...) 即可自动校验并加入联系人，无需手动核对指纹。',
    };
  }

  if (action === 'accept') {
    if (code && String(code).trim().startsWith('shuttle://pair')) {
      return await joinLanPair({ code, name });
    }
    return acceptPairingCode({ code, name });
  }

  if (action === 'host') {
    return await hostLanPair({ name, port, ttl_minutes });
  }

  if (action === 'join') {
    if (code && String(code).trim().startsWith('SS1-')) {
      return acceptPairingCode({ code, name });
    }
    return await joinLanPair({ url, pair_code, code, name });
  }

  throw new Error(`不支持的配对操作：${action}（支持 create / accept / host / join）`);
}

