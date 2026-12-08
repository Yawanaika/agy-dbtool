/**
 * run_script 子进程沙箱执行器（Node --permission 禁 fs + node:vm 隔离 + 60s SIGKILL）。
 */
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { DbToolError } from '../manager.js';

const WORKER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.cjs');

export interface ScriptRunOptions {
  code: string;
  timeoutMs?: number;
  dbQuery: (sql: string, params?: unknown[], database?: string) => Promise<unknown>;
  dbExecute: (statement: string, params?: unknown[], database?: string) => Promise<unknown>;
  onLog?: (level: 'log' | 'error', text: string) => void;
  onTimeout?: () => void;
}

function permissionFlags(): string[] {
  const major = Number(process.versions.node.split('.')[0]);
  return major >= 22 ? ['--permission'] : ['--experimental-permission'];
}

const ENV_ALLOWLIST = [
  'PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT',
  'USERPROFILE', 'HOME', 'LANG', 'TZ',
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
    (r: { ok: boolean; result?: unknown; error?: { code?: string; message?: string; payload?: unknown } }) => void
  >();
  let settled = false;

  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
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

    child.on('message', (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as {
        type?: string;
        reqId?: unknown;
        method?: unknown;
        args?: unknown;
        level?: unknown;
        text?: unknown;
        ok?: boolean;
        result?: unknown;
        error?: { name?: string; message?: string; code?: string; payload?: unknown };
      };
      if (msg.type === 'db') {
        const reqId = Number(msg.reqId);
        pendingDb.set(reqId, (r) => {
          child.send({ type: 'dbResult', reqId, ...r }, () => {});
        });
        void handleDbCall(String(msg.method ?? ''), Array.isArray(msg.args) ? msg.args : [])
          .then((result) => pendingDb.get(reqId)?.({ ok: true, result }))
          .catch((e) => pendingDb.get(reqId)?.({ ok: false, error: errorOf(e) }));
        return;
      }
      if (msg.type === 'log') {
        opts.onLog?.(msg.level === 'error' ? 'error' : 'log', String(msg.text ?? ''));
        return;
      }
      if (msg.type === 'done' && !settled) {
        settled = true;
        clearTimeout(timer);
        child.kill();
        if (msg.ok) {
          resolve(msg.result);
        } else {
          const err = msg.error ?? {};
          if (err.code === 'NEEDS_CONFIRMATION' && err.payload) {
            reject(new DbToolError('NEEDS_CONFIRMATION', JSON.stringify(err.payload)));
          } else if (err.code === 'SCRIPT_TIMEOUT') {
            reject(new DbToolError('SCRIPT_TIMEOUT', err.message ?? '脚本执行超时'));
          } else if (err.code === 'READ_ONLY') {
            reject(new DbToolError('READ_ONLY', err.message ?? '该连接为只读授权，拒绝写操作'));
          } else {
            reject(new Error(err.message ?? '脚本执行失败'));
          }
        }
      }
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`脚本进程异常退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`));
    });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new DbToolError('DRIVER_ERROR', `脚本进程启动失败: ${e.message}`));
    });

    child.send({ type: 'run', code: opts.code }, () => {});
  });

  async function handleDbCall(method: string, args: unknown[]): Promise<unknown> {
    const [statement, rawParams, rawDatabase] = args as [string, unknown[] | null | undefined, string | null | undefined];
    const params = rawParams ?? undefined;
    const database = rawDatabase ?? undefined;
    if (method === 'query') return opts.dbQuery(statement, params, database);
    if (method === 'execute') return opts.dbExecute(statement, params, database);
    throw new DbToolError('INVALID_ARGUMENT', `未知 db 方法: ${method}`);
  }

  function errorOf(e: unknown): { code?: string; message: string; payload?: unknown } {
    if (e instanceof DbToolError) {
      if (e.code === 'NEEDS_CONFIRMATION') {
        let payload: unknown;
        try {
          payload = JSON.parse(e.message);
        } catch {
          payload = undefined;
        }
        return { code: e.code, message: e.message, payload };
      }
      return { code: e.code, message: e.message };
    }
    return { message: e instanceof Error ? e.message : String(e) };
  }
}
