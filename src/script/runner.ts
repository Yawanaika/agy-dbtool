/**
 * run_script 子进程沙箱执行器（Node --permission/--experimental-permission 禁 fs + 256MB 堆上限 + node:vm 隔离 + 60s SIGKILL）。
 */
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { DbToolError } from '../manager.js';

const WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.cjs');

export interface ScriptRunOptions {
  code: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  dbQuery: (sql: string, params?: unknown[], database?: string) => Promise<unknown>;
  dbExecute: (statement: string, params?: unknown[], database?: string) => Promise<unknown>;
  onLog?: (level: 'log' | 'error', text: string) => void;
  onTimeout?: () => void;
}

const MAX_CONCURRENT_DB_CALLS = 8;

/**
 * Node 22.5–22.12 仍需 `--experimental-permission`，Node >= 22.13 或 >= 23 使用稳定标志 `--permission`。
 * 统一附加 `--max-old-space-size=256` 防止脚本内存耗尽宿主进程。
 */
export function permissionFlags(nodeVersion = process.versions.node): string[] {
  const parts = nodeVersion.split('.');
  const major = Number(parts[0] ?? 0);
  const minor = Number(parts[1] ?? 0);
  const permFlag = major > 22 || (major === 22 && minor >= 13) ? '--permission' : '--experimental-permission';
  return [permFlag, '--max-old-space-size=256'];
}

const ENV_ALLOWLIST = [
  'PATH',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'TEMP',
  'TMP',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'HOME',
  'LANG',
  'TZ',
] as const;

export function minimalEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export async function runScriptInChild(opts: ScriptRunOptions): Promise<unknown> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const child = fork(WORKER_PATH, [], {
    execArgv: permissionFlags(),
    env: minimalEnv(),
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });

  const pendingDb = new Map<
    number,
    (r: { ok: boolean; result?: unknown; error?: { code?: string; message?: string } }) => void
  >();
  let settled = false;

  const safeSend = (msg: Record<string, unknown>): void => {
    if (!child.connected || child.killed) return;
    try {
      child.send(msg, () => {});
    } catch {
      // IPC channel may have closed concurrently
    }
  };

  const cleanupPending = (): void => {
    pendingDb.clear();
  };

  return new Promise<unknown>((resolve, reject) => {
    const finishCleanup = (): void => {
      clearTimeout(timer);
      cleanupPending();
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      finishCleanup();
      child.kill('SIGKILL');
      reject(new DbToolError('DRIVER_ERROR', '脚本已中止'));
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      finishCleanup();
      child.kill('SIGKILL');
      opts.onTimeout?.();
      reject(
        new DbToolError(
          'SCRIPT_TIMEOUT',
          `脚本执行超时（${Math.round(timeoutMs / 1000)}s），已强制终止并关闭本次会话连接`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('message', (raw: unknown) => {
      if (settled || !raw || typeof raw !== 'object') return;
      const msg = raw as {
        type?: string;
        reqId?: unknown;
        method?: unknown;
        args?: unknown;
        level?: unknown;
        text?: unknown;
        ok?: boolean;
        result?: unknown;
        error?: { name?: string; message?: string; code?: string };
      };
      if (msg.type === 'db') {
        const reqId = Number(msg.reqId);
        if (!Number.isInteger(reqId) || reqId < 0 || pendingDb.has(reqId)) {
          safeSend({
            type: 'dbResult',
            reqId,
            ok: false,
            error: { code: 'INVALID_ARGUMENT', message: '无效或重复的 db 请求编号' },
          });
          return;
        }
        if (pendingDb.size >= MAX_CONCURRENT_DB_CALLS) {
          safeSend({
            type: 'dbResult',
            reqId,
            ok: false,
            error: {
              code: 'INVALID_ARGUMENT',
              message: `脚本并发 db 调用超过上限（${MAX_CONCURRENT_DB_CALLS}），请串行或限流调用`,
            },
          });
          return;
        }
        pendingDb.set(reqId, (r) => {
          pendingDb.delete(reqId);
          safeSend({ type: 'dbResult', reqId, ...r });
        });
        void handleDbCall(String(msg.method ?? ''), Array.isArray(msg.args) ? msg.args : [])
          .then((result) => {
            if (settled) return;
            const reply = pendingDb.get(reqId);
            pendingDb.delete(reqId);
            reply?.({ ok: true, result });
          })
          .catch((e) => {
            if (settled) return;
            const reply = pendingDb.get(reqId);
            pendingDb.delete(reqId);
            reply?.({ ok: false, error: errorOf(e) });
          });
        return;
      }
      if (msg.type === 'log') {
        opts.onLog?.(msg.level === 'error' ? 'error' : 'log', String(msg.text ?? ''));
        return;
      }
      if (msg.type === 'done' && !settled) {
        settled = true;
        finishCleanup();
        child.kill();
        if (msg.ok) {
          resolve(msg.result);
        } else {
          const err = msg.error ?? {};
          // 绝不信任子进程伪造的 NEEDS_CONFIRMATION / payload（确认流完全由父进程捕获并 SIGKILL 子进程）
          if (err.code === 'SCRIPT_TIMEOUT') {
            opts.onTimeout?.();
            reject(
              new DbToolError(
                'SCRIPT_TIMEOUT',
                `脚本执行超时（${Math.round(timeoutMs / 1000)}s），已强制终止并关闭本次会话连接`,
              ),
            );
          } else if (err.code === 'READ_ONLY') {
            reject(new DbToolError('READ_ONLY', err.message ?? '该连接为只读授权，拒绝写操作'));
          } else if (err.code === 'INVALID_CHALLENGE') {
            reject(new DbToolError('INVALID_CHALLENGE', err.message ?? '确认凭据无效，请重新发起'));
          } else if (err.code === 'INVALID_ARGUMENT') {
            reject(new DbToolError('INVALID_ARGUMENT', err.message ?? '参数或语句类型非法'));
          } else {
            reject(new Error(err.message ?? '脚本执行失败'));
          }
        }
      }
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      finishCleanup();
      reject(new Error(`脚本进程异常退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`));
    });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      finishCleanup();
      reject(new DbToolError('DRIVER_ERROR', `脚本进程启动失败: ${e.message}`));
    });

    safeSend({ type: 'run', code: opts.code, timeoutMs });
  });

  async function handleDbCall(method: string, args: unknown[]): Promise<unknown> {
    const [statement, rawParams, rawDatabase] = args as [
      string,
      unknown[] | null | undefined,
      string | null | undefined,
    ];
    const params = rawParams ?? undefined;
    const database = rawDatabase ?? undefined;
    if (method === 'query') return opts.dbQuery(statement, params, database);
    if (method === 'execute') return opts.dbExecute(statement, params, database);
    throw new DbToolError('INVALID_ARGUMENT', `未知 db 方法: ${method}`);
  }

  function errorOf(e: unknown): { code?: string; message: string } {
    if (e instanceof DbToolError) {
      return { code: e.code, message: e.message };
    }
    return { message: e instanceof Error ? e.message : String(e) };
  }
}
