/**
 * 适配器共享工具：单元格规范化、标识符校验/引用、limit 钳制、端口校验、错误包装。
 */
import type { NormalizedCell } from '../types.js';

export const MAX_JSON_LEN = 1000;
export const MAX_CELL_STRING_LEN = 4000;
export const DEFAULT_SQL_QUERY_MAX_ROWS = 500;
export const DEFAULT_SQL_QUERY_TIMEOUT_MS = 30_000;

export function assertIdent(name: string, label = '标识符'): string {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > 128 ||
    /[\0\r\n]/.test(name)
  ) {
    throw new Error(`非法${label}: ${JSON.stringify(String(name))}（不允许为空、超 128 字符或含 NUL/换行）`);
  }
  return name;
}

export function quoteIdent(name: string, quote: '"' | '`' = '"'): string {
  return quote + assertIdent(name).replaceAll(quote, quote + quote) + quote;
}

export function clampLimit(limit: number, max = 50): number {
  const n = Math.floor(Number(limit));
  if (!Number.isFinite(n) || n < 1) return 1;
  return n > max ? max : n;
}

export function clampOffset(offset?: number): number {
  const n = Math.floor(Number(offset ?? 0));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function escapeLikePattern(kw: string): string {
  return kw.replace(/[%_#]/g, (m) => '#' + m);
}

export function validPort(v: unknown, dflt: number, label: string): number {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 65535) {
    throw new Error(`${label} 连接的端口取值非法：${JSON.stringify(v)}（须为 1-65535 的整数；留空才使用默认端口 ${dflt}）`);
  }
  return n;
}

function truncStr(s: string, maxLen: number): string {
  return maxLen > 0 && s.length > maxLen ? `${s.slice(0, maxLen)}…[截断,共${s.length}字符]` : s;
}

export function normalizeCell(v: unknown, maxStringLen = MAX_CELL_STRING_LEN): NormalizedCell {
  if (v === null || v === undefined) return null;
  const t = typeof v;
  if (t === 'string') return truncStr(v as string, maxStringLen);
  if (t === 'number') {
    const n = v as number;
    return Number.isFinite(n) ? n : String(n);
  }
  if (t === 'boolean') return v as boolean;
  if (t === 'bigint') {
    const b = v as bigint;
    return b >= BigInt(Number.MIN_SAFE_INTEGER) && b <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(b)
      : b.toString();
  }
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? String(v) : v.toISOString();
  if (v instanceof Uint8Array) return `[BLOB ${v.byteLength} bytes]`;
  let s: string;
  try {
    s = JSON.stringify(v, (_k, val) => (typeof val === 'bigint' ? val.toString() : val)) ?? String(v);
  } catch {
    s = String(v);
  }
  return s.length > MAX_JSON_LEN ? `${s.slice(0, MAX_JSON_LEN)}…[已截断]` : s;
}

const STALE_SOCKET_CODES: ReadonlySet<string> = new Set([
  'PROTOCOL_CONNECTION_LOST',
  'EPIPE',
  'ECONNRESET',
  'ECONNABORTED',
  'ENETRESET',
]);

const STALE_RW_CODES: ReadonlySet<string> = new Set([
  'EADDRNOTAVAIL',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
]);

/**
 * 判断异常是否属于“已建池的旧连接失效”（如 macOS 休眠/切网/VPN 重连后的 `read EADDRNOTAVAIL`、
 * 服务端 `wait_timeout` 断开的 `PROTOCOL_CONNECTION_LOST` / `ECONNRESET` / `EPIPE` 等）。
 * 明确排除建连阶段错误（`connect E*`）与 SQL 执行超时，仅用于幂等读操作整池替换后的单次透明重试。
 */
export function isStaleSocketError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; syscall?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code.toUpperCase() : '';
  const syscall = typeof e.syscall === 'string' ? e.syscall.toLowerCase() : '';
  const msg = typeof e.message === 'string' ? e.message : '';

  if (
    code === 'PROTOCOL_SEQUENCE_TIMEOUT' ||
    syscall === 'connect' ||
    /\bconnect\s+E[A-Z0-9_]+\b/i.test(msg) ||
    /Query inactivity timeout|Query read timeout|statement timeout/i.test(msg)
  ) {
    return false;
  }
  if (STALE_SOCKET_CODES.has(code)) return true;
  if (STALE_RW_CODES.has(code) && (syscall === 'read' || syscall === 'write')) return true;
  if (
    /\b(?:read|write)\s+(?:EADDRNOTAVAIL|ECONNRESET|EPIPE|ETIMEDOUT|ECONNABORTED|ENETRESET|EHOSTUNREACH|ENETUNREACH|ENETDOWN)\b/i.test(
      msg,
    ) ||
    /PROTOCOL_CONNECTION_LOST|Connection lost|Connection terminated unexpectedly|closed state/i.test(msg)
  ) {
    return true;
  }
  return false;
}

export function disambiguateColumns(rawNames: string[]): string[] {
  const seen = new Map<string, number>();
  return rawNames.map((name) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name} (${count})`;
  });
}

export function findDuplicateColumnNames(rawNames: string[]): string[] {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const name of rawNames) {
    if (seen.has(name)) dups.add(name);
    else seen.add(name);
  }
  return [...dups];
}

export async function humanize<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`${label}: ${msg}`);
  }
}
