import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {
  createGitBundleWorkspace,
  createProjectArchive,
  extractProjectArchive,
} from './archive.mjs';
import {
  acceptPairingCode,
  computeBundleSha256,
  createPairingCode,
  decryptOrParseBundle,
  decryptProjectFile,
  decryptWithPairCode,
  encryptBundle,
  encryptProjectFile,
  encryptWithPairCode,
  ensureDir,
  generatePairCode,
  getContact,
  getOrCreateIdentity,
  getShuttleHome,
  manageContacts,
  packPlaintextBundle,
  readShp1Header,
} from './crypto.mjs';
import { renderQrAscii, renderQrSvgDataUrl } from './qr.mjs';
import {
  buildDshV4Events,
  importDshNativeV4,
  listDshNativeSessions,
  readDshNativeSession,
} from './dsh_native.mjs';
import {
  appendCodexSessionIndex,
  exportOpenCodeSqliteChildren,
  findDshSqliteDb,
  importDshSqlite,
  importOpenCodeSqlite,
  listCodexStateSqlite,
  listDshSqliteSessions,
  listOpenCodeSqliteSessions,
  readDshSqliteSession,
  readOpenCodeSqliteSession,
  upsertCodexStateSqlite,
} from './sql_store.mjs';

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

export async function exportOpenCodeChildren(mainSessionId, { db_path = null } = {}) {
  return exportOpenCodeSqliteChildren({ db_path, mainSessionId });
}

function normalizeDirKey(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return '';
  let s = path.resolve(dirPath).replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:/.test(s)) s = s.toLowerCase();
  return s;
}

function sameDir(a, b) {
  const ka = normalizeDirKey(a);
  const kb = normalizeDirKey(b);
  return Boolean(ka && kb && ka === kb);
}

function extractTextSnippet(content, maxLen = 80) {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block === 'string' && block.trim()) {
        text = block;
        break;
      }
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        text = block.text;
        break;
      }
    }
  }
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > maxLen ? clean.slice(0, maxLen) + '…' : clean;
}

function readHeadText(filePath, maxBytes = 512 * 1024) {
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) {
    return { text: fs.readFileSync(filePath, 'utf8'), size: stat.size, mtimeMs: stat.mtimeMs };
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const read = fs.readSync(fd, buf, 0, maxBytes, 0);
    return { text: buf.subarray(0, read).toString('utf8'), size: stat.size, mtimeMs: stat.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

function parseSessionFileMeta(filePath, agent) {
  let head;
  try {
    head = readHeadText(filePath);
  } catch {
    return {
      agent,
      session_id: path.basename(filePath, path.extname(filePath)),
      path: filePath,
      project_dir: null,
      title: null,
      message_count: 0,
      size_bytes: 0,
      updated_at: null,
    };
  }

  let project_dir = null;
  let title = null;
  let message_count = 0;
  let session_id = path.basename(filePath, path.extname(filePath));

  if (filePath.endsWith('.jsonl')) {
    const lines = head.text.split('\n');
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!project_dir) {
        const candidateCwd =
          obj.cwd ||
          obj.project_dir ||
          obj.payload?.cwd ||
          obj.message?.cwd ||
          obj.meta?.cwd ||
          null;
        if (typeof candidateCwd === 'string' && candidateCwd.trim()) {
          project_dir = candidateCwd.trim();
        }
      }
      if (obj.type === 'session_meta' && obj.payload?.id) {
        session_id = String(obj.payload.id);
      } else if (typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
        session_id = obj.sessionId.trim();
      }
      const inner = obj.message || obj.payload || obj;
      const role = inner.role || obj.role || obj.type;
      if (role === 'user' || role === 'assistant') {
        message_count += 1;
        if (!title && role === 'user') {
          title = extractTextSnippet(inner.content ?? inner.text);
        }
      }
    }
  } else {
    try {
      const data = JSON.parse(head.text);
      project_dir = data.info?.directory || data.directory || data.project_dir || data.cwd || null;
      title = data.info?.title || data.title || null;
      if (data.info?.id || data.id) session_id = String(data.info?.id || data.id);
      if (Array.isArray(data.messages)) {
        message_count = data.messages.length;
        if (!title) {
          for (const m of data.messages) {
            const role = m.info?.role || m.role;
            if (role === 'user') {
              const firstText = Array.isArray(m.parts)
                ? m.parts.find((p) => p?.type === 'text' && p.text)?.text
                : m.content ?? m.text;
              title = extractTextSnippet(firstText);
              if (title) break;
            }
          }
        }
      }
    } catch {
      // truncated large JSON head — keep defaults
    }
  }

  return {
    agent,
    session_id,
    path: filePath,
    project_dir,
    title,
    message_count,
    size_bytes: head.size,
    updated_at: new Date(head.mtimeMs).toISOString(),
  };
}

function getAgentSessionSourceSpec(agent) {
  if (agent === 'claude-code') return { dir: path.join(getClaudeHome(), 'projects'), pred: (p) => p.endsWith('.jsonl') };
  if (agent === 'codex') return { dir: path.join(getCodexHome(), 'sessions'), pred: (p) => p.endsWith('.jsonl') };
  if (agent === 'dsh') return { dir: path.join(getDshHome(), 'sessions'), pred: (p) => p.endsWith('.jsonl') };
  if (agent === 'gemini-cli') return { dir: path.join(getGeminiHome(), 'tmp'), pred: (p) => p.endsWith('.json') || p.endsWith('.jsonl') };
  if (agent === 'qwen-code') return { dir: path.join(getQwenHome(), 'sessions'), pred: (p) => p.endsWith('.json') || p.endsWith('.jsonl') };
  if (agent === 'antigravity') return { dir: path.join(getAntigravityHome(), 'brain'), pred: (p) => p.endsWith('.jsonl') || p.endsWith('.json') };
  return null;
}

function readOpenCodeSessionFromDb(db, tables, sessionRow, sessionCols) {
  const idCol = ['id', 'session_id'].find((c) => sessionCols.includes(c));
  const sessionId = sessionRow[idCol];
  const msgTable = ['session_message', 'message', 'messages'].find((t) => tables.includes(t));
  const partTable = ['part', 'parts', 'message_part'].find((t) => tables.includes(t));
  const msgCols = msgTable ? getTableColumns(db, msgTable) : [];
  const msgSessionCol = ['session_id', 'sessionID'].find((c) => msgCols.includes(c));
  const partCols = partTable ? getTableColumns(db, partTable) : [];
  const partMsgCol = ['message_id', 'messageID'].find((c) => partCols.includes(c));

  const messages = [];
  if (msgTable && msgSessionCol) {
    const msgRows = db.prepare(`SELECT * FROM ${msgTable} WHERE ${msgSessionCol} = ?`).all(sessionId);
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
        const partRows = db.prepare(`SELECT * FROM ${partTable} WHERE ${partMsgCol} = ?`).all(m.id);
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
  return JSON.stringify({ info: sessionRow, messages });
}

async function listOpenCodeSessions({ db_path = null, project_dir = null, limit = 30 } = {}) {
  const res = listOpenCodeSqliteSessions({ db_path, project_dir, limit });
  return { sessions: res.sessions, projects: res.projects || [], ...(res.note ? { note: res.note } : {}) };
}

function enrichCodexSessions(sessions, codexHome, db_path = null) {
  const { threads } = listCodexStateSqlite({ codexHome, db_path });
  const indexMap = new Map();
  const idxFile = path.join(codexHome, 'session_index.jsonl');
  if (fs.existsSync(idxFile)) {
    try {
      for (const rawLine of fs.readFileSync(idxFile, 'utf8').split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.id && obj.thread_name) indexMap.set(obj.id, obj.thread_name);
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }
  const threadMap = new Map(threads.map((t) => [t.id, t]));
  const seen = new Set();
  const out = sessions.map((s) => {
    seen.add(s.session_id);
    const t = threadMap.get(s.session_id);
    const idxTitle = indexMap.get(s.session_id);
    return {
      ...s,
      project_dir: s.project_dir || t?.cwd || null,
      title: idxTitle || t?.title || s.title || null,
      updated_at: s.updated_at || t?.updated_at || null,
      storage_backend: t ? 'codex:rollout+sqlite' : 'codex:rollout',
    };
  });
  for (const t of threads) {
    if (seen.has(t.id)) continue;
    out.push({
      agent: 'codex',
      session_id: t.id,
      path: t.rollout_path && fs.existsSync(t.rollout_path) ? t.rollout_path : null,
      project_dir: t.cwd || null,
      title: indexMap.get(t.id) || t.title || null,
      message_count: 0,
      size_bytes: 0,
      updated_at: t.updated_at || null,
      storage_backend: 'codex:sqlite',
    });
  }
  return out;
}

export async function listSessions(agent = 'all', { project_dir = null, limit = 30, db_path = null } = {}) {
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 30;
  if (agent === 'all') {
    const allSessions = [];
    const notes = {};
    for (const ag of SUPPORTED_AGENTS) {
      if (ag === 'generic') continue;
      const res = await listSessions(ag, { project_dir, limit: max, db_path: null });
      allSessions.push(...res.sessions);
      if (res.note) notes[ag] = res.note;
    }
    allSessions.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    return {
      agent: 'all',
      sessions: allSessions.slice(0, max),
      ...(Object.keys(notes).length > 0 ? { notes } : {}),
    };
  }

  if (!SUPPORTED_AGENTS.includes(agent)) {
    throw new Error(`不支持的 agent：${agent}（可选：all / ${SUPPORTED_AGENTS.join(' / ')}）`);
  }

  if (agent === 'opencode') {
    const res = await listOpenCodeSessions({ db_path, project_dir, limit: max });
    return { agent, ...res };
  }

  if (agent === 'dsh') {
    const dshHome = getDshHome();
    const native = listDshNativeSessions({ dshHome, project_dir, limit: Math.max(max, 100) }).sessions;
    const sqlRes = listDshSqliteSessions({ dshHome, db_path, project_dir }).sessions;
    const byId = new Map();
    for (const s of [...native, ...sqlRes]) {
      if (!byId.has(s.session_id)) byId.set(s.session_id, s);
    }
    const merged = Array.from(byId.values()).sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    return { agent, sessions: merged.slice(0, max) };
  }

  const spec = getAgentSessionSourceSpec(agent);
  if (!spec) {
    return { agent, sessions: [], note: 'generic 模式请直接通过 session_file 指定文件' };
  }

  const files = findFilesRecursive(spec.dir, spec.pred).sort((a, b) => b.mtimeMs - a.mtimeMs);
  let sessions = files.slice(0, Math.max(max * 3, 200)).map((f) => {
    const meta = parseSessionFileMeta(f.path, agent);
    // Mark Claude Code subagent transcripts so they don't bloat top-level workspaces
    if (agent === 'claude-code' && f.path.split(path.sep).includes('subagents')) {
      meta.parent_id = meta.parent_id || 'subagent';
    }
    return meta;
  });
  if (agent === 'codex') {
    sessions = enrichCodexSessions(sessions, getCodexHome(), db_path);
  }
  if (project_dir) {
    sessions = sessions.filter((s) => s.project_dir && sameDir(s.project_dir, project_dir));
  }
  sessions.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
  return {
    agent,
    sessions: sessions.slice(0, max),
  };
}

export async function listWorkspaces({ agent = 'all', project_dir = null, limit = 50, db_path = null } = {}) {
  const perAgentCap = 1000;
  const { sessions, notes } = await listSessions(agent, { project_dir, limit: perAgentCap, db_path });
  const grouped = new Map();

  for (const s of sessions) {
    // Count child sub-sessions without letting them appear as top-level conversations
    const isChild = Boolean(s.parent_id);
    const key = s.project_dir ? normalizeDirKey(s.project_dir) : '__unbound__';
    if (!grouped.has(key)) {
      const wsDir = s.project_dir || null;
      const git = wsDir && fs.existsSync(wsDir) ? collectGitInfo(wsDir) : null;
      grouped.set(key, {
        project_dir: wsDir,
        exists: Boolean(wsDir && fs.existsSync(wsDir)),
        is_git_repo: Boolean(git),
        git_branch: git?.branch || null,
        git_dirty: git ? git.dirty : null,
        agents: new Set(),
        storage_backends: new Set(),
        session_count: 0,
        child_session_count: 0,
        latest_updated_at: null,
        sessions: [],
      });
    }
    const entry = grouped.get(key);
    entry.agents.add(s.agent);
    if (s.storage_backend) entry.storage_backends.add(s.storage_backend);
    if (isChild) {
      entry.child_session_count += 1;
      continue;
    }
    entry.session_count += 1;
    if (s.updated_at && (!entry.latest_updated_at || s.updated_at > entry.latest_updated_at)) {
      entry.latest_updated_at = s.updated_at;
    }
    entry.sessions.push(s);
  }

  const workspaces = Array.from(grouped.values())
    .map((w) => ({
      ...w,
      agents: Array.from(w.agents),
      storage_backends: Array.from(w.storage_backends),
      sessions: w.sessions.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || ''))),
    }))
    .sort((a, b) => String(b.latest_updated_at || '').localeCompare(String(a.latest_updated_at || '')))
    .slice(0, Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 50);

  return {
    workspaces,
    ...(notes ? { notes } : {}),
  };
}

async function resolveOpenCodeFromSqlite(session_id, project_dir, requireProjectMatch, db_path = null) {
  return readOpenCodeSqliteSession({ db_path, session_id, project_dir, requireProjectMatch });
}

async function resolveSessionSource(agent, session_id, session_file, project_dir = null, { requireProjectMatch = false, db_path = null } = {}) {
  if (session_file) {
    if (!fs.existsSync(session_file)) {
      throw new Error(`指定的会话文件不存在：${session_file}`);
    }
    const raw = fs.readFileSync(session_file, 'utf8');
    const rawFormat = session_file.endsWith('.jsonl') ? 'jsonl' : 'json';
    const meta = parseSessionFileMeta(session_file, agent);
    const derivedId = session_id || meta.session_id || path.basename(session_file, path.extname(session_file));
    return { raw, rawFormat, source: session_file, sessionId: derivedId, detectedProjectDir: meta.project_dir };
  }

  if (agent === 'opencode') {
    const args2x = session_id ? ['session', 'export', session_id] : ['session', 'export'];
    if (!db_path && (!project_dir || session_id)) {
      try {
        const raw = execFileSync('opencode', args2x, {
          encoding: 'utf8',
          maxBuffer: 20 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let sid = session_id || null;
        let detectedProjectDir = null;
        try {
          const parsed = JSON.parse(raw);
          if (!sid) sid = parsed.info?.id || parsed.id || null;
          detectedProjectDir = parsed.info?.directory || parsed.directory || null;
        } catch {
          // ignore
        }
        return { raw, rawFormat: 'json', source: `opencode ${args2x.join(' ')}`, sessionId: sid, detectedProjectDir };
      } catch {
        // Fallback to SQLite before trying 1.x CLI
      }
    }

    const fromDb = await resolveOpenCodeFromSqlite(session_id, project_dir, requireProjectMatch, db_path);
    if (fromDb) return fromDb;

    if (requireProjectMatch && project_dir) {
      throw new Error(`未在 OpenCode 中找到工作区「${project_dir}」对应的会话`);
    }

    const args1x = session_id ? ['export', session_id] : ['export'];
    try {
      const raw = execFileSync('opencode', args1x, {
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { raw, rawFormat: 'json', source: `opencode ${args1x.join(' ')}`, sessionId: session_id || null, detectedProjectDir: null };
    } catch {
      throw new Error('无法调用 opencode session export 且未在 SQLite 数据库找到匹配会话，请确认 OpenCode 已安装或改用 session_file 指定导出的 JSON 文件');
    }
  }

  if (agent === 'dsh') {
    const dshHome = getDshHome();
    const fromSql = readDshSqliteSession({ dshHome, db_path, session_id, project_dir, requireProjectMatch });
    if (fromSql) return fromSql;
    const fromNative = readDshNativeSession({ dshHome, session_id, project_dir, requireProjectMatch });
    if (fromNative) return fromNative;
    if (requireProjectMatch && project_dir) {
      throw new Error(`未在 DSH 中找到工作区「${project_dir}」对应的会话`);
    }
  }

  const spec = getAgentSessionSourceSpec(agent);
  if (!spec) {
    throw new Error(`agent=${agent} 需要通过 session_file 指定会话文件`);
  }

  const files = findFilesRecursive(spec.dir, spec.pred).sort((a, b) => b.mtimeMs - a.mtimeMs);
  let target = null;
  let targetMeta = null;

  if (session_id) {
    for (const f of files) {
      const base = path.basename(f.path, path.extname(f.path));
      if (base === session_id || f.name.includes(session_id)) {
        target = f;
        targetMeta = parseSessionFileMeta(f.path, agent);
        break;
      }
      const meta = parseSessionFileMeta(f.path, agent);
      if (meta.session_id === session_id) {
        target = f;
        targetMeta = meta;
        break;
      }
    }
  } else if (project_dir) {
    for (const f of files) {
      const meta = parseSessionFileMeta(f.path, agent);
      if (meta.project_dir && sameDir(meta.project_dir, project_dir)) {
        target = f;
        targetMeta = meta;
        break;
      }
    }
    if (!target) {
      if (requireProjectMatch) {
        throw new Error(`未在 ${agent} 中找到工作区「${project_dir}」对应的会话`);
      }
      target = files[0] || null;
      targetMeta = target ? parseSessionFileMeta(target.path, agent) : null;
    }
  } else {
    target = files[0] || null;
    targetMeta = target ? parseSessionFileMeta(target.path, agent) : null;
  }

  if (!target) {
    throw new Error(`未在 ${spec.dir} 中找到 ${agent} 会话文件，请使用 session_file 手工指定`);
  }
  const raw = fs.readFileSync(target.path, 'utf8');
  const rawFormat = target.path.endsWith('.jsonl') ? 'jsonl' : 'json';
  const sid = session_id || targetMeta?.session_id || path.basename(target.path, path.extname(target.path));
  return { raw, rawFormat, source: target.path, sessionId: sid, detectedProjectDir: targetMeta?.project_dir || null };
}

function safeFileSegment(str) {
  return String(str || 'session').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
}

function companionWorkspacePath(bundlePath) {
  if (!bundlePath || typeof bundlePath !== 'string') return null;
  if (bundlePath.endsWith('.shuttle.json')) {
    return bundlePath.slice(0, -'.shuttle.json'.length) + '.project.shuttle.bin';
  }
  return bundlePath + '.project.shuttle.bin';
}

function uploadFileStream(urlStr, filePath) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === 'https:' ? https : http;
    const stat = fs.statSync(filePath);
    const req = mod.request(
      parsed,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(stat.size),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    const rs = fs.createReadStream(filePath);
    rs.on('error', (err) => {
      req.destroy(err);
      reject(err);
    });
    rs.pipe(req);
  });
}

function downloadFileStream(urlStr, destPath) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === 'https:' ? https : http;
    ensureDir(path.dirname(destPath));
    const req = mod.get(parsed, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({ ok: false, status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') });
        });
        return;
      }
      const out = fs.createWriteStream(destPath);
      let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
      });
      res.on('error', (err) => {
        out.destroy();
        try {
          if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        } catch {
          // ignore
        }
        reject(err);
      });
      out.on('error', (err) => {
        res.destroy();
        try {
          if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        } catch {
          // ignore
        }
        reject(err);
      });
      out.on('finish', () => {
        resolve({ ok: true, status: res.statusCode, size_bytes: bytes });
      });
      res.pipe(out);
    });
    req.on('error', reject);
  });
}

export async function packSession({
  agent,
  session_id = null,
  session_file = null,
  project_dir = null,
  db_path = null,
  note = null,
  encrypt_to = null,
  encrypt_to_contact = null,
  passphrase = null,
  summarize_old = false,
  include_project = 'none',
  include_git = true,
  exclude = [],
  include_secrets = false,
  respect_gitignore = true,
  _require_project_match = false,
}) {
  if (!SUPPORTED_AGENTS.includes(agent)) {
    throw new Error(`不支持的 agent：${agent}（可选：${SUPPORTED_AGENTS.join(' / ')}）`);
  }
  if (!['none', 'archive', 'full', 'git-bundle'].includes(include_project)) {
    throw new Error(`不支持的 include_project 模式：${include_project}（可选：none / archive / full / git-bundle）`);
  }

  let resolvedEncryptTo = encrypt_to || null;
  if (encrypt_to_contact) {
    const contact = getContact(encrypt_to_contact);
    resolvedEncryptTo = contact.public_key;
  }

  if (include_project !== 'none') {
    if (!project_dir || !fs.existsSync(project_dir)) {
      throw new Error('启用 include_project 时必须提供有效的 project_dir');
    }
    if (include_secrets && !resolvedEncryptTo && !passphrase) {
      throw new Error('安全策略拒绝：包含敏感文件时必须启用加密（encrypt_to / encrypt_to_contact / passphrase）');
    }
  }

  const { raw, rawFormat, source, sessionId, detectedProjectDir } = await resolveSessionSource(
    agent,
    session_id,
    session_file,
    project_dir,
    { requireProjectMatch: _require_project_match, db_path }
  );
  const resolvedProjectDir = project_dir || detectedProjectDir || null;
  const git = collectGitInfo(resolvedProjectDir);
  const transcript_markdown = normalizeTranscript(raw, rawFormat, agent, { summarizeOld: summarize_old });

  let children = [];
  let children_note = null;
  if (agent === 'opencode') {
    const childResult = await exportOpenCodeChildren(sessionId, { db_path });
    children = childResult.children || [];
    children_note = childResult.note || null;
  }

  const { identity } = getOrCreateIdentity();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = `${stamp}-${safeFileSegment(agent)}-${safeFileSegment(sessionId || 'latest')}`;
  const outboxDir = getOutboxDir();
  const bundle_path = path.join(outboxDir, `${baseName}.shuttle.json`);

  let workspace = null;
  let workspace_summary = null;
  if (include_project !== 'none') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-ws-'));
    try {
      const tmpArchive = path.join(tmpDir, 'workspace.tar.gz');
      const archRes =
        include_project === 'git-bundle'
          ? await createGitBundleWorkspace({
              projectDir: project_dir,
              outPath: tmpArchive,
              exclude,
              includeSecrets: include_secrets,
            })
          : await createProjectArchive({
              projectDir: project_dir,
              outPath: tmpArchive,
              includeGit: include_git,
              exclude,
              includeSecrets: include_secrets,
              respectGitignore: include_project === 'full' ? false : respect_gitignore,
              useDefaultExcludes: include_project !== 'full',
              mode: include_project === 'full' ? 'full' : 'archive',
            });

      const blobPath = path.join(outboxDir, `${baseName}.project.shuttle.bin`);
      const encBlob = await encryptProjectFile({
        inPath: tmpArchive,
        outPath: blobPath,
        encryptTo: resolvedEncryptTo,
        passphrase,
        workspaceMode: include_project,
        plainSha256: archRes.sha256,
        plainSize: archRes.size_bytes,
        senderIdentity: identity,
      });

      workspace = {
        mode: include_project,
        sha256: archRes.sha256,
        size_bytes: encBlob.size_bytes,
        plain_size_bytes: archRes.size_bytes,
        file_count: archRes.file_count,
        has_git: archRes.has_git,
        excluded_count: archRes.excluded_count,
        excluded_secrets: archRes.excluded_secrets,
        included_secrets: archRes.included_secrets,
        encryption_mode: encBlob.encryption_mode,
        encrypted_archive_path: blobPath,
        dependency_hints: archRes.dependency_hints,
      };
      workspace_summary = workspace;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const bundle = {
    shuttle_bundle: 1,
    created_at: new Date().toISOString(),
    source_agent: agent,
    session_id: sessionId || null,
    source,
    project_dir: resolvedProjectDir,
    note: note || null,
    git,
    raw_format: rawFormat,
    raw,
    transcript_markdown,
    ...(children.length > 0 ? { children } : {}),
    ...(workspace ? { workspace } : {}),
  };
  bundle.sha256 = computeBundleSha256(bundle);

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
    ...(workspace_summary ? { workspace: workspace_summary } : {}),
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

export async function serveBundle({ bundle_path, workspace_path = null, port = 0, ttl_minutes = 30 }) {
  if (!bundle_path || !fs.existsSync(bundle_path)) {
    throw new Error(`交接包文件不存在：${bundle_path}`);
  }
  const content = fs.readFileSync(bundle_path);
  const autoWs = companionWorkspacePath(bundle_path);
  const resolvedWsPath = workspace_path || (autoWs && fs.existsSync(autoWs) ? autoWs : null);
  const hasWorkspace = Boolean(resolvedWsPath && fs.existsSync(resolvedWsPath));
  const wsSize = hasWorkspace ? fs.statSync(resolvedWsPath).size : 0;

  const token = crypto.randomBytes(16).toString('hex'); // 128-bit token
  const wsToken = hasWorkspace ? crypto.randomBytes(16).toString('hex') : null;
  const ttlMs = Math.max(Number(ttl_minutes) || 30, 0.001) * 60_000;
  const expiresAt = Date.now() + ttlMs;
  let bundleConsumed = false;
  let wsConsumed = !hasWorkspace;

  let record;
  let lanIp = getLanIp();
  let actualPort = 0;

  const maybeClose = () => {
    if (bundleConsumed && wsConsumed) {
      clearTimeout(record.timer);
      activeServers.delete(record);
      try {
        server.close();
      } catch {
        // ignore
      }
    }
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && reqUrl.pathname === `/bundle/${token}`) {
      if (bundleConsumed || Date.now() >= expiresAt) {
        res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '链接已失效或已过期' }));
        return;
      }
      bundleConsumed = true;
      const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': content.length,
        'Cache-Control': 'no-store',
      };
      if (hasWorkspace) {
        const hostHeader = req.headers.host || `${lanIp}:${actualPort}`;
        headers['X-Shuttle-Workspace-Url'] = `http://${hostHeader}/workspace/${wsToken}`;
      }
      res.writeHead(200, headers);
      res.end(content, maybeClose);
      return;
    }

    if (hasWorkspace && req.method === 'GET' && reqUrl.pathname === `/workspace/${wsToken}`) {
      if (wsConsumed || Date.now() >= expiresAt) {
        res.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '项目下载链接已失效或已过期' }));
        return;
      }
      wsConsumed = true;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': wsSize,
        'Cache-Control': 'no-store',
      });
      const rs = fs.createReadStream(resolvedWsPath);
      rs.on('error', () => {
        res.destroy();
        maybeClose();
      });
      res.on('close', maybeClose);
      rs.pipe(res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '链接无效' }));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', resolve);
  });

  const addr = server.address();
  actualPort = addr.port;
  const url = `http://${lanIp}:${actualPort}/bundle/${token}`;
  const local_url = `http://127.0.0.1:${actualPort}/bundle/${token}`;
  const workspace_url = hasWorkspace ? `http://${lanIp}:${actualPort}/workspace/${wsToken}` : null;
  const workspace_local_url = hasWorkspace ? `http://127.0.0.1:${actualPort}/workspace/${wsToken}` : null;

  const timer = setTimeout(() => {
    bundleConsumed = true;
    wsConsumed = true;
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
    ...(hasWorkspace
      ? {
          workspace_url,
          workspace_local_url,
          workspace_size_bytes: wsSize,
        }
      : {}),
  };
}

function encodeClaudeProjectPath(projectDir) {
  return path.resolve(projectDir).replace(/[:\\/]/g, '-');
}

function extractNormalizedMessages(bundle) {
  const out = [];
  if (bundle.raw_format === 'json') {
    try {
      const data = JSON.parse(bundle.raw);
      const list = Array.isArray(data?.messages) ? data.messages : Array.isArray(data) ? data : [];
      for (const msg of list) {
        if (!msg || typeof msg !== 'object') continue;
        const role = msg.info?.role || msg.info?.type || msg.role || msg.type || 'user';
        if (role === 'idle' || String(role).endsWith('-switched')) continue;
        let text = '';
        if (Array.isArray(msg.parts)) {
          text = formatOpenCodeParts(msg.parts, false);
        } else if (Array.isArray(msg.info?.content)) {
          text = formatGenericContent(msg.info.content, false);
        } else if (msg.content !== undefined) {
          text = formatGenericContent(msg.content, false);
        } else if (typeof msg.info?.text === 'string') {
          text = msg.info.text;
        } else if (typeof msg.text === 'string') {
          text = msg.text;
        }
        if (text.trim()) {
          const normRole = role === 'assistant' ? 'assistant' : role === 'system' ? 'system' : 'user';
          out.push({ role: normRole, text: text.trim() });
        }
      }
    } catch {
      // fall through to markdown parsing
    }
  } else if (bundle.raw_format === 'jsonl') {
    for (const rawLine of String(bundle.raw || '').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const item = JSON.parse(line);
        // DSH v4 event log rows
        if (item.type === 'user/message') {
          const c = item.data?.content ?? item.data?.message?.content;
          const text = c !== undefined ? formatGenericContent(c, false) : (typeof item.data?.text === 'string' ? item.data.text : '');
          if (text.trim()) out.push({ role: 'user', text: text.trim() });
          continue;
        }
        if (item.type === 'assistant/message') {
          const c = item.data?.message?.content ?? item.data?.content;
          const text = c !== undefined ? formatGenericContent(c, false) : (typeof item.data?.text === 'string' ? item.data.text : '');
          if (text.trim()) out.push({ role: 'assistant', text: text.trim() });
          continue;
        }
        if (item.type === 'system/message') {
          const c = item.data?.content ?? item.data?.message?.content;
          const text = c !== undefined ? formatGenericContent(c, false) : '';
          if (text.trim()) out.push({ role: 'system', text: text.trim() });
          continue;
        }
        const inner = item.message || item.payload || item;
        const role = inner.role || item.role || item.type;
        if (role !== 'user' && role !== 'assistant' && role !== 'system') continue;
        let text = '';
        if (inner.content !== undefined) text = formatGenericContent(inner.content, false);
        else if (typeof inner.text === 'string') text = inner.text;
        if (text.trim()) {
          out.push({ role, text: text.trim() });
        }
      } catch {
        // skip invalid line
      }
    }
  }

  if (out.length === 0 && bundle.transcript_markdown) {
    const sections = String(bundle.transcript_markdown).split(/\n(?=###\s+)/);
    for (const sec of sections) {
      const m = sec.match(/^###\s+([^\n]+)\n+([\s\S]*)$/);
      if (!m) continue;
      const rawRole = m[1].trim().toLowerCase();
      const role = rawRole === 'assistant' ? 'assistant' : rawRole === 'system' ? 'system' : 'user';
      const text = m[2].trim();
      if (text) out.push({ role, text });
    }
  }
  return out;
}

function rewriteClaudeJsonl(raw, targetProject, sid) {
  const lines = [];
  for (const rawLine of String(raw || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (targetProject) {
        if (obj.cwd !== undefined || obj.type === 'user' || obj.type === 'assistant') obj.cwd = targetProject;
        if (obj.project_dir !== undefined) obj.project_dir = targetProject;
      }
      if (sid && obj.sessionId !== undefined) obj.sessionId = sid;
      lines.push(JSON.stringify(obj));
    } catch {
      lines.push(rawLine);
    }
  }
  return lines.join('\n') + '\n';
}

function convertToClaudeJsonl(bundle, targetProject, sid) {
  const messages = extractNormalizedMessages(bundle);
  const now = new Date().toISOString();
  let parentUuid = null;
  const lines = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const uuid = crypto.randomUUID();
    const contentText =
      i === 0 && bundle.note
        ? `[Session Shuttle Handoff from ${bundle.source_agent}: ${bundle.note}]\n\n${msg.text}`
        : msg.text;
    const entry = {
      type: msg.role,
      uuid,
      parentUuid,
      sessionId: sid,
      cwd: targetProject,
      timestamp: now,
      message: {
        role: msg.role,
        content: [{ type: 'text', text: contentText }],
      },
    };
    lines.push(JSON.stringify(entry));
    parentUuid = uuid;
  }
  return lines.join('\n') + '\n';
}

function rewriteCodexJsonl(raw, targetProject, sid) {
  const lines = [];
  for (const rawLine of String(raw || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (targetProject) {
        if (obj.cwd !== undefined) obj.cwd = targetProject;
        if (obj.payload && typeof obj.payload === 'object') {
          if (obj.type === 'session_meta' || obj.type === 'turn_context' || obj.payload.cwd !== undefined) {
            obj.payload.cwd = targetProject;
          }
        }
      }
      if (sid && obj.type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
        obj.payload.id = sid;
      }
      lines.push(JSON.stringify(obj));
    } catch {
      lines.push(rawLine);
    }
  }
  return lines.join('\n') + '\n';
}

function convertToCodexJsonl(bundle, targetProject, sid) {
  const messages = extractNormalizedMessages(bundle);
  const now = new Date().toISOString();
  const lines = [
    JSON.stringify({
      timestamp: now,
      type: 'session_meta',
      payload: {
        id: sid,
        cwd: targetProject,
        timestamp: now,
        originator: 'session-shuttle',
        source_agent: bundle.source_agent,
      },
    }),
  ];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const contentText =
      i === 0 && bundle.note
        ? `[Session Shuttle Handoff from ${bundle.source_agent}: ${bundle.note}]\n\n${msg.text}`
        : msg.text;
    lines.push(
      JSON.stringify({
        timestamp: now,
        type: 'response_item',
        payload: {
          type: 'message',
          role: msg.role,
          content: [{ type: msg.role === 'assistant' ? 'output_text' : 'input_text', text: contentText }],
        },
      })
    );
  }
  return lines.join('\n') + '\n';
}

function rewriteOpenCodeJson(raw, targetProject) {
  if (!targetProject) return raw;
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') {
      if (data.info && typeof data.info === 'object') {
        data.info.directory = targetProject;
        if (data.info.path && typeof data.info.path === 'object' && data.info.path.root) {
          data.info.path.root = targetProject;
        }
      } else {
        data.directory = targetProject;
      }
      return JSON.stringify(data);
    }
  } catch {
    // keep raw as-is
  }
  return raw;
}

function convertToOpenCodeJson(bundle, targetProject, sid) {
  const messages = extractNormalizedMessages(bundle);
  const now = Date.now();
  return JSON.stringify({
    info: {
      id: sid,
      title: bundle.note || `Handoff from ${bundle.source_agent}`,
      directory: targetProject,
      time: { created: now, updated: now },
    },
    messages: messages.map((msg, i) => ({
      info: { id: `msg_${i + 1}`, role: msg.role },
      parts: [
        {
          type: 'text',
          text:
            i === 0 && bundle.note
              ? `[Session Shuttle Handoff from ${bundle.source_agent}: ${bundle.note}]\n\n${msg.text}`
              : msg.text,
        },
      ],
    })),
  });
}

function ensureGitInfoExclude(projectDir, pattern = '.shuttle/') {
  try {
    const infoDir = path.join(projectDir, '.git', 'info');
    if (!fs.existsSync(infoDir)) return;
    const excludePath = path.join(infoDir, 'exclude');
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const lines = existing.split(/\r?\n/).map((l) => l.trim());
    if (!lines.includes(pattern)) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(excludePath, `${existing}${prefix}${pattern}\n`, 'utf8');
    }
  } catch {
    // best effort only
  }
}

function writeHandoffFiles({ bundle, targetProject, git_check = null, workspace_result = null, write_handoff = true }) {
  if (!write_handoff) return { handoff_path: null, workspace_handoff_path: null };
  const sid = safeFileSegment(bundle.session_id || `shuttle-${Date.now()}`);
  const lines = [
    '# Session Shuttle Handoff',
    '',
    `- **Source Agent**: \`${bundle.source_agent}\``,
    `- **Session ID**: \`${bundle.session_id || 'unknown'}\``,
    `- **Created At**: ${bundle.created_at || 'unknown'}`,
    `- **Workspace**: \`${targetProject || bundle.project_dir || 'unspecified'}\``,
  ];
  if (bundle.note) lines.push(`- **Note**: ${bundle.note}`);
  if (git_check?.status) lines.push(`- **Git Status**: ${git_check.status} — ${git_check.message || ''}`);
  const hints = workspace_result?.dependency_hints || bundle.workspace?.dependency_hints || [];
  if (hints.length > 0) lines.push(`- **Suggested Setup**: ${hints.map((h) => `\`${h}\``).join(', ')}`);
  lines.push('', '---', '', bundle.transcript_markdown || '');
  const content = lines.join('\n') + '\n';

  const handoffsDir = path.join(getShuttleHome(), 'handoffs');
  ensureDir(handoffsDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const handoff_path = path.join(handoffsDir, `${stamp}-${sid}.md`);
  fs.writeFileSync(handoff_path, content, 'utf8');

  let workspace_handoff_path = null;
  if (targetProject && fs.existsSync(targetProject) && fs.statSync(targetProject).isDirectory()) {
    const wsShuttleDir = path.join(targetProject, '.shuttle');
    ensureDir(wsShuttleDir);
    workspace_handoff_path = path.join(wsShuttleDir, 'handoff.md');
    fs.writeFileSync(workspace_handoff_path, content, 'utf8');
    ensureGitInfoExclude(targetProject, '.shuttle/');
  }

  return { handoff_path, workspace_handoff_path };
}

function buildEffectivePathMap(rawBundle, projectDir) {
  const config = loadConfig();
  const baseMap = Array.isArray(config.path_map) ? config.path_map.slice() : [];
  if (rawBundle.project_dir && projectDir && !sameDir(rawBundle.project_dir, projectDir)) {
    const alreadyMapped = baseMap.some(
      (rule) => rule?.from && sameDir(rule.from, rawBundle.project_dir) && rule?.to && sameDir(rule.to, projectDir)
    );
    if (!alreadyMapped) {
      baseMap.unshift({ from: rawBundle.project_dir, to: path.resolve(projectDir) });
    }
  }
  return { ...config, path_map: baseMap };
}

function performTargetImport({ bundle, target_agent, project_dir, db_path = null, apply, git_check = null, workspace_result = null, write_handoff = false }) {
  const warnings = [];
  if (!apply) {
    return {
      imported: false,
      mode: 'preview',
      message: '未启用 apply=true，仅完成校验与上下文解析。如需写入目标 agent，请传入 apply=true。',
      warnings,
    };
  }

  const targetProject = project_dir ? path.resolve(project_dir) : bundle.project_dir || process.cwd();
  const sid = safeFileSegment(bundle.session_id || `shuttle-${Date.now()}`);
  const isCrossAgent = bundle.source_agent !== target_agent;

  if (target_agent === 'opencode') {
    // 1. Primary path: Direct SQLite import (V2 / V1 schema-probed, project-aligned, child-tree preserved)
    const sqlRes = importOpenCodeSqlite({
      bundle,
      targetProject,
      db_path,
      extractMessages: extractNormalizedMessages,
    });
    if (sqlRes.imported) {
      return sqlRes;
    }
    if (sqlRes.reason === 'unknown_schema' || sqlRes.reason === 'sqlite_write_failed') {
      const handoff = writeHandoffFiles({ bundle, targetProject, git_check, workspace_result, write_handoff });
      return {
        ...sqlRes,
        ...handoff,
        warnings,
      };
    }
    if (sqlRes.message) {
      warnings.push(sqlRes.message);
    }

    // 2. Secondary path: OpenCode CLI import if DB not found or node:sqlite unavailable
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-opencode-'));
    try {
      const mainFile = path.join(tmpDir, 'main.json');
      const isNative = bundle.raw_format === 'json' && bundle.source_agent === 'opencode';
      const payload = isNative
        ? rewriteOpenCodeJson(bundle.raw, targetProject)
        : convertToOpenCodeJson(bundle, targetProject, sid);
      fs.writeFileSync(mainFile, payload, 'utf8');
      const args = ['session', 'import', mainFile];
      if (targetProject) args.push('--directory', targetProject);
      try {
        execFileSync('opencode', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        const importedChildren = [];
        if (isNative && Array.isArray(bundle.children)) {
          for (let i = 0; i < bundle.children.length; i++) {
            const child = bundle.children[i];
            const childFile = path.join(tmpDir, `child-${i}.json`);
            fs.writeFileSync(childFile, rewriteOpenCodeJson(child.raw, targetProject), 'utf8');
            const cArgs = ['session', 'import', childFile];
            if (targetProject) cArgs.push('--directory', targetProject);
            execFileSync('opencode', cArgs, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
            importedChildren.push(child.session_id);
          }
        }
        if (!isNative) {
          warnings.push('跨 Agent 转换：已将对话文本转换为 OpenCode 导入格式（底层工具调用结构已扁平化）');
        }
        return {
          imported: true,
          mode: isNative ? 'native' : 'converted_native',
          workspace_dir: targetProject,
          message: `已导入 OpenCode 主会话${importedChildren.length > 0 ? `及 ${importedChildren.length} 个子会话` : ''}并绑定工作区 ${targetProject}`,
          imported_children: importedChildren,
          warnings,
        };
      } catch (err) {
        const handoff = writeHandoffFiles({ bundle, targetProject, git_check, workspace_result, write_handoff });
        return {
          imported: false,
          mode: write_handoff ? 'fallback_markdown' : 'error',
          workspace_dir: targetProject,
          ...handoff,
          message: write_handoff
            ? `OpenCode 导入失败（${err.message}），已按请求写入交接文档`
            : `OpenCode 导入失败（${err.message}）。请确认 opencode.db 存在（或传入 db_path），或使用 Node >= 22。`,
          warnings,
        };
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  if (target_agent === 'claude-code') {
    const encoded = encodeClaudeProjectPath(targetProject);
    const destDir = path.join(getClaudeHome(), 'projects', encoded);
    ensureDir(destDir);
    const destFile = path.join(destDir, `${sid}.jsonl`);
    const isNative = bundle.raw_format === 'jsonl' && !isCrossAgent;
    const content = isNative
      ? rewriteClaudeJsonl(bundle.raw, targetProject, sid)
      : convertToClaudeJsonl(bundle, targetProject, sid);
    fs.writeFileSync(destFile, content, 'utf8');
    if (!isNative) {
      warnings.push(`跨 Agent 转换：已将 ${bundle.source_agent} 会话转换为 Claude Code JSONL 并绑定工作区`);
    }
    return {
      imported: true,
      mode: isNative ? 'native' : 'converted_native',
      workspace_dir: targetProject,
      written_path: destFile,
      resume_cwd: targetProject,
      resume_command: `claude --resume ${sid}`,
      message: `已导入 Claude Code 会话并绑定工作区 ${targetProject}，可执行：claude --resume ${sid}`,
      warnings,
    };
  }

  if (target_agent === 'codex') {
    const codexHome = getCodexHome();
    const now = new Date();
    const yyyy = String(now.getUTCFullYear());
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(now.getUTCDate()).padStart(2, '0');
    const destDir = path.join(codexHome, 'sessions', yyyy, mm, dd);
    ensureDir(destDir);
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const destFile = path.join(destDir, `rollout-${stamp}-${sid}.jsonl`);
    const isNative = bundle.raw_format === 'jsonl' && !isCrossAgent;
    const content = isNative
      ? rewriteCodexJsonl(bundle.raw, targetProject, sid)
      : convertToCodexJsonl(bundle, targetProject, sid);
    fs.writeFileSync(destFile, content, 'utf8');

    const msgs = extractNormalizedMessages(bundle);
    const firstUser = msgs.find((m) => m.role === 'user')?.text || '';
    const title = bundle.note || (firstUser ? firstUser.slice(0, 80) : `Session ${sid}`);
    const sqlIdx = upsertCodexStateSqlite({
      codexHome,
      db_path,
      sessionId: sid,
      rolloutPath: destFile,
      targetProject,
      title,
      firstUserMessage: firstUser,
      git: bundle.git || null,
    });
    const idxJsonl = appendCodexSessionIndex({ codexHome, sessionId: sid, title });

    if (!isNative) {
      warnings.push(`跨 Agent 转换：已将 ${bundle.source_agent} 会话转换为 Codex rollout JSONL 并绑定工作区`);
    }
    if (sqlIdx.indexed) {
      warnings.push(`已同步写入 Codex SQLite 索引（${path.basename(sqlIdx.db_path)} threads 表）`);
    }
    return {
      imported: true,
      mode: isNative ? 'native' : 'converted_native',
      workspace_dir: targetProject,
      written_path: destFile,
      sqlite_indexed: Boolean(sqlIdx.indexed),
      ...(sqlIdx.db_path ? { sqlite_db_path: sqlIdx.db_path } : {}),
      session_index_updated: Boolean(idxJsonl.updated),
      resume_cwd: targetProject,
      resume_command: `codex resume ${sid}`,
      message: `已导入 Codex 会话并绑定工作区 ${targetProject}${sqlIdx.indexed ? '（已更新 state SQLite 索引）' : ''}，可执行：codex resume ${sid}`,
      warnings,
    };
  }

  if (target_agent === 'dsh') {
    const dshHome = getDshHome();
    const msgs = extractNormalizedMessages(bundle);

    // 1. If DSH SQLite backend is explicitly provided or detected, write directly into SQLite
    const dshSqlDb = findDshSqliteDb(dshHome, db_path);
    if (dshSqlDb) {
      const dshSid =
        bundle.session_id && /^session-[0-9a-f-]{8,}$/i.test(bundle.session_id)
          ? bundle.session_id
          : `session-${crypto.randomUUID()}`;
      const { header, events } = buildDshV4Events({
        messages: msgs,
        sessionId: dshSid,
        targetProject,
        note: bundle.note || null,
        sourceAgent: bundle.source_agent || 'generic',
        createdAt: bundle.created_at ? Date.parse(bundle.created_at) || Date.now() : Date.now(),
      });
      const sqlRes = importDshSqlite({
        dshHome,
        db_path: dshSqlDb,
        targetProject,
        sessionId: dshSid,
        header,
        events,
      });
      if (sqlRes.imported) {
        return sqlRes;
      }
      warnings.push(sqlRes.message || 'DSH SQLite 写入失败，尝试原生 v4 zstd 导入');
    }

    // 2. Primary DSH-Go native v4 import (multi-frame checksummed zstd + workspace.json + self-verify)
    const nativeRes = importDshNativeV4({
      bundle,
      targetProject,
      dshHome,
      messages: msgs,
    });
    if (nativeRes.imported) {
      if (warnings.length > 0) nativeRes.warnings = [...warnings, ...(nativeRes.warnings || [])];
      return nativeRes;
    }
    if (nativeRes.message) warnings.push(nativeRes.message);

    // 3. Fallback: DSH_SHUTTLE_CLI if configured
    const cli = process.env.DSH_SHUTTLE_CLI;
    if (cli) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-dsh-'));
      try {
        const ext = bundle.raw_format === 'jsonl' ? '.jsonl' : '.json';
        const srcFile = path.join(tmpDir, `source${ext}`);
        const rewritten =
          bundle.raw_format === 'json'
            ? rewriteOpenCodeJson(bundle.raw, targetProject)
            : rewriteClaudeJsonl(bundle.raw, targetProject, sid);
        fs.writeFileSync(srcFile, rewritten, 'utf8');
        const args = [cli, 'import', '--from', bundle.source_agent, '--source', srcFile, '--apply'];
        const output = execFileSync(process.execPath, args, {
          cwd: fs.existsSync(targetProject) ? targetProject : undefined,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        }).trim();
        return {
          imported: true,
          mode: 'native',
          workspace_dir: targetProject,
          message: output || `已通过 dsh-shuttle 导入 DSH 会话（工作区：${targetProject}）`,
          warnings,
        };
      } catch (err) {
        warnings.push(`调用 dsh-shuttle 失败：${err.message}`);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }

    const handoff = writeHandoffFiles({ bundle, targetProject, git_check, workspace_result, write_handoff });
    return {
      imported: false,
      mode: write_handoff ? 'fallback_markdown' : 'error',
      workspace_dir: targetProject,
      ...handoff,
      message: write_handoff
        ? 'DSH 原生导入不可用，已按请求写入交接文档'
        : 'DSH 原生 v4 导入不可用（需要 Node >= 22 内置 zstd 支持，或配置 DSH_SHUTTLE_CLI）。',
      warnings,
    };
  }

  const handoff = writeHandoffFiles({ bundle, targetProject, git_check, workspace_result, write_handoff });
  return {
    imported: false,
    mode: write_handoff ? 'fallback_markdown' : 'unsupported_target',
    workspace_dir: targetProject,
    ...handoff,
    message: write_handoff
      ? `${target_agent} 暂不支持直接写入原生库，已按请求写入 handoff 文件。`
      : `${target_agent} 暂不支持直接写入原生会话库（如需生成交接文档请显式传入 write_handoff: true）。`,
    warnings,
  };
}

export function unpackBundle({
  bundle_path,
  target_agent,
  project_dir = null,
  db_path = null,
  apply = false,
  apply_diff = false,
  passphrase = null,
  write_handoff = false,
  _direction = 'unpack',
  _workspace_result = null,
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

  const effectiveConfig = buildEffectivePathMap(rawBundle, project_dir);
  const { bundle, replacements: path_replacements } = applyPathMapToBundle(rawBundle, effectiveConfig);
  const git_check = checkGitConsistency(project_dir, bundle.git, { apply, apply_diff });
  const import_result = performTargetImport({
    bundle,
    target_agent,
    project_dir,
    db_path,
    apply,
    git_check,
    workspace_result: _workspace_result,
    write_handoff,
  });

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
    ...(bundle.workspace ? { workspace: bundle.workspace } : {}),
    git_check,
    import_result,
    transcript_markdown: bundle.transcript_markdown,
  };
}

export async function unpackBundleWithWorkspace({
  bundle_path,
  workspace_path = null,
  target_agent = null,
  project_dir = null,
  extract_dir = null,
  db_path = null,
  overwrite = false,
  apply = false,
  apply_diff = false,
  passphrase = null,
  write_handoff = false,
  _direction = 'unpack',
}) {
  if (!bundle_path || !fs.existsSync(bundle_path)) {
    throw new Error(`交接包文件不存在：${bundle_path}`);
  }

  const rawText = fs.readFileSync(bundle_path, 'utf8');
  const { bundle: rawBundle } = decryptOrParseBundle(rawText, { passphrase });
  const resolvedTargetAgent = target_agent || rawBundle.source_agent;
  if (!SUPPORTED_AGENTS.includes(resolvedTargetAgent)) {
    throw new Error(`不支持的目标 agent：${resolvedTargetAgent}（可选：${SUPPORTED_AGENTS.join(' / ')}）`);
  }

  let workspace_result = null;
  const wsMeta = rawBundle.workspace || null;
  const autoWs = companionWorkspacePath(bundle_path);
  const candidates = [workspace_path, autoWs, wsMeta?.encrypted_archive_path].filter(Boolean);
  const resolvedBlobPath = candidates.find((p) => fs.existsSync(p)) || null;

  if (wsMeta || resolvedBlobPath) {
    const destDir = extract_dir || project_dir;
    if (!resolvedBlobPath) {
      workspace_result = {
        extracted: false,
        available: false,
        mode: wsMeta?.mode || null,
        message: '会话包包含项目归档元数据，但未找到对应的 .project.shuttle.bin 文件（可传入 workspace_path 或 workspace_code）',
      };
    } else if (!apply || !destDir) {
      workspace_result = {
        extracted: false,
        available: true,
        mode: wsMeta?.mode || 'archive',
        archive_path: resolvedBlobPath,
        size_bytes: fs.statSync(resolvedBlobPath).size,
        file_count: wsMeta?.file_count ?? null,
        excluded_secrets: wsMeta?.excluded_secrets || [],
        dependency_hints: wsMeta?.dependency_hints || [],
        message: '项目包已就绪；如需解包请传入 apply: true 以及 extract_dir（或 project_dir）',
      };
    } else {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-ws-dec-'));
      try {
        const tmpTarGz = path.join(tmpDir, 'workspace.tar.gz');
        const dec = await decryptProjectFile({
          inPath: resolvedBlobPath,
          outPath: tmpTarGz,
          passphrase,
        });
        const mode = wsMeta?.mode || dec.workspace_mode || 'archive';
        const expectedSha = wsMeta?.sha256 || dec.plain_sha256 || null;
        const extracted = extractProjectArchive({
          archivePath: tmpTarGz,
          targetDir: destDir,
          mode,
          overwrite: Boolean(overwrite),
          expectedSha256: expectedSha,
        });
        workspace_result = {
          extracted: true,
          mode,
          encryption_mode: dec.encryption_mode,
          signature_status: dec.signature_status,
          ...extracted,
        };
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }

  const effectiveProjectDir = project_dir || (workspace_result?.extracted ? workspace_result.extracted_dir : null);
  const result = unpackBundle({
    bundle_path,
    target_agent: resolvedTargetAgent,
    project_dir: effectiveProjectDir,
    db_path,
    apply,
    apply_diff,
    passphrase,
    write_handoff,
    _direction,
    _workspace_result: workspace_result,
  });

  return {
    ...result,
    ...(workspace_result ? { workspace_result } : {}),
  };
}

export async function receiveBundle({
  url,
  workspace_url = null,
  target_agent = null,
  project_dir = null,
  extract_dir = null,
  db_path = null,
  overwrite = false,
  apply = false,
  apply_diff = false,
  passphrase = null,
  write_handoff = false,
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
  const headerWsUrl = res.headers.get('x-shuttle-workspace-url');
  const text = await res.text();
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = `${stamp}-received`;
  const inboxPath = path.join(getInboxDir(), `${baseName}.shuttle.json`);
  fs.writeFileSync(inboxPath, text, 'utf8');

  let wsInboxPath = null;
  const effectiveWsUrl = workspace_url || headerWsUrl || null;
  if (effectiveWsUrl) {
    wsInboxPath = path.join(getInboxDir(), `${baseName}.project.shuttle.bin`);
    const dl = await downloadFileStream(effectiveWsUrl, wsInboxPath);
    if (!dl.ok) {
      throw new Error(`下载项目包失败：HTTP ${dl.status}（链接可能已失效或过期）`);
    }
  }

  const result = await unpackBundleWithWorkspace({
    bundle_path: inboxPath,
    workspace_path: wsInboxPath,
    target_agent,
    project_dir,
    extract_dir,
    db_path,
    overwrite,
    apply,
    apply_diff,
    passphrase,
    write_handoff,
    _direction: 'receive',
  });
  return {
    inbox_path: inboxPath,
    ...(wsInboxPath ? { workspace_inbox_path: wsInboxPath } : {}),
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
    ...(bundle.workspace ? { workspace: bundle.workspace } : {}),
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

function enqueueOffline(bundle_path, relay_url, reason, workspace_path = null) {
  const queue = loadQueue();
  const id = crypto.randomBytes(6).toString('hex');
  const item = {
    id,
    bundle_path,
    ...(workspace_path ? { workspace_path } : {}),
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

export async function sendRelay({ bundle_path, workspace_path = null, relay_url, ttl_minutes }) {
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

  const autoWs = companionWorkspacePath(bundle_path);
  const resolvedWsPath = workspace_path || (autoWs && fs.existsSync(autoWs) ? autoWs : null);
  if (resolvedWsPath) {
    if (!fs.existsSync(resolvedWsPath)) {
      throw new Error(`项目包文件不存在：${resolvedWsPath}`);
    }
    const { header } = readShp1Header(resolvedWsPath);
    if (!header || header.shuttle_blob !== 1 || (header.mode !== 'x25519' && header.mode !== 'passphrase')) {
      throw new Error('安全策略拒绝：项目包必须为已加密的 SHP1 流（x25519 / passphrase）才允许通过中转发送');
    }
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
    const queued = enqueueOffline(bundle_path, relay_url, err.message, resolvedWsPath);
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
  let workspace_code = null;
  let workspace_expires_at = null;
  let workspace_size_bytes = null;

  if (resolvedWsPath) {
    const blobUrl = new URL(`${base}/blob`);
    if (ttl_minutes !== undefined && ttl_minutes !== null) {
      blobUrl.searchParams.set('ttl_minutes', String(ttl_minutes));
    }
    let blobRes;
    try {
      blobRes = await uploadFileStream(blobUrl.toString(), resolvedWsPath);
    } catch (err) {
      const queued = enqueueOffline(bundle_path, relay_url, err.message, resolvedWsPath);
      return {
        sent: false,
        queued: true,
        queue_id: queued.id,
        code: data.code,
        message: `项目包上传失败（${err.message}），已加入离线队列等待重试`,
      };
    }
    if (!blobRes.ok) {
      throw new Error(`项目包中转上传失败：HTTP ${blobRes.status} ${blobRes.text}`);
    }
    const blobData = JSON.parse(blobRes.text);
    workspace_code = blobData.code;
    workspace_expires_at = blobData.expires_at;
    workspace_size_bytes = blobData.size_bytes;
  }

  return {
    sent: true,
    queued: false,
    code: data.code,
    expires_at: data.expires_at,
    relay_url: base,
    ...(workspace_code
      ? {
          workspace_code,
          workspace_expires_at,
          workspace_size_bytes,
        }
      : {}),
  };
}

export async function fetchRelay({
  code,
  workspace_code = null,
  relay_url,
  target_agent = null,
  project_dir = null,
  extract_dir = null,
  db_path = null,
  overwrite = false,
  apply = false,
  apply_diff = false,
  passphrase = null,
  write_handoff = false,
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
  const baseName = `${stamp}-relay-${safeFileSegment(code)}`;
  const inboxPath = path.join(getInboxDir(), `${baseName}.shuttle.json`);
  fs.writeFileSync(inboxPath, text, 'utf8');

  let wsInboxPath = null;
  if (workspace_code) {
    const blobUrl = `${base}/blob/${encodeURIComponent(String(workspace_code).trim().toUpperCase())}`;
    wsInboxPath = path.join(getInboxDir(), `${baseName}.project.shuttle.bin`);
    const dl = await downloadFileStream(blobUrl, wsInboxPath);
    if (!dl.ok) {
      throw new Error(`项目包取件失败：HTTP ${dl.status}（取件码可能无效或已过期）`);
    }
  }

  const result = await unpackBundleWithWorkspace({
    bundle_path: inboxPath,
    workspace_path: wsInboxPath,
    target_agent,
    project_dir,
    extract_dir,
    db_path,
    overwrite,
    apply,
    apply_diff,
    passphrase,
    write_handoff,
    _direction: 'receive',
  });
  return {
    inbox_path: inboxPath,
    ...(wsInboxPath ? { workspace_inbox_path: wsInboxPath } : {}),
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
          workspace_path: item.workspace_path || null,
          relay_url: item.relay_url,
        });
        if (res.sent) {
          results.push({
            id: item.id,
            sent: true,
            code: res.code,
            expires_at: res.expires_at,
            ...(res.workspace_code ? { workspace_code: res.workspace_code } : {}),
          });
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

// Unified workspace + conversation sync (one-step push & pull)
export async function syncPush({
  project_dir,
  agent = null,
  session_id = null,
  session_file = null,
  db_path = null,
  note = null,
  transport = 'lan',
  include_project = 'archive',
  include_git = true,
  exclude = [],
  include_secrets = false,
  respect_gitignore = true,
  encrypt_to = null,
  encrypt_to_contact = null,
  passphrase = null,
  summarize_old = false,
  relay_url = null,
  port = 0,
  ttl_minutes = 30,
} = {}) {
  if (!project_dir || !fs.existsSync(project_dir) || !fs.statSync(project_dir).isDirectory()) {
    throw new Error(`请选择有效的工作区目录 project_dir：${project_dir || '(空)'}`);
  }
  if (!['local', 'lan', 'relay'].includes(transport)) {
    throw new Error(`不支持的 transport：${transport}（可选：local / lan / relay）`);
  }
  if (transport === 'relay' && !relay_url) {
    throw new Error('transport="relay" 时必须提供 relay_url');
  }

  let selectedAgent = agent;
  let selectedSessionId = session_id;
  const requireProjectMatch = !session_id && !session_file;

  if (!selectedAgent && !session_file) {
    const { workspaces } = await listWorkspaces({ agent: 'all', project_dir, limit: 10, db_path });
    const match = workspaces.find((w) => w.project_dir && sameDir(w.project_dir, project_dir));
    if (!match || !match.sessions || match.sessions.length === 0) {
      throw new Error(`未在任何 Agent 中找到工作区「${project_dir}」关联的会话。请先调用 shuttle_workspaces 查看可用工作区，或显式指定 agent 与 session_file`);
    }
    const latest = match.sessions[0];
    selectedAgent = latest.agent;
    if (!selectedSessionId) selectedSessionId = latest.session_id;
  } else if (!selectedAgent && session_file) {
    selectedAgent = 'generic';
  }

  const packed = await packSession({
    agent: selectedAgent,
    session_id: selectedSessionId,
    session_file,
    project_dir,
    db_path,
    note,
    encrypt_to,
    encrypt_to_contact,
    passphrase,
    summarize_old,
    include_project,
    include_git,
    exclude,
    include_secrets,
    respect_gitignore,
    _require_project_match: requireProjectMatch,
  });

  if (transport === 'local') {
    return {
      sync_mode: 'local',
      selected_agent: packed.source_agent,
      selected_session_id: packed.session_id,
      project_dir: path.resolve(project_dir),
      ...packed,
      message: '已完成工作区与会话打包。接收端调用 shuttle_sync_pull(bundle_path=..., target_dir=...) 即可还原并直接导入对应 Agent。',
    };
  }

  if (transport === 'lan') {
    const served = await serveBundle({
      bundle_path: packed.bundle_path,
      workspace_path: packed.workspace?.encrypted_archive_path || null,
      port,
      ttl_minutes,
    });
    return {
      sync_mode: 'lan',
      selected_agent: packed.source_agent,
      selected_session_id: packed.session_id,
      project_dir: path.resolve(project_dir),
      bundle_path: packed.bundle_path,
      encryption_mode: packed.encryption_mode,
      workspace: packed.workspace || null,
      ...served,
      message: '已开启工作区+会话一次性局域网同步。接收端只需调用 shuttle_sync_pull(url=..., target_dir=...) 即可自动拉取工作区、还原文件并直接导入对应 Agent。',
    };
  }

  const relayed = await sendRelay({
    bundle_path: packed.bundle_path,
    workspace_path: packed.workspace?.encrypted_archive_path || null,
    relay_url,
    ttl_minutes,
  });
  return {
    sync_mode: 'relay',
    selected_agent: packed.source_agent,
    selected_session_id: packed.session_id,
    project_dir: path.resolve(project_dir),
    bundle_path: packed.bundle_path,
    encryption_mode: packed.encryption_mode,
    workspace: packed.workspace || null,
    ...relayed,
    message: relayed.sent
      ? '已将加密工作区与会话同步至中转站。接收端调用 shuttle_sync_pull(code=..., workspace_code=..., relay_url=..., target_dir=...) 即可还原并直接导入。'
      : relayed.message,
  };
}

export async function syncPull({
  url = null,
  workspace_url = null,
  code = null,
  workspace_code = null,
  relay_url = null,
  bundle_path = null,
  workspace_path = null,
  target_dir = null,
  project_dir = null,
  db_path = null,
  target_agent = null,
  overwrite = false,
  apply_diff = false,
  passphrase = null,
  write_handoff = false,
} = {}) {
  const destDir = target_dir || project_dir;
  if (!destDir) {
    throw new Error('请指定目标工作区目录 target_dir');
  }

  let res;
  if (url) {
    res = await receiveBundle({
      url,
      workspace_url,
      target_agent,
      project_dir: destDir,
      extract_dir: destDir,
      db_path,
      overwrite,
      apply: true,
      apply_diff,
      passphrase,
      write_handoff,
    });
  } else if (code) {
    res = await fetchRelay({
      code,
      workspace_code,
      relay_url,
      target_agent,
      project_dir: destDir,
      extract_dir: destDir,
      db_path,
      overwrite,
      apply: true,
      apply_diff,
      passphrase,
      write_handoff,
    });
  } else if (bundle_path) {
    res = await unpackBundleWithWorkspace({
      bundle_path,
      workspace_path,
      target_agent,
      project_dir: destDir,
      extract_dir: destDir,
      db_path,
      overwrite,
      apply: true,
      apply_diff,
      passphrase,
      write_handoff,
      _direction: 'receive',
    });
  } else {
    throw new Error('请提供同步来源：url（局域网）、code + relay_url（中转）或 bundle_path（本地）');
  }

  return {
    target_dir: path.resolve(destDir),
    ...res,
    dependency_hints: res.workspace_result?.dependency_hints || res.workspace?.dependency_hints || [],
  };
}


