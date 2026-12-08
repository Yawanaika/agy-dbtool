/**
 * 数据浏览字段筛选（Navicat「Filter & Sort」对齐）：条件解析 + 跨方言 WHERE 构造。
 */
import { assertIdent, escapeLikePattern } from './common.js';

export interface BrowseFilter {
  column: string;
  op: string;
  value?: string;
  value2?: string;
}

const OPS: ReadonlySet<string> = new Set([
  'eq', 'ne', 'lt', 'le', 'gt', 'ge',
  'contains', 'not_contains',
  'begin_with', 'not_begin_with', 'end_with', 'not_end_with',
  'is_null', 'is_not_null', 'is_empty', 'is_not_empty',
  'between', 'not_between', 'in', 'not_in',
]);

const VALUELESS_OPS: ReadonlySet<string> = new Set(['is_null', 'is_not_null', 'is_empty', 'is_not_empty']);
const TWO_VALUE_OPS: ReadonlySet<string> = new Set(['between', 'not_between']);
const LIST_OPS: ReadonlySet<string> = new Set(['in', 'not_in']);

const MAX_FILTERS = 8;
const MAX_VALUE_LEN = 512;
const MAX_LIST_ITEMS = 100;

export function normalizeFilterLogic(raw: unknown): 'and' | 'or' {
  return raw === 'or' ? 'or' : 'and';
}

function valueOf(raw: unknown, label: string): string {
  if (raw == null || typeof raw === 'object') throw new Error(`筛选${label}必须是字符串`);
  const s = String(raw);
  if (s.length === 0) throw new Error(`筛选${label}不能为空`);
  if (s.length > MAX_VALUE_LEN) throw new Error(`筛选${label}超过 ${MAX_VALUE_LEN} 字符上限`);
  return s;
}

export function parseBrowseFilters(raw: unknown): BrowseFilter[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error('筛选条件必须是数组');
  if (raw.length > MAX_FILTERS) throw new Error(`筛选条件超过 ${MAX_FILTERS} 个上限`);
  const out: BrowseFilter[] = [];
  for (const item of raw) {
    if (item == null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('筛选条件必须是 {column, op, value} 对象');
    }
    const rec = item as Record<string, unknown>;
    const column = assertIdent(typeof rec.column === 'string' ? rec.column : String(rec.column ?? ''), '筛选字段名');
    const op = typeof rec.op === 'string' ? rec.op : '';
    if (!OPS.has(op)) throw new Error(`未知筛选操作符: ${JSON.stringify(op)}`);
    const f: BrowseFilter = { column, op };
    if (!VALUELESS_OPS.has(op)) {
      f.value = valueOf(rec.value, '值');
      if (TWO_VALUE_OPS.has(op)) f.value2 = valueOf(rec.value2, '上界值');
      if (LIST_OPS.has(op) && f.value.split(',').filter((s) => s.trim() !== '').length > MAX_LIST_ITEMS) {
        throw new Error(`筛选列表超过 ${MAX_LIST_ITEMS} 个值上限`);
      }
    }
    out.push(f);
  }
  return out;
}

export interface FilterDialect {
  quote(col: string): string;
  text(colSql: string): string;
  like(textCol: string, paramSql: string, neg?: boolean): string;
  param(i: number): string;
}

const LIKE_ESC = " ESCAPE '#'";

export function bareLikeDialect(
  quote: (c: string) => string,
  param: (i: number) => string,
  cast?: (c: string) => string,
): FilterDialect {
  return {
    quote,
    text: cast ?? ((c) => c),
    like: (t, p, neg) => `${t} ${neg ? 'NOT ' : ''}LIKE ${p}${LIKE_ESC}`,
    param,
  };
}

export function pgLikeDialect(quote: (c: string) => string, param: (i: number) => string): FilterDialect {
  return {
    quote,
    text: (c) => `${c}::text`,
    like: (t, p, neg) => `${t} ${neg ? 'NOT ' : ''}ILIKE ${p}${LIKE_ESC}`,
    param,
  };
}

function listValues(v: string): string[] {
  return v.split(',').map((s) => s.trim()).filter((s) => s !== '');
}

export function parseFilterLogics(raw: unknown, count: number, dflt: 'and' | 'or'): Array<'and' | 'or'> {
  if (raw == null) return Array.from({ length: Math.max(0, count - 1) }, () => dflt);
  if (!Array.isArray(raw)) throw new Error('筛选逻辑连接符必须是数组');
  if (raw.length !== Math.max(0, count - 1)) {
    throw new Error(`筛选逻辑连接符数量必须是条件数-1（${Math.max(0, count - 1)}）`);
  }
  return raw.map((v) => {
    if (v !== 'and' && v !== 'or') throw new Error(`筛选逻辑连接符只能是 and/or: ${JSON.stringify(String(v))}`);
    return v;
  });
}

export function buildFilterWhereSql(
  filters: BrowseFilter[],
  logic: 'and' | 'or',
  d: FilterDialect,
  logics?: Array<'and' | 'or'>,
): { where: string; params: unknown[] } {
  const parts: string[] = [];
  const params: unknown[] = [];
  let i = 0;
  const nextParam = (): string => d.param(++i);

  for (const f of filters) {
    if (!OPS.has(f.op)) throw new Error(`未知筛选操作符: ${JSON.stringify(f.op)}`);
    const c = d.quote(assertIdent(f.column, '筛选字段名'));
    const t = d.text(c);
    const bind = (v: string): string => {
      const p = nextParam();
      params.push(v);
      return p;
    };
    switch (f.op) {
      case 'eq': parts.push(`(${c} = ${bind(f.value!)})`); break;
      case 'ne': parts.push(`(${c} != ${bind(f.value!)})`); break;
      case 'lt': parts.push(`(${c} < ${bind(f.value!)})`); break;
      case 'le': parts.push(`(${c} <= ${bind(f.value!)})`); break;
      case 'gt': parts.push(`(${c} > ${bind(f.value!)})`); break;
      case 'ge': parts.push(`(${c} >= ${bind(f.value!)})`); break;
      case 'contains': parts.push('(' + d.like(t, bind('%' + escapeLikePattern(f.value!) + '%')) + ')'); break;
      case 'not_contains': parts.push('(' + d.like(t, bind('%' + escapeLikePattern(f.value!) + '%'), true) + ')'); break;
      case 'begin_with': parts.push('(' + d.like(t, bind(escapeLikePattern(f.value!) + '%')) + ')'); break;
      case 'not_begin_with': parts.push('(' + d.like(t, bind(escapeLikePattern(f.value!) + '%'), true) + ')'); break;
      case 'end_with': parts.push('(' + d.like(t, bind('%' + escapeLikePattern(f.value!))) + ')'); break;
      case 'not_end_with': parts.push('(' + d.like(t, bind('%' + escapeLikePattern(f.value!)), true) + ')'); break;
      case 'is_null': parts.push(`(${c} IS NULL)`); break;
      case 'is_not_null': parts.push(`(${c} IS NOT NULL)`); break;
      case 'is_empty': parts.push(`(${t} = '')`); break;
      case 'is_not_empty': parts.push(`(${t} <> '')`); break;
      case 'between': parts.push(`(${c} BETWEEN ${bind(f.value!)} AND ${bind(f.value2!)})`); break;
      case 'not_between': parts.push(`(${c} NOT BETWEEN ${bind(f.value!)} AND ${bind(f.value2!)})`); break;
      case 'in':
      case 'not_in': {
        const vs = listValues(f.value!);
        if (vs.length === 0) throw new Error(`筛选列表不能为空: ${f.column}`);
        const ph = vs.map((v) => bind(v)).join(', ');
        parts.push(`(${c} ${f.op === 'in' ? 'IN' : 'NOT IN'} (${ph}))`);
        break;
      }
      default: throw new Error(`未知筛选操作符: ${JSON.stringify(f.op)}`);
    }
  }
  if (!logics || logics.length === 0 || parts.length <= 1) {
    const glue = logic === 'or' ? ' OR ' : ' AND ';
    return { where: parts.join(glue), params };
  }
  let expr = parts[0]!;
  for (let k = 1; k < parts.length; k++) {
    const glue = logics[k - 1] === 'or' ? ' OR ' : ' AND ';
    expr = `(${expr}${glue}${parts[k]})`;
  }
  return { where: expr, params };
}
