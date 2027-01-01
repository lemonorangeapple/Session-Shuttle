import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  closeActiveServers,
  exportOpenCodeChildren,
  fetchRelay,
  getBundleContext,
  getHistory,
  manageOutbox,
  packSession,
  pairDevice,
  receiveBundle,
  sendRelay,
  serveBundle,
  unpackBundle,
} from '../src/core.mjs';
import {
  computeFingerprint,
  getPublicIdentity,
  manageContacts,
} from '../src/crypto.mjs';
import { createRelayServer } from '../src/relay.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.join(__dirname, '..', 'src', 'server.mjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-smoke-'));
const homeA = path.join(tmpRoot, 'home-a');
const homeB = path.join(tmpRoot, 'home-b');
const homeC = path.join(tmpRoot, 'home-c');
fs.mkdirSync(homeA, { recursive: true });
fs.mkdirSync(homeB, { recursive: true });
fs.mkdirSync(homeC, { recursive: true });

function setShuttleHome(dir) {
  process.env.SHUTTLE_HOME = dir;
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeGitRepo(dir, name = 'repo') {
  const repoDir = path.join(dir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(['init'], repoDir);
  runGit(['config', 'user.email', 'test@example.com'], repoDir);
  runGit(['config', 'user.name', 'Test User'], repoDir);
  runGit(['config', 'core.autocrlf', 'false'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'line1\nline2\n', 'utf8');
  runGit(['add', '.'], repoDir);
  runGit(['commit', '-m', 'init'], repoDir);
  return repoDir;
}

async function testMcpStdioServer() {
  const mcpHome = path.join(tmpRoot, 'home-mcp');
  const child = spawn(process.execPath, [serverScript], {
    env: { ...process.env, SHUTTLE_HOME: mcpHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });

  const sendReq = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout for ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const initRes = await sendReq(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } });
  assert.equal(initRes.result.serverInfo.name, 'session-shuttle-mcp');

  const listRes = await sendReq(2, 'tools/list', {});
  const names = listRes.result.tools.map((t) => t.name);
  for (const required of [
    'shuttle_pack', 'shuttle_serve', 'shuttle_receive', 'shuttle_unpack',
    'shuttle_context', 'shuttle_identity', 'shuttle_list', 'shuttle_contacts', 'shuttle_pair',
    'shuttle_send_relay', 'shuttle_fetch_relay', 'shuttle_outbox', 'shuttle_history',
  ]) {
    assert.ok(names.includes(required), `Missing MCP tool: ${required}`);
  }

  const idRes = await sendReq(3, 'tools/call', { name: 'shuttle_identity', arguments: {} });
  assert.ok(!idRes.result.isError);
  const idPayload = JSON.parse(idRes.result.content[0].text);
  assert.ok(idPayload.public_key);
  assert.ok(idPayload.fingerprint);
  assert.equal(idPayload.private_key, undefined);
  assert.equal(idPayload.sign_private_key, undefined);

  const errRes = await sendReq(4, 'tools/call', { name: 'shuttle_unpack', arguments: { bundle_path: '/nonexistent/file.json', target_agent: 'generic' } });
  assert.equal(errRes.result.isError, true);
  assert.ok(errRes.result.content[0].text.includes('不存在'));
  assert.ok(!errRes.result.content[0].text.includes('at '), 'Error text must not expose stack trace');

  child.kill();
  await new Promise((resolve) => child.once('exit', resolve));
}

async function main() {
  // 0. MCP stdio server
  await testMcpStdioServer();

  // Sample OpenCode JSON session
  const sampleOpenCode = {
    info: { id: 'ses_main_1', title: 'Smoke test' },
    messages: [
      { info: { role: 'user' }, parts: [{ type: 'text', text: 'Working in C:\\Users\\dev\\repo please check file' }] },
      { info: { role: 'assistant' }, parts: [{ type: 'tool', tool: 'read', state: { output: 'X'.repeat(500) } }] },
      { info: { role: 'user' }, parts: [{ type: 'text', text: 'msg3' }] },
      { info: { role: 'assistant' }, parts: [{ type: 'text', text: 'msg4' }] },
      { info: { role: 'user' }, parts: [{ type: 'text', text: 'msg5 latest' }] },
    ],
  };
  const openCodeFile = path.join(tmpRoot, 'ses_main_1.json');
  fs.writeFileSync(openCodeFile, JSON.stringify(sampleOpenCode), 'utf8');

  // --- Stage A: Identity, fingerprint, contacts, Ed25519 sign/verify, negative crypto, key rotation ---
  setShuttleHome(homeA);
  const idA = getPublicIdentity();
  assert.match(idA.fingerprint, /^[0-9A-F]{4}(:[0-9A-F]{4}){3}$/);
  assert.equal(idA.fingerprint, computeFingerprint(idA.public_key));
  assert.equal(idA.private_key, undefined);
  assert.equal(idA.sign_private_key, undefined);

  setShuttleHome(homeB);
  const idB = getPublicIdentity();
  setShuttleHome(homeC);
  const idC = getPublicIdentity();

  // Add B as contact in A, and add A as contact in B
  setShuttleHome(homeA);
  const addRes = manageContacts({
    action: 'add',
    name: 'phone',
    public_key: idB.public_key,
    sign_public_key: idB.sign_public_key,
  });
  assert.equal(addRes.contacts.length, 1);
  assert.equal(manageContacts({ action: 'list' }).contacts[0].fingerprint, idB.fingerprint);

  setShuttleHome(homeB);
  manageContacts({
    action: 'add',
    name: 'desktop',
    public_key: idA.public_key,
    sign_public_key: idA.sign_public_key,
  });

  // Pack encrypted to contact 'phone' from A
  setShuttleHome(homeA);
  const packedContact = await packSession({
    agent: 'generic',
    session_file: openCodeFile,
    encrypt_to_contact: 'phone',
    note: 'handoff to phone',
    summarize_old: true,
  });
  assert.equal(packedContact.encryption_mode, 'x25519');
  assert.equal(packedContact.encrypted_to_contact, 'phone');

  // File on disk must be ciphertext envelope
  const rawEnvelopeText = fs.readFileSync(packedContact.bundle_path, 'utf8');
  const envelopeObj = JSON.parse(rawEnvelopeText);
  assert.equal(envelopeObj.shuttle_encrypted, 1);
  assert.equal(envelopeObj.mode, 'x25519');
  assert.ok(envelopeObj.sender_public_key);
  assert.ok(envelopeObj.signature);
  assert.ok(!rawEnvelopeText.includes('msg5 latest'));

  // B unpacks -> signature trusted (desktop)
  setShuttleHome(homeB);
  const unpackedB = unpackBundle({ bundle_path: packedContact.bundle_path, target_agent: 'generic' });
  assert.equal(unpackedB.signature_status.verified, true);
  assert.equal(unpackedB.signature_status.trusted, true);
  assert.equal(unpackedB.signature_status.contact_name, 'desktop');
  assert.ok(unpackedB.transcript_markdown.includes('早期 tool 输出已截断'));
  assert.ok(unpackedB.transcript_markdown.includes('msg5 latest'));

  // Unknown sender warning: B removes 'desktop', unpacks again
  manageContacts({ action: 'remove', name: 'desktop' });
  assert.equal(manageContacts({ action: 'list' }).contacts.length, 0);
  const unpackedUnknown = unpackBundle({ bundle_path: packedContact.bundle_path, target_agent: 'generic' });
  assert.equal(unpackedUnknown.signature_status.verified, true);
  assert.equal(unpackedUnknown.signature_status.trusted, false);
  assert.ok(unpackedUnknown.signature_status.warning.includes('未知'));

  // Negative crypto: tampered signature rejected
  const tamperedSigPath = path.join(tmpRoot, 'tampered-sig.shuttle.json');
  const badSigEnv = { ...envelopeObj, signature: Buffer.from('bad-signature').toString('base64') };
  fs.writeFileSync(tamperedSigPath, JSON.stringify(badSigEnv), 'utf8');
  assert.throws(() => unpackBundle({ bundle_path: tamperedSigPath, target_agent: 'generic' }), /签名校验失败/);

  // Negative crypto: tampered ciphertext rejected
  const tamperedCtPath = path.join(tmpRoot, 'tampered-ct.shuttle.json');
  const ctBuf = Buffer.from(envelopeObj.ciphertext, 'base64');
  ctBuf[0] ^= 0xff;
  fs.writeFileSync(tamperedCtPath, JSON.stringify({ ...envelopeObj, ciphertext: ctBuf.toString('base64') }), 'utf8');
  assert.throws(() => unpackBundle({ bundle_path: tamperedCtPath, target_agent: 'generic' }), /签名校验失败|解密失败/);

  // Negative crypto: wrong recipient key rejected (C tries to decrypt B's bundle)
  setShuttleHome(homeC);
  assert.throws(() => unpackBundle({ bundle_path: packedContact.bundle_path, target_agent: 'generic' }), /解密失败/);

  // Negative crypto: passphrase mode wrong passphrase rejected
  setShuttleHome(homeA);
  const secretPass = 'super-secret-pass-123';
  const packedPass = await packSession({
    agent: 'generic',
    session_file: openCodeFile,
    passphrase: secretPass,
  });
  assert.equal(packedPass.encryption_mode, 'passphrase');
  assert.throws(
    () => unpackBundle({ bundle_path: packedPass.bundle_path, target_agent: 'generic', passphrase: 'wrong' }),
    /解密失败/
  );
  const okPass = getBundleContext({ bundle_path: packedPass.bundle_path, passphrase: secretPass });
  assert.equal(okPass.encryption_mode, 'passphrase');

  // Key rotation backs up old identity
  setShuttleHome(homeC);
  const oldC = getPublicIdentity();
  const newC = getPublicIdentity({ rotate: true });
  assert.notEqual(oldC.public_key, newC.public_key);
  assert.ok(newC.rotated_backup && fs.existsSync(newC.rotated_backup));

  // Pairing code flow (offline SS1- code + LAN one-time mutual pair)
  const homePairA = path.join(tmpRoot, 'pair-a');
  const homePairB = path.join(tmpRoot, 'pair-b');
  const homePairBad = path.join(tmpRoot, 'pair-bad');

  // Offline SS1- pairing code
  setShuttleHome(homePairA);
  const createdCode = await pairDevice({ action: 'create', name: 'my-desktop' });
  assert.ok(createdCode.pairing_code.startsWith('SS1-'));
  assert.ok(createdCode.qr_ascii && createdCode.qr_ascii.includes('█'));
  assert.ok(!createdCode.pairing_code.includes('private_key'));

  setShuttleHome(homePairB);
  // Negative: tampered offline pairing code must fail checksum
  const lastChar = createdCode.pairing_code.slice(-1);
  const flippedChar = lastChar === 'A' ? 'B' : 'A';
  const tamperedCode = createdCode.pairing_code.slice(0, -1) + flippedChar;
  await assert.rejects(() => pairDevice({ action: 'accept', code: tamperedCode }), /配对码无效或已损坏/);

  // Accept valid offline code + mutual accept via reply_code
  const acceptedB = await pairDevice({ action: 'accept', code: createdCode.pairing_code });
  assert.equal(acceptedB.paired, true);
  assert.equal(acceptedB.contact.name, 'my-desktop');
  assert.ok(acceptedB.reply_code.startsWith('SS1-'));

  setShuttleHome(homePairA);
  const acceptedA = await pairDevice({ action: 'accept', code: acceptedB.reply_code, name: 'my-phone' });
  assert.equal(acceptedA.paired, true);
  assert.equal(acceptedA.contact.name, 'my-phone');

  // Verify encrypted handoff using contacts created solely via pairing codes
  const pairedPack = await packSession({ agent: 'generic', session_file: openCodeFile, encrypt_to_contact: 'my-phone' });
  setShuttleHome(homePairB);
  const pairedUnpack = unpackBundle({ bundle_path: pairedPack.bundle_path, target_agent: 'generic' });
  assert.equal(pairedUnpack.signature_status.trusted, true);
  assert.equal(pairedUnpack.signature_status.contact_name, 'my-desktop');

  // LAN mutual pairing: host + join (one-shot, both directions saved automatically)
  const homeLanA = path.join(tmpRoot, 'lan-pair-a');
  const homeLanB = path.join(tmpRoot, 'lan-pair-b');
  setShuttleHome(homeLanA);
  const hosted = await pairDevice({ action: 'host', name: 'office-pc', port: 0, ttl_minutes: 5 });
  assert.match(hosted.pair_code, /^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
  assert.ok(hosted.pair_uri.startsWith('shuttle://pair?'));
  assert.ok(hosted.qr_ascii && hosted.qr_ascii.includes('█'));

  // Negative: wrong pair_code rejected (403)
  setShuttleHome(homePairBad);
  await assert.rejects(
    () => pairDevice({ action: 'join', url: hosted.local_url, pair_code: '2222-2222', name: 'attacker' }),
    /HTTP 403/
  );

  // Valid join via local_url + pair_code (lowercase without hyphen tests normalization)
  setShuttleHome(homeLanB);
  const joinedB = await pairDevice({
    action: 'join',
    url: hosted.local_url,
    pair_code: hosted.pair_code.replace('-', '').toLowerCase(),
    name: 'oneplus-phone',
  });
  assert.equal(joinedB.paired, true);
  assert.equal(joinedB.contact.name, 'office-pc');

  setShuttleHome(homeLanA);
  const lanContactsA = manageContacts({ action: 'list' }).contacts;
  assert.equal(lanContactsA.length, 1);
  assert.equal(lanContactsA[0].name, 'oneplus-phone');

  // Replay after success must fail (server closed)
  setShuttleHome(homePairBad);
  await assert.rejects(
    () => pairDevice({ action: 'join', url: hosted.local_url, pair_code: hosted.pair_code, name: 'late' }),
    /HTTP 410|连接配对服务失败/
  );

  // Lockout after 3 wrong attempts
  setShuttleHome(homeLanA);
  const hostedLock = await pairDevice({ action: 'host', name: 'lock-pc', port: 0, ttl_minutes: 5 });
  setShuttleHome(homePairBad);
  for (let i = 0; i < 3; i++) {
    await assert.rejects(
      () => pairDevice({ action: 'join', url: hostedLock.local_url, pair_code: '2222-2222', name: 'brute' }),
      /HTTP 403/
    );
  }
  await assert.rejects(
    () => pairDevice({ action: 'join', url: hostedLock.local_url, pair_code: hostedLock.pair_code, name: 'after-lock' }),
    /HTTP 410|连接配对服务失败/
  );

  // --- Stage B: QR serve (one-time + TTL), path_map, git consistency, OpenCode SQLite tree, compression ---
  setShuttleHome(homeA);
  const served = await serveBundle({ bundle_path: packedContact.bundle_path, port: 0, ttl_minutes: 5 });
  assert.ok(served.qr_ascii && served.qr_ascii.includes('█'));
  assert.ok(served.qr_svg_data_url && served.qr_svg_data_url.startsWith('data:image/svg+xml;base64,'));

  // Configure path_map in B
  setShuttleHome(homeB);
  fs.writeFileSync(
    path.join(homeB, 'config.json'),
    JSON.stringify({ path_map: [{ from: 'C:\\Users\\dev\\repo', to: '/home/dsh/repo' }] }),
    'utf8'
  );
  const received = await receiveBundle({ url: served.local_url, target_agent: 'generic' });
  assert.ok(received.path_replacements >= 1);
  assert.ok(received.transcript_markdown.includes('/home/dsh/repo'));

  // Second download must fail
  await assert.rejects(() => receiveBundle({ url: served.local_url, target_agent: 'generic' }), /HTTP 410|HTTP 404|fetch/);

  // TTL expiry
  setShuttleHome(homeA);
  const expiring = await serveBundle({ bundle_path: packedContact.bundle_path, port: 0, ttl_minutes: 0.001 });
  await new Promise((r) => setTimeout(r, 150));
  await assert.rejects(() => receiveBundle({ url: expiring.local_url, target_agent: 'generic' }), /HTTP 410|fetch|ECONNREFUSED/);

  // Git consistency checks: synced, behind, diverged/dirty, apply_diff false vs true
  const repoMain = makeGitRepo(tmpRoot, 'git-main');
  const repoClone = path.join(tmpRoot, 'git-clone');
  runGit(['clone', '-c', 'core.autocrlf=false', repoMain, repoClone], tmpRoot);
  runGit(['config', 'user.email', 'test@example.com'], repoClone);
  runGit(['config', 'user.name', 'Test User'], repoClone);

  // Synced with dirty diff
  fs.writeFileSync(path.join(repoMain, 'app.txt'), 'line1\nline2-edited\n', 'utf8');
  const gitPacked = await packSession({
    agent: 'generic',
    session_file: openCodeFile,
    project_dir: repoMain,
  });

  // apply_diff defaults to false (does not modify repoClone)
  const gitOk = unpackBundle({ bundle_path: gitPacked.bundle_path, target_agent: 'generic', project_dir: repoClone, apply: true, apply_diff: false });
  assert.equal(gitOk.git_check.status, 'ok');
  assert.equal(gitOk.git_check.diff_status, 'available');
  assert.equal(fs.readFileSync(path.join(repoClone, 'app.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line1\nline2\n');

  // apply=true && apply_diff=true applies diff
  const gitApplied = unpackBundle({ bundle_path: gitPacked.bundle_path, target_agent: 'generic', project_dir: repoClone, apply: true, apply_diff: true });
  assert.equal(gitApplied.git_check.diff_status, 'applied');
  assert.equal(fs.readFileSync(path.join(repoClone, 'app.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line1\nline2-edited\n');

  // Restore repoClone, commit on repoMain -> behind
  runGit(['checkout', '--', 'app.txt'], repoClone);
  runGit(['add', 'app.txt'], repoMain);
  runGit(['commit', '-m', 'main ahead'], repoMain);
  const packedAhead = await packSession({ agent: 'generic', session_file: openCodeFile, project_dir: repoMain });
  runGit(['fetch', repoMain], repoClone);
  const gitBehind = unpackBundle({ bundle_path: packedAhead.bundle_path, target_agent: 'generic', project_dir: repoClone });
  assert.equal(gitBehind.git_check.status, 'behind');

  // Diverged + dirty
  fs.writeFileSync(path.join(repoClone, 'local.txt'), 'local commit\n', 'utf8');
  runGit(['add', 'local.txt'], repoClone);
  runGit(['commit', '-m', 'diverge'], repoClone);
  fs.writeFileSync(path.join(repoClone, 'app.txt'), 'dirty\n', 'utf8');
  const gitDiverged = unpackBundle({ bundle_path: packedAhead.bundle_path, target_agent: 'generic', project_dir: repoClone });
  assert.equal(gitDiverged.git_check.status, 'diverged');
  assert.equal(gitDiverged.git_check.local_dirty, true);

  // OpenCode SQLite sub-agent tree (real temp SQLite DB + unknown schema fallback)
  let sqlite = null;
  try {
    sqlite = await import('node:sqlite');
  } catch {
    console.warn('SKIP: node:sqlite unavailable on this Node version (sub-agent tree test skipped)');
  }
  if (sqlite) {
    const dbPath = path.join(tmpRoot, 'opencode.db');
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
    `);
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('ses_root', null, 'Root');
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('ses_child_1', 'ses_root', 'Child 1');
    db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?)').run('ses_child_2', 'ses_child_1', 'Grandchild');
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?)').run('m1', 'ses_child_1', JSON.stringify({ role: 'user' }));
    db.prepare('INSERT INTO part VALUES (?, ?, ?)').run('p1', 'm1', JSON.stringify({ type: 'text', text: 'child task' }));
    db.close();

    process.env.OPENCODE_DB_PATH = dbPath;
    const childTree = await exportOpenCodeChildren('ses_root');
    assert.equal(childTree.children.length, 2);
    assert.deepEqual(childTree.children.map((c) => c.session_id), ['ses_child_1', 'ses_child_2']);

    // Unknown schema fallback
    const badDbPath = path.join(tmpRoot, 'unknown.db');
    const badDb = new sqlite.DatabaseSync(badDbPath);
    badDb.exec('CREATE TABLE weird_table (foo TEXT);');
    badDb.close();
    process.env.OPENCODE_DB_PATH = badDbPath;
    const fallbackTree = await exportOpenCodeChildren('ses_root');
    assert.equal(fallbackTree.children.length, 0);
    assert.ok(fallbackTree.note && fallbackTree.note.includes('未识别'));
    delete process.env.OPENCODE_DB_PATH;
  }

  // >1MB gzip compression round-trip
  const bigFile = path.join(tmpRoot, 'big.json');
  const bigText = 'A'.repeat(1_200_000);
  fs.writeFileSync(
    bigFile,
    JSON.stringify({ messages: [{ role: 'user', content: bigText }] }),
    'utf8'
  );
  setShuttleHome(homeA);
  const packedBig = await packSession({
    agent: 'generic',
    session_file: bigFile,
    encrypt_to: idB.public_key,
  });
  assert.equal(packedBig.compressed, true);
  assert.ok(packedBig.size_bytes < 50_000, 'Compressed bundle should be much smaller than 1.2MB');
  setShuttleHome(homeB);
  const bigCtx = getBundleContext({ bundle_path: packedBig.bundle_path });
  assert.equal(bigCtx.compressed, true);
  assert.ok(bigCtx.transcript_markdown.includes('A'.repeat(1000)));

  // --- Stage C: Relay server + offline queue ---
  const relayServer = createRelayServer({ ttlSeconds: 60 });
  await new Promise((resolve) => relayServer.listen(0, '127.0.0.1', resolve));
  const relayPort = relayServer.address().port;
  const relayUrl = `http://127.0.0.1:${relayPort}`;

  // Plaintext rejected by relay
  setShuttleHome(homeA);
  const packedPlain = await packSession({ agent: 'generic', session_file: openCodeFile });
  await assert.rejects(() => sendRelay({ bundle_path: packedPlain.bundle_path, relay_url: relayUrl }), /拒绝|加密/);
  const directPlainRes = await fetch(`${relayUrl}/relay`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ shuttle_bundle: 1, raw: 'secret' }),
  });
  assert.equal(directPlainRes.status, 400);

  // Encrypted relay round-trip + one-time code
  const sent = await sendRelay({ bundle_path: packedContact.bundle_path, relay_url: relayUrl });
  assert.equal(sent.sent, true);
  assert.match(sent.code, /^[2-9A-Z]{8}$/);

  setShuttleHome(homeB);
  const fetched = await fetchRelay({ code: sent.code, relay_url: relayUrl, target_agent: 'generic' });
  assert.equal(fetched.source_agent, 'generic');
  await assert.rejects(() => fetchRelay({ code: sent.code, relay_url: relayUrl, target_agent: 'generic' }), /HTTP 404/);

  // Relay TTL expiry
  setShuttleHome(homeA);
  const sentExp = await sendRelay({ bundle_path: packedContact.bundle_path, relay_url: relayUrl, ttl_minutes: 0.001 });
  await new Promise((r) => setTimeout(r, 150));
  setShuttleHome(homeB);
  await assert.rejects(() => fetchRelay({ code: sentExp.code, relay_url: relayUrl, target_agent: 'generic' }), /HTTP 404/);

  // Offline queue: unreachable relay -> queued -> list -> retry succeeds
  setShuttleHome(homeA);
  const deadUrl = 'http://127.0.0.1:1';
  const queuedRes = await sendRelay({ bundle_path: packedContact.bundle_path, relay_url: deadUrl });
  assert.equal(queuedRes.sent, false);
  assert.equal(queuedRes.queued, true);
  const outboxList = await manageOutbox({ action: 'list' });
  assert.equal(outboxList.items.length, 1);

  // Point queue entry to live relay and retry
  const queueFile = path.join(homeA, 'outbox', 'queue.json');
  const qData = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  qData[0].relay_url = relayUrl;
  fs.writeFileSync(queueFile, JSON.stringify(qData), 'utf8');
  const retryRes = await manageOutbox({ action: 'retry' });
  assert.equal(retryRes.results[0].sent, true);
  assert.equal(retryRes.remaining.length, 0);

  relayServer.close();

  // --- Stage D: Claude Code / Codex / DSH / Gemini / Qwen / Antigravity ---
  const jsonlSample =
    JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello from jsonl' } }) + '\n' +
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'world reply' } }) + '\n';

  // Claude Code
  const claudeHome = path.join(tmpRoot, 'claude-home');
  process.env.CLAUDE_HOME = claudeHome;
  const claudeSrcDir = path.join(claudeHome, 'projects', '-src');
  fs.mkdirSync(claudeSrcDir, { recursive: true });
  fs.writeFileSync(path.join(claudeSrcDir, 'ses_claude_1.jsonl'), jsonlSample, 'utf8');
  const packedClaude = await packSession({ agent: 'claude-code' });
  const unpackedClaude = unpackBundle({
    bundle_path: packedClaude.bundle_path,
    target_agent: 'claude-code',
    project_dir: path.join(tmpRoot, 'target-proj'),
    apply: true,
  });
  assert.equal(unpackedClaude.import_result.imported, true);
  assert.ok(fs.existsSync(unpackedClaude.import_result.written_path));
  assert.ok(unpackedClaude.import_result.resume_command.startsWith('claude --resume '));

  // Codex
  const codexHome = path.join(tmpRoot, 'codex-home');
  process.env.CODEX_HOME = codexHome;
  const codexSrcDir = path.join(codexHome, 'sessions', '2026', '01', '01');
  fs.mkdirSync(codexSrcDir, { recursive: true });
  fs.writeFileSync(path.join(codexSrcDir, 'rollout-codex-1.jsonl'), jsonlSample, 'utf8');
  const packedCodex = await packSession({ agent: 'codex' });
  const unpackedCodex = unpackBundle({
    bundle_path: packedCodex.bundle_path,
    target_agent: 'codex',
    apply: true,
  });
  assert.equal(unpackedCodex.import_result.imported, true);
  assert.ok(fs.existsSync(unpackedCodex.import_result.written_path));
  assert.ok(unpackedCodex.import_result.resume_command.startsWith('codex resume '));

  // DSH mock CLI + fallback
  delete process.env.DSH_SHUTTLE_CLI;
  const dshFallback = unpackBundle({ bundle_path: packedClaude.bundle_path, target_agent: 'dsh', apply: true });
  assert.equal(dshFallback.import_result.mode, 'instructions');

  const mockDshCli = path.join(tmpRoot, 'mock-dsh-cli.mjs');
  fs.writeFileSync(mockDshCli, `console.log('MOCK DSH IMPORT OK: ' + process.argv.slice(2).join(' '));\n`, 'utf8');
  process.env.DSH_SHUTTLE_CLI = mockDshCli;
  const dshImported = unpackBundle({ bundle_path: packedClaude.bundle_path, target_agent: 'dsh', apply: true });
  assert.equal(dshImported.import_result.imported, true);
  assert.ok(dshImported.import_result.message.includes('MOCK DSH IMPORT OK'));
  delete process.env.DSH_SHUTTLE_CLI;

  // Gemini CLI / Qwen Code / Antigravity
  const jsonlFile = path.join(tmpRoot, 'agent.jsonl');
  fs.writeFileSync(jsonlFile, jsonlSample, 'utf8');
  for (const ag of ['gemini-cli', 'qwen-code', 'antigravity']) {
    const p = await packSession({ agent: ag, session_file: jsonlFile });
    const u = unpackBundle({ bundle_path: p.bundle_path, target_agent: ag, apply: true });
    assert.ok(u.transcript_markdown.includes('hello from jsonl'));
  }

  // --- Stage E: History ---
  setShuttleHome(homeA);
  const hist = getHistory({ limit: 50 });
  assert.ok(hist.entries.length >= 5);
  const histText = JSON.stringify(hist);
  assert.ok(!histText.includes(secretPass), 'History must never leak passphrase');
  assert.ok(!histText.includes('private_key'), 'History must never leak private key');
  const packOnly = getHistory({ direction: 'pack', agent: 'claude-code' });
  assert.ok(packOnly.entries.every((e) => e.direction === 'pack' && e.agent === 'claude-code'));

  closeActiveServers();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('SMOKE PASS');
}

main().catch((err) => {
  closeActiveServers();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.error('SMOKE FAIL:', err);
  process.exit(1);
});
