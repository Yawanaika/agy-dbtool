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
    try {
      return String(v);
    } catch {
      return '[Unserializable]';
    }
  }
}

/**
 * 在沙箱 realm 内部构造 db 与 console 代理函数，并在用户代码运行前捕获全部内建原语，
 * 避免原型污染、宿主 Error 泄露与 Function/Object 原型链逃逸。
 */
const SANDBOX_BOOTSTRAP = `'use strict';
(function bootstrap(registerReply, dispatchRaw, logRaw) {
  const _Map = Map;
  const _mapGet = Map.prototype.get;
  const _mapSet = Map.prototype.set;
  const _mapDelete = Map.prototype.delete;
  const _arrMap = Array.prototype.map;
  const _arrJoin = Array.prototype.join;
  const _jsonStringify = JSON.stringify;
  const _jsonParse = JSON.parse;
  const _String = String;
  const _Promise = Promise;
  const _Error = Error;
  const _objFreeze = Object.freeze;
  const _objDefineProperty = Object.defineProperty;
  const _reflectApply = Reflect.apply;

  const pending = new _Map();
  let reqSeq = 0;

  registerReply(function onReply(reqId, ok, resultJson, errCode, errMsg, errPayloadJson) {
    const p = _reflectApply(_mapGet, pending, [reqId]);
    if (!p) return;
    _reflectApply(_mapDelete, pending, [reqId]);
    if (ok) {
      try {
        p.resolve(resultJson === undefined ? undefined : _jsonParse(resultJson));
      } catch (parseErr) {
        p.reject(parseErr);
      }
    } else {
      const e = new _Error(errMsg || 'db 调用失败');
      if (errCode) e.code = errCode;
      if (errPayloadJson !== undefined) {
        try {
          e.payload = _jsonParse(errPayloadJson);
        } catch {}
      }
      p.reject(e);
    }
  });

  function coerceString(v) {
    if (typeof v === 'string') return v;
    try {
      const s = _String(v);
      return typeof s === 'string' ? s : '';
    } catch {
      return '[Unstringifiable]';
    }
  }

  function makeDbMethod(method) {
    const fn = function dbMethod(statement, params, database) {
      return new _Promise(function executor(resolve, reject) {
        const reqId = ++reqSeq;
        _reflectApply(_mapSet, pending, [reqId, { resolve, reject }]);
        let payload;
        try {
          payload = _jsonStringify(
            [statement, params === undefined ? null : params, database === undefined ? null : database],
            function replacer(_k, val) {
              return typeof val === 'bigint' ? _String(val) : val;
            },
          );
        } catch (serErr) {
          _reflectApply(_mapDelete, pending, [reqId]);
          reject(serErr);
          return;
        }
        if (typeof payload !== 'string') {
          _reflectApply(_mapDelete, pending, [reqId]);
          reject(new _Error('参数序列化失败'));
          return;
        }
        dispatchRaw(reqId, method, payload);
      });
    };
    return _objFreeze(fn);
  }

  function fmt(v) {
    if (typeof v === 'string') return v;
    try {
      const json = _jsonStringify(v, function replacer(_k, val) {
        return typeof val === 'bigint' ? _String(val) : val;
      });
      if (typeof json === 'string') return json;
    } catch {}
    return coerceString(v);
  }

  function formatArgs(args) {
    let text = '';
    try {
      const mapped = _reflectApply(_arrMap, args, [fmt]);
      text = coerceString(_reflectApply(_arrJoin, mapped, [' ']));
    } catch {
      let out = '';
      for (let i = 0; i < args.length; i += 1) {
        if (i > 0) out += ' ';
        out += fmt(args[i]);
      }
      text = out;
    }
    return text;
  }

  const db = _objFreeze({
    query: makeDbMethod('query'),
    execute: makeDbMethod('execute'),
  });

  const consoleBridge = _objFreeze({
    log: _objFreeze(function log() {
      logRaw('log', formatArgs(arguments));
    }),
    error: _objFreeze(function error() {
      logRaw('error', formatArgs(arguments));
    }),
  });

  _objDefineProperty(globalThis, 'db', {
    value: db,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  _objDefineProperty(globalThis, 'console', {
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
    try {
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
    } catch {
      // ignore sandbox reply errors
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
        try {
          if (sandboxReply === null && typeof cb === 'function') {
            sandboxReply = cb;
          }
        } catch {
          // never leak host-realm errors into VM
        }
      },
      (reqId, method, argsJson) => {
        try {
          if (typeof reqId !== 'number' || !Number.isFinite(reqId)) return;
          if (method !== 'query' && method !== 'execute') return;
          if (typeof argsJson !== 'string') return;
          let parsedArgs = [];
          try {
            const decoded = JSON.parse(argsJson);
            if (Array.isArray(decoded)) parsedArgs = decoded;
          } catch {
            parsedArgs = [];
          }
          safeSend({ type: 'db', reqId, method, args: parsedArgs });
        } catch {
          // never leak host-realm errors into VM
        }
      },
      (level, text) => {
        try {
          if (typeof text !== 'string' && typeof text !== 'number') return;
          const safeLevel = level === 'error' ? 'error' : 'log';
          safeSend({ type: 'log', level: safeLevel, text: typeof text === 'string' ? text : `${text}` });
        } catch {
          // never leak host-realm errors into VM
        }
      },
    );

    const script = new vm.Script(`'use strict';\n(async () => {\n${code}\n})()`, { filename: 'db-script.js' });
    const result = await script.runInContext(sandbox, { timeout: 60000 });
    safeSend({ type: 'done', ok: true, result: safeClone(result) });
  } catch (e) {
    let name = 'Error';
    let message = '脚本执行失败';
    let errCode;
    let payload;
    try {
      if (e && typeof e === 'object') {
        if (typeof e.name === 'string') name = e.name;
        if (typeof e.message === 'string') message = e.message;
        else message = safeClone(e);
        if (e.code !== undefined) errCode = typeof e.code === 'string' || typeof e.code === 'number' ? `${e.code}` : undefined;
        if (e.payload !== undefined) payload = safeClone(e.payload);
      } else {
        message = typeof e === 'string' || typeof e === 'number' ? `${e}` : String(safeClone(e));
      }
    } catch {
      // keep fallback error fields
    }
    safeSend({
      type: 'done',
      ok: false,
      error: {
        name,
        message: typeof message === 'string' ? message : '脚本执行失败',
        code: errCode,
        payload,
      },
    });
  } finally {
    sandboxReply = null;
    process.off('message', onMessage);
  }
}
