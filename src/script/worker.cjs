'use strict';

const vm = require('node:vm');

process.on('message', (msg) => {
  if (!msg || msg.type !== 'run') return;
  runScript(String(msg.code ?? ''), msg.timeoutMs);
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

/**
 * 在沙箱 realm 内部构造 db / console 代理并完成脚本编译、Promise 等待与结果序列化：
 * - 用户代码通过预捕获的沙箱 AsyncFunction 构造器编译为函数体，彻底杜绝模板插值语法逃逸；
 * - 全部 Promise.prototype.then / JSON.stringify / Error 读取都在沙箱内用预捕获原语完成，
 *   宿主侧绝不 await 沙箱 Promise，也绝不读取沙箱对象属性，仅接收原生原始类型参数。
 */
const SANDBOX_BOOTSTRAP = `'use strict';
(function bootstrap(registerReply, dispatchRaw, logRaw, doneRaw, launchKey, userCode) {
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
  const _promiseThen = Promise.prototype.then;
  const _Error = Error;
  const _objFreeze = Object.freeze;
  const _objDefineProperty = Object.defineProperty;
  const _objGetPrototypeOf = Object.getPrototypeOf;
  const _reflectApply = Reflect.apply;
  const _AsyncFunction = _objGetPrototypeOf(async function () {}).constructor;

  const pending = new _Map();
  let reqSeq = 0;
  let settled = false;

  function coerceString(v) {
    if (typeof v === 'string') return v;
    try {
      const s = _String(v);
      return typeof s === 'string' ? s : '';
    } catch {
      return '[Unstringifiable]';
    }
  }

  function safeSerialize(v) {
    if (v === undefined) return 'null';
    try {
      const json = _jsonStringify(v, function replacer(_k, val) {
        return typeof val === 'bigint' ? _String(val) : val;
      });
      return typeof json === 'string' ? json : 'null';
    } catch {
      try {
        const fallback = _jsonStringify(coerceString(v));
        return typeof fallback === 'string' ? fallback : '"[Unserializable]"';
      } catch {
        return '"[Unserializable]"';
      }
    }
  }

  function extractError(err) {
    let name = 'Error';
    let message = '脚本执行失败';
    let code = '';
    try {
      if (err && typeof err === 'object') {
        try {
          if (typeof err.name === 'string') name = err.name;
        } catch {}
        try {
          if (typeof err.message === 'string') message = err.message;
          else message = coerceString(err);
        } catch {
          message = '脚本执行失败';
        }
        try {
          if (typeof err.code === 'string' || typeof err.code === 'number') code = _String(err.code);
        } catch {}
      } else if (err !== undefined) {
        message = coerceString(err);
      }
    } catch {}
    return { name, message, code };
  }

  function finishOk(val) {
    if (settled) return;
    settled = true;
    doneRaw(true, safeSerialize(val), '', '', '');
  }

  function finishErr(err) {
    if (settled) return;
    settled = true;
    const info = extractError(err);
    doneRaw(false, '', info.name, info.message, info.code);
  }

  registerReply(function onReply(reqId, ok, resultJson, errCode, errMsg) {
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
      p.reject(e);
    }
  });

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

  let launched = false;
  _objDefineProperty(globalThis, launchKey, {
    value: function launch() {
      delete globalThis[launchKey];
      if (launched) return;
      launched = true;
      try {
        const fn = new _AsyncFunction('db', 'console', '"use strict";\\n' + userCode);
        const promise = _reflectApply(fn, undefined, [db, consoleBridge]);
        _reflectApply(_promiseThen, promise, [finishOk, finishErr]);
      } catch (syncErr) {
        finishErr(syncErr);
      }
    },
    writable: false,
    enumerable: false,
    configurable: true,
  });
})`;

function runScript(code, timeoutMs) {
  const effectiveTimeout =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : 60000;

  let sandboxReply = null;
  let doneSent = false;

  const cleanup = () => {
    sandboxReply = null;
    process.off('message', onMessage);
  };

  const finishOnce = (msg) => {
    if (doneSent) return;
    doneSent = true;
    cleanup();
    safeSend(msg);
  };

  const onMessage = (msg) => {
    if (!msg || msg.type !== 'dbResult') return;
    if (typeof sandboxReply !== 'function') return;
    try {
      if (msg.ok) {
        const resultJson = msg.result === undefined ? undefined : serializeWithBigInt(msg.result);
        sandboxReply(msg.reqId, true, resultJson, undefined, undefined);
      } else {
        const errCode = msg.error && msg.error.code !== undefined ? String(msg.error.code) : undefined;
        const errMsg = msg.error && msg.error.message !== undefined ? String(msg.error.message) : 'db 调用失败';
        sandboxReply(msg.reqId, false, undefined, errCode, errMsg);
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
    const launchKey = `__agy_launch_${Math.random().toString(36).slice(2)}`;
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
          if (doneSent) return;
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
          if (doneSent) return;
          if (typeof text !== 'string' && typeof text !== 'number') return;
          const safeLevel = level === 'error' ? 'error' : 'log';
          safeSend({ type: 'log', level: safeLevel, text: typeof text === 'string' ? text : `${text}` });
        } catch {
          // never leak host-realm errors into VM
        }
      },
      (ok, resultJson, errName, errMsg, errCode) => {
        try {
          if (doneSent) return;
          if (ok === true) {
            let parsedResult = null;
            if (typeof resultJson === 'string') {
              try {
                parsedResult = JSON.parse(resultJson);
              } catch {
                parsedResult = resultJson;
              }
            }
            finishOnce({ type: 'done', ok: true, result: parsedResult });
            return;
          }
          finishOnce({
            type: 'done',
            ok: false,
            error: {
              name: typeof errName === 'string' && errName !== '' ? errName : 'Error',
              message: typeof errMsg === 'string' && errMsg !== '' ? errMsg : '脚本执行失败',
              code: typeof errCode === 'string' && errCode !== '' ? errCode : undefined,
            },
          });
        } catch {
          finishOnce({
            type: 'done',
            ok: false,
            error: { name: 'Error', message: '脚本执行失败' },
          });
        }
      },
      launchKey,
      code,
    );

    const trigger = new vm.Script(`${launchKey}()`, { filename: 'db-script.js' });
    trigger.runInContext(sandbox, { timeout: effectiveTimeout });
  } catch (e) {
    const isHostTimeout = e instanceof Error && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
    finishOnce({
      type: 'done',
      ok: false,
      error: isHostTimeout
        ? { name: 'Error', message: '脚本执行超时', code: 'SCRIPT_TIMEOUT' }
        : { name: 'Error', message: e instanceof Error ? e.message : '脚本执行失败' },
    });
  }
}
