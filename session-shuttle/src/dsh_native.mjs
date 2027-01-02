import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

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

export function isZstdAvailable() {
  return typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';
}

export function encodeDshProjectDir(cwd) {
  const abs = path.resolve(cwd).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const slug = abs.replace(/[:/\\]+/g, '-').replace(/[^a-zA-Z0-9._-]+/g, '-');
  return `--${slug || 'root'}--`;
}

export function isSessionDeletedInDsh(dshHome, sessionId) {
  if (!dshHome || !sessionId) return false;
  const hash = crypto.createHash('sha256').update(String(sessionId)).digest('hex');
  const tombstone = path.join(dshHome, 'sessions', '.dsh-go-lifecycle', hash, 'deleted.json');
  return fs.existsSync(tombstone);
}

export function slimEmbeddedBase64(text) {
  if (!text || typeof text !== 'string') return text;
  // 1. Delimited BEGIN..._B64 / END..._B64 blocks
  let out = text.replace(
    /---BEGIN_([A-Z0-9_]*B64)---([\s\S]*?)---END_\1---/g,
    (match, label, body) => {
      const compact = body.replace(/\s+/g, '');
      if (compact.length < 4096) return match;
      const hash = crypto.createHash('sha256').update(compact).digest('hex').slice(0, 16);
      return `[Session Shuttle: omitted embedded base64 payload ${label} (${compact.length} chars, sha256=${hash})]`;
    }
  );
  // 2. Any contiguous base64 payload > 64KB
  out = out.replace(/[A-Za-z0-9+/=]{65536,}/g, (blob) => {
    const hash = crypto.createHash('sha256').update(blob).digest('hex').slice(0, 16);
    return `[Session Shuttle: omitted embedded base64 payload (${blob.length} chars, sha256=${hash})]`;
  });
  return out;
}

function zstdCompressFrame(buf) {
  const params = {};
  if (zlib.constants?.ZSTD_c_checksumFlag !== undefined) {
    params[zlib.constants.ZSTD_c_checksumFlag] = 1;
  }
  return zlib.zstdCompressSync(buf, { params });
}

function findFrameOffsets(buf) {
  const offsets = [];
  let idx = 0;
  while (idx <= buf.length - 4) {
    const pos = buf.indexOf(ZSTD_MAGIC, idx);
    if (pos === -1) break;
    offsets.push(pos);
    idx = pos + 4;
  }
  return offsets;
}

export function decompressFirstZstdFrame(buf) {
  const offsets = findFrameOffsets(buf);
  if (offsets.length === 0 || offsets[0] !== 0) {
    throw new Error('DSH v4 文件不是合法的 zstd 帧格式');
  }
  const end = offsets.length > 1 ? offsets[1] : buf.length;
  return zlib.zstdDecompressSync(buf.subarray(0, end));
}

export function decompressDshZstdFile(filePath) {
  const buf = fs.readFileSync(filePath);
  const offsets = findFrameOffsets(buf);
  if (offsets.length === 0) throw new Error('无法解压 zstd 文件：未找到帧头');
  const chunks = [];
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length;
    chunks.push(zlib.zstdDecompressSync(buf.subarray(start, end)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function buildDshV4Events({
  messages = [],
  sessionId,
  targetProject,
  note = null,
  sourceAgent = 'generic',
  createdAt = Date.now(),
} = {}) {
  const resolvedCwd = path.resolve(targetProject || process.cwd());
  // Strictly omit optional header fields instead of setting null
  const header = {
    version: 4,
    id: sessionId,
    createdAt: Number(createdAt) || Date.now(),
    isSeeded: false,
    cwd: resolvedCwd,
  };

  const events = [];
  let seq = 0;
  let time = Number(createdAt) || Date.now();
  const push = (type, data, extra = {}) => {
    events.push({
      type,
      seq,
      time,
      data,
      ...extra,
    });
    seq += 1;
    time += 10;
  };

  const normalized = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    let text = slimEmbeddedBase64(String(m.text || '')).trim();
    if (!text) continue;
    if (i === 0 && note) {
      text = `[Session Shuttle Handoff from ${sourceAgent}: ${note}]\n\n${text}`;
    }
    if (m.role === 'system') {
      // External system messages lack DSH source structure -> import as user/message
      normalized.push({ role: 'user', text: `[imported system message]\n\n${text}` });
    } else {
      normalized.push({ role: m.role === 'assistant' ? 'assistant' : 'user', text });
    }
  }

  let emittedSurfaceHead = false;
  let turnOpen = false;
  let stepOpen = false;
  const closeStep = () => {
    if (stepOpen) {
      push('step/end', {});
      stepOpen = false;
    }
  };
  const closeTurn = () => {
    closeStep();
    if (turnOpen) {
      push('turn/end', { reason: 'completed' });
      turnOpen = false;
    }
  };

  for (const msg of normalized) {
    if (!emittedSurfaceHead) {
      push('turn/start', {});
      turnOpen = true;
      push('step/start', {});
      stepOpen = true;
      push(
        'system/message',
        {
          turn: 1,
          step: 1,
          message: {
            role: 'system',
            id: crypto.randomUUID(),
            content: [],
            source: { kind: 'system-prompt', sections: [] },
          },
        },
        { surfaceOp: 'append' }
      );
      emittedSurfaceHead = true;
      if (msg.role === 'user') {
        push(
          'user/message',
          {
            id: crypto.randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: msg.text }],
            source: { kind: 'user' },
          },
          { surfaceOp: 'append' }
        );
        closeStep();
        continue;
      }
    }

    if (msg.role === 'user') {
      if (turnOpen) closeTurn();
      push('turn/start', {});
      turnOpen = true;
      push(
        'user/message',
        {
          id: crypto.randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: msg.text }],
          source: { kind: 'user' },
        },
        { surfaceOp: 'append' }
      );
    } else {
      if (!turnOpen) {
        push('turn/start', {});
        turnOpen = true;
      }
      if (!stepOpen) {
        push('step/start', {});
        stepOpen = true;
      }
      const t0 = time;
      const stream = [
        { type: 'chunk', time: t0, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
        { type: 'text-chunks', time0: t0, index: 0, dt: [], texts: [msg.text] },
        { type: 'chunk', time: t0 + 1, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: msg.text } } },
        { type: 'chunk', time: t0 + 2, chunk: { type: 'finish', reason: { kind: 'stop' } } },
      ];
      push(
        'assistant/message',
        {
          message: {
            id: crypto.randomUUID(),
            role: 'assistant',
            content: [{ type: 'text', text: msg.text }],
          },
          stream,
        },
        { surfaceOp: 'append' }
      );
      closeStep();
    }
  }
  closeTurn();

  return { header, events };
}

export function writeDshV4Zstd(filePath, header, events) {
  if (!isZstdAvailable()) {
    throw new Error('当前 Node 版本不支持内置 zstd 压缩（需要 Node >= 22）');
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  // Frame 0 MUST be exactly one header line ending with \n
  const headerLine = Buffer.from(JSON.stringify(header) + '\n', 'utf8');
  const frame0 = zstdCompressFrame(headerLine);

  const frames = [frame0];
  if (Array.isArray(events) && events.length > 0) {
    const eventsText = events.map((e) => JSON.stringify(e)).join('\n') + '\n';
    frames.push(zstdCompressFrame(Buffer.from(eventsText, 'utf8')));
  }

  const combined = Buffer.concat(frames);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, combined);
  fs.renameSync(tmpPath, filePath);

  const lockPath = path.join(dir, 'session.lock');
  if (!fs.existsSync(lockPath)) {
    fs.writeFileSync(lockPath, '');
  }
  return { filePath, lockPath, bytes: combined.length, frameCount: frames.length };
}

export function verifyDshV4File(filePath, expectedSessionId = null) {
  const buf = fs.readFileSync(filePath);
  const frame0Buf = decompressFirstZstdFrame(buf);
  const nlIdx = frame0Buf.indexOf(0x0a);
  if (nlIdx !== frame0Buf.length - 1) {
    throw new Error('DSH v4 校验失败：Frame 0 必须只包含单行 header + 换行符');
  }
  const header = JSON.parse(frame0Buf.toString('utf8').trim());
  if (header.version !== 4) {
    throw new Error(`DSH v4 校验失败：header.version 必须为 4，实际为 ${header.version}`);
  }
  if (expectedSessionId && header.id !== expectedSessionId) {
    throw new Error(`DSH v4 校验失败：header.id 不匹配（${header.id} !== ${expectedSessionId}）`);
  }
  if (header.isSeeded !== false) {
    throw new Error('DSH v4 校验失败：header.isSeeded 必须为布尔值 false');
  }
  for (const [k, v] of Object.entries(header)) {
    if (v === null) {
      throw new Error(`DSH v4 校验失败：header 可选字段 ${k} 不得为 null（缺席应省略）`);
    }
  }

  const fullText = decompressDshZstdFile(filePath);
  const lines = fullText.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length < 1) {
    throw new Error('DSH v4 校验失败：解压后内容为空');
  }
  const events = lines.slice(1).map((l) => JSON.parse(l));
  let firstSurfaceEvent = null;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.seq !== i) {
      throw new Error(`DSH v4 校验失败：事件 seq 不连续（期望 ${i}，实际 ${ev.seq}）`);
    }
    if (!firstSurfaceEvent && (ev.type === 'system/message' || ev.type === 'user/message' || ev.type === 'assistant/message')) {
      firstSurfaceEvent = ev;
    }
    if (ev.type === 'system/message') {
      if (ev.surfaceOp !== 'append') throw new Error(`DSH v4 校验失败：system/message seq=${i} 缺少 surfaceOp: "append"`);
      if (!ev.data?.message?.id) throw new Error(`DSH v4 校验失败：system/message seq=${i} 缺少 data.message.id`);
      if (ev.data?.message?.role !== 'system') throw new Error(`DSH v4 校验失败：system/message seq=${i} role 必须为 system`);
      if (ev.data?.message?.source?.kind !== 'system-prompt') {
        throw new Error(`DSH v4 校验失败：system/message seq=${i} source.kind 必须为 system-prompt`);
      }
    } else if (ev.type === 'user/message') {
      if (ev.surfaceOp !== 'append') throw new Error(`DSH v4 校验失败：user/message seq=${i} 缺少 surfaceOp: "append"`);
      if (!ev.data?.id) throw new Error(`DSH v4 校验失败：user/message seq=${i} 缺少 data.id`);
    } else if (ev.type === 'assistant/message') {
      if (ev.surfaceOp !== 'append') throw new Error(`DSH v4 校验失败：assistant/message seq=${i} 缺少 surfaceOp: "append"`);
      if (!ev.data?.message?.id) throw new Error(`DSH v4 校验失败：assistant/message seq=${i} 缺少 data.message.id`);
      if (Object.prototype.hasOwnProperty.call(ev, 'sourceEventSeqs')) {
        throw new Error(`DSH v4 校验失败：assistant/message seq=${i} 禁止携带 sourceEventSeqs`);
      }
      if (!Array.isArray(ev.data?.stream)) {
        throw new Error(`DSH v4 校验失败：assistant/message seq=${i} 缺少合法的 data.stream`);
      }
      for (const s of ev.data.stream) {
        if (s.type === 'text-chunks' && (!Array.isArray(s.dt) || s.dt.length !== s.texts.length - 1)) {
          throw new Error(`DSH v4 校验失败：assistant/message seq=${i} text-chunks dt 长度错误`);
        }
      }
    } else if (ev.type === 'turn/start' || ev.type === 'turn/end' || ev.type === 'step/start' || ev.type === 'step/end') {
      if (ev.surfaceOp !== undefined || ev.sourceEventSeqs !== undefined) {
        throw new Error(`DSH v4 校验失败：日志事件 ${ev.type} seq=${i} 不得携带 surface metadata`);
      }
    }
  }
  if (firstSurfaceEvent && firstSurfaceEvent.type !== 'system/message') {
    throw new Error('DSH v4 校验失败：surface node 0 必须是 system/message（否则续聊报错）');
  }
  return { ok: true, header, eventCount: events.length };
}

export function registerDshWorkspace({ dshHome, targetProject, sessionId }) {
  const storagesDir = path.join(dshHome, 'storages');
  fs.mkdirSync(storagesDir, { recursive: true });
  const wsPath = path.join(storagesDir, 'workspace.json');

  let backupPath = null;
  let doc = { tables: { workspaces: {} } };
  if (fs.existsSync(wsPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${wsPath}.shuttle-bak-${stamp}`;
    fs.copyFileSync(wsPath, backupPath);
    try {
      const parsed = JSON.parse(fs.readFileSync(wsPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        doc = parsed;
      }
    } catch {
      doc = { tables: { workspaces: {} } };
    }
  }
  if (!doc.tables || typeof doc.tables !== 'object') doc.tables = {};
  if (!doc.tables.workspaces || typeof doc.tables.workspaces !== 'object') doc.tables.workspaces = {};

  const resolvedDir = path.resolve(targetProject);
  const nowIso = new Date().toISOString();
  let matchedId = null;
  for (const [id, entry] of Object.entries(doc.tables.workspaces)) {
    const entryDir = entry?.path || entry?.cwd || null;
    if (entryDir && sameDir(entryDir, resolvedDir)) {
      matchedId = id;
      break;
    }
  }

  if (!matchedId) {
    matchedId = crypto.randomUUID();
    doc.tables.workspaces[matchedId] = {
      id: matchedId,
      name: path.basename(resolvedDir) || resolvedDir,
      path: resolvedDir,
      sessionIds: [sessionId],
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  } else {
    const ws = doc.tables.workspaces[matchedId];
    const existing = Array.isArray(ws.sessionIds) ? ws.sessionIds : [];
    ws.sessionIds = [sessionId, ...existing.filter((x) => x !== sessionId)];
    ws.updatedAt = nowIso;
  }

  const tmpPath = `${wsPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, wsPath);

  return { workspace_json_path: wsPath, workspace_id: matchedId, backup_path: backupPath };
}

export function importDshNativeV4({
  bundle,
  targetProject,
  dshHome,
  messages = [],
} = {}) {
  if (!isZstdAvailable()) {
    return {
      imported: false,
      reason: 'zstd_unavailable',
      message: '当前 Node 版本不支持内置 zstd（需要 Node >= 22），无法直接写入 DSH-Go v4 会话文件',
    };
  }
  const resolvedCwd = path.resolve(targetProject || bundle.project_dir || process.cwd());
  let sessionId =
    bundle.session_id && /^session-[0-9a-f-]{8,}$/i.test(bundle.session_id)
      ? bundle.session_id
      : `session-${crypto.randomUUID()}`;

  const encodedDir = encodeDshProjectDir(resolvedCwd);
  let sessionDir = path.join(dshHome, 'sessions', encodedDir, sessionId);
  if (fs.existsSync(sessionDir) || isSessionDeletedInDsh(dshHome, sessionId)) {
    sessionId = `session-${crypto.randomUUID()}`;
    sessionDir = path.join(dshHome, 'sessions', encodedDir, sessionId);
  }

  const { header, events } = buildDshV4Events({
    messages,
    sessionId,
    targetProject: resolvedCwd,
    note: bundle.note || null,
    sourceAgent: bundle.source_agent || 'generic',
    createdAt: bundle.created_at ? Date.parse(bundle.created_at) || Date.now() : Date.now(),
  });

  const outFile = path.join(sessionDir, 'session.v4.jsonl.zstd');
  const writeInfo = writeDshV4Zstd(outFile, header, events);
  const verify = verifyDshV4File(outFile, sessionId);
  const wsReg = registerDshWorkspace({ dshHome, targetProject: resolvedCwd, sessionId });

  // Clean stale projection cache if present so DSH-Go rebuilds it cleanly
  const projCacheFile = path.join(dshHome, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
  try {
    if (fs.existsSync(projCacheFile)) fs.unlinkSync(projCacheFile);
  } catch {
    // best effort
  }

  return {
    imported: true,
    mode: 'dsh_native_v4',
    session_id: sessionId,
    workspace_dir: resolvedCwd,
    written_path: outFile,
    lock_path: writeInfo.lockPath,
    workspace_json_path: wsReg.workspace_json_path,
    workspace_id: wsReg.workspace_id,
    workspace_backup_path: wsReg.backup_path,
    event_count: verify.eventCount,
    size_bytes: writeInfo.bytes,
    verified: verify.ok,
    restart_required: true,
    message: `已直接写入 DSH-Go 原生 v4 会话（${verify.eventCount} 条事件，已分帧校验并登记到 workspace.json），重启 DSH-Go 后在工作区「${path.basename(resolvedCwd)}」中即可继续对话`,
    warnings: [],
  };
}

function findDshSessionFiles(rootDir, out = []) {
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === '.dsh-go-lifecycle' || entry.name === '.segments') continue;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      findDshSessionFiles(full, out);
    } else if (entry.isFile() && (entry.name === 'session.v4.jsonl.zstd' || entry.name.endsWith('.jsonl'))) {
      let mtimeMs = 0;
      let size = 0;
      try {
        const st = fs.statSync(full);
        mtimeMs = st.mtimeMs;
        size = st.size;
      } catch {
        // ignore
      }
      out.push({ path: full, name: entry.name, mtimeMs, size });
    }
  }
  return out;
}

function readDshWorkspaceMeta(dshHome) {
  const wsPath = path.join(dshHome, 'storages', 'workspace.json');
  const sessionToPath = new Map();
  if (!fs.existsSync(wsPath)) return sessionToPath;
  try {
    const doc = JSON.parse(fs.readFileSync(wsPath, 'utf8'));
    const workspaces = doc?.tables?.workspaces || {};
    for (const ws of Object.values(workspaces)) {
      const p = ws?.path || ws?.cwd || null;
      if (!p || !Array.isArray(ws?.sessionIds)) continue;
      for (const sid of ws.sessionIds) {
        if (sid) sessionToPath.set(sid, p);
      }
    }
  } catch {
    // ignore
  }
  return sessionToPath;
}

function extractFirstUserTitle(lines) {
  for (const rawLine of lines) {
    try {
      const obj = JSON.parse(rawLine);
      if (obj.type === 'user/message') {
        const content = obj.data?.content ?? obj.data?.message?.content;
        const text = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.find((c) => typeof c?.text === 'string')?.text || ''
            : '';
        const clean = text.replace(/\s+/g, ' ').trim();
        if (clean) return clean.length > 80 ? clean.slice(0, 80) + '…' : clean;
      } else if (obj.message?.role === 'user' || obj.role === 'user') {
        const content = obj.message?.content ?? obj.content;
        const text = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content.find((c) => typeof c?.text === 'string')?.text || ''
            : '';
        const clean = text.replace(/\s+/g, ' ').trim();
        if (clean) return clean.length > 80 ? clean.slice(0, 80) + '…' : clean;
      }
    } catch {
      // skip
    }
  }
  return null;
}

export function listDshNativeSessions({ dshHome, project_dir = null, limit = 100 } = {}) {
  const sessionsDir = path.join(dshHome, 'sessions');
  const files = findDshSessionFiles(sessionsDir).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const wsMap = readDshWorkspaceMeta(dshHome);
  const sessions = [];

  for (const f of files) {
    let text = '';
    const isZstd = f.name.endsWith('.zstd');
    try {
      if (isZstd) {
        if (!isZstdAvailable()) continue;
        text = decompressDshZstdFile(f.path);
      } else {
        text = fs.readFileSync(f.path, 'utf8');
      }
    } catch {
      continue;
    }

    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) continue;
    let header = null;
    try {
      const first = JSON.parse(lines[0]);
      if (first.version !== undefined && first.id) header = first;
    } catch {
      continue;
    }

    const sessionId = header?.id || path.basename(path.dirname(f.path));
    if (isSessionDeletedInDsh(dshHome, sessionId)) continue;

    const cwd = header?.cwd || wsMap.get(sessionId) || null;
    if (project_dir && (!cwd || !sameDir(cwd, project_dir))) continue;

    const eventLines = header ? lines.slice(1) : lines;
    const messageCount = eventLines.filter((l) => l.includes('"user/message"') || l.includes('"assistant/message"') || l.includes('"role":"user"') || l.includes('"role":"assistant"')).length;
    const title = extractFirstUserTitle(eventLines);
    const updatedAt = new Date(f.mtimeMs || header?.createdAt || Date.now()).toISOString();

    sessions.push({
      agent: 'dsh',
      session_id: sessionId,
      parent_id: header?.parentSession || null,
      path: f.path,
      project_dir: cwd,
      title,
      message_count: messageCount,
      size_bytes: f.size,
      updated_at: updatedAt,
      storage_backend: isZstd ? 'dsh:v4:zstd' : 'dsh:jsonl',
    });
    if (sessions.length >= limit) break;
  }

  return { sessions };
}

export function readDshNativeSession({ dshHome, session_id = null, project_dir = null, requireProjectMatch = false } = {}) {
  const { sessions } = listDshNativeSessions({ dshHome, project_dir: session_id ? null : project_dir, limit: 1000 });
  let picked = null;
  if (session_id) {
    picked = sessions.find((s) => s.session_id === session_id) || null;
  } else if (project_dir) {
    picked = sessions[0] || null;
    if (!picked && requireProjectMatch) return null;
  } else {
    picked = sessions[0] || null;
  }
  if (!picked || !picked.path) return null;

  const isZstd = picked.path.endsWith('.zstd');
  const raw = isZstd ? decompressDshZstdFile(picked.path) : fs.readFileSync(picked.path, 'utf8');
  return {
    raw,
    rawFormat: 'jsonl',
    source: picked.path,
    sessionId: picked.session_id,
    detectedProjectDir: picked.project_dir || null,
  };
}
