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

const AUTHORITY_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/i;

export function redactUrl(url: string): string {
  const m = url.match(AUTHORITY_RE);
  if (!m) return url;
  const authority = m[2] ?? '';
  const at = authority.lastIndexOf('@');
  if (at < 0) return url;
  const userinfo = authority.slice(0, at);
  const colon = userinfo.lastIndexOf(':');
  if (colon < 0) return url;
  const redacted = m[1] + userinfo.slice(0, colon + 1) + '***@' + authority.slice(at + 1);
  return redacted + url.slice(m[0].length);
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
  const colon = oldUserinfo.lastIndexOf(':');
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
    try {
      const sec = new URL(secretsUrl);
      const edit = new URL(url);
      if (sec.host === '' || edit.host === '') throw new Error('non-authority');
      edit.username = sec.username;
      edit.password = sec.password;
      url = edit.toString();
    } catch {
      throw new Error('连接 URL 含脱敏占位（***）且无法与已存凭据合并，请重新输入完整 URL');
    }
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
    const { host, port, user, database } = rec.fields;
    if (typeof host === 'string') meta.host = host;
    if (typeof port === 'number' || (typeof port === 'string' && /^\d+$/.test(port))) {
      const n = Number(port);
      if (Number.isInteger(n) && n > 0 && n <= 65535) meta.port = n;
    }
    if (typeof user === 'string') meta.user = user;
    if (typeof database === 'string') meta.database = database;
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
      this.secrets.set(id, { url: finalUrl });
      delete rec.fields;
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
        this.secrets.delete(rec.id);
        try {
          if (sec !== undefined) this.secrets.set(rec.id, sec);
        } catch (secErr) {
          try {
            this.remove(rec.id);
          } catch {
            // best effort rollback
          }
          throw secErr;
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
