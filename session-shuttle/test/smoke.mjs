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
  listWorkspaces,
  manageOutbox,
  packSession,
  pairDevice,
  receiveBundle,
  sendRelay,
  serveBundle,
  syncPull,
  syncPush,
  unpackBundle,
  unpackBundleWithWorkspace,
} from '../src/core.mjs';
import {
  buildTarGzBuffer,
  extractTarGzBuffer,
} from '../src/archive.mjs';
import {
  decompressDshZstdFile,
  decompressFirstZstdFrame,
  isZstdAvailable,
} from '../src/dsh_native.mjs';
import {
  computeFingerprint,
  decryptProjectFile,
  getPublicIdentity,
  manageContacts,
  readShp1Header,
} from '../src/crypto.mjs';
import { createRelayServer } from '../src/relay.mjs';
import { installSlashCommands } from '../src/prompts.mjs';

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
  assert.ok(initRes.result.capabilities.prompts, 'Server must advertise prompts capability');

  const promptsRes = await sendReq(5, 'prompts/list', {});
  const promptNames = promptsRes.result.prompts.map((p) => p.name);
  for (const requiredPrompt of ['shuttle-workspaces', 'shuttle-push', 'shuttle-pull', 'shuttle-pair', 'shuttle-status']) {
    assert.ok(promptNames.includes(requiredPrompt), `Missing MCP prompt: ${requiredPrompt}`);
  }
  const promptGetRes = await sendReq(6, 'prompts/get', {
    name: 'shuttle-push',
    arguments: { project_dir: '/repo/demo', include_project: 'full', contact: 'phone' },
  });
  assert.ok(promptGetRes.result.messages[0].content.text.includes('/repo/demo'));
  assert.ok(promptGetRes.result.messages[0].content.text.includes('"full"'));
  assert.ok(promptGetRes.result.messages[0].content.text.includes('phone'));

  const badPromptRes = await sendReq(7, 'prompts/get', { name: 'nonexistent-prompt', arguments: {} });
  assert.equal(badPromptRes.error.code, -32602);

  const listRes = await sendReq(2, 'tools/list', {});
  const names = listRes.result.tools.map((t) => t.name);
  for (const required of [
    'shuttle_workspaces', 'shuttle_sync_push', 'shuttle_sync_pull',
    'shuttle_pack', 'shuttle_serve', 'shuttle_receive', 'shuttle_unpack',
    'shuttle_context', 'shuttle_identity', 'shuttle_list', 'shuttle_contacts', 'shuttle_pair',
    'shuttle_send_relay', 'shuttle_fetch_relay', 'shuttle_outbox', 'shuttle_history', 'shuttle_install_commands',
  ]) {
    assert.ok(names.includes(required), `Missing MCP tool: ${required}`);
  }

  // Test shuttle_install_commands install & safe uninstall (does not delete unrelated user skills)
  const tmpDshHome = path.join(tmpRoot, 'dsh-cmd-install-test');
  const customSkillDir = path.join(tmpDshHome, 'skills', 'my-custom-skill');
  fs.mkdirSync(customSkillDir, { recursive: true });
  fs.writeFileSync(path.join(customSkillDir, 'SKILL.md'), '# custom skill\n', 'utf8');
  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = tmpDshHome;
  const instRes = installSlashCommands({ action: 'install', target: 'dsh' });
  assert.equal(instRes.commands.length, 5);
  assert.ok(instRes.commands.every((c) => c.status === 'installed' && fs.existsSync(c.path)));
  const sampleSkill = fs.readFileSync(path.join(tmpDshHome, 'skills', 'shuttle-push', 'SKILL.md'), 'utf8');
  assert.ok(sampleSkill.startsWith('---\nname: shuttle-push\n'));
  assert.ok(sampleSkill.includes('generated-by: session-shuttle-mcp'));
  const uninstRes = installSlashCommands({ action: 'uninstall', target: 'dsh' });
  assert.ok(uninstRes.commands.every((c) => c.status === 'removed' && !fs.existsSync(c.path)));
  assert.ok(fs.existsSync(path.join(customSkillDir, 'SKILL.md')), 'Unrelated user skill must remain untouched');
  if (prevDshHome === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = prevDshHome;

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
  // Negative: tampered offline pairing code must fail checksum (flip an interior char, not trailing base64url padding bits)
  const midChar = createdCode.pairing_code[10];
  const flippedChar = midChar === 'A' ? 'B' : 'A';
  const tamperedCode = createdCode.pairing_code.slice(0, 10) + flippedChar + createdCode.pairing_code.slice(11);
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

  // DSH native v4 import (default when Node >= 22 supports zstd) + fallback CLI when zstd unavailable
  const dshStageDHome = path.join(tmpRoot, 'dsh-stage-d');
  process.env.DSH_HOME = dshStageDHome;
  delete process.env.DSH_SHUTTLE_CLI;
  delete process.env.DSH_DB_PATH;
  const dshRes = unpackBundle({ bundle_path: packedClaude.bundle_path, target_agent: 'dsh', project_dir: path.join(tmpRoot, 'dsh-proj'), apply: true });
  if (isZstdAvailable()) {
    assert.equal(dshRes.import_result.imported, true);
    assert.equal(dshRes.import_result.mode, 'dsh_native_v4');
    assert.equal(dshRes.import_result.verified, true);
    assert.ok(fs.existsSync(dshRes.import_result.written_path));
    assert.ok(fs.existsSync(dshRes.import_result.lock_path));
    assert.ok(fs.existsSync(dshRes.import_result.workspace_json_path));
  } else {
    assert.equal(dshRes.import_result.imported, false);
  }
  delete process.env.DSH_HOME;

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

  // --- Whole-project packaging & streaming transfer (archive + git-bundle + SHP1 + disk relay /blob) ---
  const wsHomeA = path.join(tmpRoot, 'ws-home-a');
  const wsHomeB = path.join(tmpRoot, 'ws-home-b');
  const wsHomeC = path.join(tmpRoot, 'ws-home-c');
  setShuttleHome(wsHomeA);
  const wsIdA = getPublicIdentity();
  setShuttleHome(wsHomeB);
  const wsIdB = getPublicIdentity();
  setShuttleHome(wsHomeC);
  getPublicIdentity();
  setShuttleHome(wsHomeA);
  manageContacts({ action: 'add', name: 'phone', public_key: wsIdB.public_key, sign_public_key: wsIdB.sign_public_key });
  setShuttleHome(wsHomeB);
  manageContacts({ action: 'add', name: 'desktop', public_key: wsIdA.public_key, sign_public_key: wsIdA.sign_public_key });

  // Build temp project with git history, uncommitted edit, untracked file, deep path (>100 chars), node_modules, dist, .env, .env.example
  const wsProject = makeGitRepo(tmpRoot, 'ws-project');
  fs.writeFileSync(path.join(wsProject, 'package.json'), JSON.stringify({ name: 'demo' }), 'utf8');
  fs.writeFileSync(path.join(wsProject, '.env.example'), 'API_KEY=changeme\n', 'utf8');
  fs.writeFileSync(path.join(wsProject, '.gitignore'), 'ignored.tmp\n', 'utf8');
  fs.mkdirSync(path.join(wsProject, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsProject, 'src', 'index.js'), 'console.log("hello-workspace-secret");\n', 'utf8');
  const deepSub = path.join(wsProject, 'a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30), 'd'.repeat(25));
  fs.mkdirSync(deepSub, { recursive: true });
  fs.writeFileSync(path.join(deepSub, 'deep.txt'), 'deep-ok\n', 'utf8');
  runGit(['add', '.'], wsProject);
  runGit(['commit', '-m', 'add project files'], wsProject);

  // Add untracked/ignored/secret/dirty state
  fs.writeFileSync(path.join(wsProject, 'app.txt'), 'line1\nline2-dirty-ws\n', 'utf8');
  fs.writeFileSync(path.join(wsProject, 'untracked.txt'), 'keep-me\n', 'utf8');
  fs.writeFileSync(path.join(wsProject, 'ignored.tmp'), 'skip-me\n', 'utf8');
  fs.writeFileSync(path.join(wsProject, '.env'), 'TOP_SECRET=do_not_leak\n', 'utf8');
  fs.mkdirSync(path.join(wsProject, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(wsProject, 'node_modules', 'pkg', 'index.js'), 'junk', 'utf8');
  fs.mkdirSync(path.join(wsProject, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(wsProject, 'dist', 'bundle.js'), 'built', 'utf8');

  // Negative: include_secrets without encryption must be rejected
  setShuttleHome(wsHomeA);
  await assert.rejects(
    () => packSession({ agent: 'generic', session_file: openCodeFile, project_dir: wsProject, include_project: 'archive', include_secrets: true }),
    /必须启用加密/
  );

  // 1) archive mode encrypted to contact (secrets blocked by default)
  const packedArch = await packSession({
    agent: 'generic',
    session_file: openCodeFile,
    project_dir: wsProject,
    include_project: 'archive',
    encrypt_to_contact: 'phone',
  });
  assert.equal(packedArch.workspace.mode, 'archive');
  assert.equal(packedArch.workspace.encryption_mode, 'x25519');
  assert.equal(packedArch.workspace.has_git, true);
  assert.ok(packedArch.workspace.excluded_secrets.includes('.env'));
  assert.ok(packedArch.workspace.dependency_hints.includes('npm install'));

  // SHP1 binary blob on disk must be ciphertext
  const blobPath = packedArch.workspace.encrypted_archive_path;
  const rawBlobBuf = fs.readFileSync(blobPath);
  assert.equal(rawBlobBuf.subarray(0, 4).toString('ascii'), 'SHP1');
  assert.ok(!rawBlobBuf.includes(Buffer.from('hello-workspace-secret')));
  assert.equal(readShp1Header(blobPath).header.mode, 'x25519');

  // Negative: wrong key cannot decrypt SHP1
  setShuttleHome(wsHomeC);
  await assert.rejects(
    () => decryptProjectFile({ inPath: blobPath, outPath: path.join(tmpRoot, 'bad-dec.tgz') }),
    /解密失败/
  );

  // Negative: tampered SHP1 ciphertext rejected
  const tamperedBlob = path.join(tmpRoot, 'tampered.project.shuttle.bin');
  const modBuf = Buffer.from(rawBlobBuf);
  modBuf[modBuf.length - 1] ^= 0xff;
  fs.writeFileSync(tamperedBlob, modBuf);
  setShuttleHome(wsHomeB);
  await assert.rejects(
    () => decryptProjectFile({ inPath: tamperedBlob, outPath: path.join(tmpRoot, 'bad-tag.tgz') }),
    /解密失败/
  );

  // Local unpackBundleWithWorkspace extracts safely and preserves deep path + .git + .env.example while omitting .env/node_modules/dist/ignored.tmp
  const extractArchDir = path.join(tmpRoot, 'extract-arch');
  const unpackedArch = await unpackBundleWithWorkspace({
    bundle_path: packedArch.bundle_path,
    target_agent: 'generic',
    extract_dir: extractArchDir,
    apply: true,
  });
  assert.equal(unpackedArch.workspace_result.extracted, true);
  assert.equal(unpackedArch.workspace_result.signature_status.trusted, true);
  assert.ok(fs.existsSync(path.join(extractArchDir, 'src', 'index.js')));
  assert.ok(fs.existsSync(path.join(extractArchDir, '.git')));
  assert.ok(fs.existsSync(path.join(extractArchDir, '.env.example')));
  assert.equal(fs.readFileSync(path.join(extractArchDir, 'a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30), 'd'.repeat(25), 'deep.txt'), 'utf8'), 'deep-ok\n');
  assert.ok(!fs.existsSync(path.join(extractArchDir, '.env')));
  assert.ok(!fs.existsSync(path.join(extractArchDir, 'node_modules')));
  assert.ok(!fs.existsSync(path.join(extractArchDir, 'dist')));
  assert.ok(!fs.existsSync(path.join(extractArchDir, 'ignored.tmp')));

  // Negative: non-empty extract dir rejected without overwrite
  await assert.rejects(
    () => unpackBundleWithWorkspace({ bundle_path: packedArch.bundle_path, target_agent: 'generic', extract_dir: extractArchDir, apply: true }),
    /目标目录非空/
  );

  // include_secrets: true WITH encryption includes .env
  setShuttleHome(wsHomeA);
  const packedSec = await packSession({
    agent: 'generic',
    session_file: openCodeFile,
    project_dir: wsProject,
    include_project: 'archive',
    include_secrets: true,
    passphrase: 'ws-secret-pass',
  });
  assert.ok(packedSec.workspace.included_secrets.includes('.env'));
  const extractSecDir = path.join(tmpRoot, 'extract-sec');
  await unpackBundleWithWorkspace({
    bundle_path: packedSec.bundle_path,
    target_agent: 'generic',
    extract_dir: extractSecDir,
    passphrase: 'ws-secret-pass',
    apply: true,
  });
  assert.ok(fs.existsSync(path.join(extractSecDir, '.env')));

  // 1b) full mode compresses entire workspace including dist/ and ignored.tmp while still blocking .env by default
  const packedFull = await packSession({
    agent: 'generic',
    session_file: openCodeFile,
    project_dir: wsProject,
    include_project: 'full',
    passphrase: 'ws-full-pass',
  });
  assert.equal(packedFull.workspace.mode, 'full');
  assert.ok(packedFull.workspace.excluded_secrets.includes('.env'));
  const extractFullDir = path.join(tmpRoot, 'extract-full');
  await unpackBundleWithWorkspace({
    bundle_path: packedFull.bundle_path,
    target_agent: 'generic',
    extract_dir: extractFullDir,
    passphrase: 'ws-full-pass',
    apply: true,
  });
  assert.ok(fs.existsSync(path.join(extractFullDir, 'dist', 'bundle.js')));
  assert.ok(fs.existsSync(path.join(extractFullDir, 'ignored.tmp')));
  assert.ok(!fs.existsSync(path.join(extractFullDir, '.env')));

  // Negative: Tar Slip traversal and absolute paths rejected
  const slipGz = buildTarGzBuffer([{ type: 'file', relPosix: '../evil.txt', buffer: Buffer.from('bad') }]);
  assert.throws(() => extractTarGzBuffer(slipGz, path.join(tmpRoot, 'slip-out')), /路径穿越/);
  const absGz = buildTarGzBuffer([{ type: 'file', relPosix: '/tmp/evil.txt', buffer: Buffer.from('bad') }]);
  assert.throws(() => extractTarGzBuffer(absGz, path.join(tmpRoot, 'abs-out')), /绝对路径/);

  // 2) LAN dual-stream serveBundle + receiveBundle (single URL auto-downloads companion workspace)
  setShuttleHome(wsHomeA);
  const servedWs = await serveBundle({ bundle_path: packedArch.bundle_path, port: 0, ttl_minutes: 5 });
  assert.ok(servedWs.workspace_local_url);
  setShuttleHome(wsHomeB);
  const extractLanDir = path.join(tmpRoot, 'extract-lan');
  const receivedWs = await receiveBundle({
    url: servedWs.local_url,
    target_agent: 'generic',
    extract_dir: extractLanDir,
    apply: true,
  });
  assert.ok(receivedWs.workspace_inbox_path && fs.existsSync(receivedWs.workspace_inbox_path));
  assert.equal(receivedWs.workspace_result.extracted, true);
  assert.ok(fs.existsSync(path.join(extractLanDir, 'src', 'index.js')));
  // Replay fails
  await assert.rejects(() => receiveBundle({ url: servedWs.local_url, target_agent: 'generic' }), /HTTP 410|HTTP 404|fetch/);

  // 3) Disk-backed relay streaming /blob (plaintext rejected, 413 oversize rejected, one-time pickup deletes disk file)
  const relayStoreDir = path.join(tmpRoot, 'relay-blobs');
  const wsRelay = createRelayServer({
    ttlSeconds: 60,
    blobMaxBytes: packedArch.workspace.size_bytes + 4096,
    storeDir: relayStoreDir,
  });
  await new Promise((resolve) => wsRelay.listen(0, '127.0.0.1', resolve));
  const wsRelayUrl = `http://127.0.0.1:${wsRelay.address().port}`;

  // Reject plaintext on POST /blob
  const plainBlobRes = await fetch(`${wsRelayUrl}/blob`, { method: 'POST', body: Buffer.from('not-encrypted') });
  assert.equal(plainBlobRes.status, 400);

  // Reject oversize blob (413)
  const tinyRelay = createRelayServer({ ttlSeconds: 60, blobMaxBytes: 32, storeDir: path.join(tmpRoot, 'tiny-blobs') });
  await new Promise((resolve) => tinyRelay.listen(0, '127.0.0.1', resolve));
  const overRes = await fetch(`http://127.0.0.1:${tinyRelay.address().port}/blob`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: rawBlobBuf,
  });
  assert.equal(overRes.status, 413);
  tinyRelay.close();

  // Upload session + encrypted SHP1 workspace via sendRelay
  setShuttleHome(wsHomeA);
  const sentWs = await sendRelay({ bundle_path: packedArch.bundle_path, relay_url: wsRelayUrl });
  assert.equal(sentWs.sent, true);
  assert.match(sentWs.workspace_code, /^[2-9A-Z]{8}$/);
  const diskBlobFile = path.join(relayStoreDir, `${sentWs.workspace_code}.shp1`);
  assert.ok(fs.existsSync(diskBlobFile), 'Encrypted blob should exist on disk before pickup');

  // Fetch session + workspace via fetchRelay, verify extraction and disk deletion
  setShuttleHome(wsHomeB);
  const extractRelayDir = path.join(tmpRoot, 'extract-relay');
  const fetchedWs = await fetchRelay({
    code: sentWs.code,
    workspace_code: sentWs.workspace_code,
    relay_url: wsRelayUrl,
    target_agent: 'generic',
    extract_dir: extractRelayDir,
    apply: true,
  });
  assert.equal(fetchedWs.workspace_result.extracted, true);
  assert.ok(fs.existsSync(path.join(extractRelayDir, 'src', 'index.js')));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!fs.existsSync(diskBlobFile), 'Blob file on relay disk must be deleted after pickup');
  const againRes = await fetch(`${wsRelayUrl}/blob/${sentWs.workspace_code}`);
  assert.equal(againRes.status, 404);
  wsRelay.close();

  // 4) git-bundle mode (preserves commit history + working diff + untracked files, skips secrets)
  setShuttleHome(wsHomeA);
  const packedGb = await packSession({
    agent: 'generic',
    session_file: openCodeFile,
    project_dir: wsProject,
    include_project: 'git-bundle',
    encrypt_to_contact: 'phone',
  });
  assert.equal(packedGb.workspace.mode, 'git-bundle');
  assert.ok(packedGb.workspace.excluded_secrets.includes('.env'));
  setShuttleHome(wsHomeB);
  const extractGbDir = path.join(tmpRoot, 'extract-gitbundle');
  const unpackedGb = await unpackBundleWithWorkspace({
    bundle_path: packedGb.bundle_path,
    target_agent: 'generic',
    extract_dir: extractGbDir,
    apply: true,
  });
  assert.equal(unpackedGb.workspace_result.extracted, true);
  assert.equal(unpackedGb.workspace_result.mode, 'git-bundle');
  assert.ok(runGit(['log', '--oneline'], extractGbDir).includes('add project files'));
  assert.equal(fs.readFileSync(path.join(extractGbDir, 'app.txt'), 'utf8').replace(/\r\n/g, '\n'), 'line1\nline2-dirty-ws\n');
  assert.equal(fs.readFileSync(path.join(extractGbDir, 'untracked.txt'), 'utf8'), 'keep-me\n');
  assert.ok(!fs.existsSync(path.join(extractGbDir, '.env')));

  // --- Unified Workspace + Conversation Sync (shuttle_workspaces / shuttle_sync_push / shuttle_sync_pull) ---
  const syncHomeA = path.join(tmpRoot, 'sync-home-a');
  const syncHomeB = path.join(tmpRoot, 'sync-home-b');
  const syncClaudeA = path.join(tmpRoot, 'sync-claude-a');
  const syncClaudeB = path.join(tmpRoot, 'sync-claude-b');
  const syncCodexB = path.join(tmpRoot, 'sync-codex-b');
  const syncCodexA = path.join(tmpRoot, 'sync-codex-a');
  const wsAlpha = makeGitRepo(tmpRoot, 'ws-alpha');
  const wsBeta = makeGitRepo(tmpRoot, 'ws-beta');
  const wsUnbound = makeGitRepo(tmpRoot, 'ws-unbound');
  fs.writeFileSync(path.join(wsAlpha, 'alpha.txt'), 'alpha-code\n', 'utf8');
  fs.writeFileSync(path.join(wsBeta, 'beta.txt'), 'beta-code\n', 'utf8');

  // Seed Claude Code sessions for BOTH wsAlpha (older) and wsBeta (newer) to prove workspace matching picks alpha's session!
  const alphaClaudeDir = path.join(syncClaudeA, 'projects', 'alpha');
  const betaClaudeDir = path.join(syncClaudeA, 'projects', 'beta');
  fs.mkdirSync(alphaClaudeDir, { recursive: true });
  fs.mkdirSync(betaClaudeDir, { recursive: true });
  const alphaFile = path.join(alphaClaudeDir, 'ses_alpha_1.jsonl');
  const betaFile = path.join(betaClaudeDir, 'ses_beta_1.jsonl');
  fs.writeFileSync(
    alphaFile,
    JSON.stringify({ type: 'user', sessionId: 'ses_alpha_1', cwd: wsAlpha, message: { role: 'user', content: `Fix bug in ${path.join(wsAlpha, 'alpha.txt')}` } }) + '\n' +
    JSON.stringify({ type: 'assistant', sessionId: 'ses_alpha_1', cwd: wsAlpha, message: { role: 'assistant', content: 'Inspecting alpha.txt' } }) + '\n',
    'utf8'
  );
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(alphaFile, oldTime, oldTime);
  fs.writeFileSync(
    betaFile,
    JSON.stringify({ type: 'user', sessionId: 'ses_beta_1', cwd: wsBeta, message: { role: 'user', content: 'Unrelated beta task' } }) + '\n',
    'utf8'
  );

  process.env.CLAUDE_HOME = syncClaudeA;
  process.env.CODEX_HOME = syncCodexA;
  delete process.env.OPENCODE_DB_PATH;
  setShuttleHome(syncHomeA);
  const sIdA = getPublicIdentity();
  setShuttleHome(syncHomeB);
  const sIdB = getPublicIdentity();
  setShuttleHome(syncHomeA);
  manageContacts({ action: 'add', name: 'mobile', public_key: sIdB.public_key, sign_public_key: sIdB.sign_public_key });
  setShuttleHome(syncHomeB);
  manageContacts({ action: 'add', name: 'pc', public_key: sIdA.public_key, sign_public_key: sIdA.sign_public_key });

  // 1) listWorkspaces groups sessions by project_dir with metadata + git branch
  setShuttleHome(syncHomeA);
  const wsList = await listWorkspaces({ agent: 'all' });
  const foundAlpha = wsList.workspaces.find((w) => w.project_dir && path.resolve(w.project_dir) === path.resolve(wsAlpha));
  assert.ok(foundAlpha, 'listWorkspaces must include wsAlpha');
  assert.equal(foundAlpha.is_git_repo, true);
  assert.ok(foundAlpha.sessions[0].title.includes('Fix bug'));
  assert.equal(foundAlpha.sessions[0].message_count, 2);

  // Negative: syncPush rejects workspace with no matching session instead of leaking wsBeta's session
  await assert.rejects(
    () => syncPush({ project_dir: wsUnbound, transport: 'local', encrypt_to_contact: 'mobile' }),
    /未在任何 Agent 中找到/
  );

  // 2) Same-agent full workspace+session sync via LAN (auto-selects wsAlpha's older session, auto-rewrites cwd without config.json path_map)
  const pushedLan = await syncPush({
    project_dir: wsAlpha,
    transport: 'lan',
    include_project: 'archive',
    encrypt_to_contact: 'mobile',
    note: 'continue alpha on phone',
  });
  assert.equal(pushedLan.selected_agent, 'claude-code');
  assert.equal(pushedLan.selected_session_id, 'ses_alpha_1');
  assert.ok(pushedLan.workspace_local_url);

  setShuttleHome(syncHomeB);
  process.env.CLAUDE_HOME = syncClaudeB;
  const targetAlpha = path.join(tmpRoot, 'synced-alpha');
  const pulledLan = await syncPull({
    url: pushedLan.local_url,
    target_dir: targetAlpha,
  });
  assert.equal(pulledLan.source_agent, 'claude-code');
  assert.equal(pulledLan.target_agent, 'claude-code');
  assert.equal(pulledLan.workspace_result.extracted, true);
  assert.ok(fs.existsSync(path.join(targetAlpha, 'alpha.txt')));
  assert.equal(pulledLan.import_result.imported, true);
  assert.equal(pulledLan.import_result.mode, 'native');
  assert.equal(pulledLan.import_result.resume_cwd, path.resolve(targetAlpha));
  assert.ok(pulledLan.import_result.written_path.startsWith(path.join(syncClaudeB, 'projects')));
  const importedClaudeLines = fs.readFileSync(pulledLan.import_result.written_path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(importedClaudeLines[0].cwd, path.resolve(targetAlpha));
  assert.ok(pulledLan.transcript_markdown.includes(path.resolve(targetAlpha)));

  // 3) Cross-agent workspace+session sync via disk relay: claude-code -> codex (converted_native)
  const syncRelayDir = path.join(tmpRoot, 'sync-relay-blobs');
  const syncRelay = createRelayServer({ ttlSeconds: 60, storeDir: syncRelayDir });
  await new Promise((resolve) => syncRelay.listen(0, '127.0.0.1', resolve));
  const syncRelayUrl = `http://127.0.0.1:${syncRelay.address().port}`;

  setShuttleHome(syncHomeA);
  process.env.CLAUDE_HOME = syncClaudeA;
  const pushedRelay = await syncPush({
    project_dir: wsAlpha,
    transport: 'relay',
    relay_url: syncRelayUrl,
    include_project: 'archive',
    encrypt_to_contact: 'mobile',
    note: 'switch to codex',
  });
  assert.equal(pushedRelay.sent, true);
  assert.ok(pushedRelay.code && pushedRelay.workspace_code);

  setShuttleHome(syncHomeB);
  process.env.CODEX_HOME = syncCodexB;
  const targetCodex = path.join(tmpRoot, 'synced-codex');
  const pulledCodex = await syncPull({
    code: pushedRelay.code,
    workspace_code: pushedRelay.workspace_code,
    relay_url: syncRelayUrl,
    target_dir: targetCodex,
    target_agent: 'codex',
  });
  assert.equal(pulledCodex.workspace_result.extracted, true);
  assert.equal(pulledCodex.import_result.imported, true);
  assert.equal(pulledCodex.import_result.mode, 'converted_native');
  const codexLines = fs.readFileSync(pulledCodex.import_result.written_path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(codexLines[0].type, 'session_meta');
  assert.equal(codexLines[0].payload.cwd, path.resolve(targetCodex));
  assert.equal(codexLines[1].type, 'response_item');
  assert.ok(codexLines[1].payload.content[0].text.includes('switch to codex'));

  // 4) Cross-agent OpenCode JSON -> Claude Code (converted_native)
  setShuttleHome(syncHomeA);
  const localOcPush = await syncPush({
    project_dir: wsAlpha,
    agent: 'opencode',
    session_file: openCodeFile,
    transport: 'local',
    include_project: 'archive',
    encrypt_to_contact: 'mobile',
  });
  setShuttleHome(syncHomeB);
  process.env.CLAUDE_HOME = syncClaudeB;
  const targetOcToClaude = path.join(tmpRoot, 'synced-oc-claude');
  const pulledOcToClaude = await syncPull({
    bundle_path: localOcPush.bundle_path,
    target_dir: targetOcToClaude,
    target_agent: 'claude-code',
  });
  assert.equal(pulledOcToClaude.import_result.imported, true);
  assert.equal(pulledOcToClaude.import_result.mode, 'converted_native');
  const ocClaudeFirst = JSON.parse(fs.readFileSync(pulledOcToClaude.import_result.written_path, 'utf8').trim().split('\n')[0]);
  assert.equal(ocClaudeFirst.cwd, path.resolve(targetOcToClaude));

  // 5) Explicit write_handoff=false default check: generic unsupported target does NOT write handoff.md unless requested
  const targetNoHandoff = path.join(tmpRoot, 'synced-no-handoff');
  const pulledNoHandoff = await syncPull({
    bundle_path: localOcPush.bundle_path,
    target_dir: targetNoHandoff,
    target_agent: 'generic',
  });
  assert.equal(pulledNoHandoff.import_result.imported, false);
  assert.ok(!fs.existsSync(path.join(targetNoHandoff, '.shuttle', 'handoff.md')), 'handoff.md must NOT be written by default');

  const pulledWithHandoff = await syncPull({
    bundle_path: localOcPush.bundle_path,
    target_dir: path.join(tmpRoot, 'synced-with-handoff'),
    target_agent: 'generic',
    write_handoff: true,
  });
  assert.ok(pulledWithHandoff.import_result.workspace_handoff_path && fs.existsSync(pulledWithHandoff.import_result.workspace_handoff_path));
  assert.ok(fs.readFileSync(path.join(pulledWithHandoff.target_dir, '.git', 'info', 'exclude'), 'utf8').includes('.shuttle/'));

  // 6) DSH-Go Native v4 (session.v4.jsonl.zstd + workspace.json + system conversion + base64 slimming + round-trip)
  if (isZstdAvailable()) {
    const dshHome = path.join(tmpRoot, 'dsh-native-home');
    fs.mkdirSync(path.join(dshHome, 'storages'), { recursive: true });
    fs.writeFileSync(
      path.join(dshHome, 'storages', 'workspace.json'),
      JSON.stringify({ tables: { workspaces: {} } }),
      'utf8'
    );
    process.env.DSH_HOME = dshHome;
    delete process.env.DSH_SHUTTLE_CLI;
    delete process.env.DSH_DB_PATH;

    const bigB64 = 'QUJD'.repeat(2000); // 8000 chars (> 4096 threshold)
    const richOcFile = path.join(tmpRoot, 'rich-opencode.json');
    fs.writeFileSync(
      richOcFile,
      JSON.stringify({
        info: { id: 'ses_rich_1', title: 'DSH Native Test' },
        messages: [
          { info: { role: 'system' }, parts: [{ type: 'text', text: 'System instruction rule' }] },
          { info: { role: 'user' }, parts: [{ type: 'text', text: `Check archive:\n---BEGIN_TEST_TAR_GZ_B64---\n${bigB64}\n---END_TEST_TAR_GZ_B64---` }] },
          { info: { role: 'assistant' }, parts: [{ type: 'text', text: 'Archive verified and extracted.' }] },
        ],
      }),
      'utf8'
    );
    setShuttleHome(syncHomeA);
    const richPush = await syncPush({
      project_dir: wsAlpha,
      agent: 'opencode',
      session_file: richOcFile,
      transport: 'local',
      include_project: 'archive',
      encrypt_to_contact: 'mobile',
      note: 'native dsh v4 handoff',
    });

    setShuttleHome(syncHomeB);
    const targetDshNative = path.join(tmpRoot, 'synced-dsh-native');
    const pulledDsh = await syncPull({
      bundle_path: richPush.bundle_path,
      target_dir: targetDshNative,
      target_agent: 'dsh',
    });
    assert.equal(pulledDsh.workspace_result.extracted, true);
    assert.equal(pulledDsh.import_result.imported, true);
    assert.equal(pulledDsh.import_result.mode, 'dsh_native_v4');
    assert.equal(pulledDsh.import_result.verified, true);
    assert.ok(!fs.existsSync(path.join(targetDshNative, '.shuttle', 'handoff.md')), 'DSH native import must NOT create handoff.md by default');

    // Verify Frame 0 single-line v4 header (no null optional fields)
    const zstdBuf = fs.readFileSync(pulledDsh.import_result.written_path);
    const frame0 = decompressFirstZstdFrame(zstdBuf);
    assert.equal(frame0.indexOf(0x0a), frame0.length - 1, 'Frame 0 must contain exactly one line ending in LF');
    const dshHeader = JSON.parse(frame0.toString('utf8').trim());
    assert.equal(dshHeader.version, 4);
    assert.equal(dshHeader.isSeeded, false);
    assert.equal(dshHeader.cwd, path.resolve(targetDshNative));
    assert.ok(Object.values(dshHeader).every((v) => v !== null));

    // Verify events: protected system/message head at surface node 0, external system -> user/message, base64 slimmed, assistant/message stream dt:[]
    const fullDshLines = decompressDshZstdFile(pulledDsh.import_result.written_path).trim().split('\n').slice(1).map((l) => JSON.parse(l));
    assert.equal(fullDshLines[0].type, 'turn/start');
    assert.equal(fullDshLines[1].type, 'step/start');
    assert.equal(fullDshLines[2].type, 'system/message');
    assert.equal(fullDshLines[2].surfaceOp, 'append');
    assert.equal(fullDshLines[2].data.turn, 1);
    assert.equal(fullDshLines[2].data.step, 1);
    assert.equal(fullDshLines[2].data.message.role, 'system');
    assert.ok(fullDshLines[2].data.message.id);
    assert.deepEqual(fullDshLines[2].data.message.content, []);
    assert.deepEqual(fullDshLines[2].data.message.source, { kind: 'system-prompt', sections: [] });
    const firstSurface = fullDshLines.find((e) => e.type === 'system/message' || e.type === 'user/message' || e.type === 'assistant/message');
    assert.equal(firstSurface.type, 'system/message');

    const userEvs = fullDshLines.filter((e) => e.type === 'user/message');
    const asstEvs = fullDshLines.filter((e) => e.type === 'assistant/message');
    assert.ok(userEvs.length >= 2);
    assert.ok(userEvs[0].data.content[0].text.includes('[imported system message]'));
    assert.ok(userEvs[1].data.content[0].text.includes('omitted embedded base64 payload'));
    assert.ok(!userEvs[1].data.content[0].text.includes(bigB64.slice(0, 200)));
    assert.equal(asstEvs.length, 1);
    assert.equal(asstEvs[0].surfaceOp, 'append');
    assert.ok(asstEvs[0].data.message.id);
    const textChunk = asstEvs[0].data.stream.find((s) => s.type === 'text-chunks');
    assert.deepEqual(textChunk.dt, []);

    // Verify workspace.json updated + backup created
    const wsJson = JSON.parse(fs.readFileSync(pulledDsh.import_result.workspace_json_path, 'utf8'));
    const wsRecord = wsJson.tables.workspaces[pulledDsh.import_result.workspace_id];
    assert.equal(wsRecord.sessionIds[0], pulledDsh.import_result.session_id);
    assert.ok(pulledDsh.import_result.workspace_backup_path && fs.existsSync(pulledDsh.import_result.workspace_backup_path));

    // Verify round-trip discovery & export from DSH v4
    const dshWorkspaces = await listWorkspaces({ agent: 'dsh' });
    assert.ok(dshWorkspaces.workspaces.some((w) => w.project_dir && path.resolve(w.project_dir) === path.resolve(targetDshNative)));
    const rePackedDsh = await packSession({ agent: 'dsh', project_dir: targetDshNative });
    assert.equal(rePackedDsh.session_id, pulledDsh.import_result.session_id);
    delete process.env.DSH_HOME;
  }

  // 7) Direct SQLite imports (OpenCode V2 + child tree + ID collision safety, OpenCode V1, Codex state_5.sqlite, DSH sessions.sqlite)
  if (sqlite) {
    // 7a. OpenCode V2 source DB + target DB
    const ocV2SrcDbPath = path.join(tmpRoot, 'oc-v2-src.db');
    const ocV2DstDbPath = path.join(tmpRoot, 'oc-v2-dst.db');
    const ocV2Schema = `
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, vcs TEXT, name TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, sandboxes TEXT NOT NULL);
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, path TEXT, title TEXT NOT NULL, version TEXT NOT NULL, resume_attempts INTEGER NOT NULL DEFAULT 0, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE event_sequence (aggregate_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, owner_id TEXT);
    `;
    const srcV2Db = new sqlite.DatabaseSync(ocV2SrcDbPath);
    srcV2Db.exec(ocV2Schema);
    srcV2Db.prepare('INSERT INTO project VALUES (?, ?, ?, ?, ?, ?, ?)').run('proj_alpha', wsAlpha, 'git', 'ws-alpha', 1000, 2000, '[]');
    srcV2Db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('ses_v2_main', 'proj_alpha', null, 'main-slug', wsAlpha, wsAlpha, 'Main V2 Session', '2.0.0', 0, 1000, 3000);
    srcV2Db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('ses_v2_child', 'proj_alpha', 'ses_v2_main', 'child-slug', wsAlpha, wsAlpha, 'Child V2 Subagent', '2.0.0', 0, 1500, 2500);
    srcV2Db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('msg_1', 'ses_v2_main', 'user', 0, 1000, 1000, JSON.stringify({ text: 'Hello V2 SQLite' }));
    srcV2Db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('msg_2', 'ses_v2_main', 'assistant', 1, 1100, 1100, JSON.stringify({ content: [{ type: 'text', text: 'Reply from V2' }] }));
    srcV2Db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('msg_c1', 'ses_v2_child', 'user', 0, 1500, 1500, JSON.stringify({ text: 'Child task prompt' }));
    srcV2Db.close();

    const dstV2Db = new sqlite.DatabaseSync(ocV2DstDbPath);
    dstV2Db.exec(ocV2Schema);
    dstV2Db.close();

    // Push from V2 source DB
    setShuttleHome(syncHomeA);
    process.env.OPENCODE_DB_PATH = ocV2SrcDbPath;
    const ocWsList = await listWorkspaces({ agent: 'opencode' });
    assert.ok(ocWsList.workspaces.some((w) => w.project_dir && path.resolve(w.project_dir) === path.resolve(wsAlpha)));
    const pushedV2 = await syncPush({
      project_dir: wsAlpha,
      agent: 'opencode',
      db_path: ocV2SrcDbPath,
      transport: 'local',
      include_project: 'archive',
      encrypt_to_contact: 'mobile',
    });
    assert.equal(pushedV2.children_count, 1);

    // Pull directly into target V2 SQLite DB
    setShuttleHome(syncHomeB);
    const targetV2Dir = path.join(tmpRoot, 'synced-oc-v2');
    const pulledV2 = await syncPull({
      bundle_path: pushedV2.bundle_path,
      target_dir: targetV2Dir,
      target_agent: 'opencode',
      db_path: ocV2DstDbPath,
    });
    assert.equal(pulledV2.import_result.imported, true);
    assert.equal(pulledV2.import_result.mode, 'sqlite_v2');
    assert.equal(pulledV2.import_result.imported_children.length, 1);
    assert.ok(pulledV2.import_result.backup_path && fs.existsSync(pulledV2.import_result.backup_path));

    const verifyV2Db = new sqlite.DatabaseSync(ocV2DstDbPath, { readOnly: true });
    const projRow = verifyV2Db.prepare('SELECT * FROM project WHERE worktree = ?').get(path.resolve(targetV2Dir));
    assert.ok(projRow, 'project row must be created for target workspace');
    const mainRow = verifyV2Db.prepare('SELECT * FROM session_v2 WHERE id = ?').get('ses_v2_main');
    assert.ok(mainRow);
    assert.equal(mainRow.directory, path.resolve(targetV2Dir));
    assert.equal(mainRow.project_id, projRow.id);
    const childRow = verifyV2Db.prepare('SELECT * FROM session_v2 WHERE parent_id = ?').get('ses_v2_main');
    assert.ok(childRow, 'child session must preserve parent_id');
    const v2Msgs = verifyV2Db.prepare('SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC').all('ses_v2_main');
    assert.equal(v2Msgs.length, 2);
    assert.equal(JSON.parse(v2Msgs[0].data).text, 'Hello V2 SQLite');
    const seqRow = verifyV2Db.prepare('SELECT * FROM event_sequence WHERE aggregate_id = ?').get('ses_v2_main');
    assert.equal(seqRow.seq, 2);
    verifyV2Db.close();

    // Re-importing the same bundle must succeed by allocating fresh IDs (no UNIQUE constraint failure)
    const pulledV2Dup = await syncPull({
      bundle_path: pushedV2.bundle_path,
      target_dir: path.join(tmpRoot, 'synced-oc-v2-dup'),
      target_agent: 'opencode',
      db_path: ocV2DstDbPath,
    });
    assert.equal(pulledV2Dup.import_result.imported, true);
    assert.notEqual(pulledV2Dup.import_result.session_id, 'ses_v2_main');

    // 7b. OpenCode V1 SQLite direct import from cross-agent Claude Code bundle
    const ocV1DstDbPath = path.join(tmpRoot, 'oc-v1-dst.db');
    const dstV1Db = new sqlite.DatabaseSync(ocV1DstDbPath);
    dstV1Db.exec(`
      CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL, vcs TEXT, name TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, sandboxes TEXT NOT NULL);
      CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT NOT NULL, version TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session_id TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
    `);
    dstV1Db.close();
    const pulledV1 = await syncPull({
      bundle_path: pushedV2.bundle_path,
      target_dir: path.join(tmpRoot, 'synced-oc-v1'),
      target_agent: 'opencode',
      db_path: ocV1DstDbPath,
    });
    assert.equal(pulledV1.import_result.imported, true);
    assert.equal(pulledV1.import_result.mode, 'sqlite_v1');
    const verifyV1Db = new sqlite.DatabaseSync(ocV1DstDbPath, { readOnly: true });
    assert.equal(verifyV1Db.prepare('SELECT count(*) as c FROM session').get().c, 2);
    assert.ok(verifyV1Db.prepare('SELECT count(*) as c FROM part').get().c >= 2);
    verifyV1Db.close();

    // 7c. Negative: unknown SQLite schema fails cleanly without corrupting existing table
    const unknownDbPath = path.join(tmpRoot, 'unknown-target.db');
    const uDb = new sqlite.DatabaseSync(unknownDbPath);
    uDb.exec('CREATE TABLE keep_me (x TEXT); INSERT INTO keep_me VALUES (\'safe\');');
    uDb.close();
    const pulledUnknown = await syncPull({
      bundle_path: pushedV2.bundle_path,
      target_dir: path.join(tmpRoot, 'synced-unknown'),
      target_agent: 'opencode',
      db_path: unknownDbPath,
    });
    assert.equal(pulledUnknown.import_result.imported, false);
    assert.equal(pulledUnknown.import_result.reason, 'unknown_schema');
    const checkUnknown = new sqlite.DatabaseSync(unknownDbPath, { readOnly: true });
    assert.equal(checkUnknown.prepare('SELECT x FROM keep_me').get().x, 'safe');
    checkUnknown.close();

    // 7d. Codex state_5.sqlite threads index + session_index.jsonl
    const codexIdxHome = path.join(tmpRoot, 'codex-sql-home');
    fs.mkdirSync(codexIdxHome, { recursive: true });
    const state5Path = path.join(codexIdxHome, 'state_5.sqlite');
    const s5 = new sqlite.DatabaseSync(state5Path);
    s5.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        model_provider TEXT NOT NULL,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        first_user_message TEXT,
        sandbox_policy TEXT NOT NULL,
        approval_mode TEXT NOT NULL,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        has_user_event INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        archived_at INTEGER,
        git_sha TEXT,
        git_branch TEXT,
        git_origin_url TEXT
      );
    `);
    s5.close();
    process.env.CODEX_HOME = codexIdxHome;
    const targetCodexSql = path.join(tmpRoot, 'synced-codex-sql');
    const pulledCodexSql = await syncPull({
      bundle_path: pushedV2.bundle_path,
      target_dir: targetCodexSql,
      target_agent: 'codex',
    });
    assert.equal(pulledCodexSql.import_result.imported, true);
    assert.equal(pulledCodexSql.import_result.sqlite_indexed, true);
    assert.equal(pulledCodexSql.import_result.session_index_updated, true);
    const verifyS5 = new sqlite.DatabaseSync(state5Path, { readOnly: true });
    const threadRow = verifyS5.prepare('SELECT * FROM threads WHERE cwd = ?').get(path.resolve(targetCodexSql));
    assert.ok(threadRow, 'Codex state_5.sqlite threads table must contain imported session');
    assert.equal(threadRow.rollout_path, pulledCodexSql.import_result.written_path);
    verifyS5.close();
    assert.ok(fs.existsSync(path.join(codexIdxHome, 'session_index.jsonl')));

    // 7e. DSH SQLite backend direct import
    const dshSqlPath = path.join(tmpRoot, 'dsh-sessions.sqlite');
    const dshDb = new sqlite.DatabaseSync(dshSqlPath);
    dshDb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, incarnation TEXT NOT NULL, cwd TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE events (session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, time INTEGER NOT NULL, data TEXT NOT NULL, surface_op TEXT, PRIMARY KEY (session_id, seq));
    `);
    dshDb.close();
    process.env.DSH_HOME = path.join(tmpRoot, 'dsh-sql-home');
    const pulledDshSql = await syncPull({
      bundle_path: pushedV2.bundle_path,
      target_dir: path.join(tmpRoot, 'synced-dsh-sql'),
      target_agent: 'dsh',
      db_path: dshSqlPath,
    });
    assert.equal(pulledDshSql.import_result.imported, true);
    assert.equal(pulledDshSql.import_result.mode, 'sqlite_dsh');
    const verifyDshDb = new sqlite.DatabaseSync(dshSqlPath, { readOnly: true });
    assert.equal(verifyDshDb.prepare('SELECT count(*) as c FROM sessions').get().c, 1);
    assert.ok(verifyDshDb.prepare('SELECT count(*) as c FROM events').get().c >= 2);
    verifyDshDb.close();

    delete process.env.OPENCODE_DB_PATH;
    delete process.env.DSH_HOME;
  }

  syncRelay.close();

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
