import JSZip from 'jszip';
import type {
  ColumnMapping,
  DatabricksConnection,
  ReportItem,
  ReportModel,
  SqlJoin,
  SsrsDataSet,
  SsrsDataSource,
  SsrsField,
  TableMapping,
} from '../../shared/model.js';
import { translateExpression } from './expr.js';
import { translateSqlToDatabricks, type ColumnRename } from './sql.js';

/**
 * A computed daily date dimension, inlined as a derived table so no physical
 * calendar table is needed in Databricks. The range is relative to the current
 * date (5 years back through 1 year ahead) so it stays current. Exposes the
 * common date-dimension column names (and a few popular aliases).
 */
function buildCalendarSql(): string {
  return (
    '(SELECT ' +
    "d AS date, " +
    "cast(date_format(d, 'yyyyMMdd') AS int) AS date_key, " +
    'year(d) AS year, ' +
    'quarter(d) AS quarter, ' +
    'month(d) AS month, ' +
    "date_format(d, 'MMMM') AS month_name, " +
    "date_trunc('MONTH', d) AS month_start, " +
    'last_day(d) AS month_end, ' +
    'last_day(d) AS monthend, ' +
    "date_format(d, 'yyyy-MM') AS year_month, " +
    'weekofyear(d) AS week, ' +
    'day(d) AS day, ' +
    'dayofweek(d) AS day_of_week, ' +
    "date_format(d, 'EEEE') AS day_name, " +
    'CASE WHEN dayofweek(d) IN (1, 7) THEN true ELSE false END AS is_weekend ' +
    'FROM (SELECT explode(sequence(' +
    "date_trunc('YEAR', add_months(current_date(), -60)), " +
    'last_day(add_months(current_date(), 12)), ' +
    'interval 1 day)) AS d))'
  );
}

/** Parse `<expr> as <alias>` items out of a computed (no-FROM) dataset's SELECT. */
function parseComputedDefaults(commandText: string): Map<string, string> {
  const out = new Map<string, string>();
  const sel = commandText.replace(/^[\s\S]*?\bselect\b/i, '');
  let depth = 0;
  let cur = '';
  const parts: string[] = [];
  for (const ch of sel) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  for (const part of parts) {
    const m = /^([\s\S]+?)\s+as\s+\[?([A-Za-z0-9_]+)\]?\s*$/i.exec(part.trim());
    if (m) out.set(m[2].toLowerCase(), m[1].trim());
  }
  return out;
}

function esc(v: string): string {
  return String(v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function tableauDatatype(typeName?: string): string {
  const t = (typeName ?? '').toLowerCase();
  if (/int|short|long|byte/.test(t)) return 'integer';
  if (/decimal|double|single|float|money|numeric/.test(t)) return 'real';
  if (/datetimeoffset|datetime|timestamp/.test(t)) return 'datetime';
  if (/\bdate\b/.test(t)) return 'date';
  if (/bool|bit/.test(t)) return 'boolean';
  return 'string';
}

function roleFor(datatype: string, isMeasure: boolean): 'measure' | 'dimension' {
  if (isMeasure) return 'measure';
  return datatype === 'integer' || datatype === 'real' ? 'measure' : 'dimension';
}

function tableauTypeAttr(role: 'measure' | 'dimension'): string {
  return role === 'measure' ? 'quantitative' : 'nominal';
}

interface FieldInfo {
  dsName: string;
  physicalName: string; // [targetColumn]
  caption: string; // SSRS field name
  datatype: string;
  role: 'measure' | 'dimension';
}

interface Datasource {
  name: string; // federated.xxx
  connName: string; // databricks.xxx
  caption: string;
  catalog: string;
  schema: string;
  table: string;
  /** When set, the datasource uses this as a Custom SQL relation (preserves joins). */
  customSql?: string;
  /** When set, the full native <relation> tree (single table or join) to emit. */
  relationXml?: string;
  /** Logical-column -> physical `[Relation].[Column]` map for native joins. */
  colsMap?: { key: string; value: string }[];
  /** Pre-built <filter> blocks (data-source filters from the SQL WHERE). */
  dsFilters?: string[];
  columns: Map<string, FieldInfo>; // physicalName -> info
  calcs: {
    name: string;
    caption: string;
    formula: string;
    datatype: string;
    role: 'measure' | 'dimension';
    note?: string;
  }[];
}

const CONN_ATTRS = (c: DatabricksConnection, catalog: string, schema: string) =>
  [
    `class='databricks'`,
    `server='${esc(c.host)}'`,
    `port='443'`,
    `dbname='${esc(catalog)}'`,
    `schema='${esc(schema)}'`,
    `sparkservertype='sql_endpoint'`,
    `httppath='${esc(c.httpPath)}'`,
    `authentication='auth-oauth'`,
    `ssl='true'`,
    `thrifttransport='2'`,
    `one-time-sql=''`,
  ].join(' ');

/** Build the Tableau workbook XML from the mapped model. */
/** All normalised name variants (longest-first) of a qualified table ref. */
function nameTails(qualified: string): string[] {
  const parts = qualified
    .replace(/[[\]"`]/g, '')
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (let take = parts.length; take >= 1; take--) {
    out.push(parts.slice(parts.length - take).join('.').toLowerCase());
  }
  return out;
}

/**
 * Translate a dataset's SSRS query into the Databricks SQL the converter would
 * embed as Custom SQL — re-pointing tables to the mapped Databricks tables and
 * renaming columns per the field / join-key / filter-column mappings. SSRS
 * `@parameters` are left intact (the export rewrites them to Tableau
 * parameters). Shared by the Tableau generator and the "edit SQL" preview so
 * what the user edits matches what export produces.
 */
export function translateDatasetSql(
  dataset: SsrsDataSet,
  mappings: ColumnMapping[],
  dsTableMaps: TableMapping[],
  connection: DatabricksConnection,
  dataSources: SsrsDataSource[]
): { sql: string; unresolved: string[]; usedCalendar: boolean; notes: string[] } {
  const mapByKey = new Map<string, ColumnMapping>();
  for (const m of mappings) mapByKey.set(m.sourceKey, m);
  const mapped = dataset.fields
    .filter((f): f is SsrsField => f.kind === 'data')
    .map((f) => ({ f, m: mapByKey.get(`${dataset.name}::${f.name}`) }))
    .filter(
      (x): x is { f: SsrsField; m: ColumnMapping } =>
        !!x.m && !!x.m.targetTable && !!x.m.targetColumn
    );

  const flatSql = (dataset.commandText ?? '').replace(/\s+/g, ' ');
  const aliasesForColumn = (col: string): string[] => {
    const f = col.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('([A-Za-z_][\\w$#]*)\\s*\\.\\s*[\\["`]?' + f + '[\\]"`]?(?![\\w$#])', 'gi');
    const out = new Set<string>();
    for (const m of flatSql.matchAll(re)) out.add(m[1]);
    return [...out];
  };
  const renames: ColumnRename[] = [];
  const pushRename = (ref: string, to: string) => {
    if (!ref || !to) return;
    const dot = ref.indexOf('.');
    if (dot > 0) {
      renames.push({ alias: ref.slice(0, dot), from: ref.slice(dot + 1), to });
    } else {
      renames.push({ from: ref, to });
      for (const a of aliasesForColumn(ref)) renames.push({ alias: a, from: ref, to });
    }
  };
  for (const { f, m } of mapped) {
    if (f.dataField && m.targetColumn) pushRename(f.dataField, m.targetColumn);
  }
  for (const prefix of [`${dataset.name}::__key__::`, `${dataset.name}::__col__::`]) {
    for (const m of mappings) {
      if (m.sourceKey.startsWith(prefix) && m.targetColumn) {
        pushRename(m.sourceKey.slice(prefix.length), m.targetColumn);
      }
    }
  }

  const alnum = (s: string) => s.replace(/[^a-z0-9]/gi, '').toLowerCase();
  const tableMap = new Map<string, string>();
  let usedCalendar = false;
  for (const tm of dsTableMaps) {
    const value =
      tm.generate === 'calendar'
        ? buildCalendarSql()
        : `\`${tm.targetCatalog ?? connection.catalog}\`.\`${
            tm.targetSchema ?? connection.schema
          }\`.\`${tm.targetTable}\``;
    if (tm.generate === 'calendar') usedCalendar = true;
    for (const v of nameTails(tm.sourceTable)) tableMap.set(v, value);
  }
  const tableKeyOf = (m: ColumnMapping) =>
    `${m.targetCatalog ?? connection.catalog}.${m.targetSchema ?? connection.schema}.${m.targetTable}`;
  const targetTables = [...new Set(mapped.map(({ m }) => tableKeyOf(m)))].map((k) => {
    const hit = mapped.find(({ m }) => tableKeyOf(m) === k)!.m;
    return {
      catalog: hit.targetCatalog ?? connection.catalog,
      schema: hit.targetSchema ?? connection.schema,
      table: hit.targetTable!,
    };
  });
  const unresolved = dataset.referencedTables.filter((src) => {
    if (nameTails(src).some((v) => tableMap.has(v))) return false;
    const tail = alnum(src.split('.').pop() ?? src);
    return !targetTables.some((t) => alnum(t.table) === tail);
  });
  const providerOf = (dsName?: string): string => {
    const src = dataSources.find((s) => s.name === dsName);
    return /ora/.test((src?.dataProvider ?? '').toLowerCase()) ? 'oracle' : 'sqlserver';
  };
  const r = translateSqlToDatabricks(dataset.commandText ?? '', {
    targetTables,
    tableMap: tableMap.size > 0 ? tableMap : undefined,
    renames,
    sourceClass: providerOf(dataset.dataSourceName),
  });
  return { sql: r.sql, unresolved, usedCalendar, notes: r.notes };
}

export function generateTwb(
  model: ReportModel,
  mappings: ColumnMapping[],
  connection: DatabricksConnection,
  tableMappings?: TableMapping[],
  sqlOverrides?: Record<string, string>,
  dateExprOverrides?: Record<string, string>
): { xml: string; notes: string[] } {
  const notes: string[] = [];
  const mapByKey = new Map<string, ColumnMapping>();
  for (const m of mappings) mapByKey.set(m.sourceKey, m);

  // Explicit source-table -> Databricks-table matches, grouped by dataset.
  const tableMapByDataset = new Map<string, TableMapping[]>();
  for (const tm of tableMappings ?? []) {
    if (!tm.targetTable && !tm.generate) continue;
    const list = tableMapByDataset.get(tm.datasetName) ?? [];
    list.push(tm);
    tableMapByDataset.set(tm.datasetName, list);
  }

  // Parameter default expressions, parsed once from the computed (no-FROM)
  // helper datasets SSRS uses to compute default dates.
  const paramDefaultExpr = new Map<string, string>(); // lower name -> SSRS expr
  for (const d of model.dataSets) {
    if (!d.commandText || /\bfrom\b/i.test(d.commandText)) continue;
    for (const [k, v] of parseComputedDefaults(d.commandText)) paramDefaultExpr.set(k, v);
  }

  // By default every SSRS parameter used in a query stays a Tableau parameter
  // (a filter the user can pick), defaulting to the relative date SSRS used.
  // A parameter is only *inlined* as a rolling, non-pickable expression when the
  // caller explicitly opts in via `dateExprOverrides` (the "rolling range"
  // choice in the UI).
  const paramInline = new Map<string, string>(); // lower name -> Databricks expr
  for (const [k, v] of Object.entries(dateExprOverrides ?? {})) {
    if (v && v.trim()) paramInline.set(k.toLowerCase(), v.trim());
  }

  // SSRS query parameters (e.g. @StartDate / @EndDate). A parameter opted into a
  // rolling expression is inlined into the query; the rest stay Tableau
  // parameters, and `usedParams` collects those so we can emit definitions.
  const usedParams = new Map<string, string>(); // lower -> display name
  const rewriteParams = (sql: string, names: string[]): string => {
    let out = sql;
    for (const name of names) {
      const esc2 = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp('[@:]' + esc2 + '\\b', 'gi');
      if (!re.test(out)) continue;
      const inline = paramInline.get(name.toLowerCase());
      if (inline) {
        out = out.replace(re, `(${inline})`);
      } else {
        usedParams.set(name.toLowerCase(), name);
        out = out.replace(re, `<Parameters.[${name}]>`);
      }
    }
    return out;
  };

  const fieldKey = (dataset: string, field: string) => `${dataset}::${field}`;

  // 1. Group mapped data fields by their target table into datasources.
  const datasources = new Map<string, Datasource>(); // tableKey -> ds
  const fieldInfo = new Map<string, FieldInfo>(); // fieldKey -> info
  let dsCounter = 0;

  const tableKeyOf = (m: ColumnMapping) =>
    `${m.targetCatalog ?? connection.catalog}.${m.targetSchema ?? connection.schema}.${m.targetTable}`;

  const ensureDatasource = (m: ColumnMapping): Datasource => {
    const key = tableKeyOf(m);
    let ds = datasources.get(key);
    if (!ds) {
      const id = dsCounter++;
      const catalog = m.targetCatalog ?? connection.catalog;
      const schema = m.targetSchema ?? connection.schema;
      const table = m.targetTable ?? 'table';
      ds = {
        name: `federated.ds${id}`,
        connName: `databricks.ds${id}`,
        caption: `${schema}.${table}`,
        catalog,
        schema,
        table,
        columns: new Map(),
        calcs: [],
      };
      datasources.set(key, ds);
    }
    return ds;
  };

  const addField = (ds: Datasource, dataset: string, f: SsrsField, targetColumn: string) => {
    const datatype = tableauDatatype(f.typeName);
    const info: FieldInfo = {
      dsName: ds.name,
      physicalName: `[${targetColumn}]`,
      caption: f.name,
      datatype,
      role: roleFor(datatype, false),
    };
    ds.columns.set(info.physicalName, info);
    fieldInfo.set(fieldKey(dataset, f.name), info);
  };

  // Target relation a source table/alias maps to in the native model.
  type NativeRel = { relName: string; catalog: string; schema: string; table: string; customSql?: string };

  /**
   * Build a NATIVE Tableau data model (real Databricks tables joined inside
   * Tableau, no Custom SQL) for a dataset. Returns true on success (the
   * datasource is registered), or false when the query can't be modelled
   * natively so the caller should fall back to Custom SQL.
   */
  const buildNativeDatasource = (
    dataset: SsrsDataSet,
    mapped: { f: SsrsField; m: ColumnMapping }[],
    dsTableMaps: TableMapping[]
  ): string | null => {
    // Returns null when a native model was built, or a short human reason why
    // it fell back to Custom SQL.
    const sql = dataset.commandText ?? '';
    // Unsupported SQL shapes -> Custom SQL path handles these.
    if (/\bunion\b/i.test(sql)) return 'the query uses UNION';
    if (/\bhaving\b/i.test(sql)) return 'the query uses HAVING';
    if (/\b(pivot|unpivot)\b/i.test(sql)) return 'the query uses PIVOT/UNPIVOT';
    if (/\bselect\s+top\b/i.test(sql)) return 'the query uses SELECT TOP';
    if (/\boffset\b/i.test(sql)) return 'the query uses OFFSET/FETCH';
    if (/\bfrom\s*\(/i.test(sql)) return 'the query has a subquery in its FROM clause';

    const relInfoOf = (tm: TableMapping): NativeRel =>
      tm.generate === 'calendar'
        ? { relName: 'Calendar', catalog: connection.catalog, schema: connection.schema, table: 'Calendar', customSql: buildCalendarSql() }
        : {
            relName: tm.targetTable!,
            catalog: tm.targetCatalog ?? connection.catalog,
            schema: tm.targetSchema ?? connection.schema,
            table: tm.targetTable!,
          };

    // Source-table (and alias) tail -> target relation.
    const tmByTail = new Map<string, NativeRel>();
    for (const tm of dsTableMaps) {
      if (!tm.targetTable && tm.generate !== 'calendar') continue;
      const info = relInfoOf(tm);
      for (const v of nameTails(tm.sourceTable)) tmByTail.set(v, info);
    }
    const resolveSrc = (ref: string): NativeRel | undefined => {
      const clean = ref.replace(/[[\]"`]/g, '').toLowerCase();
      const viaAlias = dataset.aliases?.[clean];
      for (const cand of [viaAlias, ref].filter((x): x is string => !!x)) {
        for (const t of nameTails(cand)) {
          const hit = tmByTail.get(t);
          if (hit) return hit;
        }
      }
      return undefined;
    };

    // Every referenced table must resolve to a mapped Databricks table.
    for (const t of dataset.referencedTables)
      if (!resolveSrc(t)) return `source table "${t}" wasn't mapped to a Databricks table`;

    // Participating relations (dedup by relation name).
    const relByName = new Map<string, NativeRel>();
    const addRel = (info: NativeRel) => {
      const existing = relByName.get(info.relName);
      if (!existing || (info.customSql && !existing.customSql)) relByName.set(info.relName, info);
    };
    for (const tm of dsTableMaps) {
      if (!tm.targetTable && tm.generate !== 'calendar') continue;
      addRel(relInfoOf(tm));
    }
    for (const { m } of mapped)
      addRel({
        relName: m.targetTable!,
        catalog: m.targetCatalog ?? connection.catalog,
        schema: m.targetSchema ?? connection.schema,
        table: m.targetTable!,
      });

    const joins = dataset.joins ?? [];
    if (relByName.size > 1 && joins.length === 0)
      return 'multiple tables are used without a detected join';
    for (const j of joins) {
      if (!j.keys || j.keys.length === 0)
        return `a join (${j.leftTable} / ${j.rightTable}) has no detected key columns`;
      if (j.joinType === 'cross') return 'it uses a cross join';
    }

    const id = dsCounter++;
    const connName = `databricks.ds${id}`;

    // Resolve a join-key column ref (e.g. "o.RecordTypeId") to its Databricks
    // column name using the explicit key / field mappings.
    const mapByKeyCol = (ref: string): string => {
      const norm = ref.replace(/[[\]"`]/g, '');
      const bare = norm.split('.').pop() ?? norm;
      for (const k of [
        `${dataset.name}::__key__::${norm}`,
        `${dataset.name}::__key__::${bare}`,
        `${dataset.name}::__col__::${norm}`,
        `${dataset.name}::__col__::${bare}`,
      ]) {
        const hit = mapByKey.get(k);
        if (hit?.targetColumn) return hit.targetColumn;
      }
      const fm = mapped.find(({ f }) => (f.dataField ?? f.name).toLowerCase() === bare.toLowerCase());
      return fm?.m.targetColumn ?? bare;
    };

    const relXmlByName = new Map<string, string>();
    for (const [name, info] of relByName)
      relXmlByName.set(
        name,
        info.customSql
          ? `<relation connection='${connName}' name='${esc(name)}' type='text'>${esc(info.customSql)}</relation>`
          : `<relation connection='${connName}' name='${esc(name)}' table='[${esc(info.schema)}].[${esc(info.table)}]' type='table' />`
      );

    const sideOf = (ref: string, fallback: string): NativeRel | undefined => {
      const alias = ref.includes('.') ? ref.slice(0, ref.indexOf('.')) : '';
      return resolveSrc(alias || ref) ?? resolveSrc(fallback);
    };
    const buildClause = (j: SqlJoin): string | undefined => {
      const exprs: string[] = [];
      for (const k of j.keys) {
        const lRel = sideOf(k.left, j.leftTable);
        const rRel = sideOf(k.right, j.rightTable);
        if (!lRel || !rRel) return undefined;
        exprs.push(
          `<expression op='='><expression op='[${esc(lRel.relName)}].[${esc(mapByKeyCol(k.left))}]' /><expression op='[${esc(rRel.relName)}].[${esc(mapByKeyCol(k.right))}]' /></expression>`
        );
      }
      if (exprs.length === 0) return undefined;
      const inner = exprs.length === 1 ? exprs[0] : `<expression op='AND'>${exprs.join('')}</expression>`;
      return `<clause type='join'>${inner}</clause>`;
    };

    let treeXml: string;
    const single = relByName.size === 1;
    if (joins.length === 0) {
      treeXml = relXmlByName.get([...relByName.keys()][0])!;
    } else {
      const included = new Set<string>();
      let tree = '';
      for (const j of joins) {
        const lRel = resolveSrc(j.leftTable);
        const rRel = resolveSrc(j.rightTable);
        if (!lRel || !rRel) return 'a join references a table that could not be resolved';
        const clause = buildClause(j);
        if (!clause) return 'a join key column could not be resolved';
        const leftXml = tree || relXmlByName.get(lRel.relName)!;
        const rightXml = relXmlByName.get(rRel.relName)!;
        tree = `<relation connection='${connName}' join='${j.joinType}' type='join'>\n          ${clause}\n          ${leftXml}\n          ${rightXml}\n        </relation>`;
        included.add(lRel.relName);
        included.add(rRel.relName);
      }
      for (const name of relByName.keys())
        if (!included.has(name)) return `table "${name}" isn't connected by any join`;
      treeXml = tree;
    }

    const ds: Datasource = {
      name: `federated.ds${id}`,
      connName,
      caption: dataset.name,
      catalog: mapped[0].m.targetCatalog ?? connection.catalog,
      schema: mapped[0].m.targetSchema ?? connection.schema,
      table: dataset.name,
      columns: new Map(),
      calcs: [],
      relationXml: treeXml,
    };

    if (single) {
      for (const { f, m } of mapped) addField(ds, dataset.name, f, m.targetColumn!);
    } else {
      const usedLogical = new Set<string>();
      const colsMap: { key: string; value: string }[] = [];
      for (const { f, m } of mapped) {
        let logical = `[${m.targetColumn}]`;
        if (usedLogical.has(logical)) logical = `[${m.targetTable}_${m.targetColumn}]`;
        usedLogical.add(logical);
        colsMap.push({ key: logical, value: `[${m.targetTable}].[${m.targetColumn}]` });
        const datatype = tableauDatatype(f.typeName);
        const info: FieldInfo = {
          dsName: ds.name,
          physicalName: logical,
          caption: f.name,
          datatype,
          role: roleFor(datatype, false),
        };
        ds.columns.set(logical, info);
        fieldInfo.set(fieldKey(dataset.name, f.name), info);
      }
      ds.colsMap = colsMap;
    }

    datasources.set(`dataset::${dataset.name}`, ds);

    const tableCount = relByName.size;
    notes.push(
      (
        `Dataset "${dataset.name}" was built as a native Tableau data model: ${tableCount} table${
          tableCount === 1 ? '' : 's'
        } ${joins.length ? 'joined in Tableau ' : ''}with no Custom SQL, so you can edit it directly.`
      ).replace(/\s+/g, ' ')
    );
    if ([...relByName.values()].some((r) => r.customSql))
      notes.push(
        `Dataset "${dataset.name}" includes a generated calendar (a computed date dimension joined in as a table).`
      );
    if (/\b(count|sum|avg|min|max)\s*\(/i.test(sql))
      notes.push(
        `Dataset "${dataset.name}": aggregations (COUNT/SUM/…) are now computed in Tableau — check each measure's aggregation in the view matches the original report.`
      );
    // Report parameters become Tableau parameters (the <Parameters> datasource
    // is emitted from usedParams) so there is no Custom SQL at all.
    const params = dataset.parameters ?? [];
    for (const name of params) usedParams.set(name.toLowerCase(), name);
    if (params.length)
      notes.push(
        `Dataset "${dataset.name}": parameter(s) ${params.join(
          ', '
        )} became Tableau parameters — wire them to the native model's filter in Tableau (they're not applied automatically).`
      );

    const whereMatch = /\bwhere\b([\s\S]*?)(?:\bgroup\s+by\b|\border\s+by\b|\bhaving\b|$)/i.exec(sql);
    const whereText = whereMatch ? whereMatch[1].trim() : '';
    if (whereText)
      notes.push(
        `Dataset "${dataset.name}": the report's WHERE filter was not auto-applied to the native model — add it in Tableau as a data-source filter: ${whereText}`
      );
    return null;
  };

  for (const dataset of model.dataSets) {
    const mapped = dataset.fields
      .filter((f): f is SsrsField => f.kind === 'data')
      .map((f) => ({ f, m: mapByKey.get(fieldKey(dataset.name, f.name)) }))
      .filter(
        (x): x is { f: SsrsField; m: ColumnMapping } =>
          !!x.m && !!x.m.targetTable && !!x.m.targetColumn
      );
    if (mapped.length === 0) continue;

    // Hand-edited (or AI-recommended) SQL override: use the provided Databricks
    // query verbatim as the Custom SQL for this dataset (a single connected
    // datasource). This wins over the native model and table mappings.
    const override = sqlOverrides?.[dataset.name]?.trim();
    if (override) {
      const id = dsCounter++;
      const ds: Datasource = {
        name: `federated.ds${id}`,
        connName: `databricks.ds${id}`,
        caption: `${dataset.name} (custom SQL)`,
        catalog: mapped[0].m.targetCatalog ?? connection.catalog,
        schema: mapped[0].m.targetSchema ?? connection.schema,
        table: dataset.name,
        columns: new Map(),
        calcs: [],
        customSql: rewriteParams(override, dataset.parameters ?? []),
      };
      datasources.set(`dataset::${dataset.name}`, ds);
      for (const { f, m } of mapped) addField(ds, dataset.name, f, m.targetColumn!);
      notes.push(
        `Dataset "${dataset.name}" uses your custom SQL query verbatim — review it in Tableau.`
      );
      continue;
    }

    const dsTableMaps = tableMapByDataset.get(dataset.name) ?? [];
    // Use Custom SQL (the translated query) whenever the query is more than a
    // plain "SELECT ... FROM one_table": joins, a WHERE / GROUP BY / HAVING
    // filter, a TOP, or parameters. This preserves the filter logic and lets
    // @params become Tableau parameters. Only a bare single-table select gets a
    // simple native table relation.
    const hasFilter =
      !!dataset.commandText &&
      /(\bwhere\b|\bgroup\s+by\b|\bhaving\b|\bselect\s+top\b)/i.test(dataset.commandText);
    const useJoinedSql =
      !!dataset.commandText &&
      (dataset.joins.length > 0 ||
        hasFilter ||
        (dataset.parameters?.length ?? 0) > 0 ||
        dsTableMaps.some((tm) => tm.generate));

    if (!useJoinedSql) {
      for (const { f, m } of mapped) addField(ensureDatasource(m), dataset.name, f, m.targetColumn!);
      continue;
    }

    // ---- Try a NATIVE Tableau data model (real tables joined in Tableau, no
    // Custom SQL) so the workbook is fully editable and Tableau does the
    // aggregation. Falls back to Custom SQL when the query can't be modelled
    // natively; `nativeReason` explains why for the conversion notes.
    const nativeReason = buildNativeDatasource(dataset, mapped, dsTableMaps);
    if (nativeReason === null) continue;

    const id = dsCounter++;
    // Translate the query to Databricks SQL (re-point tables + rename columns),
    // then embed it as Custom SQL. An explicit per-dataset SQL override, if the
    // user edited the query by hand, is handled earlier (sqlOverrides).
    const translated = translateDatasetSql(
      dataset,
      mappings,
      dsTableMaps,
      connection,
      model.dataSources
    );
    const { unresolved, usedCalendar } = translated;
    const ds: Datasource = {
      name: `federated.ds${id}`,
      connName: `databricks.ds${id}`,
      caption: `${dataset.name} (joined)`,
      catalog: mapped[0].m.targetCatalog ?? connection.catalog,
      schema: mapped[0].m.targetSchema ?? connection.schema,
      table: dataset.name,
      columns: new Map(),
      calcs: [],
      customSql: rewriteParams(translated.sql, dataset.parameters ?? []),
    };
    datasources.set(`dataset::${dataset.name}`, ds);
    for (const { f, m } of mapped) addField(ds, dataset.name, f, m.targetColumn!);

    if (usedCalendar) {
      notes.push(
        `Dataset "${dataset.name}" uses a generated calendar (a computed daily date dimension, no table needed) with columns like date, year, month, month_end — adjust its date range in the Custom SQL if required.`
      );
    }
    notes.push(
      `Dataset "${dataset.name}" was kept as Custom SQL because ${nativeReason}. Joins and filters are preserved — review the query in Tableau.`
    );
    for (const n of translated.notes) notes.push(`"${dataset.name}" SQL: ${n}`);
    if (unresolved.length)
      notes.push(
        `Dataset "${dataset.name}": source table(s) ${unresolved.join(
          ', '
        )} weren't mapped to Databricks — update them in the Custom SQL.`
      );
  }

  // Dataset -> dominant datasource (for calcs / charts whose fields we resolve).
  const datasetDs = new Map<string, Datasource>();
  for (const dataset of model.dataSets) {
    const counts = new Map<Datasource, number>();
    for (const f of dataset.fields) {
      const info = fieldInfo.get(fieldKey(dataset.name, f.name));
      if (!info) continue;
      const ds = [...datasources.values()].find((d) => d.name === info.dsName);
      if (ds) counts.set(ds, (counts.get(ds) ?? 0) + 1);
    }
    let best: Datasource | undefined;
    let bestN = -1;
    for (const [ds, n] of counts) {
      if (n > bestN) {
        best = ds;
        bestN = n;
      }
    }
    if (best) datasetDs.set(dataset.name, best);
  }

  // 2. Calculated fields -> calcs on the dataset's dominant datasource.
  const calcName = new Map<string, string>(); // fieldKey -> [Calculation_x]
  let calcCounter = 0;
  for (const dataset of model.dataSets) {
    const ds = datasetDs.get(dataset.name);
    if (!ds) continue;
    for (const f of dataset.fields as SsrsField[]) {
      if (f.kind !== 'calculated' || !f.expression) continue;
      const { formula, confident, note } = translateExpression(f.expression);
      const id = `[Calculation_${calcCounter++}]`;
      const datatype = tableauDatatype(f.typeName);
      const hasAgg = /\b(SUM|AVG|COUNT|COUNTD|MIN|MAX)\(/.test(formula);
      ds.calcs.push({
        name: id,
        caption: f.name,
        formula,
        datatype,
        role: roleFor(datatype, hasAgg),
        note: confident ? undefined : note,
      });
      calcName.set(fieldKey(dataset.name, f.name), id);
      if (!confident) notes.push(`Calculated field "${f.name}": ${note}`);
    }
  }

  if (datasources.size === 0) {
    notes.push(
      'No fields were mapped to Databricks tables, so the workbook has an empty data model. Map fields and export again.'
    );
  }

  // ---- Render datasources -------------------------------------------------
  const dsXml = [...datasources.values()]
    .map((ds) => {
      const cols = [...ds.columns.values()]
        .map(
          (c) =>
            `      <column caption='${esc(c.caption)}' datatype='${c.datatype}' name='${esc(
              c.physicalName
            )}' role='${c.role}' type='${tableauTypeAttr(c.role)}' />`
        )
        .join('\n');
      const calcs = ds.calcs
        .map(
          (c) =>
            `      <column caption='${esc(c.caption)}' datatype='${c.datatype}' name='${esc(
              c.name
            )}' role='${c.role}' type='${tableauTypeAttr(c.role)}'>\n` +
            `        <calculation class='tableau' formula='${esc(c.formula)}' />\n` +
            `      </column>`
        )
        .join('\n');
      const relation = ds.relationXml
        ? ds.relationXml
        : ds.customSql
          ? `<relation connection='${ds.connName}' name='${esc(ds.table)}' type='text'>${esc(
              ds.customSql
            )}</relation>`
          : `<relation connection='${ds.connName}' name='${esc(ds.table)}' table='[${esc(
              ds.schema
            )}].[${esc(ds.table)}]' type='table' />`;
      const colsMapXml =
        ds.colsMap && ds.colsMap.length
          ? `\n        <cols>\n` +
            ds.colsMap.map((c) => `          <map key='${esc(c.key)}' value='${esc(c.value)}' />`).join('\n') +
            `\n        </cols>`
          : '';
      const filtersXml = ds.dsFilters && ds.dsFilters.length ? '\n' + ds.dsFilters.join('\n') : '';
      return `    <datasource caption='${esc(ds.caption)}' inline='true' name='${ds.name}' version='18.1'>
      <connection class='federated'>
        <named-connections>
          <named-connection caption='${esc(connection.host)}' name='${ds.connName}'>
            <connection ${CONN_ATTRS(connection, ds.catalog, ds.schema)} />
          </named-connection>
        </named-connections>
        ${relation}${colsMapXml}
      </connection>${filtersXml}
${cols}
${calcs}
    </datasource>`;
    })
    .join('\n');

  // ---- Parameters datasource (from SSRS @params, e.g. date ranges) --------
  // Date parameters that weren't inlined as a relative expression fall back to
  // a Tableau parameter with a dropdown of month-end dates, defaulting to the
  // month SSRS used (from its "dateadd(month, -N, getdate())" helper).
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateLit = (d: Date) => `#${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}#`;
  const monthEnd = (year: number, monthIndex: number) => new Date(year, monthIndex + 1, 0);
  // Number of months to subtract per the SSRS "dateadd(month, -N, getdate())".
  const offsetFromExpr = (expr?: string): number => {
    const m = /dateadd\s*\(\s*month\s*,\s*-?\s*(\d+)/i.exec(expr ?? '');
    return m ? parseInt(m[1], 10) : 1;
  };

  let paramsXml = '';
  if (usedParams.size > 0) {
    const now = new Date();
    // A dropdown list of month-end dates: last 48 months through next 1 month.
    const monthEnds: Date[] = [];
    for (let k = 48; k >= -1; k--) monthEnds.push(monthEnd(now.getFullYear(), now.getMonth() - k));
    const members = monthEnds.map((d) => `        <member value='${dateLit(d)}' />`).join('\n');

    const cols = [...usedParams.values()]
      .map((name) => {
        const lower = name.toLowerCase();
        const expr = paramDefaultExpr.get(lower);
        const isDate = /date|time/.test(lower) || (expr ? /getdate|dateadd|date_/i.test(expr) : false);
        const isNum = /(^|_)(id|count|qty|quantity|num|amount|amt|year|month|day)($|_)/.test(lower);
        if (isDate) {
          const off = offsetFromExpr(expr);
          const def = monthEnd(now.getFullYear(), now.getMonth() - off);
          const lit = dateLit(def);
          return (
            `      <column caption='${esc(name)}' datatype='date' name='[${esc(name)}]' ` +
            `param-domain-type='list' role='measure' type='quantitative' value='${lit}'>\n` +
            `        <calculation class='tableau' formula='${lit}' />\n` +
            `        <members>\n${members}\n        </members>\n` +
            `      </column>`
          );
        }
        const datatype = isNum ? 'integer' : 'string';
        const role = isNum ? 'measure' : 'dimension';
        const typeAttr = isNum ? 'quantitative' : 'nominal';
        const value = isNum ? '0' : '""';
        return (
          `      <column caption='${esc(name)}' datatype='${datatype}' name='[${esc(name)}]' ` +
          `param-domain-type='any' role='${role}' type='${typeAttr}' value='${esc(value)}'>\n` +
          `        <calculation class='tableau' formula='${esc(value)}' />\n` +
          `      </column>`
        );
      })
      .join('\n');
    paramsXml =
      `    <datasource hasconnection='false' inline='true' name='Parameters' version='18.1'>\n` +
      `      <aliases enabled='yes' />\n${cols}\n    </datasource>\n`;
    const dateParams = [...usedParams.values()].filter(
      (n) =>
        /date|time/.test(n.toLowerCase()) ||
        /getdate|dateadd|date_/i.test(paramDefaultExpr.get(n.toLowerCase()) ?? '')
    );
    notes.push(
      `Report parameter(s) ${[...usedParams.values()].join(', ')} became Tableau parameters.` +
        (dateParams.length
          ? ` Date parameter(s) ${dateParams.join(
              ', '
            )} show a dropdown of month-end dates and default to the month SSRS used (from its "dateadd(month, -N, …)" rule). Adjust the list/defaults in Tableau if needed.`
          : '')
    );
  }
  if (paramInline.size > 0) {
    notes.push(
      `Date range(s) ${[...paramInline.keys()].join(
        ', '
      )} are computed relative to the current date in the query (e.g. ${[...paramInline.values()][0]}), so they roll forward automatically each run.`
    );
  }

  // ---- Worksheets ---------------------------------------------------------
  const worksheets: { name: string; xml: string; dsName: string }[] = [];

  const resolveField = (datasetName: string | undefined, field: string | undefined) => {
    if (!datasetName || !field) return undefined;
    const info = fieldInfo.get(fieldKey(datasetName, field));
    if (info) return { name: info.physicalName, role: info.role, dsName: info.dsName };
    const calc = calcName.get(fieldKey(datasetName, field));
    if (calc) {
      const ds = datasetDs.get(datasetName);
      return { name: calc, role: 'measure' as const, dsName: ds?.name ?? '' };
    }
    return undefined;
  };

  const MARK_CLASS: Record<string, string> = {
    Column: 'Bar',
    Bar: 'Bar',
    Line: 'Line',
    Area: 'Area',
    Pie: 'Pie',
    Scatter: 'Circle',
  };

  const makeWorksheet = (item: ReportItem): void => {
    const ds = datasetDs.get(item.datasetName ?? '');
    if (!ds) return;

    const dims: string[] = [];
    const measures: string[] = [];
    const instances: string[] = [];
    const seen = new Set<string>();

    const addPill = (name: string, role: 'measure' | 'dimension') => {
      if (role === 'measure') {
        const inst = `[${name.replace(/[[\]]/g, '')}:qk]`;
        if (!seen.has(inst)) {
          instances.push(
            `          <column-instance column='${esc(name)}' derivation='Sum' name='${esc(
              inst
            )}' pivot='key' type='quantitative' />`
          );
          seen.add(inst);
        }
        measures.push(`[${ds.name}].${inst}`);
      } else {
        const inst = `[none:${name.replace(/[[\]]/g, '')}:nk]`;
        if (!seen.has(inst)) {
          instances.push(
            `          <column-instance column='${esc(name)}' derivation='None' name='${esc(
              inst
            )}' pivot='key' type='nominal' />`
          );
          seen.add(inst);
        }
        dims.push(`[${ds.name}].${inst}`);
      }
    };

    if (item.type === 'chart') {
      for (const cat of item.categoryFields ?? []) {
        const r = resolveField(item.datasetName, cat);
        if (r) addPill(r.name, 'dimension');
      }
      for (const s of item.series ?? []) {
        const r = resolveField(item.datasetName, s.field);
        if (r) addPill(r.name, 'measure');
      }
    } else if (item.type === 'tablix') {
      for (const c of item.columns ?? []) {
        const r = resolveField(item.datasetName, c.field);
        if (!r) continue;
        addPill(r.name, c.aggregate ? 'measure' : r.role);
      }
    }

    if (dims.length === 0 && measures.length === 0) return;

    const markClass = item.type === 'tablix' ? 'Text' : MARK_CLASS[item.chartType ?? 'Column'] ?? 'Automatic';
    // Vertical "Column" charts: category across columns, measure up rows.
    let cols = '';
    let rows = '';
    if (item.type === 'chart' && (item.chartType === 'Bar')) {
      rows = dims.join(' / ');
      cols = measures.join(' / ');
    } else if (item.type === 'chart') {
      cols = dims.join(' / ');
      rows = measures.join(' / ');
    } else {
      // table: dimensions down rows, measures as text
      rows = dims.join(' / ');
      cols = measures.join(' / ');
    }

    const depCols = [...ds.columns.values()]
      .map(
        (c) =>
          `          <column datatype='${c.datatype}' name='${esc(c.physicalName)}' role='${
            c.role
          }' type='${tableauTypeAttr(c.role)}' />`
      )
      .join('\n');

    const xml = `    <worksheet name='${esc(item.name)}'>
      <table>
        <view>
          <datasources>
            <datasource caption='${esc(ds.caption)}' name='${ds.name}' />
          </datasources>
          <datasource-dependencies datasource='${ds.name}'>
${depCols}
${instances.join('\n')}
          </datasource-dependencies>
          <aggregation value='true' />
        </view>
        <style />
        <panes>
          <pane selection-relaxation-option='selection-relaxation-allow'>
            <view>
              <breakdown value='auto' />
            </view>
            <mark class='${markClass}' />
          </pane>
        </panes>
        <rows>${rows}</rows>
        <cols>${cols}</cols>
      </table>
    </worksheet>`;
    worksheets.push({ name: item.name, xml, dsName: ds.name });
  };

  for (const item of model.items) {
    if (item.type === 'chart' || item.type === 'tablix') makeWorksheet(item);
  }

  // Warn about any visual that couldn't be turned into a sheet (so the user
  // isn't surprised when a report with N visuals produces fewer worksheets).
  const builtNames = new Set(worksheets.map((w) => w.name));
  for (const item of model.items) {
    if ((item.type === 'chart' || item.type === 'tablix') && !builtNames.has(item.name)) {
      const ds = datasetDs.get(item.datasetName ?? '');
      notes.push(
        ds
          ? `Visual "${item.name}" (${item.type}) wasn't built as a sheet because none of its fields are mapped to Databricks columns — map them on the dataset "${item.datasetName}" and export again.`
          : `Visual "${item.name}" (${item.type}) wasn't built as a sheet because its dataset "${item.datasetName}" has no mapped columns yet.`
      );
    }
  }

  const worksheetsXml = worksheets.map((w) => w.xml).join('\n');

  // ---- Dashboard (mirror SSRS layout) -------------------------------------
  const PX = 96;
  const dashW = Math.max(400, Math.round(model.pageWidth * PX));
  const dashH = Math.max(300, Math.round(model.pageHeight * PX));
  let zoneId = 2;
  const zones: string[] = [];

  // Text zones from SSRS textboxes (titles / labels) for look-and-feel.
  for (const item of model.items) {
    if (item.type !== 'textbox' || !item.text || item.isExpression) continue;
    const x = Math.round(item.box.left * PX);
    const y = Math.round(item.box.top * PX);
    const w = Math.max(40, Math.round(item.box.width * PX));
    const h = Math.max(20, Math.round(item.box.height * PX));
    const color = item.style.color ? ` color='${esc(item.style.color)}'` : '';
    const fs = item.style.fontSize ? ` fontsize='${esc(item.style.fontSize.replace(/pt/i, ''))}'` : '';
    const bold = /bold/i.test(item.style.fontWeight ?? '') ? ` bold='true'` : '';
    zones.push(
      `        <zone h='${h}' id='${zoneId++}' w='${w}' x='${x}' y='${y}' type-v2='text'>
          <formatted-text>
            <run${color}${fs}${bold}>${esc(item.text)}</run>
          </formatted-text>
        </zone>`
    );
  }

  // Worksheet zones positioned from their originating report item.
  for (const w of worksheets) {
    const item = model.items.find((i) => i.name === w.name);
    const box = item?.box ?? { left: 0, top: 0, width: model.pageWidth, height: 2 };
    const x = Math.round(box.left * PX);
    const y = Math.round(box.top * PX);
    const zw = Math.max(120, Math.round(box.width * PX));
    const zh = Math.max(120, Math.round(box.height * PX));
    zones.push(
      `        <zone h='${zh}' id='${zoneId++}' name='${esc(w.name)}' w='${zw}' x='${x}' y='${y}' />`
    );
  }

  const dashboardXml = `    <dashboard name='${esc(model.reportName)}'>
      <style />
      <size maxheight='${dashH}' maxwidth='${dashW}' minheight='${dashH}' minwidth='${dashW}' />
      <zones>
        <zone h='${dashH}' id='1' w='${dashW}' x='0' y='0'>
${zones.join('\n')}
        </zone>
      </zones>
    </dashboard>`;

  // A <window class='worksheet'> must contain <cards> (Tableau's content model
  // is `(cards, viewpoint?)` for worksheets; only dashboard windows use
  // <viewpoints>). Emitting <viewpoints/> here makes Tableau refuse to load the
  // workbook, so build the standard pages/filters/marks + columns/rows cards.
  const worksheetWindows = worksheets
    .map(
      (w) => `    <window class='worksheet' name='${esc(w.name)}' maximized='true'>
      <cards>
        <edge name='left'>
          <strip size='160'>
            <card type='pages' />
            <card type='filters' />
            <card type='marks' />
          </strip>
        </edge>
        <edge name='top'>
          <strip size='2147483647'>
            <card type='columns' />
          </strip>
          <strip size='2147483647'>
            <card type='rows' />
          </strip>
        </edge>
      </cards>
    </window>`
    )
    .join('\n');

  // Dashboard window: <viewpoints> (one per sheet) then <active>, matching what
  // Tableau itself writes for a dashboard without device-specific layouts.
  const dashboardViewpoints = worksheets
    .map((w) => `        <viewpoint name='${esc(w.name)}' />`)
    .join('\n');
  const dashboardWindow = `    <window class='dashboard' name='${esc(model.reportName)}'>
      <viewpoints>
${dashboardViewpoints}
      </viewpoints>
      <active id='-1' />
    </window>`;

  // Only emit worksheets/dashboards/windows when there's at least one sheet,
  // so we never produce an empty dashboard window (which is invalid).
  const hasSheets = worksheets.length > 0;
  const worksheetsSection = hasSheets ? `  <worksheets>\n${worksheetsXml}\n  </worksheets>\n` : '';
  const dashboardsSection = hasSheets ? `  <dashboards>\n${dashboardXml}\n  </dashboards>\n` : '';
  const windowsSection = hasSheets
    ? `  <windows source-height='30'>\n${worksheetWindows}\n${dashboardWindow}\n  </windows>\n`
    : '';

  const xml = `<?xml version='1.0' encoding='utf-8' ?>

<!-- Generated by the SSRS to Tableau Converter from ${esc(model.reportName)} -->
<workbook source-build='2021.1.0 (20211.21.0217.1203)' source-platform='win' version='18.1' xmlns:user='http://www.tableausoftware.com/xml/user'>
  <preferences>
    <preference name='ui.encoding.shelf.height' value='24' />
    <preference name='ui.shelf.height' value='26' />
  </preferences>
  <datasources>
${paramsXml}${dsXml}
  </datasources>
${worksheetsSection}${dashboardsSection}${windowsSection}</workbook>
`;

  return { xml, notes };
}

/** Package a .twb string into a .twbx (zip) buffer. */
export async function packageTwbx(twb: string, reportName: string): Promise<Buffer> {
  const zip = new JSZip();
  const safe = reportName.replace(/[^A-Za-z0-9_-]+/g, '_') || 'workbook';
  zip.file(`${safe}.twb`, twb);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
