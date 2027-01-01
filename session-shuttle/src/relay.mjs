#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const SHP1_MAGIC = Buffer.from('SHP1', 'ascii');
const SHP1_MAX_HEADER = 1024 * 1024;

function generateCode(length = 8) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
}

function inspectShp1Header(filePath, fileSize) {
  if (fileSize < 8) {
    return { ok: false, error: '无效的 SHP1 密文流：文件过短' };
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const prefix = Buffer.alloc(8);
    fs.readSync(fd, prefix, 0, 8, 0);
    if (!prefix.subarray(0, 4).equals(SHP1_MAGIC)) {
      return { ok: false, error: '拒绝明文：中转仅接受 SHP1 加密项目流' };
    }
    const headerLen = prefix.readUInt32BE(4);
    if (headerLen <= 0 || headerLen > SHP1_MAX_HEADER || 8 + headerLen > fileSize) {
      return { ok: false, error: '无效的 SHP1 密文流：头部长度异常' };
    }
    const headerBuf = Buffer.alloc(headerLen);
    fs.readSync(fd, headerBuf, 0, headerLen, 8);
    let header;
    try {
      header = JSON.parse(headerBuf.toString('utf8'));
    } catch {
      return { ok: false, error: '无效的 SHP1 密文流：头部不是合法 JSON' };
    }
    if (!header || header.shuttle_blob !== 1) {
      return { ok: false, error: '无效的 SHP1 密文流：缺少 shuttle_blob: 1' };
    }
    if (header.mode !== 'x25519' && header.mode !== 'passphrase') {
      return { ok: false, error: '拒绝明文：项目流必须使用 x25519 或 passphrase 加密' };
    }
    return { ok: true };
  } finally {
    fs.closeSync(fd);
  }
}

export function createRelayServer({
  ttlSeconds = 1800,
  maxBytes = 10 * 1024 * 1024,
  blobMaxBytes = 200 * 1024 * 1024,
  maxTotalBytes = 2 * 1024 * 1024 * 1024,
  storeDir = null,
  requireEncrypted = true,
} = {}) {
  const store = new Map(); // code -> { body, expiresAt }
  const blobStore = new Map(); // code -> { filePath, size, expiresAt }
  let activeStoreDir = storeDir ? path.resolve(storeDir) : null;
  let ownsTempDir = false;
  let blobBytesUsed = 0;

  if (activeStoreDir) {
    fs.mkdirSync(activeStoreDir, { recursive: true });
  }

  const ensureStoreDir = () => {
    if (!activeStoreDir) {
      activeStoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-relay-blobs-'));
      ownsTempDir = true;
    } else {
      fs.mkdirSync(activeStoreDir, { recursive: true });
    }
    return activeStoreDir;
  };

  const removeBlobEntry = (code) => {
    const entry = blobStore.get(code);
    if (!entry) return;
    blobStore.delete(code);
    blobBytesUsed = Math.max(0, blobBytesUsed - entry.size);
    safeUnlink(entry.filePath);
  };

  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [code, entry] of store.entries()) {
      if (now >= entry.expiresAt) store.delete(code);
    }
    for (const [code, entry] of blobStore.entries()) {
      if (now >= entry.expiresAt) removeBlobEntry(code);
    }
  }, 60_000);
  if (typeof sweepTimer.unref === 'function') {
    sweepTimer.unref();
  }

  const computeEffectiveTtlMs = (reqUrl) => {
    let effectiveTtlMs = ttlSeconds * 1000;
    const ttlMinParam = reqUrl.searchParams.get('ttl_minutes');
    if (ttlMinParam !== null) {
      const parsedMin = Number(ttlMinParam);
      if (Number.isFinite(parsedMin) && parsedMin > 0) {
        const clampedMin = Math.min(Math.max(parsedMin, 0.001), ttlSeconds / 60);
        effectiveTtlMs = clampedMin * 60_000;
      }
    }
    return effectiveTtlMs;
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      const now = Date.now();
      let pending = 0;
      for (const entry of store.values()) {
        if (now < entry.expiresAt) pending++;
      }
      let pending_blobs = 0;
      for (const entry of blobStore.values()) {
        if (now < entry.expiresAt) pending_blobs++;
      }
      sendJson(res, 200, { ok: true, pending, pending_blobs, blob_bytes: blobBytesUsed });
      return;
    }

    // Streaming encrypted project archive upload (POST /blob)
    if (req.method === 'POST' && pathname === '/blob') {
      const contentLenHeader = req.headers['content-length'];
      if (contentLenHeader) {
        const declaredLen = Number(contentLenHeader);
        if (Number.isFinite(declaredLen) && declaredLen > blobMaxBytes) {
          sendJson(res, 413, { error: '项目密文流超过单包大小限制' });
          req.resume();
          return;
        }
        if (Number.isFinite(declaredLen) && blobBytesUsed + declaredLen > maxTotalBytes) {
          sendJson(res, 507, { error: '中转站存储空间已满' });
          req.resume();
          return;
        }
      }

      const dir = ensureStoreDir();
      const tmpFile = path.join(dir, `.upload-${crypto.randomBytes(8).toString('hex')}.tmp`);
      const out = fs.createWriteStream(tmpFile);
      let total = 0;
      let aborted = false;

      const abortWith = (status, message) => {
        if (aborted) return;
        aborted = true;
        out.destroy();
        safeUnlink(tmpFile);
        if (!res.headersSent) sendJson(res, status, { error: message });
        req.destroy();
      };

      out.on('error', () => abortWith(500, '写入临时密文失败'));

      req.on('data', (chunk) => {
        if (aborted) return;
        total += chunk.length;
        if (total > blobMaxBytes) {
          abortWith(413, '项目密文流超过单包大小限制');
          return;
        }
        if (blobBytesUsed + total > maxTotalBytes) {
          abortWith(507, '中转站存储空间已满');
          return;
        }
        if (!out.write(chunk)) {
          req.pause();
          out.once('drain', () => {
            if (!aborted) req.resume();
          });
        }
      });

      req.on('end', () => {
        if (aborted) return;
        out.end(() => {
          if (aborted) return;
          if (total === 0) {
            safeUnlink(tmpFile);
            sendJson(res, 400, { error: '请求体不能为空' });
            return;
          }
          if (requireEncrypted) {
            const check = inspectShp1Header(tmpFile, total);
            if (!check.ok) {
              safeUnlink(tmpFile);
              sendJson(res, 400, { error: check.error });
              return;
            }
          }

          let code = generateCode(8);
          while (blobStore.has(code) || store.has(code)) {
            code = generateCode(8);
          }
          const finalPath = path.join(dir, `${code}.shp1`);
          fs.renameSync(tmpFile, finalPath);
          const expiresAt = Date.now() + computeEffectiveTtlMs(reqUrl);
          blobStore.set(code, { filePath: finalPath, size: total, expiresAt });
          blobBytesUsed += total;

          sendJson(res, 201, {
            code,
            size_bytes: total,
            expires_at: new Date(expiresAt).toISOString(),
          });
        });
      });

      req.on('error', () => abortWith(400, '读取上传流失败'));
      return;
    }

    // Streaming encrypted project archive download (GET /blob/:code, one-time)
    if (req.method === 'GET' && pathname.startsWith('/blob/')) {
      const match = pathname.match(/^\/blob\/([A-Za-z0-9]{4,32})$/);
      if (!match) {
        sendJson(res, 404, { error: '取件码格式无效' });
        return;
      }
      const code = match[1].toUpperCase();
      const entry = blobStore.get(code);
      if (!entry || Date.now() >= entry.expiresAt || !fs.existsSync(entry.filePath)) {
        if (entry) removeBlobEntry(code);
        sendJson(res, 404, { error: '取件码无效或已过期' });
        return;
      }
      blobStore.delete(code);
      blobBytesUsed = Math.max(0, blobBytesUsed - entry.size);
      const filePath = entry.filePath;

      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': entry.size,
        'Cache-Control': 'no-store',
      });
      const rs = fs.createReadStream(filePath);
      const cleanup = () => safeUnlink(filePath);
      rs.on('error', () => {
        cleanup();
        res.destroy();
      });
      res.on('close', cleanup);
      rs.pipe(res);
      return;
    }

    // Legacy JSON session envelope upload (POST /relay or POST /)
    if (req.method === 'POST' && (pathname === '/relay' || pathname === '/')) {
      const chunks = [];
      let total = 0;
      let aborted = false;

      req.on('data', (chunk) => {
        if (aborted) return;
        total += chunk.length;
        if (total > maxBytes) {
          aborted = true;
          sendJson(res, 413, { error: '密文大小超过中转限制' });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (aborted) return;
        const rawBody = Buffer.concat(chunks).toString('utf8');
        if (!rawBody.trim()) {
          sendJson(res, 400, { error: '请求体不能为空' });
          return;
        }
        if (requireEncrypted) {
          let parsed;
          try {
            parsed = JSON.parse(rawBody);
          } catch {
            sendJson(res, 400, { error: '中转仅接受合法 JSON 加密信封' });
            return;
          }
          if (!parsed || parsed.shuttle_encrypted !== 1) {
            sendJson(res, 400, { error: '拒绝明文：中转服务器仅接受加密信封（shuttle_encrypted: 1）' });
            return;
          }
        }

        let code = generateCode(8);
        while (store.has(code) || blobStore.has(code)) {
          code = generateCode(8);
        }
        const expiresAt = Date.now() + computeEffectiveTtlMs(reqUrl);
        store.set(code, { body: rawBody, expiresAt });

        sendJson(res, 201, {
          code,
          expires_at: new Date(expiresAt).toISOString(),
        });
      });

      req.on('error', () => {
        if (!res.headersSent) {
          sendJson(res, 400, { error: '读取请求失败' });
        }
      });
      return;
    }

    if (req.method === 'GET') {
      const match = pathname.match(/^\/(?:relay\/)?([A-Za-z0-9]{4,32})$/);
      if (match) {
        const code = match[1].toUpperCase();
        const entry = store.get(code);
        if (!entry || Date.now() >= entry.expiresAt) {
          if (entry) store.delete(code);
          sendJson(res, 404, { error: '取件码无效或已过期' });
          return;
        }
        store.delete(code);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(entry.body),
          'Cache-Control': 'no-store',
        });
        res.end(entry.body);
        return;
      }
    }

    sendJson(res, 404, { error: '未找到路由' });
  });

  server.on('close', () => {
    clearInterval(sweepTimer);
    for (const code of Array.from(blobStore.keys())) {
      removeBlobEntry(code);
    }
    if (ownsTempDir && activeStoreDir) {
      try {
        fs.rmSync(activeStoreDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  return server;
}

// CLI entrypoint
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  let port = 8787;
  let host = '0.0.0.0';
  let ttl = 1800;
  let maxBytes = 10 * 1024 * 1024;
  let blobMaxBytes = 200 * 1024 * 1024;
  let maxTotalBytes = 2 * 1024 * 1024 * 1024;
  let storeDir = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === '--host' && args[i + 1]) host = args[++i];
    else if (args[i] === '--ttl' && args[i + 1]) ttl = Number(args[++i]);
    else if (args[i] === '--max-bytes' && args[i + 1]) maxBytes = Number(args[++i]);
    else if (args[i] === '--blob-max-bytes' && args[i + 1]) blobMaxBytes = Number(args[++i]);
    else if (args[i] === '--max-total-bytes' && args[i + 1]) maxTotalBytes = Number(args[++i]);
    else if (args[i] === '--store-dir' && args[i + 1]) storeDir = args[++i];
  }
  const server = createRelayServer({ ttlSeconds: ttl, maxBytes, blobMaxBytes, maxTotalBytes, storeDir });
  server.listen(port, host, () => {
    const dirNote = storeDir ? `, storeDir=${storeDir}` : '';
    process.stdout.write(
      `Session Shuttle Relay listening on http://${host}:${port} (ttl=${ttl}s, blobMax=${blobMaxBytes}B${dirNote})\n`
    );
  });
}
