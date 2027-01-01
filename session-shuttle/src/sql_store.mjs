import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
let cachedSqlite;

export function loadSqliteSync() {
  if (cachedSqlite !== undefined) return cachedSqlite;
  try {
    cachedSqlite = require('node:sqlite');
  } catch {
    cachedSqlite = null;
  }
  return cachedSqlite;
}

export function isSqliteAvailable() {
  return Boolean(loadSqliteSync()?.DatabaseSync);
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

function toIsoTimestamp(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && /^\d+(\.\d+)?$/.test(raw.trim())) {
      return toIsoTimestamp(num);
    }
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

export function getTableSet(db) {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return new Set(rows.map((r) => r.name));
}

export function getTableInfo(db, tableName) {
  return db.prepare(`PRAGMA table_info(${quoteIdent(tableName)})`).all().map((r) => ({
    name: r.name,
    type: String(r.type || '').toUpperCase(),
    notnull: Boolean(r.notnull),
    dflt_value: r.dflt_value ?? null,
    pk: Boolean(r.pk),
  }));
}

export function getTableColumns(db, tableName) {
  return getTableInfo(db, tableName).map((c) => c.name);
}

export function backupSqliteDb(dbPath) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = `${dbPath}.shuttle-bak-${stamp}`;
  fs.copyFileSync(dbPath, backupPath);
  const walPath = `${dbPath}-wal`;
  if (fs.existsSync(walPath)) {
    try {
      fs.copyFileSync(walPath, `${backupPath}-wal`);
    } catch {
      // best effort
    }
  }
  return backupPath;
}

function defaultForColumnType(typeStr) {
  const t = String(typeStr || '').toUpperCase();
  if (t.includes('INT') || t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB') || t.includes('NUM')) {
    return 0;
  }
  if (t.includes('BLOB')) {
    return Buffer.alloc(0);
  }
  return '';
}

export function dynamicInsert(db, tableName, candidateValues, { orReplace = false, orIgnore = false } = {}) {
  const info = getTableInfo(db, tableName);
  if (info.length === 0) {
    throw new Error(`表 ${tableName} 不存在或无字段`);
  }
  const cols = [];
  const vals = [];
  for (const col of info) {
    if (Object.prototype.hasOwnProperty.call(candidateValues, col.name) && candidateValues[col.name] !== undefined) {
      cols.push(col.name);
      vals.push(candidateValues[col.name]);
    } else if (col.notnull && col.dflt_value === null) {
      cols.push(col.name);
      vals.push(defaultForColumnType(col.type));
    }
  }
  if (cols.length === 0) {
    throw new Error(`向表 ${tableName} 插入时没有匹配的字段`);
  }
  const verb = orReplace ? 'INSERT OR REPLACE' : orIgnore ? 'INSERT OR IGNORE' : 'INSERT';
  const colList = cols.map(quoteIdent).join(', ');
  const placeholders = cols.map(() => '?').join(', ');
  const sql = `${verb} INTO ${quoteIdent(tableName)} (${colList}) VALUES (${placeholders})`;
  return db.prepare(sql).run(...vals);
}

// ============================================================================
// OpenCode SQLite (V2: session_v2 + session_message, V1: session + message + part)
// ============================================================================

export function resolveOpenCodeDbPath(explicitDbPath = null) {
  if (explicitDbPath) return path.resolve(explicitDbPath);
  if (process.env.OPENCODE_DB_PATH) return path.resolve(process.env.OPENCODE_DB_PATH);
  if (process.env.OPENCODE_DATA) {
    const candidate = path.join(process.env.OPENCODE_DATA, 'opencode.db');
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const out = execFileSync('opencode', ['debug', 'paths', 'db'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch {
    // ignore
  }
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const winCandidate = path.join(process.env.LOCALAPPDATA, 'opencode', 'opencode.db');
    if (fs.existsSync(winCandidate)) return winCandidate;
  }
  return path.join(os.homedir(), '.local', 'share', 'opencode', 'opencode.db');
}

export function detectOpenCodeSchema(tables) {
  const set = tables instanceof Set ? tables : new Set(tables);
  if (set.has('session_v2') && set.has('session_message')) return 'v2';
  if (set.has('session') && set.has('message')) return 'v1';
  return null;
}

function readOpenCodeMessagesPaired(db, tables, schema, sessionId) {
  const messages = [];
  if (schema === 'v2') {
    const msgCols = getTableColumns(db, 'session_message');
    const sessionCol = ['session_id', 'sessionID'].find((c) => msgCols.includes(c));
    if (!sessionCol) return messages;
    const orderParts = [];
    if (msgCols.includes('seq')) orderParts.push('seq ASC');
    if (msgCols.includes('time_created')) orderParts.push('time_created ASC');
    const orderSql = orderParts.length > 0 ? ` ORDER BY ${orderParts.join(', ')}` : '';
    const msgRows = db.prepare(`SELECT * FROM "session_message" WHERE ${quoteIdent(sessionCol)} = ?${orderSql}`).all(sessionId);

    const hasSessionPart = tables.has('session_part');
    const partCols = hasSessionPart ? getTableColumns(db, 'session_part') : [];
    const partMsgCol = hasSessionPart ? ['message_id', 'messageID'].find((c) => partCols.includes(c)) : null;

    for (const m of msgRows) {
      let dataObj = {};
      if (typeof m.data === 'string') {
        try {
          dataObj = JSON.parse(m.data);
        } catch {
          dataObj = { text: m.data };
        }
      } else if (m.data && typeof m.data === 'object') {
        dataObj = m.data;
      }

      const role = m.type || dataObj.role || 'user';
      let parts = [];
      if (hasSessionPart && partMsgCol && m.id) {
        const pRows = db.prepare(`SELECT * FROM "session_part" WHERE ${quoteIdent(partMsgCol)} = ?`).all(m.id);
        for (const p of pRows) {
          if (typeof p.data === 'string') {
            try {
              parts.push(JSON.parse(p.data));
              continue;
            } catch {
              // keep raw
            }
          }
          parts.push(p);
        }
      }
      if (parts.length === 0) {
        if (Array.isArray(dataObj.content)) {
          parts = dataObj.content;
        } else if (typeof dataObj.text === 'string') {
          parts = [{ type: 'text', text: dataObj.text }];
        }
      }
      messages.push({
        info: {
          ...m,
          ...dataObj,
          id: m.id,
          role,
          type: m.type || role,
          seq: m.seq,
        },
        ...(parts.length > 0 ? { parts } : {}),
      });
    }
    return messages;
  }

  // V1 family: message + part
  const msgCols = getTableColumns(db, 'message');
  const sessionCol = ['session_id', 'sessionID'].find((c) => msgCols.includes(c));
  if (!sessionCol) return messages;
  const orderSql = msgCols.includes('time_created') ? ' ORDER BY time_created ASC' : '';
  const msgRows = db.prepare(`SELECT * FROM "message" WHERE ${quoteIdent(sessionCol)} = ?${orderSql}`).all(sessionId);

  const hasPart = tables.has('part');
  const partCols = hasPart ? getTableColumns(db, 'part') : [];
  const partMsgCol = hasPart ? ['message_id', 'messageID'].find((c) => partCols.includes(c)) : null;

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
    if (hasPart && partMsgCol && m.id) {
      const partRows = db.prepare(`SELECT * FROM "part" WHERE ${quoteIdent(partMsgCol)} = ?`).all(m.id);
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
  return messages;
}

function readProjectMap(db, tables) {
  const map = new Map();
  const list = [];
  if (!tables.has('project')) return { map, list };
  const cols = getTableColumns(db, 'project');
  if (!cols.includes('id')) return { map, list };
  const dirCol = ['worktree', 'directory', 'path'].find((c) => cols.includes(c));
  if (!dirCol) return { map, list };
  const rows = db.prepare('SELECT * FROM "project"').all();
  for (const r of rows) {
    if (r.id && r[dirCol]) {
      map.set(r.id, r[dirCol]);
      list.push({ id: r.id, worktree: r[dirCol], name: r.name || path.basename(r[dirCol]) });
    }
  }
  return { map, list };
}

export function listOpenCodeSqliteSessions({ db_path = null, project_dir = null, limit = 100 } = {}) {
  const dbPath = resolveOpenCodeDbPath(db_path);
  if (!fs.existsSync(dbPath)) {
    return { sessions: [], projects: [], db_path: dbPath, note: `未找到 OpenCode 数据库（${dbPath}）` };
  }
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) {
    return { sessions: [], projects: [], db_path: dbPath, note: '当前 Node 版本不支持 node:sqlite' };
  }

  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 5000');
    } catch {
      // ignore on read-only
    }
    const tables = getTableSet(db);
    const { map: projectMap, list: projects } = readProjectMap(db, tables);
    const byId = new Map();

    const loadFromTable = (tableName, backend) => {
      if (!tables.has(tableName)) return;
      const cols = getTableColumns(db, tableName);
      const idCol = ['id', 'session_id'].find((c) => cols.includes(c));
      if (!idCol) return;
      const parentCol = ['parent_id', 'parentID', 'parent_session_id'].find((c) => cols.includes(c));
      const dirCol = ['directory', 'path', 'cwd', 'project_dir'].find((c) => cols.includes(c));
      const updatedCol = ['time_updated', 'updated_at', 'time_created', 'created_at'].find((c) => cols.includes(c));
      const projCol = cols.includes('project_id') ? 'project_id' : null;
      const archivedCol = ['time_archived', 'archived_at'].find((c) => cols.includes(c));

      const rows = db.prepare(`SELECT * FROM ${quoteIdent(tableName)}`).all();
      for (const r of rows) {
        const sid = r[idCol];
        if (!sid || byId.has(sid)) continue;
        if (archivedCol && r[archivedCol]) continue;
        const resolvedDir =
          (dirCol && typeof r[dirCol] === 'string' && r[dirCol].trim() ? r[dirCol].trim() : null) ||
          (projCol && r[projCol] ? projectMap.get(r[projCol]) || null : null);
        byId.set(sid, {
          agent: 'opencode',
          session_id: sid,
          parent_id: parentCol ? r[parentCol] || null : null,
          child_count: 0,
          project_dir: resolvedDir,
          title: r.title || null,
          updated_at: updatedCol ? toIsoTimestamp(r[updatedCol]) : null,
          storage_backend: backend,
        });
      }
    };

    // V2 takes precedence over V1 for migrated sessions
    loadFromTable('session_v2', 'sqlite:v2');
    loadFromTable('session', 'sqlite:v1');

    if (byId.size === 0 && !tables.has('session_v2') && !tables.has('session')) {
      return { sessions: [], projects, db_path: dbPath, note: `未识别 OpenCode session 表结构` };
    }

    // Count direct children
    for (const s of byId.values()) {
      if (s.parent_id && byId.has(s.parent_id)) {
        byId.get(s.parent_id).child_count += 1;
      }
    }

    let sessions = Array.from(byId.values());
    if (project_dir) {
      sessions = sessions.filter((s) => s.project_dir && sameDir(s.project_dir, project_dir));
    }
    sessions.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    return { sessions: sessions.slice(0, limit), projects, db_path: dbPath };
  } catch (err) {
    return { sessions: [], projects: [], db_path: dbPath, note: `读取 OpenCode SQLite 失败：${err.message}` };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function readOpenCodeSqliteSession({ db_path = null, session_id = null, project_dir = null, requireProjectMatch = false } = {}) {
  const dbPath = resolveOpenCodeDbPath(db_path);
  if (!fs.existsSync(dbPath)) return null;
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) return null;

  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = getTableSet(db);
    const { map: projectMap } = readProjectMap(db, tables);
    const candidates = [];

    const collect = (tableName, schema) => {
      if (!tables.has(tableName)) return;
      const msgTable = schema === 'v2' ? 'session_message' : 'message';
      if (!tables.has(msgTable)) return;
      const cols = getTableColumns(db, tableName);
      const idCol = ['id', 'session_id'].find((c) => cols.includes(c));
      if (!idCol) return;
      const parentCol = ['parent_id', 'parentID', 'parent_session_id'].find((c) => cols.includes(c));
      const dirCol = ['directory', 'path', 'cwd', 'project_dir'].find((c) => cols.includes(c));
      const updatedCol = ['time_updated', 'updated_at', 'time_created', 'created_at'].find((c) => cols.includes(c));
      const projCol = cols.includes('project_id') ? 'project_id' : null;
      const rows = db.prepare(`SELECT * FROM ${quoteIdent(tableName)}`).all();
      for (const r of rows) {
        const resolvedDir =
          (dirCol && r[dirCol]) || (projCol && r[projCol] ? projectMap.get(r[projCol]) || null : null);
        candidates.push({
          row: r,
          id: r[idCol],
          parentId: parentCol ? r[parentCol] || null : null,
          dir: resolvedDir,
          updated: updatedCol ? toIsoTimestamp(r[updatedCol]) : null,
          schema,
        });
      }
    };

    collect('session_v2', 'v2');
    collect('session', 'v1');

    if (candidates.length === 0) return null;

    let picked = null;
    if (session_id) {
      picked = candidates.find((c) => c.id === session_id) || null;
    } else {
      let pool = candidates.filter((c) => !c.parentId);
      if (pool.length === 0) pool = candidates;
      if (project_dir) {
        const matched = pool.filter((c) => c.dir && sameDir(c.dir, project_dir));
        if (matched.length > 0) pool = matched;
        else if (requireProjectMatch) return null;
      }
      pool = pool.slice().sort((a, b) => {
        if (a.id === b.id) return a.schema === 'v2' ? -1 : 1;
        return String(b.updated || '').localeCompare(String(a.updated || ''));
      });
      picked = pool[0] || null;
    }
    if (!picked) return null;

    const messages = readOpenCodeMessagesPaired(db, tables, picked.schema, picked.id);
    const raw = JSON.stringify({
      info: {
        ...picked.row,
        id: picked.id,
        ...(picked.dir ? { directory: picked.dir } : {}),
      },
      messages,
      _opencode_schema: picked.schema,
    });
    return {
      raw,
      rawFormat: 'json',
      source: `sqlite:${dbPath}#${picked.id}`,
      sessionId: picked.id,
      detectedProjectDir: picked.dir || null,
      schema: picked.schema,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function exportOpenCodeSqliteChildren({ db_path = null, mainSessionId } = {}) {
  if (!mainSessionId) {
    return { children: [], note: '未提供主 session_id，跳过子会话树导出' };
  }
  const dbPath = resolveOpenCodeDbPath(db_path);
  if (!fs.existsSync(dbPath)) {
    return { children: [], note: `未找到 OpenCode SQLite 数据库（${dbPath}），降级为仅主 session` };
  }
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) {
    return { children: [], note: '当前 Node 版本不支持 node:sqlite，降级为仅主 session' };
  }

  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = getTableSet(db);

    // Choose schema family matching mainSessionId (prefer V2 if present)
    let schema = null;
    let sessionTable = null;
    for (const [tbl, fam] of [
      ['session_v2', 'v2'],
      ['session', 'v1'],
      ['sessions', 'v1'],
    ]) {
      if (!tables.has(tbl)) continue;
      const cols = getTableColumns(db, tbl);
      const idCol = ['id', 'session_id'].find((c) => cols.includes(c));
      if (!idCol) continue;
      const exists = db.prepare(`SELECT 1 FROM ${quoteIdent(tbl)} WHERE ${quoteIdent(idCol)} = ? LIMIT 1`).get(mainSessionId);
      if (exists) {
        sessionTable = tbl;
        schema = fam;
        break;
      }
    }
    if (!sessionTable) {
      sessionTable = ['session_v2', 'session', 'sessions'].find((t) => tables.has(t));
      schema = sessionTable === 'session_v2' ? 'v2' : 'v1';
    }
    if (!sessionTable) {
      return { children: [], note: `未识别 OpenCode session 表结构（现有表：${Array.from(tables).join(', ')}），降级为仅主 session` };
    }

    const sessionCols = getTableColumns(db, sessionTable);
    const idCol = ['id', 'session_id'].find((c) => sessionCols.includes(c));
    const parentCol = ['parent_id', 'parentID', 'parent_session_id'].find((c) => sessionCols.includes(c));
    if (!idCol || !parentCol) {
      return { children: [], note: `表 ${sessionTable} 缺少 id/parent_id 字段，降级为仅主 session` };
    }

    const allRows = db.prepare(`SELECT * FROM ${quoteIdent(sessionTable)}`).all();
    const byParent = new Map();
    for (const row of allRows) {
      const pid = row[parentCol];
      if (!pid) continue;
      if (!byParent.has(pid)) byParent.set(pid, []);
      byParent.get(pid).push(row);
    }

    const descendants = [];
    const visited = new Set([mainSessionId]);
    const queue = [mainSessionId];
    while (queue.length > 0) {
      const current = queue.shift();
      for (const kid of byParent.get(current) || []) {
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

    // Read messages strictly from the matching schema family
    const hasPairedMsgTable =
      (schema === 'v2' && tables.has('session_message')) ||
      (schema === 'v1' && tables.has('message'));

    const children = [];
    for (const childRow of descendants) {
      const childId = childRow[idCol];
      const childParentId = childRow[parentCol] || null;
      let raw = null;
      try {
        raw = execFileSync('opencode', ['session', 'export', childId], {
          encoding: 'utf8',
          maxBuffer: 20 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        const messages = hasPairedMsgTable
          ? readOpenCodeMessagesPaired(db, tables, schema, childId)
          : [];
        raw = JSON.stringify({ info: childRow, messages, _opencode_schema: schema });
      }
      children.push({ session_id: childId, parent_id: childParentId, raw });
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

function extractMessagesFromOpenCodeRaw(rawJson, fallbackExtractor) {
  try {
    const data = JSON.parse(rawJson);
    const list = Array.isArray(data?.messages) ? data.messages : Array.isArray(data) ? data : [];
    const out = [];
    for (const m of list) {
      if (!m || typeof m !== 'object') continue;
      const role = m.info?.role || m.info?.type || m.role || m.type || 'user';
      if (role === 'idle' || role.endsWith('-switched')) continue;
      const parts = Array.isArray(m.parts)
        ? m.parts
        : Array.isArray(m.info?.content)
          ? m.info.content
          : Array.isArray(m.content)
            ? m.content
            : null;
      let text = '';
      if (parts) {
        const chunks = [];
        for (const p of parts) {
          if (typeof p === 'string' && p) chunks.push(p);
          else if (p && typeof p === 'object') {
            if (p.type === 'text' && typeof p.text === 'string') chunks.push(p.text);
            else if (p.type === 'tool' || p.type === 'tool_use') {
              const name = p.tool || p.name || 'tool';
              const output = p.state?.output ?? (Array.isArray(p.state?.content) ? p.state.content.map((c) => c?.text || '').join('\n') : '');
              chunks.push(`[tool:${name}]${output ? `\n${String(output).slice(0, 4000)}` : ''}`);
            }
          }
        }
        text = chunks.join('\n').trim();
      } else if (typeof m.info?.text === 'string') {
        text = m.info.text;
      } else if (typeof m.text === 'string') {
        text = m.text;
      } else if (typeof m.content === 'string') {
        text = m.content;
      }
      if (!text.trim()) continue;
      out.push({
        role: role === 'assistant' ? 'assistant' : role === 'system' ? 'system' : 'user',
        text: text.trim(),
        time_created: Number(m.info?.time_created || m.info?.time?.created || 0) || null,
        parts,
      });
    }
    if (out.length > 0) return out;
  } catch {
    // fallback below
  }
  return fallbackExtractor ? fallbackExtractor({ raw_format: 'json', raw: rawJson }) : [];
}

function makeSessionId(prefix = 'ses_') {
  return `${prefix}${crypto.randomBytes(12).toString('hex')}`;
}

export function importOpenCodeSqlite({
  bundle,
  targetProject,
  db_path = null,
  backup = true,
  extractMessages = null,
} = {}) {
  const dbPath = resolveOpenCodeDbPath(db_path);
  if (!fs.existsSync(dbPath)) {
    return { imported: false, reason: 'db_not_found', db_path: dbPath, message: `未找到 OpenCode 数据库（${dbPath}）` };
  }
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) {
    return { imported: false, reason: 'sqlite_unavailable', db_path: dbPath, message: '当前 Node 版本不支持 node:sqlite' };
  }

  let backupPath = null;
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    const tables = getTableSet(db);
    const schema = detectOpenCodeSchema(tables);
    if (!schema) {
      return {
        imported: false,
        reason: 'unknown_schema',
        db_path: dbPath,
        message: `未识别 OpenCode SQLite 表结构（现有表：${Array.from(tables).join(', ') || '空'}），未做任何修改`,
      };
    }

    if (backup) {
      backupPath = backupSqliteDb(dbPath);
    }

    const sessionTable = schema === 'v2' ? 'session_v2' : 'session';
    const sessionCols = getTableColumns(db, sessionTable);
    const idExistsStmt = db.prepare(`SELECT 1 FROM ${quoteIdent(sessionTable)} WHERE "id" = ? LIMIT 1`);
    const now = Date.now();
    const resolvedDir = path.resolve(targetProject || bundle.project_dir || process.cwd());

    db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Align/create project row for GUI/TUI visibility
      let projectId = 'global';
      if (tables.has('project')) {
        const projCols = getTableColumns(db, 'project');
        const dirCol = ['worktree', 'directory', 'path'].find((c) => projCols.includes(c));
        if (dirCol) {
          const allProjects = db.prepare('SELECT * FROM "project"').all();
          const matched = allProjects.find((p) => p[dirCol] && sameDir(p[dirCol], resolvedDir));
          if (matched && matched.id) {
            projectId = matched.id;
          } else {
            projectId = `proj_${crypto.createHash('sha256').update(normalizeDirKey(resolvedDir)).digest('hex').slice(0, 24)}`;
            dynamicInsert(db, 'project', {
              id: projectId,
              worktree: resolvedDir,
              directory: resolvedDir,
              path: resolvedDir,
              name: path.basename(resolvedDir) || resolvedDir,
              vcs: fs.existsSync(path.join(resolvedDir, '.git')) ? 'git' : null,
              sandboxes: '[]',
              time_created: now,
              time_updated: now,
            }, { orIgnore: true });
          }
        }
      }

      // 2. Build collision-safe ID map for main session + children
      const idMap = new Map();
      const mapId = (origId) => {
        if (origId && idMap.has(origId)) return idMap.get(origId);
        const preferred = origId && typeof origId === 'string' ? origId : makeSessionId('ses_');
        const exists = sessionCols.includes('id') ? Boolean(idExistsStmt.get(preferred)) : false;
        const assigned = exists ? makeSessionId('ses_') : preferred;
        if (origId) idMap.set(origId, assigned);
        return assigned;
      };

      const mainOrigId = bundle.session_id || makeSessionId('ses_');
      const mainSessionId = mapId(mainOrigId);
      const children = Array.isArray(bundle.children) ? bundle.children : [];
      for (const ch of children) {
        if (ch?.session_id) mapId(ch.session_id);
      }

      const insertOneSession = ({ origId, sessionId, parentId, rawJson, isMain, fallbackMsgs }) => {
        let parsedMeta = {};
        try {
          const parsed = JSON.parse(rawJson);
          parsedMeta = parsed?.info || parsed || {};
        } catch {
          // ignore
        }
        const title =
          (isMain && bundle.note ? `${parsedMeta.title || 'Session Shuttle'} — ${bundle.note}` : parsedMeta.title) ||
          `Imported from ${bundle.source_agent}`;
        const slug = parsedMeta.slug || `shuttle-${sessionId.slice(0, 12)}`;
        const createdAt = Number(parsedMeta.time_created || parsedMeta.time?.created || 0) || now;
        const updatedAt = Math.max(createdAt, Number(parsedMeta.time_updated || parsedMeta.time?.updated || 0) || now);

        dynamicInsert(db, sessionTable, {
          id: sessionId,
          project_id: projectId,
          parent_id: parentId || null,
          directory: resolvedDir,
          path: resolvedDir,
          slug,
          title: String(title).slice(0, 200),
          version: schema === 'v2' ? '2.0.0' : '1.0.0',
          resume_attempts: 0,
          time_created: createdAt,
          time_updated: updatedAt,
        });

        const msgs = isMain && bundle.raw_format !== 'json'
          ? (fallbackMsgs || [])
          : extractMessagesFromOpenCodeRaw(rawJson, extractMessages);

        let insertedMsgs = 0;
        let maxSeq = -1;
        for (let i = 0; i < msgs.length; i++) {
          const m = msgs[i];
          const msgTime = m.time_created || createdAt + i * 100;
          const msgId = `msg_${crypto.randomUUID()}`;
          const text =
            isMain && i === 0 && bundle.note
              ? `[Session Shuttle from ${bundle.source_agent}: ${bundle.note}]\n\n${m.text}`
              : m.text;

          if (schema === 'v2') {
            const msgType = m.role === 'assistant' ? 'assistant' : 'user';
            const dataPayload =
              msgType === 'assistant'
                ? { content: [{ type: 'text', text }] }
                : { text: m.role === 'system' ? `[imported system message]\n\n${text}` : text };
            dynamicInsert(db, 'session_message', {
              id: msgId,
              session_id: sessionId,
              type: msgType,
              seq: i,
              time_created: msgTime,
              time_updated: msgTime,
              data: JSON.stringify(dataPayload),
            });
            maxSeq = i;
          } else {
            const role = m.role === 'assistant' ? 'assistant' : 'user';
            dynamicInsert(db, 'message', {
              id: msgId,
              session_id: sessionId,
              time_created: msgTime,
              time_updated: msgTime,
              data: JSON.stringify({
                role,
                time: { created: msgTime, completed: msgTime },
              }),
            });
            if (tables.has('part')) {
              dynamicInsert(db, 'part', {
                id: `prt_${crypto.randomUUID()}`,
                message_id: msgId,
                session_id: sessionId,
                time_created: msgTime,
                time_updated: msgTime,
                data: JSON.stringify({
                  type: 'text',
                  text: m.role === 'system' ? `[imported system message]\n\n${text}` : text,
                }),
              });
            }
          }
          insertedMsgs += 1;
        }

        if (schema === 'v2' && tables.has('event_sequence') && maxSeq >= 0) {
          dynamicInsert(db, 'event_sequence', {
            aggregate_id: sessionId,
            seq: maxSeq + 1,
            owner_id: null,
          }, { orReplace: true });
        }

        return insertedMsgs;
      };

      const mainFallback = extractMessages ? extractMessages(bundle) : [];
      const mainMsgCount = insertOneSession({
        origId: mainOrigId,
        sessionId: mainSessionId,
        parentId: null,
        rawJson: bundle.raw_format === 'json' ? bundle.raw : '{}',
        isMain: true,
        fallbackMsgs: mainFallback,
      });

      const importedChildren = [];
      for (const ch of children) {
        if (!ch || !ch.raw) continue;
        let chParentOrig = ch.parent_id || null;
        if (!chParentOrig) {
          try {
            const parsed = JSON.parse(ch.raw);
            chParentOrig = parsed?.info?.parent_id || parsed?.info?.parentID || null;
          } catch {
            // ignore
          }
        }
        const newChildId = idMap.get(ch.session_id) || mapId(ch.session_id);
        const newParentId = chParentOrig ? (idMap.get(chParentOrig) || mainSessionId) : mainSessionId;
        insertOneSession({
          origId: ch.session_id,
          sessionId: newChildId,
          parentId: newParentId,
          rawJson: ch.raw,
          isMain: false,
          fallbackMsgs: [],
        });
        importedChildren.push(newChildId);
      }

      db.exec('COMMIT');

      const warnings = [];
      if (mainSessionId !== mainOrigId) {
        warnings.push(`检测到会话 ID 冲突，已分配新 ID：${mainSessionId}（避免 UNIQUE 约束冲突）`);
      }
      if (bundle.source_agent !== 'opencode') {
        warnings.push(`跨 Agent 转换：已将 ${bundle.source_agent} 对话直接写入 OpenCode SQLite（${schema} schema）`);
      }

      return {
        imported: true,
        mode: schema === 'v2' ? 'sqlite_v2' : 'sqlite_v1',
        db_path: dbPath,
        backup_path: backupPath,
        session_id: mainSessionId,
        project_id: projectId,
        message_count: mainMsgCount,
        imported_children: importedChildren,
        workspace_dir: resolvedDir,
        resume_cwd: resolvedDir,
        resume_command: `opencode -s ${mainSessionId} "${resolvedDir}"`,
        message: `已直接写入 OpenCode SQLite（${schema}，${mainMsgCount} 条消息${importedChildren.length > 0 ? `，${importedChildren.length} 个子会话` : ''}）并绑定工作区 ${resolvedDir}`,
        warnings,
      };
    } catch (innerErr) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw innerErr;
    }
  } catch (err) {
    return {
      imported: false,
      reason: 'sqlite_write_failed',
      db_path: dbPath,
      backup_path: backupPath,
      message: `写入 OpenCode SQLite 失败（已回滚）：${err.message}`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

// ============================================================================
// Codex SQLite State Index (state_*.sqlite -> threads) + session_index.jsonl
// ============================================================================

export function findCodexStateDb(codexHome, explicitDbPath = null) {
  if (explicitDbPath) {
    const p = path.resolve(explicitDbPath);
    return fs.existsSync(p) ? p : null;
  }
  if (!codexHome || !fs.existsSync(codexHome)) return null;
  const entries = fs.readdirSync(codexHome);
  const matches = entries
    .map((name) => {
      const m = name.match(/^state_(\d+)\.sqlite$/);
      return m ? { name, version: Number(m[1]), full: path.join(codexHome, name) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.version - a.version);
  return matches[0]?.full || null;
}

export function listCodexStateSqlite({ codexHome, db_path = null } = {}) {
  const dbPath = findCodexStateDb(codexHome, db_path);
  if (!dbPath) return { threads: [], db_path: null };
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) return { threads: [], db_path: dbPath };

  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = getTableSet(db);
    if (!tables.has('threads')) return { threads: [], db_path: dbPath };
    const rows = db.prepare('SELECT * FROM "threads"').all();
    const threads = rows
      .filter((r) => !r.archived)
      .map((r) => ({
        id: r.id,
        rollout_path: r.rollout_path || null,
        cwd: r.cwd || null,
        title: r.title || null,
        updated_at: toIsoTimestamp(r.updated_at || r.created_at),
        archived: Boolean(r.archived),
      }));
    return { threads, db_path: dbPath };
  } catch {
    return { threads: [], db_path: dbPath };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function upsertCodexStateSqlite({
  codexHome,
  db_path = null,
  sessionId,
  rolloutPath,
  targetProject,
  title,
  firstUserMessage = '',
  modelProvider = 'openai',
  git = null,
  backup = true,
} = {}) {
  const dbPath = findCodexStateDb(codexHome, db_path);
  if (!dbPath) {
    return { indexed: false, reason: 'db_not_found', db_path: null };
  }
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) {
    return { indexed: false, reason: 'sqlite_unavailable', db_path: dbPath };
  }

  let backupPath = null;
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    const tables = getTableSet(db);
    if (!tables.has('threads')) {
      return { indexed: false, reason: 'missing_threads_table', db_path: dbPath };
    }
    if (backup) backupPath = backupSqliteDb(dbPath);

    const nowSec = Math.floor(Date.now() / 1000);
    const boundedTitle = String(title || `Session ${sessionId}`).replace(/\s+/g, ' ').trim().slice(0, 120);
    const boundedFirst = String(firstUserMessage || boundedTitle).slice(0, 500);

    db.exec('BEGIN IMMEDIATE');
    try {
      dynamicInsert(
        db,
        'threads',
        {
          id: sessionId,
          rollout_path: rolloutPath,
          created_at: nowSec,
          updated_at: nowSec,
          source: 'cli',
          model_provider: modelProvider || 'openai',
          cwd: path.resolve(targetProject),
          title: boundedTitle,
          first_user_message: boundedFirst,
          sandbox_policy: 'workspace-write',
          approval_mode: 'on-request',
          tokens_used: 0,
          has_user_event: 1,
          archived: 0,
          archived_at: null,
          git_sha: git?.head || null,
          git_branch: git?.branch || null,
          git_origin_url: git?.remote || null,
        },
        { orReplace: true }
      );
      db.exec('COMMIT');
    } catch (innerErr) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw innerErr;
    }

    return { indexed: true, db_path: dbPath, backup_path: backupPath };
  } catch (err) {
    return { indexed: false, reason: 'write_failed', db_path: dbPath, error: err.message };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function appendCodexSessionIndex({ codexHome, sessionId, title }) {
  try {
    fs.mkdirSync(codexHome, { recursive: true });
    const indexPath = path.join(codexHome, 'session_index.jsonl');
    const bounded = String(title || `Session ${sessionId}`).replace(/\s+/g, ' ').trim().slice(0, 120);
    const line = JSON.stringify({
      id: sessionId,
      thread_name: bounded,
      updated_at: new Date().toISOString(),
    });
    fs.appendFileSync(indexPath, line + '\n', 'utf8');
    return { updated: true, path: indexPath };
  } catch (err) {
    return { updated: false, error: err.message };
  }
}

// ============================================================================
// DSH SQLite Backend (optional @deepseek-ai/dsh-session-persistence-sqlite)
// ============================================================================

export function findDshSqliteDb(dshHome, explicitDbPath = null) {
  const candidates = [
    explicitDbPath ? path.resolve(explicitDbPath) : null,
    process.env.DSH_DB_PATH ? path.resolve(process.env.DSH_DB_PATH) : null,
    dshHome ? path.join(dshHome, 'sessions', '.segments', 'sessions.sqlite') : null,
    dshHome ? path.join(dshHome, 'sessions', 'sessions.sqlite') : null,
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export function listDshSqliteSessions({ dshHome, db_path = null, project_dir = null } = {}) {
  const dbPath = findDshSqliteDb(dshHome, db_path);
  if (!dbPath) return { sessions: [], db_path: null };
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) return { sessions: [], db_path: dbPath };

  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = getTableSet(db);
    if (!tables.has('sessions')) return { sessions: [], db_path: dbPath };
    const cols = getTableColumns(db, 'sessions');
    const idCol = ['id', 'session_id'].find((c) => cols.includes(c));
    if (!idCol) return { sessions: [], db_path: dbPath };
    const cwdCol = ['cwd', 'directory', 'project_dir'].find((c) => cols.includes(c));
    const updatedCol = ['updated_at', 'updatedAt', 'created_at', 'createdAt'].find((c) => cols.includes(c));

    const rows = db.prepare('SELECT * FROM "sessions"').all();
    let sessions = rows.map((r) => ({
      agent: 'dsh',
      session_id: r[idCol],
      parent_id: r.parent_session || r.parentSession || r.parent_id || null,
      project_dir: cwdCol ? r[cwdCol] || null : null,
      title: r.title || null,
      updated_at: updatedCol ? toIsoTimestamp(r[updatedCol]) : null,
      storage_backend: 'sqlite:dsh',
    }));
    if (project_dir) {
      sessions = sessions.filter((s) => s.project_dir && sameDir(s.project_dir, project_dir));
    }
    return { sessions, db_path: dbPath };
  } catch {
    return { sessions: [], db_path: dbPath };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function readDshSqliteSession({ dshHome, db_path = null, session_id = null, project_dir = null, requireProjectMatch = false } = {}) {
  const dbPath = findDshSqliteDb(dshHome, db_path);
  if (!dbPath) return null;
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) return null;

  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const tables = getTableSet(db);
    if (!tables.has('sessions') || !tables.has('events')) return null;
    const sCols = getTableColumns(db, 'sessions');
    const idCol = ['id', 'session_id'].find((c) => sCols.includes(c));
    const cwdCol = ['cwd', 'directory', 'project_dir'].find((c) => sCols.includes(c));
    if (!idCol) return null;

    let rows = db.prepare('SELECT * FROM "sessions"').all();
    let picked = null;
    if (session_id) {
      picked = rows.find((r) => r[idCol] === session_id) || null;
    } else {
      if (project_dir && cwdCol) {
        const matched = rows.filter((r) => r[cwdCol] && sameDir(r[cwdCol], project_dir));
        if (matched.length > 0) rows = matched;
        else if (requireProjectMatch) return null;
      }
      picked = rows[0] || null;
    }
    if (!picked) return null;

    const eCols = getTableColumns(db, 'events');
    const eSessionCol = ['session_id', 'segment_id'].find((c) => eCols.includes(c));
    if (!eSessionCol) return null;
    const orderSql = eCols.includes('seq') ? ' ORDER BY seq ASC' : '';
    const events = db.prepare(`SELECT * FROM "events" WHERE ${quoteIdent(eSessionCol)} = ?${orderSql}`).all(picked[idCol]);

    const header = {
      version: 4,
      id: picked[idCol],
      createdAt: picked.created_at || picked.createdAt || Date.now(),
      isSeeded: false,
      ...(cwdCol && picked[cwdCol] ? { cwd: picked[cwdCol] } : {}),
    };
    const lines = [JSON.stringify(header)];
    for (const ev of events) {
      let dataObj = ev.data;
      if (typeof dataObj === 'string') {
        try {
          dataObj = JSON.parse(dataObj);
        } catch {
          dataObj = { text: dataObj };
        }
      }
      const row = {
        type: ev.type,
        seq: ev.seq,
        time: ev.time,
        data: dataObj,
      };
      if (ev.surface_op) row.surfaceOp = ev.surface_op;
      lines.push(JSON.stringify(row));
    }
    return {
      raw: lines.join('\n') + '\n',
      rawFormat: 'jsonl',
      source: `sqlite:${dbPath}#${picked[idCol]}`,
      sessionId: picked[idCol],
      detectedProjectDir: cwdCol ? picked[cwdCol] || null : null,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function importDshSqlite({
  dshHome,
  db_path = null,
  targetProject,
  sessionId,
  header,
  events,
  backup = true,
} = {}) {
  const dbPath = findDshSqliteDb(dshHome, db_path);
  if (!dbPath) {
    return { imported: false, reason: 'db_not_found', db_path: null };
  }
  const sqlite = loadSqliteSync();
  if (!sqlite?.DatabaseSync) {
    return { imported: false, reason: 'sqlite_unavailable', db_path: dbPath };
  }

  let backupPath = null;
  let db;
  try {
    db = new sqlite.DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    const tables = getTableSet(db);
    if (!tables.has('sessions') || !tables.has('events')) {
      return {
        imported: false,
        reason: 'unknown_schema',
        db_path: dbPath,
        message: `未识别 DSH SQLite 表结构（现有表：${Array.from(tables).join(', ') || '空'}）`,
      };
    }
    if (backup) backupPath = backupSqliteDb(dbPath);

    const sCols = getTableColumns(db, 'sessions');
    const idExists = db.prepare(`SELECT 1 FROM "sessions" WHERE ${quoteIdent(sCols.includes('id') ? 'id' : 'session_id')} = ? LIMIT 1`).get(sessionId);
    const assignedId = idExists ? `session-${crypto.randomUUID()}` : sessionId;
    const now = Date.now();
    const resolvedDir = path.resolve(targetProject || header?.cwd || process.cwd());

    db.exec('BEGIN IMMEDIATE');
    try {
      dynamicInsert(db, 'sessions', {
        id: assignedId,
        session_id: assignedId,
        incarnation: crypto.randomUUID(),
        cwd: resolvedDir,
        directory: resolvedDir,
        created_at: header?.createdAt || now,
        createdAt: header?.createdAt || now,
        updated_at: now,
        updatedAt: now,
        event_count: events.length,
        next_seq: events.length,
      });

      const eCols = getTableColumns(db, 'events');
      const needsSegment = eCols.includes('segment_id') && !eCols.includes('session_id');
      for (const ev of events) {
        dynamicInsert(db, 'events', {
          session_id: assignedId,
          segment_id: needsSegment ? assignedId : undefined,
          seq: ev.seq,
          type: ev.type,
          time: ev.time,
          data: typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data),
          source_event_seqs: ev.sourceEventSeqs ? JSON.stringify(ev.sourceEventSeqs) : null,
          surface_op: ev.surfaceOp || null,
        });
      }
      db.exec('COMMIT');
    } catch (innerErr) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw innerErr;
    }

    return {
      imported: true,
      mode: 'sqlite_dsh',
      db_path: dbPath,
      backup_path: backupPath,
      session_id: assignedId,
      event_count: events.length,
      workspace_dir: resolvedDir,
      message: `已直接写入 DSH SQLite（${events.length} 条事件）并绑定工作区 ${resolvedDir}`,
      warnings: assignedId !== sessionId ? [`会话 ID 冲突，已分配新 ID：${assignedId}`] : [],
    };
  } catch (err) {
    return {
      imported: false,
      reason: 'sqlite_write_failed',
      db_path: dbPath,
      backup_path: backupPath,
      message: `写入 DSH SQLite 失败（已回滚）：${err.message}`,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
