import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export const COMPRESS_THRESHOLD = 1024 * 1024; // 1 MB
const HKDF_INFO = Buffer.from('session-shuttle-v1', 'utf8');
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PAIR_CODE_PREFIX = 'SS1-';
const PAIR_CODE_VERSION = 1;
const PAIR_SHORT_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function getShuttleHome() {
  return process.env.SHUTTLE_HOME || path.join(os.homedir(), '.shuttle');
}

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function computeFingerprint(publicKeyBase64) {
  if (!publicKeyBase64 || typeof publicKeyBase64 !== 'string') {
    throw new Error('无效的公钥：不能为空');
  }
  const der = Buffer.from(publicKeyBase64, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  const hex = hash.subarray(0, 8).toString('hex').toUpperCase();
  return hex.match(/.{1,4}/g).join(':');
}

function generateKeyPairs() {
  const x25519 = crypto.generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  const ed25519 = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  return {
    public_key: x25519.publicKey.toString('base64'),
    private_key: x25519.privateKey.toString('base64'),
    sign_public_key: ed25519.publicKey.toString('base64'),
    sign_private_key: ed25519.privateKey.toString('base64'),
  };
}

function validatePublicKey(base64, expectedType) {
  let der;
  try {
    der = Buffer.from(base64, 'base64');
  } catch {
    throw new Error(`无效的 ${expectedType} 公钥 base64 编码`);
  }
  if (der.length === 0) {
    throw new Error(`无效的 ${expectedType} 公钥：数据为空`);
  }
  let keyObj;
  try {
    keyObj = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    throw new Error(`无效的 ${expectedType} 公钥（需为 SPKI DER 的 base64）`);
  }
  if (keyObj.asymmetricKeyType !== expectedType) {
    throw new Error(`公钥类型不匹配：期望 ${expectedType}，实际为 ${keyObj.asymmetricKeyType}`);
  }
  return keyObj;
}

function writeSecretFile(filePath, content) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows filesystems may ignore POSIX chmod
  }
}

function formatBackupTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function getOrCreateIdentity({ rotate = false } = {}) {
  const home = getShuttleHome();
  ensureDir(home);
  const identityPath = path.join(home, 'identity.json');
  let rotatedBackup = null;

  if (rotate && fs.existsSync(identityPath)) {
    const backupName = `identity.${formatBackupTimestamp()}.json`;
    rotatedBackup = path.join(home, backupName);
    fs.renameSync(identityPath, rotatedBackup);
  }

  if (!rotate && fs.existsSync(identityPath)) {
    const data = JSON.parse(fs.readFileSync(identityPath, 'utf8'));
    let changed = false;
    if (!data.sign_public_key || !data.sign_private_key) {
      const ed25519 = crypto.generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'der' },
        privateKeyEncoding: { type: 'pkcs8', format: 'der' },
      });
      data.sign_public_key = ed25519.publicKey.toString('base64');
      data.sign_private_key = ed25519.privateKey.toString('base64');
      changed = true;
    }
    if (changed) {
      writeSecretFile(identityPath, JSON.stringify(data, null, 2));
    }
    return { identity: data, rotated_backup: null };
  }

  const keys = generateKeyPairs();
  const identity = {
    version: 1,
    created_at: new Date().toISOString(),
    ...keys,
  };
  writeSecretFile(identityPath, JSON.stringify(identity, null, 2));
  return { identity, rotated_backup: rotatedBackup };
}

export function getPublicIdentity({ rotate = false } = {}) {
  const { identity, rotated_backup } = getOrCreateIdentity({ rotate });
  const result = {
    public_key: identity.public_key,
    fingerprint: computeFingerprint(identity.public_key),
    sign_public_key: identity.sign_public_key,
    sign_fingerprint: computeFingerprint(identity.sign_public_key),
    created_at: identity.created_at,
  };
  if (rotated_backup) {
    result.rotated_backup = rotated_backup;
  }
  return result;
}

// Contacts storage (~/.shuttle/contacts.json)
function getContactsPath(home = getShuttleHome()) {
  return path.join(home, 'contacts.json');
}

export function loadContacts(home = getShuttleHome()) {
  const p = getContactsPath(home);
  if (!fs.existsSync(p)) {
    return {};
  }
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw;
    }
    return {};
  } catch {
    throw new Error('联系人文件 contacts.json 解析失败，请检查 JSON 格式');
  }
}

export function saveContacts(contacts, home = getShuttleHome()) {
  const p = getContactsPath(home);
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(contacts, null, 2), 'utf8');
}

export function manageContacts({ action, name, public_key, sign_public_key, _home = undefined }) {
  const targetHome = _home || getShuttleHome();
  const contacts = loadContacts(targetHome);

  if (action === 'list') {
    return {
      contacts: Object.values(contacts),
    };
  }

  if (action === 'add') {
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new Error('添加联系人需要提供有效的 name');
    }
    if (!public_key || typeof public_key !== 'string') {
      throw new Error('添加联系人需要提供有效的 public_key（X25519 SPKI DER base64）');
    }
    const cleanName = name.trim();
    validatePublicKey(public_key.trim(), 'x25519');
    let cleanSignKey = null;
    if (sign_public_key) {
      validatePublicKey(sign_public_key.trim(), 'ed25519');
      cleanSignKey = sign_public_key.trim();
    }
    const entry = {
      name: cleanName,
      public_key: public_key.trim(),
      sign_public_key: cleanSignKey,
      fingerprint: computeFingerprint(public_key.trim()),
      sign_fingerprint: cleanSignKey ? computeFingerprint(cleanSignKey) : null,
      added_at: new Date().toISOString(),
    };
    contacts[cleanName] = entry;
    saveContacts(contacts, targetHome);
    return { added: entry, contacts: Object.values(contacts) };
  }

  if (action === 'remove') {
    if (!name || typeof name !== 'string' || !name.trim()) {
      throw new Error('删除联系人需要提供有效的 name');
    }
    const cleanName = name.trim();
    if (!Object.prototype.hasOwnProperty.call(contacts, cleanName)) {
      throw new Error(`联系人不存在：${cleanName}`);
    }
    const removed = contacts[cleanName];
    delete contacts[cleanName];
    saveContacts(contacts, targetHome);
    return { removed, contacts: Object.values(contacts) };
  }

  throw new Error(`不支持的联系人操作：${action}（支持 add / list / remove）`);
}

export function getContact(name) {
  const contacts = loadContacts();
  if (!Object.prototype.hasOwnProperty.call(contacts, name)) {
    throw new Error(`未找到联系人：${name}`);
  }
  return contacts[name];
}

export function findContactBySignKey(signPubKeyB64) {
  const contacts = loadContacts();
  for (const entry of Object.values(contacts)) {
    if (entry.sign_public_key === signPubKeyB64) {
      return entry;
    }
  }
  return null;
}

// Checksum & compression helpers
export function computeBundleSha256(bundle) {
  const copy = { ...bundle };
  delete copy.sha256;
  delete copy.sender_public_key;
  delete copy.signature;
  return crypto.createHash('sha256').update(canonicalJson(copy), 'utf8').digest('hex');
}

export function maybeCompress(buf) {
  if (buf.length > COMPRESS_THRESHOLD) {
    return { data: zlib.gzipSync(buf), compression: 'gzip' };
  }
  return { data: buf, compression: null };
}

export function maybeDecompress(buf, compression) {
  if (compression === 'gzip') {
    try {
      return zlib.gunzipSync(buf);
    } catch {
      throw new Error('解压失败：gzip 数据损坏');
    }
  }
  return buf;
}

// Signing & verification (Ed25519)
export function signPayloadBytes(bytes, identity) {
  const privKeyObj = crypto.createPrivateKey({
    key: Buffer.from(identity.sign_private_key, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const sig = crypto.sign(null, bytes, privKeyObj);
  return {
    sender_public_key: identity.sign_public_key,
    signature: sig.toString('base64'),
  };
}

export function verifySignature(payloadBytes, senderPublicKey, signature) {
  if (!senderPublicKey || !signature) {
    return {
      verified: false,
      trusted: false,
      warning: '警告：该交接包未签名',
    };
  }
  let pubKeyObj;
  try {
    pubKeyObj = validatePublicKey(senderPublicKey, 'ed25519');
  } catch {
    throw new Error('签名校验失败：发送方公钥格式无效');
  }
  let ok = false;
  try {
    ok = crypto.verify(null, payloadBytes, pubKeyObj, Buffer.from(signature, 'base64'));
  } catch {
    throw new Error('签名校验失败：数据可能已被篡改');
  }
  if (!ok) {
    throw new Error('签名校验失败：数据可能已被篡改');
  }

  const fingerprint = computeFingerprint(senderPublicKey);
  const { identity } = getOrCreateIdentity();
  if (identity.sign_public_key === senderPublicKey) {
    return {
      verified: true,
      trusted: true,
      contact_name: '(本机)',
      sender_fingerprint: fingerprint,
    };
  }
  const contact = findContactBySignKey(senderPublicKey);
  if (contact) {
    return {
      verified: true,
      trusted: true,
      contact_name: contact.name,
      sender_fingerprint: fingerprint,
    };
  }
  return {
    verified: true,
    trusted: false,
    sender_fingerprint: fingerprint,
    warning: `警告：发送方未知（指纹 ${fingerprint}），不在本地联系人中`,
  };
}

function aesGcmEncrypt(key, plaintextBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv, tag, ciphertext };
}

function aesGcmDecrypt(key, iv, tag, ciphertext) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptBundle(bundleObj, { encryptTo, passphrase, senderIdentity } = {}) {
  const identity = senderIdentity || getOrCreateIdentity().identity;
  const rawJson = Buffer.from(JSON.stringify(bundleObj), 'utf8');
  const { data: payloadBuf, compression } = maybeCompress(rawJson);

  let coreEnvelope;
  if (encryptTo) {
    const recipientPubKey = validatePublicKey(encryptTo, 'x25519');
    const eph = crypto.generateKeyPairSync('x25519', {
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'der' },
    });
    const ephPrivKey = crypto.createPrivateKey({ key: eph.privateKey, format: 'der', type: 'pkcs8' });
    const shared = crypto.diffieHellman({ privateKey: ephPrivKey, publicKey: recipientPubKey });
    const salt = crypto.randomBytes(16);
    const derivedKey = Buffer.from(crypto.hkdfSync('sha256', shared, salt, HKDF_INFO, 32));
    const { iv, tag, ciphertext } = aesGcmEncrypt(derivedKey, payloadBuf);

    coreEnvelope = {
      shuttle_encrypted: 1,
      mode: 'x25519',
      ephemeral_public_key: eph.publicKey.toString('base64'),
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  } else if (passphrase) {
    const salt = crypto.randomBytes(16);
    const derivedKey = crypto.scryptSync(passphrase, salt, 32, SCRYPT_OPTIONS);
    const { iv, tag, ciphertext } = aesGcmEncrypt(derivedKey, payloadBuf);

    coreEnvelope = {
      shuttle_encrypted: 1,
      mode: 'passphrase',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    };
  } else {
    throw new Error('加密需要提供 encrypt_to、encrypt_to_contact 或 passphrase');
  }

  if (compression) {
    coreEnvelope.compression = compression;
  }

  const sigFields = signPayloadBytes(Buffer.from(canonicalJson(coreEnvelope), 'utf8'), identity);
  return {
    envelope: { ...coreEnvelope, ...sigFields },
    mode: coreEnvelope.mode,
    compressed: compression === 'gzip',
  };
}

export function packPlaintextBundle(bundleObj, { senderIdentity } = {}) {
  const identity = senderIdentity || getOrCreateIdentity().identity;
  const signedBundle = { ...bundleObj };
  if (!signedBundle.sha256) {
    signedBundle.sha256 = computeBundleSha256(signedBundle);
  }
  const innerSig = signPayloadBytes(Buffer.from(signedBundle.sha256, 'utf8'), identity);
  Object.assign(signedBundle, innerSig);

  const rawJson = Buffer.from(JSON.stringify(signedBundle), 'utf8');
  const { data, compression } = maybeCompress(rawJson);
  if (compression === 'gzip') {
    const containerCore = {
      shuttle_compressed: 1,
      compression: 'gzip',
      data: data.toString('base64'),
    };
    const outerSig = signPayloadBytes(Buffer.from(canonicalJson(containerCore), 'utf8'), identity);
    return {
      payload: { ...containerCore, ...outerSig },
      mode: 'none',
      compressed: true,
    };
  }

  return {
    payload: signedBundle,
    mode: 'none',
    compressed: false,
  };
}

function verifyBundleChecksum(bundle) {
  if (!bundle || bundle.shuttle_bundle !== 1) {
    throw new Error('无效的交接包格式：缺少 shuttle_bundle: 1');
  }
  const expected = computeBundleSha256(bundle);
  if (bundle.sha256 && bundle.sha256 !== expected) {
    throw new Error('校验和失败：交接包内容可能已损坏或被篡改');
  }
}

export function decryptOrParseBundle(rawText, { passphrase } = {}) {
  let obj;
  try {
    obj = JSON.parse(rawText);
  } catch {
    throw new Error('交接包解析失败：不是合法的 JSON');
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error('交接包解析失败：根节点必须是对象');
  }

  // Case 1: Encrypted envelope
  if (obj.shuttle_encrypted === 1) {
    const { sender_public_key, signature, ...coreEnvelope } = obj;
    const signature_status = verifySignature(
      Buffer.from(canonicalJson(coreEnvelope), 'utf8'),
      sender_public_key,
      signature
    );

    let key;
    if (obj.mode === 'x25519') {
      const { identity } = getOrCreateIdentity();
      try {
        const privKey = crypto.createPrivateKey({
          key: Buffer.from(identity.private_key, 'base64'),
          format: 'der',
          type: 'pkcs8',
        });
        const ephPub = validatePublicKey(obj.ephemeral_public_key, 'x25519');
        const shared = crypto.diffieHellman({ privateKey: privKey, publicKey: ephPub });
        const salt = Buffer.from(obj.salt, 'base64');
        key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, HKDF_INFO, 32));
      } catch {
        throw new Error('解密失败：密钥或口令不匹配，或密文已被篡改');
      }
    } else if (obj.mode === 'passphrase') {
      if (!passphrase) {
        throw new Error('解密失败：此交接包使用口令加密，请提供 passphrase');
      }
      try {
        const salt = Buffer.from(obj.salt, 'base64');
        key = crypto.scryptSync(passphrase, salt, 32, SCRYPT_OPTIONS);
      } catch {
        throw new Error('解密失败：口令派生密钥失败');
      }
    } else {
      throw new Error(`解密失败：不支持的加密模式 ${obj.mode}`);
    }

    let plainBuf;
    try {
      plainBuf = aesGcmDecrypt(
        key,
        Buffer.from(obj.iv, 'base64'),
        Buffer.from(obj.tag, 'base64'),
        Buffer.from(obj.ciphertext, 'base64')
      );
    } catch {
      throw new Error('解密失败：密钥或口令不匹配，或密文已被篡改');
    }

    const decompressed = maybeDecompress(plainBuf, obj.compression);
    let bundle;
    try {
      bundle = JSON.parse(decompressed.toString('utf8'));
    } catch {
      throw new Error('解密失败：明文不是合法的交接包 JSON');
    }
    verifyBundleChecksum(bundle);
    return {
      bundle,
      encryption_mode: obj.mode,
      compressed: obj.compression === 'gzip',
      signature_status,
    };
  }

  // Case 2: Compressed plaintext container
  if (obj.shuttle_compressed === 1) {
    const { sender_public_key, signature, ...coreContainer } = obj;
    let signature_status = null;
    if (sender_public_key || signature) {
      signature_status = verifySignature(
        Buffer.from(canonicalJson(coreContainer), 'utf8'),
        sender_public_key,
        signature
      );
    }
    const decompressed = maybeDecompress(Buffer.from(obj.data, 'base64'), obj.compression || 'gzip');
    let bundle;
    try {
      bundle = JSON.parse(decompressed.toString('utf8'));
    } catch {
      throw new Error('交接包解析失败：解压后不是合法的 JSON');
    }
    verifyBundleChecksum(bundle);
    if (!signature_status) {
      signature_status = verifySignature(
        Buffer.from(bundle.sha256, 'utf8'),
        bundle.sender_public_key,
        bundle.signature
      );
    }
    return {
      bundle,
      encryption_mode: 'none',
      compressed: true,
      signature_status,
    };
  }

  // Case 3: Plaintext bundle
  if (obj.shuttle_bundle === 1) {
    verifyBundleChecksum(obj);
    const signature_status = verifySignature(
      Buffer.from(obj.sha256 || '', 'utf8'),
      obj.sender_public_key,
      obj.signature
    );
    return {
      bundle: obj,
      encryption_mode: 'none',
      compressed: false,
      signature_status,
    };
  }

  throw new Error('不支持的交接包格式');
}

// Pairing code helpers (zero manual fingerprint comparison)
function clampUtf8(str, maxBytes = 64) {
  let out = '';
  let bytes = 0;
  for (const ch of String(str || '').trim()) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
}

export function normalizePairCode(code) {
  return String(code || '')
    .trim()
    .replace(/[\s-]+/g, '')
    .toUpperCase();
}

export function generatePairCode(length = 8) {
  const bytes = crypto.randomBytes(length);
  let raw = '';
  for (let i = 0; i < length; i++) {
    raw += PAIR_SHORT_ALPHABET[bytes[i] % PAIR_SHORT_ALPHABET.length];
  }
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

function derivePairKey(pairCode, salt) {
  const normalized = normalizePairCode(pairCode);
  if (!normalized) {
    throw new Error('配对码不能为空');
  }
  return crypto.scryptSync(`pair-v1:${normalized}`, salt, 32, SCRYPT_OPTIONS);
}

export function encryptWithPairCode(obj, pairCode) {
  const salt = crypto.randomBytes(16);
  const key = derivePairKey(pairCode, salt);
  const plaintextBuf = Buffer.from(JSON.stringify(obj), 'utf8');
  const { iv, tag, ciphertext } = aesGcmEncrypt(key, plaintextBuf);
  return {
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

export function decryptWithPairCode(envelope, pairCode) {
  if (!envelope || typeof envelope !== 'object' || !envelope.salt || !envelope.iv || !envelope.tag || !envelope.ciphertext) {
    throw new Error('配对请求格式无效');
  }
  try {
    const salt = Buffer.from(envelope.salt, 'base64');
    const key = derivePairKey(pairCode, salt);
    const plainBuf = aesGcmDecrypt(
      key,
      Buffer.from(envelope.iv, 'base64'),
      Buffer.from(envelope.tag, 'base64'),
      Buffer.from(envelope.ciphertext, 'base64')
    );
    return JSON.parse(plainBuf.toString('utf8'));
  } catch {
    throw new Error('配对码不匹配或数据已损坏');
  }
}

export function createPairingCode({ name = null } = {}) {
  const { identity } = getOrCreateIdentity();
  const x25519Der = Buffer.from(identity.public_key, 'base64');
  const ed25519Der = Buffer.from(identity.sign_public_key, 'base64');
  if (x25519Der.length !== 44 || !x25519Der.subarray(0, 12).equals(X25519_SPKI_PREFIX)) {
    throw new Error('本机 X25519 公钥格式不受配对码支持');
  }
  if (ed25519Der.length !== 44 || !ed25519Der.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    throw new Error('本机 Ed25519 公钥格式不受配对码支持');
  }
  const cleanName = clampUtf8(name || os.hostname() || 'device', 64);
  const nameBuf = Buffer.from(cleanName, 'utf8');
  const header = Buffer.from([PAIR_CODE_VERSION]);
  const nameLen = Buffer.from([nameBuf.length]);
  const payload = Buffer.concat([
    header,
    x25519Der.subarray(12),
    ed25519Der.subarray(12),
    nameLen,
    nameBuf,
  ]);
  const checksum = crypto.createHash('sha256').update(payload).digest().subarray(0, 4);
  const pairing_code = PAIR_CODE_PREFIX + Buffer.concat([payload, checksum]).toString('base64url');
  return {
    pairing_code,
    name: cleanName,
    fingerprint: computeFingerprint(identity.public_key),
    sign_fingerprint: computeFingerprint(identity.sign_public_key),
  };
}

export function acceptPairingCode({ code, name = null } = {}) {
  const trimmed = String(code || '').trim();
  if (!trimmed.startsWith(PAIR_CODE_PREFIX)) {
    throw new Error('配对码格式无效（需以 SS1- 开头）');
  }
  const encoded = trimmed.slice(PAIR_CODE_PREFIX.length);
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) {
    throw new Error('配对码无效或已损坏：包含非法字符');
  }
  const raw = Buffer.from(encoded, 'base64url');
  if (raw.length < 1 + 32 + 32 + 1 + 4) {
    throw new Error('配对码无效或已损坏：长度不足');
  }
  const payload = raw.subarray(0, raw.length - 4);
  const checksum = raw.subarray(raw.length - 4);
  const expectedChecksum = crypto.createHash('sha256').update(payload).digest().subarray(0, 4);
  if (!crypto.timingSafeEqual(checksum, expectedChecksum)) {
    throw new Error('配对码无效或已损坏：校验失败');
  }
  const version = payload[0];
  if (version !== PAIR_CODE_VERSION) {
    throw new Error(`不支持的配对码版本：${version}`);
  }
  const x25519Raw = payload.subarray(1, 33);
  const ed25519Raw = payload.subarray(33, 65);
  const nameLen = payload[65];
  if (payload.length !== 66 + nameLen) {
    throw new Error('配对码无效或已损坏：名称字段长度不匹配');
  }
  const embeddedName = payload.subarray(66).toString('utf8').trim();
  const public_key = Buffer.concat([X25519_SPKI_PREFIX, x25519Raw]).toString('base64');
  const sign_public_key = Buffer.concat([ED25519_SPKI_PREFIX, ed25519Raw]).toString('base64');

  // Validate reconstructed keys before trusting/persisting
  validatePublicKey(public_key, 'x25519');
  validatePublicKey(sign_public_key, 'ed25519');

  const fp = computeFingerprint(public_key);
  const contactName = (name && String(name).trim()) || embeddedName || `device-${fp.slice(0, 4)}`;
  const { added } = manageContacts({
    action: 'add',
    name: contactName,
    public_key,
    sign_public_key,
  });
  const reply = createPairingCode();
  return {
    paired: true,
    mode: 'offline_code',
    contact: added,
    reply_code: reply.pairing_code,
    message: `已自动校验并添加联系人「${added.name}」，无需手动核对指纹。如需对方也添加本机，请将 reply_code 发给对方执行 shuttle_pair(action="accept")。`,
  };
}

// --- SHP1 binary streaming envelope for project archives ---
export const SHP1_MAGIC = Buffer.from('SHP1', 'ascii');
const SHP1_MAX_HEADER = 1024 * 1024; // 1 MB

export function readShp1Header(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size < 8) {
    throw new Error('无效的 SHP1 项目包：文件过短');
  }
  const fd = fs.openSync(filePath, 'r');
  try {
    const prefix = Buffer.alloc(8);
    fs.readSync(fd, prefix, 0, 8, 0);
    if (!prefix.subarray(0, 4).equals(SHP1_MAGIC)) {
      throw new Error('无效的 SHP1 项目包：魔数不匹配');
    }
    const headerLen = prefix.readUInt32BE(4);
    if (headerLen <= 0 || headerLen > SHP1_MAX_HEADER || 8 + headerLen > stat.size) {
      throw new Error('无效的 SHP1 项目包：头部长度异常');
    }
    const headerBuf = Buffer.alloc(headerLen);
    fs.readSync(fd, headerBuf, 0, headerLen, 8);
    let header;
    try {
      header = JSON.parse(headerBuf.toString('utf8'));
    } catch {
      throw new Error('无效的 SHP1 项目包：头部不是合法 JSON');
    }
    return {
      header,
      bodyStart: 8 + headerLen,
      fileSize: stat.size,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export async function encryptProjectFile({
  inPath,
  outPath,
  encryptTo = null,
  passphrase = null,
  workspaceMode = 'archive',
  plainSha256 = null,
  plainSize = null,
  senderIdentity = null,
}) {
  const identity = senderIdentity || getOrCreateIdentity().identity;
  const stat = fs.statSync(inPath);
  const actualSize = plainSize !== null ? plainSize : stat.size;
  let sha256 = plainSha256;
  if (!sha256) {
    sha256 = await new Promise((resolve, reject) => {
      const h = crypto.createHash('sha256');
      const rs = fs.createReadStream(inPath);
      rs.on('data', (c) => h.update(c));
      rs.on('error', reject);
      rs.on('end', () => resolve(h.digest('hex')));
    });
  }

  let key = null;
  let iv = null;
  let coreHeader = {
    shuttle_blob: 1,
    mode: 'none',
    workspace_mode: workspaceMode,
    plain_sha256: sha256,
    plain_size: actualSize,
  };

  if (encryptTo) {
    const recipientPubKey = validatePublicKey(encryptTo, 'x25519');
    const eph = crypto.generateKeyPairSync('x25519', {
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'der' },
    });
    const ephPrivKey = crypto.createPrivateKey({ key: eph.privateKey, format: 'der', type: 'pkcs8' });
    const shared = crypto.diffieHellman({ privateKey: ephPrivKey, publicKey: recipientPubKey });
    const salt = crypto.randomBytes(16);
    key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, HKDF_INFO, 32));
    iv = crypto.randomBytes(12);
    coreHeader = {
      ...coreHeader,
      mode: 'x25519',
      ephemeral_public_key: eph.publicKey.toString('base64'),
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
    };
  } else if (passphrase) {
    const salt = crypto.randomBytes(16);
    key = crypto.scryptSync(passphrase, salt, 32, SCRYPT_OPTIONS);
    iv = crypto.randomBytes(12);
    coreHeader = {
      ...coreHeader,
      mode: 'passphrase',
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
    };
  }

  const sigFields = signPayloadBytes(Buffer.from(canonicalJson(coreHeader), 'utf8'), identity);
  const fullHeader = { ...coreHeader, ...sigFields };
  const headerBuf = Buffer.from(JSON.stringify(fullHeader), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(headerBuf.length, 0);

  ensureDir(path.dirname(outPath));
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(outPath);
    const inp = fs.createReadStream(inPath);
    out.on('error', reject);
    inp.on('error', reject);

    out.write(SHP1_MAGIC);
    out.write(lenBuf);
    out.write(headerBuf);

    if (key) {
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.on('error', reject);
      cipher.on('end', () => {
        const tag = cipher.getAuthTag();
        out.write(tag);
        out.end();
      });
      out.on('finish', resolve);
      inp.pipe(cipher).pipe(out, { end: false });
    } else {
      out.on('finish', resolve);
      inp.pipe(out);
    }
  });

  return {
    blob_path: outPath,
    encryption_mode: coreHeader.mode,
    size_bytes: fs.statSync(outPath).size,
    plain_sha256: sha256,
  };
}

export async function decryptProjectFile({ inPath, outPath, passphrase = null }) {
  const { header, bodyStart, fileSize } = readShp1Header(inPath);
  if (!header || header.shuttle_blob !== 1) {
    throw new Error('不支持的 SHP1 项目包版本');
  }
  const { sender_public_key, signature, ...coreHeader } = header;
  const signature_status = verifySignature(
    Buffer.from(canonicalJson(coreHeader), 'utf8'),
    sender_public_key,
    signature
  );

  let key = null;
  let iv = null;
  if (header.mode === 'x25519') {
    const { identity } = getOrCreateIdentity();
    try {
      const privKey = crypto.createPrivateKey({
        key: Buffer.from(identity.private_key, 'base64'),
        format: 'der',
        type: 'pkcs8',
      });
      const ephPub = validatePublicKey(header.ephemeral_public_key, 'x25519');
      const shared = crypto.diffieHellman({ privateKey: privKey, publicKey: ephPub });
      const salt = Buffer.from(header.salt, 'base64');
      key = Buffer.from(crypto.hkdfSync('sha256', shared, salt, HKDF_INFO, 32));
      iv = Buffer.from(header.iv, 'base64');
    } catch {
      throw new Error('解密失败：密钥或口令不匹配，或项目包已被篡改');
    }
  } else if (header.mode === 'passphrase') {
    if (!passphrase) {
      throw new Error('解密失败：此项目包使用口令加密，请提供 passphrase');
    }
    try {
      const salt = Buffer.from(header.salt, 'base64');
      key = crypto.scryptSync(passphrase, salt, 32, SCRYPT_OPTIONS);
      iv = Buffer.from(header.iv, 'base64');
    } catch {
      throw new Error('解密失败：口令派生密钥失败');
    }
  } else if (header.mode !== 'none') {
    throw new Error(`解密失败：不支持的项目包加密模式 ${header.mode}`);
  }

  ensureDir(path.dirname(outPath));
  const hash = crypto.createHash('sha256');
  try {
    if (key) {
      if (fileSize - bodyStart < 16) {
        throw new Error('解密失败：密文不完整');
      }
      const tagStart = fileSize - 16;
      const tag = Buffer.alloc(16);
      const fd = fs.openSync(inPath, 'r');
      try {
        fs.readSync(fd, tag, 0, 16, tagStart);
      } finally {
        fs.closeSync(fd);
      }
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);

      await new Promise((resolve, reject) => {
        const inp = fs.createReadStream(inPath, {
          start: bodyStart,
          end: tagStart > bodyStart ? tagStart - 1 : bodyStart - 1,
        });
        const out = fs.createWriteStream(outPath);
        const fail = (err) => {
          inp.destroy();
          out.destroy();
          reject(err);
        };
        inp.on('error', fail);
        decipher.on('error', fail);
        out.on('error', fail);
        decipher.on('data', (chunk) => hash.update(chunk));
        out.on('finish', resolve);
        if (tagStart === bodyStart) {
          inp.destroy();
          try {
            const finalChunk = decipher.final();
            if (finalChunk.length) {
              hash.update(finalChunk);
              out.write(finalChunk);
            }
            out.end();
          } catch (err) {
            fail(err);
          }
        } else {
          inp.pipe(decipher).pipe(out);
        }
      });
    } else {
      await new Promise((resolve, reject) => {
        const inp = fs.createReadStream(inPath, { start: bodyStart });
        const out = fs.createWriteStream(outPath);
        inp.on('error', reject);
        out.on('error', reject);
        inp.on('data', (chunk) => hash.update(chunk));
        out.on('finish', resolve);
        inp.pipe(out);
      });
    }
  } catch (err) {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // ignore
    }
    throw new Error('解密失败：密钥或口令不匹配，或项目包已被篡改');
  }

  const actualSha = hash.digest('hex');
  if (header.plain_sha256 && actualSha !== header.plain_sha256) {
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {
      // ignore
    }
    throw new Error('校验和失败：解密后的项目包与签名哈希不一致');
  }

  return {
    decrypted_path: outPath,
    encryption_mode: header.mode,
    workspace_mode: header.workspace_mode || 'archive',
    plain_sha256: actualSha,
    signature_status,
  };
}


