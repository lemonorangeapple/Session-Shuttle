import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export const DEFAULT_EXCLUDES = [
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'target',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  'coverage',
  '*.log',
  '.DS_Store',
  'Thumbs.db',
];

const SECRET_EXACT_NAMES = new Set([
  '.env',
  'id_rsa',
  'id_dsa',
  'id_ed25519',
  'identity.json',
  'contacts.json',
]);

const SECRET_SAFE_NAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

export function isSecretPath(relPosix) {
  const parts = relPosix.split('/');
  if (parts.includes('.shuttle')) return true;
  const base = parts[parts.length - 1];
  if (SECRET_SAFE_NAMES.has(base)) return false;
  if (SECRET_EXACT_NAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  if (/^identity\..+\.json$/.test(base)) return true;
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return true;
  return false;
}

function globToRegExp(pattern) {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*';
        i++;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re);
}

function buildMatchers(patterns) {
  return patterns
    .map((raw) => String(raw || '').trim())
    .filter((p) => p && !p.startsWith('#') && !p.startsWith('!'))
    .map((raw) => {
      const dirOnly = raw.endsWith('/');
      const anchored = raw.startsWith('/');
      const clean = raw.replace(/^\/+|\/+$/g, '');
      if (!clean) return null;
      const rx = globToRegExp(clean);
      return { clean, dirOnly, anchored, rx };
    })
    .filter(Boolean);
}

function matchesAny(relPosix, isDir, matchers) {
  const segments = relPosix.split('/');
  const base = segments[segments.length - 1];
  for (const m of matchers) {
    if (m.dirOnly && !isDir) {
      // Also match files inside an excluded directory
      for (let i = 0; i < segments.length - 1; i++) {
        if (m.rx.test(segments[i])) return true;
      }
      continue;
    }
    if (m.anchored || m.clean.includes('/')) {
      if (m.rx.test(relPosix)) return true;
      if (isDir && m.rx.test(relPosix + '/')) return true;
    } else {
      if (m.rx.test(base)) return true;
      for (let i = 0; i < segments.length - 1; i++) {
        if (m.rx.test(segments[i])) return true;
      }
    }
  }
  return false;
}

function loadGitignorePatterns(projectDir) {
  const p = path.join(projectDir, '.gitignore');
  if (!fs.existsSync(p)) return [];
  try {
    return fs
      .readFileSync(p, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'));
  } catch {
    return [];
  }
}

export function detectDependencyHints(projectDir) {
  const hints = [];
  if (fs.existsSync(path.join(projectDir, 'pnpm-lock.yaml'))) {
    hints.push('pnpm install');
  } else if (fs.existsSync(path.join(projectDir, 'yarn.lock'))) {
    hints.push('yarn install');
  } else if (fs.existsSync(path.join(projectDir, 'package.json'))) {
    hints.push('npm install');
  }
  if (fs.existsSync(path.join(projectDir, 'requirements.txt'))) {
    hints.push('pip install -r requirements.txt');
  } else if (fs.existsSync(path.join(projectDir, 'pyproject.toml'))) {
    hints.push('uv sync / pip install -e .');
  }
  if (fs.existsSync(path.join(projectDir, 'Cargo.toml'))) {
    hints.push('cargo build');
  }
  if (fs.existsSync(path.join(projectDir, 'go.mod'))) {
    hints.push('go mod download');
  }
  return hints;
}

// --- Pure JS POSIX USTAR + GNU LongName tar.gz writer/reader ---
const BLOCK_SIZE = 512;

function writeOctal(buf, offset, length, value) {
  const str = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
  buf.write(str.slice(-(length - 1)), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function buildTarHeader(namePosix, size, mode, mtimeSec, typeflag) {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  const nameBuf = Buffer.from(namePosix, 'utf8');
  header.write(nameBuf.subarray(0, 100).toString('utf8'), 0, Math.min(nameBuf.length, 100), 'utf8');
  writeOctal(header, 100, 8, mode & 0o777);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, mtimeSec);
  header.fill(0x20, 148, 156); // spaces for checksum calculation
  header[156] = typeflag.charCodeAt(0);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i++) sum += header[i];
  const chk = sum.toString(8).padStart(6, '0');
  header.write(chk, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function writePadding(writeChunk, size) {
  const rem = size % BLOCK_SIZE;
  if (rem > 0) {
    writeChunk(Buffer.alloc(BLOCK_SIZE - rem, 0));
  }
}

function writeTarEntryHeader(writeChunk, relPosix, size, mode, mtimeSec, typeflag) {
  const nameBytes = Buffer.from(relPosix, 'utf8');
  if (nameBytes.length > 100) {
    const longBuf = Buffer.concat([nameBytes, Buffer.from([0])]);
    writeChunk(buildTarHeader('././@LongLink', longBuf.length, 0o644, 0, 'L'));
    writeChunk(longBuf);
    writePadding(writeChunk, longBuf.length);
  }
  const shortName = nameBytes.length > 100 ? nameBytes.subarray(0, 100).toString('utf8') : relPosix;
  writeChunk(buildTarHeader(shortName, size, mode, mtimeSec, typeflag));
}

function writeTarGzFile(outPath, entries) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const gzip = zlib.createGzip({ level: 6 });
    const out = fs.createWriteStream(outPath);
    const hash = crypto.createHash('sha256');
    let sizeBytes = 0;

    gzip.on('data', (chunk) => {
      hash.update(chunk);
      sizeBytes += chunk.length;
    });
    gzip.on('error', reject);
    out.on('error', reject);
    out.on('finish', () => {
      resolve({ sha256: hash.digest('hex'), size_bytes: sizeBytes });
    });
    gzip.pipe(out);

    const writeChunk = (buf) => gzip.write(buf);

    try {
      for (const entry of entries) {
        const mtimeSec = entry.mtimeMs ? Math.floor(entry.mtimeMs / 1000) : Math.floor(Date.now() / 1000);
        if (entry.type === 'dir') {
          const dirName = entry.relPosix.endsWith('/') ? entry.relPosix : entry.relPosix + '/';
          writeTarEntryHeader(writeChunk, dirName, 0, entry.mode || 0o755, mtimeSec, '5');
        } else {
          const data = entry.buffer !== undefined ? entry.buffer : fs.readFileSync(entry.absPath);
          writeTarEntryHeader(writeChunk, entry.relPosix, data.length, entry.mode || 0o644, mtimeSec, '0');
          if (data.length > 0) {
            writeChunk(data);
            writePadding(writeChunk, data.length);
          }
        }
      }
      // End-of-archive marker (two 512-byte zero blocks)
      writeChunk(Buffer.alloc(BLOCK_SIZE * 2, 0));
      gzip.end();
    } catch (err) {
      gzip.destroy(err);
      out.destroy();
      reject(err);
    }
  });
}

function readOctal(buf, offset, length) {
  const str = buf.subarray(offset, offset + length).toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  return parseInt(str, 8) || 0;
}

function readCString(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function assertSafeRelativePath(rawPath, targetRoot) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('拒绝不安全的归档路径：路径为空');
  }
  if (rawPath.includes('\0')) {
    throw new Error('拒绝不安全的归档路径：包含空字符');
  }
  const normalizedInput = rawPath.replace(/\\/g, '/');
  if (normalizedInput.startsWith('/') || /^[a-zA-Z]:/.test(normalizedInput)) {
    throw new Error(`拒绝不安全的归档路径（绝对路径）：${rawPath}`);
  }
  const trimmed = normalizedInput.replace(/\/+$/, '');
  if (!trimmed || trimmed === '.') return null;
  const parts = trimmed.split('/');
  for (const seg of parts) {
    if (seg === '..') {
      throw new Error(`拒绝不安全的归档路径（检测到路径穿越）：${rawPath}`);
    }
  }
  const safeRel = parts.filter((s) => s && s !== '.').join(path.sep);
  if (!safeRel) return null;
  const resolved = path.resolve(targetRoot, safeRel);
  if (resolved !== targetRoot && !resolved.startsWith(targetRoot + path.sep)) {
    throw new Error(`拒绝不安全的归档路径（超出目标目录）：${rawPath}`);
  }
  return resolved;
}

export function ensureExtractTarget(targetDir, { overwrite = false } = {}) {
  const resolved = path.resolve(targetDir);
  if (fs.existsSync(resolved)) {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      throw new Error(`解包目标不是目录：${resolved}`);
    }
    const entries = fs.readdirSync(resolved);
    if (entries.length > 0 && !overwrite) {
      throw new Error(`目标目录非空（${resolved}）。请指定空目录或显式传入 overwrite: true`);
    }
  } else {
    fs.mkdirSync(resolved, { recursive: true });
  }
  return resolved;
}

export function extractTarGzBuffer(gzBuf, targetDir, { overwrite = false, skipEmptyCheck = false } = {}) {
  const targetRoot = skipEmptyCheck
    ? (fs.mkdirSync(path.resolve(targetDir), { recursive: true }), path.resolve(targetDir))
    : ensureExtractTarget(targetDir, { overwrite });

  const tar = zlib.gunzipSync(gzBuf);
  let offset = 0;
  let pendingLongName = null;
  let fileCount = 0;

  while (offset + BLOCK_SIZE <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    // Two zero blocks mark EOF
    let allZero = true;
    for (let i = 0; i < BLOCK_SIZE; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readCString(header, 0, 100);
    const prefix = readCString(header, 345, 155);
    const mode = readOctal(header, 100, 8);
    const size = readOctal(header, 124, 12);
    const typeChar = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const dataEnd = offset + size;
    if (dataEnd > tar.length) {
      throw new Error('归档损坏：条目数据超出文件末尾');
    }
    const payload = tar.subarray(offset, dataEnd);
    const paddedSize = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    offset += paddedSize;

    if (typeChar === 'L') {
      pendingLongName = payload.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeChar === 'x' || typeChar === 'g') {
      // Skip PAX metadata headers
      continue;
    }

    const fullName = pendingLongName || (prefix ? `${prefix}/${rawName}` : rawName);
    pendingLongName = null;

    if (typeChar === '1' || typeChar === '2') {
      throw new Error(`拒绝不安全的归档条目（不允许符号链接/硬链接）：${fullName}`);
    }
    if (typeChar !== '0' && typeChar !== '5') {
      throw new Error(`拒绝不支持的归档条目类型（${typeChar}）：${fullName}`);
    }

    const destPath = assertSafeRelativePath(fullName, targetRoot);
    if (!destPath) continue;

    if (typeChar === '5') {
      fs.mkdirSync(destPath, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, payload);
      if (mode) {
        try {
          fs.chmodSync(destPath, mode & 0o777);
        } catch {
          // Windows ignores POSIX chmod
        }
      }
      fileCount += 1;
    }
  }

  return { extracted_dir: targetRoot, file_count: fileCount };
}

export function validateAndExtractTarGz(tarGzPath, targetDir, { overwrite = false, expectedSha256 = null } = {}) {
  if (!fs.existsSync(tarGzPath)) {
    throw new Error(`归档文件不存在：${tarGzPath}`);
  }
  const gzBuf = fs.readFileSync(tarGzPath);
  if (expectedSha256) {
    const actual = crypto.createHash('sha256').update(gzBuf).digest('hex');
    if (actual !== expectedSha256) {
      throw new Error('项目归档校验和失败：内容可能已损坏或被篡改');
    }
  }
  const res = extractTarGzBuffer(gzBuf, targetDir, { overwrite });
  return {
    ...res,
    dependency_hints: detectDependencyHints(res.extracted_dir),
  };
}

export function buildTarGzBuffer(entries) {
  const chunks = [];
  const writeChunk = (buf) => chunks.push(buf);
  for (const entry of entries) {
    const mtimeSec = entry.mtimeMs ? Math.floor(entry.mtimeMs / 1000) : Math.floor(Date.now() / 1000);
    if (entry.type === 'dir') {
      const dirName = entry.relPosix.endsWith('/') ? entry.relPosix : entry.relPosix + '/';
      writeTarEntryHeader(writeChunk, dirName, 0, entry.mode || 0o755, mtimeSec, '5');
    } else {
      const data = entry.buffer !== undefined ? entry.buffer : fs.readFileSync(entry.absPath);
      writeTarEntryHeader(writeChunk, entry.relPosix, data.length, entry.mode || 0o644, mtimeSec, '0');
      if (data.length > 0) {
        writeChunk(data);
        writePadding(writeChunk, data.length);
      }
    }
  }
  writeChunk(Buffer.alloc(BLOCK_SIZE * 2, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 6 });
}

export async function createProjectArchive({
  projectDir,
  outPath,
  includeGit = true,
  exclude = [],
  includeSecrets = false,
  respectGitignore = true,
  useDefaultExcludes = true,
  mode = 'archive',
}) {
  const root = path.resolve(projectDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`项目目录不存在：${projectDir}`);
  }

  const patterns = [
    ...(useDefaultExcludes ? DEFAULT_EXCLUDES : []),
    ...(respectGitignore ? loadGitignorePatterns(root) : []),
    ...(Array.isArray(exclude) ? exclude : []),
  ];
  const matchers = buildMatchers(patterns);

  const entries = [];
  const excludedSecrets = [];
  const includedSecrets = [];
  let excludedCount = 0;
  let hasGit = false;

  const walk = (absDir, relPrefix) => {
    const items = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const absPath = path.join(absDir, item.name);
      const relPosix = relPrefix ? `${relPrefix}/${item.name}` : item.name;

      // Never follow symlinks (prevents escaping project root)
      if (item.isSymbolicLink()) {
        excludedCount += 1;
        continue;
      }

      if (relPosix === '.git' || relPosix.startsWith('.git/')) {
        if (!includeGit) {
          excludedCount += 1;
          continue;
        }
        hasGit = true;
      } else {
        if (item.isDirectory()) {
          if (matchesAny(relPosix, true, matchers)) {
            excludedCount += 1;
            continue;
          }
        } else {
          if (matchesAny(relPosix, false, matchers)) {
            excludedCount += 1;
            continue;
          }
        }
      }

      if (item.isFile() && !(relPosix === '.git' || relPosix.startsWith('.git/')) && isSecretPath(relPosix)) {
        if (!includeSecrets) {
          excludedSecrets.push(relPosix);
          excludedCount += 1;
          continue;
        }
        includedSecrets.push(relPosix);
      }

      if (item.isDirectory()) {
        entries.push({ type: 'dir', relPosix, mode: 0o755 });
        walk(absPath, relPosix);
      } else if (item.isFile()) {
        const st = fs.statSync(absPath);
        entries.push({ type: 'file', relPosix, absPath, mode: st.mode & 0o777, mtimeMs: st.mtimeMs });
      }
    }
  };

  walk(root, '');
  const { sha256, size_bytes } = await writeTarGzFile(outPath, entries);
  const fileCount = entries.filter((e) => e.type === 'file').length;
  return {
    archive_path: outPath,
    mode,
    sha256,
    size_bytes,
    file_count: fileCount,
    has_git: hasGit,
    excluded_count: excludedCount,
    excluded_secrets: excludedSecrets,
    included_secrets: includedSecrets,
    dependency_hints: detectDependencyHints(root),
  };
}

export async function createGitBundleWorkspace({
  projectDir,
  outPath,
  exclude = [],
  includeSecrets = false,
}) {
  const root = path.resolve(projectDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`项目目录不存在：${projectDir}`);
  }
  let head;
  let branch = null;
  try {
    head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    throw new Error('git-bundle 模式要求目标目录是至少包含一次提交的 Git 仓库；请改用 include_project: "archive"');
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-gitbundle-'));
  try {
    const bundleFile = path.join(tmpDir, 'repo.bundle');
    execFileSync('git', ['bundle', 'create', bundleFile, '--all'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const bundleBuf = fs.readFileSync(bundleFile);

    let patchBuf = Buffer.alloc(0);
    try {
      patchBuf = execFileSync('git', ['diff', '--binary', 'HEAD'], {
        cwd: root,
        maxBuffer: 50 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      patchBuf = Buffer.alloc(0);
    }

    const matchers = buildMatchers([...DEFAULT_EXCLUDES, ...(Array.isArray(exclude) ? exclude : [])]);
    const untrackedRaw = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const untrackedEntries = [];
    const excludedSecrets = [];
    const includedSecrets = [];
    let excludedCount = 0;

    for (const rel of untrackedRaw.split('\0').filter(Boolean)) {
      const relPosix = rel.replace(/\\/g, '/');
      const absPath = path.join(root, rel);
      if (!fs.existsSync(absPath)) continue;
      const lst = fs.lstatSync(absPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        excludedCount += 1;
        continue;
      }
      if (matchesAny(relPosix, false, matchers)) {
        excludedCount += 1;
        continue;
      }
      if (isSecretPath(relPosix)) {
        if (!includeSecrets) {
          excludedSecrets.push(relPosix);
          excludedCount += 1;
          continue;
        }
        includedSecrets.push(relPosix);
      }
      untrackedEntries.push({ type: 'file', relPosix, absPath, mode: lst.mode & 0o777, mtimeMs: lst.mtimeMs });
    }

    const untrackedGz = untrackedEntries.length > 0 ? buildTarGzBuffer(untrackedEntries) : null;
    const manifest = {
      git_bundle_format: 1,
      head,
      branch,
      has_patch: patchBuf.length > 0,
      has_untracked: untrackedGz !== null,
      untracked_count: untrackedEntries.length,
      excluded_secrets: excludedSecrets,
    };

    const wrapperEntries = [
      { type: 'file', relPosix: 'manifest.json', buffer: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'), mode: 0o644 },
      { type: 'file', relPosix: 'repo.bundle', buffer: bundleBuf, mode: 0o644 },
    ];
    if (patchBuf.length > 0) {
      wrapperEntries.push({ type: 'file', relPosix: 'working.patch', buffer: patchBuf, mode: 0o644 });
    }
    if (untrackedGz) {
      wrapperEntries.push({ type: 'file', relPosix: 'untracked.tar.gz', buffer: untrackedGz, mode: 0o644 });
    }

    const { sha256, size_bytes } = await writeTarGzFile(outPath, wrapperEntries);
    return {
      archive_path: outPath,
      mode: 'git-bundle',
      sha256,
      size_bytes,
      file_count: untrackedEntries.length + 1,
      has_git: true,
      git_head: head,
      git_branch: branch,
      excluded_count: excludedCount,
      excluded_secrets: excludedSecrets,
      included_secrets: includedSecrets,
      dependency_hints: detectDependencyHints(root),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function extractProjectArchive({ archivePath, targetDir, mode = 'archive', overwrite = false, expectedSha256 = null }) {
  if (mode !== 'git-bundle') {
    return validateAndExtractTarGz(archivePath, targetDir, { overwrite, expectedSha256 });
  }

  if (!fs.existsSync(archivePath)) {
    throw new Error(`项目归档文件不存在：${archivePath}`);
  }
  const gzBuf = fs.readFileSync(archivePath);
  if (expectedSha256) {
    const actual = crypto.createHash('sha256').update(gzBuf).digest('hex');
    if (actual !== expectedSha256) {
      throw new Error('项目归档校验和失败：内容可能已损坏或被篡改');
    }
  }

  const targetRoot = ensureExtractTarget(targetDir, { overwrite });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-gitrestore-'));
  try {
    extractTarGzBuffer(gzBuf, tmpDir, { skipEmptyCheck: true });
    const manifestPath = path.join(tmpDir, 'manifest.json');
    const bundlePath = path.join(tmpDir, 'repo.bundle');
    if (!fs.existsSync(manifestPath) || !fs.existsSync(bundlePath)) {
      throw new Error('git-bundle 归档缺少 manifest.json 或 repo.bundle');
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    // Clone into a fresh staging directory first, then move into targetRoot cleanly
    const cloneDir = path.join(tmpDir, 'clone');
    execFileSync('git', ['clone', bundlePath, cloneDir], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (manifest.branch && manifest.branch !== 'HEAD') {
      try {
        execFileSync('git', ['checkout', manifest.branch], {
          cwd: cloneDir,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        // leave cloned default branch if branch ref missing
      }
    }

    const patchPath = path.join(tmpDir, 'working.patch');
    if (manifest.has_patch && fs.existsSync(patchPath)) {
      execFileSync('git', ['apply', '--whitespace=nowarn', patchPath], {
        cwd: cloneDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }

    const untrackedPath = path.join(tmpDir, 'untracked.tar.gz');
    if (manifest.has_untracked && fs.existsSync(untrackedPath)) {
      extractTarGzBuffer(fs.readFileSync(untrackedPath), cloneDir, { skipEmptyCheck: true });
    }

    // Copy/overwrite contents of cloneDir into targetRoot
    for (const name of fs.readdirSync(cloneDir)) {
      const src = path.join(cloneDir, name);
      const dst = path.join(targetRoot, name);
      if (fs.existsSync(dst)) {
        fs.rmSync(dst, { recursive: true, force: true });
      }
      fs.cpSync(src, dst, { recursive: true });
    }

    return {
      extracted_dir: targetRoot,
      mode: 'git-bundle',
      git_head: manifest.head || null,
      git_branch: manifest.branch || null,
      applied_patch: Boolean(manifest.has_patch),
      restored_untracked: manifest.untracked_count || 0,
      dependency_hints: detectDependencyHints(targetRoot),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
