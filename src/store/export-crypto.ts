/**
 * 连接导出/导入的口令加解密（scrypt + AES-256-GCM）。
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

export const DECRYPT_FAIL_MESSAGE = '口令错误或文件已损坏';

interface EncryptedBox {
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
  const salt = randomBytes(16);
  const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(plain), 'utf8'), cipher.final()]);
  const box: EncryptedBox = {
    v: 1,
    kdf: 'scrypt',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return JSON.stringify(box);
}

function isEncryptedBox(x: unknown): x is EncryptedBox {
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

export function decryptPayload(encryptedJson: string, passphrase: string): unknown {
  assertPassphrase(passphrase);
  try {
    const box: unknown = JSON.parse(encryptedJson);
    if (!isEncryptedBox(box)) throw new Error('结构非法');
    const salt = Buffer.from(box.salt, 'base64');
    const iv = Buffer.from(box.iv, 'base64');
    const tag = Buffer.from(box.tag, 'base64');
    const data = Buffer.from(box.data, 'base64');
    if (iv.length !== 12 || tag.length !== 16 || salt.length === 0) throw new Error('长度非法');
    const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  } catch (err) {
    throw new Error(DECRYPT_FAIL_MESSAGE, { cause: err });
  }
}
