'use strict';

const vm = require('node:vm');

process.on('message', (msg) => {
  if (!msg || msg.type !== 'run') return;
  runScript(String(msg.code ?? ''));
});

function safeSend(msg) {
  if (!process.connected || typeof process.send !== 'function') return;
  try {
    process.send(msg);
  } catch {
    // ignore IPC errors during shutdown
  }
}

function serializeWithBigInt(v) {
  return JSON.stringify(v, (_k, val) => (typeof val === 'bigint' ? val.toString() : val));
}

function safeClone(v) {
  if (v === undefined) return null;
  try {
    const json = serializeWithBigInt(v);
    return json === undefined ? null : JSON.parse(json);
  } catch {
    return String(v);
  }
}

/**
 * 在沙箱 realm 内部构造 db 与 console 代理函数，避免暴露宿主 Function / Object 原型链
 * （防止 db.query.constructor.constructor('return process')() 等逃逸）。
 */
const SANDBOX_BOOTSTRAP = `'use strict';
(function bootstrap(registerReply, dispatchRaw, logRaw) {
  const pending = new Map();
  let reqSeq = 0;

  registerReply(function onReply(reqId, ok, resultJson, errCode, errMsg, errPayloadJson) {
    const p = pending.get(reqId);
    if (!p) return;
    pending.delete(reqId);
    if (ok) {
      p.resolve(resultJson === undefined ? undefined : JSON.parse(resultJson));
    } else {
      const e = new Error(errMsg || 'db 调用失败');
      if (errCode) e.code = errCode;
      if (errPayloadJson !== undefined) {
        try {
          e.payload = JSON.parse(errPayloadJson);
        } catch {}
      }
      p.reject(e);
    }
  });

  function makeDbMethod(method) {
    const fn = function dbMethod(statement, params, database) {
      return new Promise(function executor(resolve, reject) {
        const reqId = ++reqSeq;
        pending.set(reqId, { resolve, reject });
        const payload = JSON.stringify(
          [statement, params === undefined ? null : params, database === undefined ? null : database],
          function replacer(_k, val) {
            return typeof val === 'bigint' ? val.toString() : val;
          },
        );
        dispatchRaw(reqId, method, payload);
      });
    };
    return Object.freeze(fn);
  }

  function fmt(v) {
    if (typeof v === 'string') return v;
    try {
      return JSON.stringify(v, function replacer(_k, val) {
        return typeof val === 'bigint' ? val.toString() : val;
      });
    } catch {
      return String(v);
    }
  }

  const db = Object.freeze({
    query: makeDbMethod('query'),
    execute: makeDbMethod('execute'),
  });

  const consoleBridge = Object.freeze({
    log: Object.freeze(function log(...args) {
      logRaw('log', args.map(fmt).join(' '));
    }),
    error: Object.freeze(function error(...args) {
      logRaw('error', args.map(fmt).join(' '));
    }),
  });

  Object.defineProperty(globalThis, 'db', {
    value: db,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(globalThis, 'console', {
    value: consoleBridge,
    writable: false,
    enumerable: true,
    configurable: false,
  });
})`;

async function runScript(code) {
  let sandboxReply = null;

  const onMessage = (msg) => {
    if (!msg || msg.type !== 'dbResult') return;
    if (typeof sandboxReply !== 'function') return;
    if (msg.ok) {
      const resultJson = msg.result === undefined ? undefined : serializeWithBigInt(msg.result);
      sandboxReply(msg.reqId, true, resultJson, undefined, undefined, undefined);
    } else {
      const errCode = msg.error && msg.error.code !== undefined ? String(msg.error.code) : undefined;
      const errMsg = msg.error && msg.error.message !== undefined ? String(msg.error.message) : 'db 调用失败';
      const errPayloadJson =
        msg.error && msg.error.payload !== undefined ? serializeWithBigInt(msg.error.payload) : undefined;
      sandboxReply(msg.reqId, false, undefined, errCode, errMsg, errPayloadJson);
    }
  };
  process.on('message', onMessage);

  try {
    const sandbox = vm.createContext(Object.create(null), {
      codeGeneration: { strings: true, wasm: false },
    });

    const bootstrapFn = vm.runInContext(SANDBOX_BOOTSTRAP, sandbox, { filename: 'db-sandbox-bootstrap.js' });
    bootstrapFn(
      (cb) => {
        sandboxReply = cb;
      },
      (reqId, method, argsJson) => {
        let parsedArgs = [];
        try {
          const decoded = JSON.parse(String(argsJson));
          if (Array.isArray(decoded)) parsedArgs = decoded;
        } catch {
          parsedArgs = [];
        }
        safeSend({ type: 'db', reqId: Number(reqId), method: String(method), args: parsedArgs });
      },
      (level, text) => {
        safeSend({ type: 'log', level: level === 'error' ? 'error' : 'log', text: String(text) });
      },
    );

    const script = new vm.Script(`'use strict';\n(async () => {\n${code}\n})()`, { filename: 'db-script.js' });
    const result = await script.runInContext(sandbox, { timeout: 60000 });
    safeSend({ type: 'done', ok: true, result: safeClone(result) });
  } catch (e) {
    safeSend({
      type: 'done',
      ok: false,
      error: {
        name: e && typeof e === 'object' && typeof e.name === 'string' ? e.name : 'Error',
        message: e && typeof e === 'object' && typeof e.message === 'string' ? e.message : String(e),
        code: e && typeof e === 'object' && e.code !== undefined ? String(e.code) : undefined,
        payload: e && typeof e === 'object' && e.payload !== undefined ? safeClone(e.payload) : undefined,
      },
    });
  } finally {
    sandboxReply = null;
    process.off('message', onMessage);
  }
}
