// Best-effort SQL dialect translation (SQL Server / Oracle -> Databricks SQL)
// plus a lightweight JOIN parser. Used when carrying Custom SQL / Initial SQL
// over to Databricks and when preserving an SSRS dataset's joins.
import type { SqlJoin } from '../../shared/model.js';

/** A single column rename. When `alias` is set it only applies to that table
 * alias's occurrences (e.g. `o.Id`); otherwise it applies to unqualified
 * occurrences of the column (never to an aliased `x.col`). */
export interface ColumnRename {
  alias?: string;
  from: string;
  to: string;
}

export interface SqlTranslateOptions {
  /** Normalised source table name (lowercase, unbracketed) -> Databricks ref. */
  tableMap?: Map<string, string>;
  /** Fallback targets matched by table name when tableMap misses. */
  targetTables?: { catalog: string; schema: string; table: string }[];
  /** Lowercase source column name -> Databricks column name (legacy, global). */
  columnMap?: Map<string, string>;
  /** Alias-aware column renames. Preferred over `columnMap` when provided. */
  renames?: ColumnRename[];
  sourceClass?: string;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Apply column renames to a SQL string, alias-aware. Alias-scoped renames
 * (`o.Id`) are applied first and only touch that alias; bare renames touch
 * unqualified occurrences only (never an `x.col`), so two tables that share a
 * column name can be renamed independently.
 */
function applyRenames(sql: string, renames: ColumnRename[]): { sql: string; changed: boolean } {
  let out = sql;
  let changed = false;
  const run = (re: RegExp, repl: (m: string, ...g: string[]) => string) => {
    const before = out;
    out = out.replace(re, repl);
    if (out !== before) changed = true;
  };
  // 1) Alias-scoped renames: `<alias> . <col>` -> `<alias>.<to>`.
  for (const r of renames) {
    if (!r.alias || !r.from || r.from === r.to) continue;
    const a = escapeRe(r.alias);
    const f = escapeRe(r.from);
    run(
      new RegExp(`(\\b${a}\\s*\\.\\s*)[\\["\`]?${f}[\\]"\`]?(?![\\w$#(])`, 'gi'),
      (_m, p1: string) => p1 + r.to
    );
  }
  // 2) Bare renames: unqualified occurrences only (not preceded by an alias dot).
  for (const r of renames) {
    if (r.alias || !r.from || r.from === r.to) continue;
    const f = escapeRe(r.from);
    run(new RegExp('`' + f + '`', 'gi'), () => '`' + r.to + '`');
    run(
      new RegExp('(^|[^\\w`.])[\\["]?' + f + '[\\]"]?(?![\\w`$#(])', 'gi'),
      (_m, p1: string) => p1 + r.to
    );
  }
  return { sql: out, changed };
}

export interface SqlTranslateResult {
  sql: string;
  notes: string[];
}

function normName(raw: string): string {
  return raw.replace(/[[\]"`]/g, '').trim().toLowerCase();
}

/** Collapse to alphanumerics so `FactSales` and `fact_sales` compare equal. */
function alnum(raw: string): string {
  return raw.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

/** Last 1..3 dotted parts of a qualified name, normalised, longest first. */
function nameVariants(qualified: string): string[] {
  const parts = qualified
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (let take = parts.length; take >= 1; take--) {
    out.push(normName(parts.slice(parts.length - take).join('.')));
  }
  return out;
}

const TABLE_REF = /\b(FROM|JOIN)\s+((?:\[[^\]]+\]|"[^"]+"|[A-Za-z0-9_$#]+)(?:\s*\.\s*(?:\[[^\]]+\]|"[^"]+"|[A-Za-z0-9_$#]+)){0,3})/gi;

/**
 * Translate a SQL statement to Databricks SQL. Returns the rewritten SQL and
 * human-readable notes about anything that may still need manual review.
 */
export function translateSqlToDatabricks(
  sql: string,
  opts: SqlTranslateOptions = {}
): SqlTranslateResult {
  const notes: string[] = [];
  let out = sql;

  // 1) Column renames FIRST, before any schema/table names are injected (so a
  //    column that shares a name with the target schema can't corrupt it).
  if (opts.renames?.length) {
    // Alias-aware path (SSRS conversion): alias-scoped renames stay on their
    // own table; bare renames only touch unqualified occurrences.
    const res = applyRenames(out, opts.renames);
    out = res.sql;
    if (res.changed)
      notes.push(
        'Column names were remapped inside the SQL — review the result in Tableau, especially table-qualified references like t.Column.'
      );
  } else if (opts.columnMap && opts.columnMap.size > 0) {
    // Legacy global path (Tableau -> Databricks repoint). Unchanged on purpose:
    // renames both bare and table-qualified (t.Column) occurrences by name.
    let any = false;
    for (const [from, to] of opts.columnMap) {
      if (!from || from === to) continue;
      const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const before = out;
      out = out.replace(new RegExp('`' + esc + '`', 'gi'), '`' + to + '`');
      out = out.replace(
        new RegExp('(^|[^\\w`])' + esc + '(?![\\w`(])', 'gi'),
        (_m, p1: string) => p1 + to
      );
      if (out !== before) any = true;
    }
    if (any)
      notes.push(
        'Column names were remapped inside the SQL — review the result in Tableau, especially table-qualified references like t.Column.'
      );
  }

  // 2) Repoint table references (FROM / JOIN <table>).
  if ((opts.tableMap && opts.tableMap.size > 0) || (opts.targetTables && opts.targetTables.length)) {
    out = out.replace(TABLE_REF, (whole, kw: string, ref: string) => {
      for (const variant of nameVariants(ref)) {
        const target = opts.tableMap?.get(variant);
        if (target) return `${kw} ${target}`;
      }
      if (opts.targetTables?.length) {
        const tail = alnum(ref.split('.').pop() ?? ref);
        const hit = opts.targetTables.find((t) => alnum(t.table) === tail);
        if (hit) return `${kw} \`${hit.catalog}\`.\`${hit.schema}\`.\`${hit.table}\``;
      }
      return whole;
    });
  }

  // 3) SELECT TOP n  ->  trailing LIMIT n
  const topMatch = /\bSELECT\s+TOP\s+\(?\s*(\d+)\s*\)?\s+/i.exec(out);
  if (topMatch) {
    const n = topMatch[1];
    out = out.replace(/\bSELECT\s+TOP\s+\(?\s*\d+\s*\)?\s+/i, 'SELECT ');
    out = `${out.trimEnd().replace(/;+\s*$/, '')}\nLIMIT ${n}`;
    notes.push('Converted `SELECT TOP n` to a trailing `LIMIT n`.');
  }

  // 4) Common function / dialect swaps.
  const swaps: [RegExp, string, string?][] = [
    [/\bISNULL\s*\(/gi, 'coalesce('],
    [/\bNVL\s*\(/gi, 'coalesce('],
    [/\bGETDATE\s*\(\s*\)/gi, 'current_timestamp()'],
    [/\bGETUTCDATE\s*\(\s*\)/gi, 'current_timestamp()'],
    [/\bSYSDATE\b/gi, 'current_timestamp()'],
    [/\bLEN\s*\(/gi, 'length('],
    [/\bCHARINDEX\s*\(/gi, 'instr(' /* arg order differs */, 'CHARINDEX arguments are reversed vs. Databricks `instr` — verify.'],
    [/\bGETDATE\b/gi, 'current_timestamp()'],
  ];
  for (const [re, repl, note] of swaps) {
    if (re.test(out)) {
      out = out.replace(re, repl);
      if (note) notes.push(note);
    }
  }

  // 5) Identifier quoting: [x] and "x" -> `x` (Databricks backticks).
  out = out.replace(/\[([^\]]+)\]/g, (_m, id: string) => '`' + id.replace(/`/g, '') + '`');
  if (opts.sourceClass === 'oracle') {
    out = out.replace(/"([A-Za-z0-9_$#. ]+)"/g, (_m, id: string) => '`' + id + '`');
  }

  return { sql: out, notes };
}

const SQL_KEYWORDS = new Set([
  'select', 'where', 'group', 'order', 'by', 'on', 'and', 'or', 'as', 'inner',
  'left', 'right', 'outer', 'full', 'cross', 'join', 'union', 'having', 'with',
  'using', 'lateral', 'pivot', 'unpivot',
]);

function stripId(raw: string): string {
  return raw.replace(/[[\]"`]/g, '').replace(/\s+/g, '').trim();
}

/** Split a string on top-level commas (ignoring commas inside parentheses). */
function splitTopLevelCommas(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

const PART_SRC = '(?:\\[[^\\]]+\\]|"[^"]+"|[A-Za-z0-9_$#]+)';
// A qualified name: parts joined by dots, each part bracketed, quoted or bare,
// with optional whitespace around the dots (e.g. `db. [schema].[Table]`).
const REF_SRC = `${PART_SRC}(?:\\s*\\.\\s*${PART_SRC}){0,3}`;

/** Remove line (--) and block (/* *​/) comments from SQL. */
function stripComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n\r]*/g, ' ');
}

/**
 * Analyse a SQL query (best effort): the physical tables it reads and the joins
 * between them. Handles ANSI `JOIN ... ON` and comma-joins (`FROM a, b WHERE
 * a.x = b.y`), resolves aliases, and skips CTE names and keywords.
 */
/** Parse an ON predicate into equality key pairs (best-effort, top-level ANDs). */
function parseJoinKeys(on: string): { left: string; right: string }[] {
  if (!on) return [];
  const keys: { left: string; right: string }[] = [];
  for (const clause of on.split(/\s+AND\s+/i)) {
    const m = /^\s*([A-Za-z0-9_$#.[\]"` ]+?)\s*=\s*([A-Za-z0-9_$#.[\]"` ]+?)\s*$/.exec(clause);
    if (!m) continue;
    const left = m[1].trim();
    const right = m[2].trim();
    // Only treat as a key pair when both sides look like column references
    // (not literals / parameters).
    if (/^@/.test(left) || /^@/.test(right)) continue;
    if (/^['0-9]/.test(left) || /^['0-9]/.test(right)) continue;
    keys.push({ left, right });
  }
  return keys;
}

// Words that look like identifiers in a filter clause but aren't columns.
const FILTER_STOPWORDS = new Set([
  ...SQL_KEYWORDS,
  'from', 'into', 'top', 'offset', 'fetch', 'next', 'rows', 'only', 'values', 'set',
  'between', 'in', 'not', 'is', 'null', 'like', 'exists', 'asc', 'desc', 'case',
  'when', 'then', 'else', 'end', 'true', 'false', 'distinct', 'all', 'any',
  'count', 'sum', 'avg', 'min', 'max', 'coalesce', 'cast', 'convert',
]);

// A FROM / JOIN table reference (incl. its optional alias) — used to blank out
// nested table references so they aren't read as filter columns.
const SUB_TABLE_REF = new RegExp(
  '\\b(?:FROM|(?:INNER|LEFT|RIGHT|FULL|CROSS)?\\s*JOIN)\\s+' +
    `(?:${PART_SRC})(?:\\s*\\.\\s*(?:${PART_SRC})){0,3}` +
    '(?:\\s+(?:AS\\s+)?' +
    '(?!ON\\b|WHERE\\b|GROUP\\b|ORDER\\b|HAVING\\b|INNER\\b|LEFT\\b|RIGHT\\b|FULL\\b|CROSS\\b|JOIN\\b|UNION\\b|AND\\b|OR\\b)' +
    '[A-Za-z0-9_]+)?',
  'gi'
);

/**
 * Columns referenced in the WHERE / GROUP BY / ORDER BY / HAVING clauses.
 * Best-effort: used so filter-only columns can be re-mapped too.
 */
function extractFilterColumns(flat: string, aliases: Set<string>): string[] {
  const out = new Map<string, string>();
  // Process each UNION branch on its own, so a later branch's FROM / JOIN
  // (which comes textually after the first branch's WHERE) is never read as a
  // filter column.
  for (const branch of flat.split(/\bUNION(?:\s+ALL)?\b/i)) {
    const start = branch.search(/\b(?:WHERE|GROUP\s+BY|ORDER\s+BY|HAVING)\b/i);
    if (start < 0) continue;
    const region = branch
      .slice(start)
      // Drop single-quoted string literals so their words aren't read as columns.
      .replace(/'[^']*'/g, " '' ")
      // Blank out any nested subquery FROM / JOIN table references.
      .replace(SUB_TABLE_REF, ' ');
    const re = /(?:([A-Za-z0-9_]+)\s*\.\s*)?([A-Za-z_$#][A-Za-z0-9_$#]*)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(region)) !== null) {
      const col = m[2];
      const lower = col.toLowerCase();
      const before = region[m.index - 1];
      if (before === '@' || before === ':') continue; // parameter
      // Skip function calls: next non-space char is '('.
      const after = region.slice(m.index + m[0].length).match(/^\s*(.?)/)?.[1];
      if (after === '(') continue;
      if (FILTER_STOPWORDS.has(lower)) continue;
      if (!m[1] && aliases.has(lower)) continue; // a bare table alias
      if (/^\d/.test(col)) continue;
      // Keep the alias prefix when the query qualifies the column (and the
      // prefix is a real table alias), so renames can be scoped per table.
      const alias = m[1] && aliases.has(m[1].toLowerCase()) ? m[1] : undefined;
      const ref = alias ? `${alias}.${col}` : col;
      const key = ref.toLowerCase();
      if (!out.has(key)) out.set(key, ref);
    }
  }
  return [...out.values()];
}

// Spark/Databricks + T-SQL date functions we know how to keep as-is.
const DATE_SAFE_FNS = new Set([
  'cast', 'getdate', 'getutcdate', 'sysdate', 'sysdatetime', 'dateadd', 'datediff',
  'convert', 'current_date', 'current_timestamp', 'now', 'add_months', 'date_add',
  'date_sub', 'last_day', 'trunc', 'date_trunc', 'to_date', 'year', 'month', 'day',
  'coalesce', 'dateserial',
]);

/**
 * Best-effort translation of a SQL Server / SSRS scalar *date* expression into
 * a relative Databricks SQL expression. Handles the common
 * `dateadd(month, -N, getdate())` default pattern. `confident` is false when the
 * expression uses a custom/unknown function (e.g. a scalar UDF) — in that case
 * the AI translator should be used instead.
 */
export function translateDateExpr(expr: string): { sql: string; confident: boolean } {
  let out = expr.trim();
  let confident = true;
  // A bracketed call like [Date_LastDayOfMonth]( ... ) is a UDF we can't map.
  if (/\]\s*\(/.test(out)) confident = false;
  for (const m of out.matchAll(/([A-Za-z_][\w]*)\s*\(/g)) {
    if (!DATE_SAFE_FNS.has(m[1].toLowerCase())) {
      confident = false;
      break;
    }
  }
  // Canonical relative patterns.
  out = out.replace(
    /\bdateadd\s*\(\s*month\s*,\s*(-?\d+)\s*,\s*get(?:utc)?date\s*\(\s*\)\s*\)/gi,
    'add_months(current_date(), $1)'
  );
  out = out.replace(
    /\bdateadd\s*\(\s*day\s*,\s*(-?\d+)\s*,\s*get(?:utc)?date\s*\(\s*\)\s*\)/gi,
    'date_add(current_date(), $1)'
  );
  out = out.replace(/\bget(?:utc)?date\s*\(\s*\)/gi, 'current_date()');
  out = out.replace(/\bsysdatetime\s*\(\s*\)/gi, 'current_timestamp()');
  out = out.replace(/\bsysdate\b/gi, 'current_date()');
  // [identifier] -> `identifier`
  out = out.replace(/\[([^\]]+)\]/g, (_m, id: string) => '`' + id.replace(/`/g, '') + '`');
  return { sql: out.trim(), confident };
}

export function analyzeSql(sql: string | undefined): {
  tables: string[];
  joins: SqlJoin[];
  parameters: string[];
  filterColumns: string[];
  aliases: Record<string, string>;
} {
  if (!sql) return { tables: [], joins: [], parameters: [], filterColumns: [], aliases: {} };
  const flat = stripComments(sql).replace(/\s+/g, ' ').trim();

  // SQL parameters: @Name (SQL Server) and :Name (Oracle/ANSI).
  const paramSet = new Map<string, string>();
  for (const pm of flat.matchAll(/[@:]([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (!paramSet.has(pm[1].toLowerCase())) paramSet.set(pm[1].toLowerCase(), pm[1]);
  }

  const ctes = new Set<string>();
  const cteRe = /(?:\bWITH|,)\s+([A-Za-z0-9_]+)\s+AS\s*\(/gi;
  let c: RegExpExecArray | null;
  while ((c = cteRe.exec(flat)) !== null) ctes.add(c[1].toLowerCase());

  const tableSet = new Map<string, string>(); // lower -> original
  const aliasToTable = new Map<string, string>(); // alias/tail lower -> original
  const addTable = (raw: string): string | undefined => {
    const t = stripId(raw);
    if (!t || /^\(/.test(t)) return undefined;
    const tail = (t.split('.').pop() ?? t).toLowerCase();
    if (SQL_KEYWORDS.has(tail) || ctes.has(tail)) return undefined;
    if (!tableSet.has(t.toLowerCase())) tableSet.set(t.toLowerCase(), t);
    aliasToTable.set(tail, t);
    return t;
  };
  const addAlias = (alias: string | undefined, table: string | undefined) => {
    if (alias && table) aliasToTable.set(alias.toLowerCase(), table);
  };

  // FROM comma-list (everything up to the first JOIN / clause keyword).
  const fromIdx = flat.search(/\bFROM\b/i);
  const commaTables: string[] = [];
  if (fromIdx >= 0) {
    const rest = flat.slice(fromIdx + 4);
    const stop = rest.search(
      /\b(?:INNER\s+JOIN|LEFT\s+(?:OUTER\s+)?JOIN|RIGHT\s+(?:OUTER\s+)?JOIN|FULL\s+(?:OUTER\s+)?JOIN|CROSS\s+JOIN|JOIN|WHERE|GROUP\s+BY|ORDER\s+BY|HAVING|UNION)\b/i
    );
    const region = stop >= 0 ? rest.slice(0, stop) : rest;
    for (const item of splitTopLevelCommas(region)) {
      const mm = new RegExp(`^\\s*(${REF_SRC})(?:\\s+(?:AS\\s+)?([A-Za-z0-9_]+))?`, 'i').exec(item);
      if (!mm) continue;
      const t = addTable(mm[1]);
      if (t) {
        addAlias(mm[2], t);
        commaTables.push(t);
      }
    }
  }

  const joins: SqlJoin[] = [];
  // ANSI joins.
  const STOP = '(?:\\b(?:INNER|LEFT|RIGHT|FULL|CROSS)?\\s*JOIN\\b|\\bWHERE\\b|\\bGROUP\\s+BY\\b|\\bORDER\\s+BY\\b|\\bHAVING\\b|\\bUNION\\b)';
  const ALIAS_STOP = '(?!(?:ON|WHERE|GROUP|ORDER|HAVING|INNER|LEFT|RIGHT|FULL|CROSS|JOIN|UNION)\\b)';
  const re = new RegExp(
    `\\b(INNER|LEFT(?:\\s+OUTER)?|RIGHT(?:\\s+OUTER)?|FULL(?:\\s+OUTER)?|CROSS)?\\s*JOIN\\s+(${REF_SRC})` +
      `(?:\\s+(?:AS\\s+)?${ALIAS_STOP}([A-Za-z0-9_]+))?` +
      `(?:\\s+ON\\s+(.+?))?` +
      `(?=\\s*(?:${STOP}|$))`,
    'gi'
  );
  let m: RegExpExecArray | null;
  let prev = commaTables[0] ?? '';
  while ((m = re.exec(flat)) !== null) {
    const kind = (m[1] ?? 'inner').toLowerCase().replace(/\s+outer/, '').trim();
    const right = addTable(m[2]) ?? stripId(m[2]);
    addAlias(m[3], right);
    const on = (m[4] ?? '').trim();
    // Resolve the left side from the ON predicate's aliases when possible.
    let left = prev;
    const onAliases = [...on.matchAll(/([A-Za-z0-9_]+)\s*\./g)].map((x) => x[1].toLowerCase());
    for (const a of onAliases) {
      const t = aliasToTable.get(a);
      if (t && t.toLowerCase() !== right.toLowerCase()) {
        left = t;
        break;
      }
    }
    joins.push({
      joinType: (['inner', 'left', 'right', 'full', 'cross'] as const).includes(
        kind as 'inner' | 'left' | 'right' | 'full' | 'cross'
      )
        ? (kind as 'inner' | 'left' | 'right' | 'full' | 'cross')
        : 'inner',
      leftTable: left,
      rightTable: right,
      on,
      keys: parseJoinKeys(on),
    });
    prev = right;
  }

  // Comma-joins: equality predicates in WHERE across different tables.
  if (joins.length === 0 && commaTables.length > 1) {
    const whereIdx = flat.search(/\bWHERE\b/i);
    if (whereIdx >= 0) {
      let where = flat.slice(whereIdx + 5);
      const end = where.search(/\b(?:GROUP\s+BY|ORDER\s+BY|HAVING|UNION)\b/i);
      if (end >= 0) where = where.slice(0, end);
      const seen = new Set<string>();
      const pred = /([A-Za-z0-9_]+)\s*\.\s*([A-Za-z0-9_]+)\s*=\s*([A-Za-z0-9_]+)\s*\.\s*([A-Za-z0-9_]+)/g;
      let p: RegExpExecArray | null;
      while ((p = pred.exec(where)) !== null) {
        const t1 = aliasToTable.get(p[1].toLowerCase());
        const t2 = aliasToTable.get(p[3].toLowerCase());
        if (t1 && t2 && t1.toLowerCase() !== t2.toLowerCase()) {
          const key = [t1.toLowerCase(), t2.toLowerCase()].sort().join('|');
          if (seen.has(key)) continue;
          seen.add(key);
          joins.push({
            joinType: 'inner',
            leftTable: t1,
            rightTable: t2,
            on: `${p[1]}.${p[2]} = ${p[3]}.${p[4]}`,
            keys: [{ left: `${p[1]}.${p[2]}`, right: `${p[3]}.${p[4]}` }],
          });
        }
      }
    }
  }

  // Every table that takes part in a join must also be a listed source table,
  // so the "match source tables" step can never be missing one (e.g. a table
  // only reached through a CROSS JOIN).
  for (const j of joins) {
    for (const t of [j.leftTable, j.rightTable]) {
      const clean = stripId(t);
      if (!clean) continue;
      const tail = (clean.split('.').pop() ?? clean).toLowerCase();
      if (SQL_KEYWORDS.has(tail) || ctes.has(tail)) continue;
      if (!tableSet.has(clean.toLowerCase())) tableSet.set(clean.toLowerCase(), clean);
    }
  }

  const aliasNames = new Set<string>(aliasToTable.keys());
  const filterColumns = extractFilterColumns(flat, aliasNames);
  return {
    tables: [...tableSet.values()],
    joins,
    parameters: [...paramSet.values()],
    filterColumns,
    aliases: Object.fromEntries(aliasToTable),
  };
}

/** Back-compat wrapper. */
export function parseJoins(sql: string | undefined): { joins: SqlJoin[] } {
  return { joins: analyzeSql(sql).joins };
}
