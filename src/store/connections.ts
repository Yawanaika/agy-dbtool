/**
 * connections.json：连接元数据（绝不含密码，自动拆分机密到 secrets.json）。
 */
import * as path from 'node:path';
import type { ConnectionMeta, DbKind, ResolvedConnection } from '../adapters/types.js';
import { SUPPORTED_DB_KINDS } from '../adapters/types.js';
import { readJson, writeJsonAtomic } from './io.js';
import type { GrantStore } from './grants.js';
import type { SecretEntry, SecretsBox } from './secrets.js';

const PASSWORD_KEY = 'password';
const VALID_KINDS: ReadonlySet<string> = new Set(SUPPORTED_DB_KINDS);

export class DuplicateConnectionError extends Error {
  constructor(readonly connId: string) {
    super(`连接已存在: ${connId}`);
    this.name = 'DuplicateConnectionError';
  }
}

export interface ConnectionCreateInput {
  id: string;
  kind: DbKind;
  name?: string;
  url?: string;
  urlUser?: string;
  urlPassword?: string;
  fields?: Record<string, unknown>;
  ssl?: boolean;
}

export interface ConnectionUpdateInput {
  name?: string;
  url?: string;
  urlUser?: string;
  urlPassword?: string;
  fields?: Record<string, unknown>;
  ssl?: boolean;
  clearUrl?: boolean;
}

export interface ConnRecord {
  id: string;
  kind: DbKind;
  name?: string;
  urlSafe?: string;
  fields?: Record<string, unknown>;
  ssl?: boolean;
}

interface ConnectionsFile {
  connections: ConnRecord[];
}

const AUTHORITY_RE = /^((?:jdbc:)?[a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/i;
const SENSITIVE_QS_RE = /([?&](?:password|passwd|pwd|pass|secret|token|access_token|api_key)=)([^&#]*)/gi;
const HAS_REDACTED_QS_RE = /[?&](?:password|passwd|pwd|pass|secret|token|access_token|api_key)=\*\*\*(?=[&#]|$)/i;
const REDACTED_QS_RE = /([?&](password|passwd|pwd|pass|secret|token|access_token|api_key)=)\*\*\*(?=[&#]|$)/gi;

function extractSensitiveQueryParams(url: string): Map<string, string> {
  const out = new Map<string, string>();
  const hashIdx = url.indexOf('#');
  const head = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  if (!head.includes('?')) return out;
  const re = new RegExp(SENSITIVE_QS_RE.source, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(head)) !== null) {
    const key = m[1]!.slice(1, -1).toLowerCase();
    out.set(key, m[2] ?? '');
  }
  return out;
}

function restoreRedactedQueryParams(url: string, secretsUrl?: string): string {
  const hashIdx = url.indexOf('#');
  const head = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const tail = hashIdx >= 0 ? url.slice(hashIdx) : '';
  if (!head.includes('?') || !HAS_REDACTED_QS_RE.test(head)) return url;
  if (secretsUrl === undefined) {
    throw new Error('URL 查询参数含脱敏占位（***）且无已存真实 URL 可回退，请重新输入完整 URL');
  }
  const saved = extractSensitiveQueryParams(secretsUrl);
  let missing = false;
  const restored = head.replace(REDACTED_QS_RE, (_full, prefix: string, rawKey: string) => {
    const val = saved.get(rawKey.toLowerCase());
    if (val === undefined) {
      missing = true;
      return `${prefix}***`;
    }
    return `${prefix}${val}`;
  });
  if (missing) {
    throw new Error('连接 URL 查询参数含脱敏占位（***）且无法与已存凭据合并，请重新输入完整 URL');
  }
  return restored + tail;
}

function redactQueryPasswords(url: string): string {
  const hashIdx = url.indexOf('#');
  const head = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const tail = hashIdx >= 0 ? url.slice(hashIdx) : '';
  if (!head.includes('?')) return url;
  return head.replace(SENSITIVE_QS_RE, '$1***') + tail;
}

export function redactUrl(url: string): string {
  const m = url.match(AUTHORITY_RE);
  let out = url;
  if (m) {
    const authority = m[2] ?? '';
    const at = authority.lastIndexOf('@');
    if (at >= 0) {
      const userinfo = authority.slice(0, at);
      // 使用首个 ':' 分界，避免密码中含未编码 ':' 时前半段明文泄露
      const colon = userinfo.indexOf(':');
      if (colon >= 0) {
        out = m[1] + userinfo.slice(0, colon + 1) + '***@' + authority.slice(at + 1) + url.slice(m[0].length);
      }
    }
  }
  return redactQueryPasswords(out);
}

function injectUserInfo(
  base: string,
  m: RegExpMatchArray,
  urlUser?: string,
  urlPassword?: string,
): string {
  const whole = m[0] ?? '';
  const authority = m[2] ?? '';
  const user = urlUser !== undefined && urlUser !== '' ? encodeURIComponent(urlUser) : undefined;
  const pass = urlPassword !== undefined && urlPassword !== '' ? encodeURIComponent(urlPassword) : undefined;
  if (user === undefined && pass === undefined) return base;
  const at = authority.lastIndexOf('@');
  const oldUserinfo = at >= 0 ? authority.slice(0, at) : '';
  const colon = oldUserinfo.indexOf(':');
  const oldUser = colon >= 0 ? oldUserinfo.slice(0, colon) : oldUserinfo;
  const oldPass = colon >= 0 ? oldUserinfo.slice(colon + 1) : undefined;
  let userinfo: string;
  if (user !== undefined && pass !== undefined) {
    userinfo = `${user}:${pass}`;
  } else if (user !== undefined) {
    userinfo = oldPass !== undefined ? `${user}:${oldPass}` : user;
  } else {
    userinfo = `${oldUser}:${pass}`;
  }
  const hostPart = at >= 0 ? authority.slice(at + 1) : authority;
  return whole.slice(0, whole.length - authority.length) + userinfo + '@' + hostPart + base.slice(whole.length);
}

export function mergeUrlCredentials(opts: {
  url?: string;
  urlUser?: string;
  urlPassword?: string;
  secretsUrl?: string;
}): string | undefined {
  const { urlUser, urlPassword, secretsUrl } = opts;
  let url = opts.url;

  if (url !== undefined && url.includes(':***@')) {
    if (secretsUrl === undefined) {
      throw new Error('URL 中含脱敏占位（***）且无已存真实 URL 可回退，请重新输入完整 URL');
    }
    let merged = false;
    try {
      const sec = new URL(secretsUrl);
      const edit = new URL(url);
      if (sec.host !== '' && edit.host !== '') {
        edit.username = sec.username;
        edit.password = sec.password;
        url = edit.toString();
        merged = true;
      }
    } catch {
      // fall through to AUTHORITY_RE fallback for jdbc: / multi-host URLs
    }
    if (!merged) {
      const secMatch = secretsUrl.match(AUTHORITY_RE);
      const editMatch = url.match(AUTHORITY_RE);
      const secAuth = secMatch?.[2] ?? '';
      const editAuth = editMatch?.[2] ?? '';
      const secAt = secAuth.lastIndexOf('@');
      const editAt = editAuth.lastIndexOf('@');
      if (secMatch && editMatch && secAt >= 0 && editAt >= 0) {
        const secUserinfo = secAuth.slice(0, secAt);
        const editHostPart = editAuth.slice(editAt + 1);
        url = `${editMatch[1]}${secUserinfo}@${editHostPart}${url.slice(editMatch[0].length)}`;
        merged = true;
      }
    }
    if (!merged) {
      throw new Error('连接 URL 含脱敏占位（***）且无法与已存凭据合并，请重新输入完整 URL');
    }
  }

  if (url !== undefined) {
    url = restoreRedactedQueryParams(url, secretsUrl);
  }

  if (urlUser === undefined && urlPassword === undefined) return url;
  const base = url === undefined ? secretsUrl : url;
  if (base === undefined) return undefined;

  let u: URL | undefined;
  try {
    u = new URL(base);
  } catch {
    u = undefined;
  }
  const m = base.match(AUTHORITY_RE);
  if (u === undefined || (u.host === '' && (m?.[2] ?? '') !== '')) {
    if (m === null) throw new Error('连接 URL 无效，无法注入用户名/密码');
    return injectUserInfo(base, m, urlUser, urlPassword);
  }
  if (urlUser !== undefined && urlUser !== '') u.username = urlUser;
  if (urlPassword !== undefined && urlPassword !== '') u.password = urlPassword;
  return u.toString();
}

function splitPassword(fields: Record<string, unknown> | undefined): {
  clean: Record<string, unknown> | undefined;
  password: string | undefined;
} {
  if (!fields || typeof fields[PASSWORD_KEY] !== 'string') {
    return { clean: fields, password: undefined };
  }
  const { [PASSWORD_KEY]: password, ...clean } = fields;
  return { clean, password: password as string };
}

function toMeta(rec: ConnRecord, hasPassword = false): ConnectionMeta {
  const meta: ConnectionMeta = { id: rec.id, kind: rec.kind };
  if (rec.name !== undefined) meta.name = rec.name;
  if (rec.ssl !== undefined) meta.ssl = rec.ssl;
  if (rec.urlSafe !== undefined) {
    meta.safeUrl = rec.urlSafe;
    meta.mode = 'url';
  } else {
    meta.mode = 'fields';
  }
  if (hasPassword) meta.hasPassword = true;
  if (rec.fields) {
    const { host, port, user, database, authDatabase, sslRejectUnauthorized } = rec.fields;
    if (typeof host === 'string') meta.host = host;
    if (typeof port === 'number' || (typeof port === 'string' && /^\d+$/.test(port))) {
      const n = Number(port);
      if (Number.isInteger(n) && n > 0 && n <= 65535) meta.port = n;
    }
    if (typeof user === 'string') meta.user = user;
    if (typeof database === 'string') meta.database = database;
    if (typeof authDatabase === 'string' && authDatabase !== '') meta.authDatabase = authDatabase;
    if (typeof sslRejectUnauthorized === 'boolean') meta.sslRejectUnauthorized = sslRejectUnauthorized;
  }
  return meta;
}

export class ConnectionStore {
  private readonly file: string;

  constructor(
    dir: string,
    private readonly secrets: SecretsBox,
    private readonly grants: GrantStore,
  ) {
    this.file = path.join(dir, 'connections.json');
  }

  private load(): ConnectionsFile {
    return readJson<ConnectionsFile>(this.file, { connections: [] });
  }

  private save(data: ConnectionsFile): void {
    writeJsonAtomic(this.file, data);
  }

  private findRec(data: ConnectionsFile, id: string): ConnRecord | undefined {
    return data.connections.find((c) => c.id === id);
  }

  private hasPassword(id: string): boolean {
    return this.secrets.get(id)?.password !== undefined;
  }

  list(): ConnectionMeta[] {
    return this.load().connections.map((r) => toMeta(r, this.hasPassword(r.id)));
  }

  get(id: string): ConnectionMeta | undefined {
    const rec = this.findRec(this.load(), id);
    return rec ? toMeta(rec, this.hasPassword(id)) : undefined;
  }

  create(input: ConnectionCreateInput): ConnectionMeta {
    if (!VALID_KINDS.has(input.kind)) {
      throw new Error(`不支持的数据库类型: ${String(input.kind)}（支持: ${SUPPORTED_DB_KINDS.join(', ')}）`);
    }
    const data = this.load();
    if (this.findRec(data, input.id)) {
      throw new DuplicateConnectionError(input.id);
    }
    const rec: ConnRecord = { id: input.id, kind: input.kind };
    if (input.name !== undefined) rec.name = input.name;
    if (input.ssl !== undefined) rec.ssl = input.ssl;

    const { clean, password } = splitPassword(input.fields);
    if (clean !== undefined) rec.fields = clean;

    const secretPatch: Record<string, string> = {};
    const finalUrl = mergeUrlCredentials({
      url: input.url,
      urlUser: input.urlUser,
      urlPassword: input.urlPassword,
    });
    if (finalUrl !== undefined) {
      rec.urlSafe = redactUrl(finalUrl);
      secretPatch.url = finalUrl;
    }
    if (password !== undefined) secretPatch.password = password;
    if (Object.keys(secretPatch).length > 0) this.secrets.set(input.id, secretPatch);

    data.connections.push(rec);
    this.save(data);
    return toMeta(rec, this.hasPassword(input.id));
  }

  update(id: string, patch: ConnectionUpdateInput): ConnectionMeta | undefined {
    const data = this.load();
    const rec = this.findRec(data, id);
    if (!rec) return undefined;

    if (patch.name !== undefined) rec.name = patch.name;
    if (patch.ssl !== undefined) rec.ssl = patch.ssl;
    if (patch.fields !== undefined) {
      const { clean, password } = splitPassword(patch.fields);
      rec.fields = clean;
      if (password !== undefined) this.secrets.set(id, { password });
    }
    const finalUrl = mergeUrlCredentials({
      url: patch.url,
      urlUser: patch.urlUser,
      urlPassword: patch.urlPassword,
      secretsUrl: this.secrets.get(id)?.url,
    });
    if (finalUrl !== undefined) {
      rec.urlSafe = redactUrl(finalUrl);
      // 切换为 URL 模式时清除遗留的 fields password，避免 testTarget / hasPassword 混用旧密码
      this.secrets.set(id, { url: finalUrl, password: undefined });
      const tlsOpt =
        typeof patch.fields?.sslRejectUnauthorized === 'boolean'
          ? patch.fields.sslRejectUnauthorized
          : patch.fields === undefined && typeof rec.fields?.sslRejectUnauthorized === 'boolean'
            ? rec.fields.sslRejectUnauthorized
            : undefined;
      if (tlsOpt !== undefined) {
        rec.fields = { sslRejectUnauthorized: tlsOpt };
      } else {
        delete rec.fields;
      }
    }
    if (patch.clearUrl && rec.urlSafe !== undefined) {
      delete rec.urlSafe;
      const secUrl = this.secrets.get(id)?.url;
      if (secUrl !== undefined) {
        try {
          const u = new URL(secUrl);
          if (u.password && this.secrets.get(id)?.password === undefined) {
            this.secrets.set(id, { password: decodeURIComponent(u.password) });
          }
        } catch {
          // ignore
        }
      }
      this.secrets.set(id, { url: undefined });
    }
    this.save(data);
    return toMeta(rec, this.hasPassword(id));
  }

  remove(id: string): boolean {
    const data = this.load();
    const idx = data.connections.findIndex((c) => c.id === id);
    if (idx < 0) return false;
    this.grants.removeConn(id);
    this.secrets.delete(id);
    data.connections.splice(idx, 1);
    this.save(data);
    return true;
  }

  testTarget(id: string): ResolvedConnection {
    const rec = this.findRec(this.load(), id);
    if (!rec) throw new Error(`连接不存在: ${id}`);
    const meta = toMeta(rec, this.secrets.get(id)?.password !== undefined);
    const rc: ResolvedConnection = { meta };
    const sec = this.secrets.get(id);
    if (sec?.url !== undefined) rc.url = sec.url;
    let fields = rec.fields ? { ...rec.fields } : undefined;
    if (sec?.password !== undefined) (fields ??= {}).password = sec.password;
    if (fields !== undefined) rc.fields = fields;
    if (rec.ssl !== undefined) rc.ssl = rec.ssl;
    return rc;
  }

  exportBundle(): { connections: ConnRecord[]; secrets: Record<string, SecretEntry> } {
    const connections = this.load().connections;
    const secrets: Record<string, SecretEntry> = {};
    for (const rec of connections) {
      const sec = this.secrets.get(rec.id);
      if (sec !== undefined) secrets[rec.id] = sec;
    }
    return { connections, secrets };
  }

  importBundle(bundle: { connections: ConnRecord[]; secrets?: Record<string, SecretEntry> }): {
    imported: number;
    skipped: string[];
    errors: { id: string; message: string }[];
  } {
    const result = { imported: 0, skipped: [] as string[], errors: [] as { id: string; message: string }[] };
    for (const rec of bundle.connections) {
      if (
        rec === null ||
        typeof rec !== 'object' ||
        typeof rec.id !== 'string' ||
        rec.id === '' ||
        typeof rec.kind !== 'string' ||
        !VALID_KINDS.has(rec.kind)
      ) {
        result.errors.push({
          id: String((rec as { id?: unknown } | null)?.id ?? ''),
          message: `记录结构非法或数据库类型不支持（支持: ${SUPPORTED_DB_KINDS.join(', ')}）`,
        });
        continue;
      }
      const sec = bundle.secrets?.[rec.id];
      try {
        this.create({
          id: rec.id,
          kind: rec.kind,
          name: rec.name,
          url: sec?.url,
          fields: sec?.password !== undefined ? { ...(rec.fields ?? {}), password: sec.password } : rec.fields,
          ssl: rec.ssl,
        });
        if (sec !== undefined) {
          try {
            // 仅在 bundle 携带 secrets 时合并扩展密钥字段，不先 delete 以免抹除从 rec.fields 拆出的密码
            this.secrets.set(rec.id, sec);
          } catch (secErr) {
            try {
              this.remove(rec.id);
            } catch {
              // best effort rollback
            }
            throw secErr;
          }
        }
        result.imported += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof DuplicateConnectionError) {
          result.skipped.push(rec.id);
        } else {
          result.errors.push({ id: rec.id, message });
        }
      }
    }
    return result;
  }
}
