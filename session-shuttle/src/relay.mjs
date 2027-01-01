#!/usr/bin/env node
import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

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

export function createRelayServer({
  ttlSeconds = 1800,
  maxBytes = 10 * 1024 * 1024,
  requireEncrypted = true,
} = {}) {
  const store = new Map(); // code -> { body, expiresAt }

  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [code, entry] of store.entries()) {
      if (now >= entry.expiresAt) {
        store.delete(code);
      }
    }
  }, 60_000);
  if (typeof sweepTimer.unref === 'function') {
    sweepTimer.unref();
  }

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      const now = Date.now();
      let pending = 0;
      for (const entry of store.values()) {
        if (now < entry.expiresAt) pending++;
      }
      sendJson(res, 200, { ok: true, pending });
      return;
    }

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

        let effectiveTtlMs = ttlSeconds * 1000;
        const ttlMinParam = reqUrl.searchParams.get('ttl_minutes');
        if (ttlMinParam !== null) {
          const parsedMin = Number(ttlMinParam);
          if (Number.isFinite(parsedMin) && parsedMin > 0) {
            const clampedMin = Math.min(Math.max(parsedMin, 0.001), ttlSeconds / 60);
            effectiveTtlMs = clampedMin * 60_000;
          }
        }

        let code = generateCode(8);
        while (store.has(code)) {
          code = generateCode(8);
        }
        const expiresAt = Date.now() + effectiveTtlMs;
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
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === '--host' && args[i + 1]) host = args[++i];
    else if (args[i] === '--ttl' && args[i + 1]) ttl = Number(args[++i]);
    else if (args[i] === '--max-bytes' && args[i + 1]) maxBytes = Number(args[++i]);
  }
  const server = createRelayServer({ ttlSeconds: ttl, maxBytes });
  server.listen(port, host, () => {
    process.stdout.write(`Session Shuttle Relay listening on http://${host}:${port} (ttl=${ttl}s)\n`);
  });
}
