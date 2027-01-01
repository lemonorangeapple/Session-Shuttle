import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export const COMPRESS_THRESHOLD = 1024 * 1024; // 1 MB
const HKDF_INFO = Buffer.from('session-shuttle-v1', 'utf8');
const SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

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
function getContactsPath() {
  return path.join(getShuttleHome(), 'contacts.json');
}

export function loadContacts() {
  const p = getContactsPath();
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

export function saveContacts(contacts) {
  const p = getContactsPath();
  ensureDir(path.dirname(p));
  fs.writeFileSync(p, JSON.stringify(contacts, null, 2), 'utf8');
}

export function manageContacts({ action, name, public_key, sign_public_key }) {
  const contacts = loadContacts();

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
    saveContacts(contacts);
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
    saveContacts(contacts);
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
