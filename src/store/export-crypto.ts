/**
 * 连接导出/导入的口令加解密（委托 agy-plugin-kit/vault scrypt-v2 + AES-256-GCM），
 * 同时保持对旧版 { v: 1, kdf: 'scrypt', data } 导出包的向后兼容解密。
 */
import { createDecipheriv, scryptSync } from 'node:crypto';
import { decryptExportBundle, encryptExportBundle } from 'agy-plugin-kit/vault';

export const DECRYPT_FAIL_MESSAGE = '口令错误或文件已损坏';
export const EXPORT_FORMAT = 'agy-dbtool-export-v1';

interface LegacyEncryptedBox {
  v: number;
  kdf: string;
  salt: string;
  iv: string;
  tag: string;
  data: string;
}

function assertPassphrase(passphrase: unknown): asserts passphrase is string {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('口令必须为非空字符串');
  }
}

export function encryptPayload(plain: unknown, passphrase: string): string {
  assertPassphrase(passphrase);
  const bundle = encryptExportBundle(plain, passphrase, {
    format: EXPORT_FORMAT,
    minPassphraseLength: 1,
  });
  return JSON.stringify(bundle);
}

function isLegacyEncryptedBox(x: unknown): x is LegacyEncryptedBox {
  if (x === null || typeof x !== 'object') return false;
  const b = x as Record<string, unknown>;
  return (
    b.v === 1 &&
    b.kdf === 'scrypt' &&
    typeof b.salt === 'string' &&
    typeof b.iv === 'string' &&
    typeof b.tag === 'string' &&
    typeof b.data === 'string'
  );
}

function decryptLegacyBox(box: LegacyEncryptedBox, passphrase: string): unknown {
  const salt = Buffer.from(box.salt, 'base64');
  const iv = Buffer.from(box.iv, 'base64');
  const tag = Buffer.from(box.tag, 'base64');
  const data = Buffer.from(box.data, 'base64');
  if (iv.length !== 12 || tag.length !== 16 || salt.length === 0) {
    throw new Error('长度非法');
  }
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

export function decryptPayload(encryptedJson: string, passphrase: string): unknown {
  assertPassphrase(passphrase);
  try {
    const parsed: unknown = JSON.parse(encryptedJson);
    if (isLegacyEncryptedBox(parsed)) {
      return decryptLegacyBox(parsed, passphrase);
    }
    return decryptExportBundle(parsed, passphrase, {
      expectedFormat: EXPORT_FORMAT,
    });
  } catch (err) {
    throw new Error(DECRYPT_FAIL_MESSAGE, { cause: err });
  }
}
