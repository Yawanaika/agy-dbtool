/**
 * 连接测试反馈：短版本压缩 + 可操作的中文错误翻译（核心 5 库）。
 */
import type { DbKind } from './types.js';

export function conciseServerInfo(kind: DbKind, raw: string): string {
  const s = String(raw ?? '').trim();
  if (s === '') return s;
  if (kind === 'postgresql') {
    return (s.split('(')[0] ?? s).trim() || s;
  }
  return s;
}

function extractHostPort(raw: string): string | undefined {
  return /((?:\d{1,3}(?:\.\d{1,3}){3}|\[[\w:]+\]|[\w.-]+):\d{2,5})/.exec(raw)?.[1];
}

export function friendlyConnectError(kind: DbKind, err: unknown): string | null {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  if (!raw) return null;

  const target = extractHostPort(raw);
  if (/ECONNREFUSED/.test(raw)) {
    return `连接被拒绝：${target ?? '目标端口'} 无服务在监听，请确认数据库已启动、主机与端口正确（ECONNREFUSED）`;
  }
  if (/ENOTFOUND/.test(raw)) {
    const host = /getaddrinfo ([\w.-]+)/i.exec(raw)?.[1] ?? target?.split(':')[0];
    return `主机名无法解析：${host ?? ''}，请检查拼写与 DNS（ENOTFOUND）`;
  }
  if (/ETIMEDOUT/.test(raw) || /connection timeout/i.test(raw) || /Server selection timed out/i.test(raw)) {
    return '连接超时：主机不可达或端口被防火墙拦截（ETIMEDOUT）';
  }
  if (/ECONNRESET/.test(raw)) {
    return '连接被重置：网络中断或服务端主动断开（ECONNRESET）';
  }
  if (/EADDRNOTAVAIL/.test(raw)) {
    return '本地网络地址不可用：常见于休眠唤醒、切网、VPN 重连或本机临时端口耗尽导致连接失效，请确认网络后重试（EADDRNOTAVAIL）';
  }
  if (/ECONNABORTED|ENETRESET/.test(raw)) {
    return '连接被中断：网络波动或休眠导致套接字断开，请重试（ECONNABORTED）';
  }
  if (/EHOSTUNREACH|ENETUNREACH|ENETDOWN/.test(raw)) {
    return '网络不可达：请检查本机网络与防火墙（EHOSTUNREACH）';
  }

  switch (kind) {
    case 'mysql':
      if (/Access denied for user/i.test(raw)) return '用户名或密码错误（MySQL Access denied）';
      if (/Unknown database/i.test(raw)) return '数据库不存在（MySQL Unknown database）';
      if (/does not support authentication/i.test(raw)) {
        return '客户端与服务端认证插件不兼容：可在服务端为该账号改用 mysql_native_password，或升级服务端（MySQL 1251）';
      }
      break;
    case 'postgresql':
      if (/password authentication failed|28P01/.test(raw)) return '用户名或密码错误（PostgreSQL 28P01）';
      if (/does not exist|3D000/.test(raw) && /database/i.test(raw)) return '数据库不存在（PostgreSQL 3D000）';
      if (/role "[^"]+" does not exist|28000/.test(raw)) return '角色不存在或认证配置错误（PostgreSQL 28000）';
      if (/57P03|the database system is starting/i.test(raw)) {
        return '数据库暂不可用：正在启动或恢复中，稍后重试（PostgreSQL 57P03）';
      }
      break;
    case 'mongodb':
      if (/AuthenticationFailed|auth(entication)? failed/i.test(raw)) {
        return '认证失败：用户名、密码或认证库（authSource）不对（MongoDB）';
      }
      break;
    case 'redis':
      if (/NOAUTH|WRONGPASS|invalid password/i.test(raw)) {
        return '认证失败：密码不对，或连接串缺少密码而服务端开启了 requirepass/ACL（Redis）';
      }
      break;
    case 'sqlite':
      if (/unable to open database file/i.test(raw)) {
        return '无法打开数据库文件：请检查文件路径存在且进程有读写权限（SQLite）';
      }
      break;
  }

  if (/self.signed certificate|certificate verify failed|unable to verify|TLS|SSL/i.test(raw)) {
    return `TLS/证书校验失败：证书不受信任或主机名不匹配，请核对证书/加密参数（${raw.slice(0, 60).trim()}）`;
  }
  return null;
}
