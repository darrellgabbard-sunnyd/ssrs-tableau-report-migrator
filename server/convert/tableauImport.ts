import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import JSZip from 'jszip';
import type {
  ColumnMapping,
  DatabricksConnection,
  SqlJoin,
  TableauDatasource,
  TableauModel,
  TableauSourceTable,
} from '../../shared/model.js';
import { translateSqlToDatabricks } from './sql.js';

// fast-xml-parser preserve-order node. A node is an object with exactly one
// content key (a tag name -> child array, or '#text' -> string) plus an
// optional ':@' attribute bag.
type Attrs = Record<string, string>;
type PONode = Record<string, unknown>;

const PO_OPTS = {
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseTagValue: false,
  trimValues: false,
  commentPropName: '#comment',
  cdataPropName: '#cdata',
} as const;

const SOURCE_CLASSES = new Set(['sqlserver', 'oracle', 'mysql', 'postgres', 'teradata', 'db2']);

function parser() {
  return new XMLParser(PO_OPTS);
}
function builder() {
  return new XMLBuilder({ ...PO_OPTS, format: true, suppressEmptyNode: true });
}

function tagOf(node: PONode): string | undefined {
  for (const k of Object.keys(node)) if (k !== ':@') return k;
  return undefined;
}
function childrenOf(node: PONode, tag: string): PONode[] {
  const v = node[tag];
  return Array.isArray(v) ? (v as PONode[]) : [];
}
function attrsOf(node: PONode): Attrs {
  const a = node[':@'];
  return (a && typeof a === 'object' ? (a as Attrs) : {}) as Attrs;
}
/** Flatten a Tableau join <expression> tree into readable text. */
function exprToString(node: PONode): string {
  const op = attrsOf(node)['@_op'] ?? '';
  const kids = childrenOf(node, 'expression').filter((k) => tagOf(k) === 'expression');
  if (kids.length === 0) return op;
  if (kids.length === 1) return `${op}${exprToString(kids[0])}`;
  return kids.map(exprToString).join(` ${op} `);
}
function textOf(node: PONode): string {
  const tag = tagOf(node);
  if (!tag) return '';
  const kids = childrenOf(node, tag);
  const t = kids.find((k) => typeof k['#text'] === 'string');
  return t ? String(t['#text']) : '';
}
function setText(node: PONode, value: string): void {
  const tag = tagOf(node);
  if (!tag) return;
  const kids = node[tag];
  if (Array.isArray(kids)) {
    const t = (kids as PONode[]).find((k) => typeof k['#text'] === 'string');
    if (t) t['#text'] = value;
    else (kids as PONode[]).push({ '#text': value });
  }
}

/** Depth-first collect every node whose tag matches `tag`. */
function findAll(nodes: PONode[], tag: string, out: PONode[] = []): PONode[] {
  for (const node of nodes) {
    const t = tagOf(node);
    if (t === tag) out.push(node);
    if (t) findAll(childrenOf(node, t), tag, out);
  }
  return out;
}
function findFirst(nodes: PONode[], tag: string): PONode | undefined {
  return findAll(nodes, tag, [])[0];
}

function stripBrackets(s: string): string {
  return s.replace(/^\[|\]$/g, '');
}
function parseQualified(table: string): { schema?: string; name: string } {
  const parts = table.split('].[').map((p) => stripBrackets(p));
  if (parts.length >= 2) return { schema: parts[parts.length - 2], name: parts[parts.length - 1] };
  return { name: stripBrackets(table) };
}

// ---------------------------------------------------------------------------
// Read .twb text from a .twb or .twbx buffer.
// ---------------------------------------------------------------------------
export async function extractTwb(
  buffer: Buffer,
  fileName: string
): Promise<{ twb: string; packaged: boolean }> {
  const isZip = buffer.length > 2 && buffer[0] === 0x50 && buffer[1] === 0x4b; // 'PK'
  if (isZip || /\.twbx$/i.test(fileName)) {
    const zip = await JSZip.loadAsync(buffer);
    const entry = Object.values(zip.files).find((f) => /\.twb$/i.test(f.name) && !f.dir);
    if (!entry) throw new Error('No .twb workbook was found inside the .twbx package.');
    return { twb: await entry.async('string'), packaged: true };
  }
  return { twb: buffer.toString('utf8'), packaged: false };
}

// ---------------------------------------------------------------------------
// Parse a workbook into an editable source model.
// ---------------------------------------------------------------------------
export function parseTableau(twb: string, workbookName = 'Workbook'): TableauModel {
  const tree = parser().parse(twb) as PONode[];
  const workbook = findFirst(tree, 'workbook');
  if (!workbook) throw new Error('This file is not a Tableau workbook (no <workbook> element).');

  const warnings: string[] = [];
  const datasources: TableauDatasource[] = [];

  const dsNodes = findAll(childrenOf(workbook, 'workbook'), 'datasource');
  for (const ds of dsNodes) {
    const dsAttrs = attrsOf(ds);
    const name = dsAttrs['@_name'] ?? 'datasource';
    const caption = dsAttrs['@_caption'] ?? name;
    const dsChildren = childrenOf(ds, 'datasource');

    const connection = findFirst(dsChildren, 'connection');
    if (!connection) continue; // parameters / federated-only without connection
    const connAttrs = attrsOf(connection);
    const connClass = connAttrs['@_class'] ?? 'unknown';

    // Underlying source connection (native, or inner of a federated conn).
    let sourceConn = connection;
    let sourceClass = connClass;
    if (connClass === 'federated') {
      const inner = findAll(childrenOf(connection, 'connection'), 'connection').find(
        (c) => attrsOf(c)['@_class'] && attrsOf(c)['@_class'] !== 'federated'
      );
      if (inner) {
        sourceConn = inner;
        sourceClass = attrsOf(inner)['@_class'] ?? 'unknown';
      }
    }
    const sAttrs = attrsOf(sourceConn);

    const connKids = childrenOf(connection, 'connection');

    // Relations (physical tables). Custom SQL relations are type='text'.
    const relations = findAll(connKids, 'relation');
    const tables = new Map<string, TableauSourceTable>();
    let hasCustomSql = false;
    let firstRelation = '';
    for (const rel of relations) {
      const ra = attrsOf(rel);
      const type = ra['@_type'];
      if (type === 'text') {
        hasCustomSql = true;
        continue;
      }
      if (type && type !== 'table') continue;
      const relName = ra['@_name'] ?? '';
      const table = ra['@_table'] ?? '';
      if (!relName && !table) continue;
      const q = parseQualified(table);
      const key = relName || q.name;
      if (!firstRelation) firstRelation = key;
      tables.set(key, {
        relationName: key,
        table,
        schema: q.schema,
        tableName: q.name,
        columns: [],
      });
    }

    const getTable = (relationName: string): TableauSourceTable => {
      const existing = tables.get(relationName);
      if (existing) return existing;
      const created: TableauSourceTable = {
        relationName: relationName || 'Table',
        table: '',
        schema: undefined,
        tableName: relationName,
        columns: [],
      };
      tables.set(relationName || 'Table', created);
      return created;
    };

    // Index physical columns by local-name, merging three possible sources.
    interface PhysInfo {
      remoteName: string;
      localName: string;
      relation: string;
      type: string;
      caption?: string;
      role?: 'measure' | 'dimension';
    }
    const byLocal = new Map<string, PhysInfo>();

    const ensurePhys = (localName: string): PhysInfo => {
      let p = byLocal.get(localName);
      if (!p) {
        p = {
          remoteName: stripBrackets(localName),
          localName,
          relation: firstRelation,
          type: 'string',
        };
        byLocal.set(localName, p);
      }
      return p;
    };

    // (a) <cols><map key='[Field]' value='[Relation].[Column]' /> — authoritative
    // field-to-physical mapping; present even when metadata-records are absent.
    for (const colsNode of findAll(connKids, 'cols')) {
      for (const map of childrenOf(colsNode, 'cols')) {
        if (tagOf(map) !== 'map') continue;
        const ma = attrsOf(map);
        const key = ma['@_key'];
        const value = ma['@_value'];
        if (!key || !value) continue;
        const q = parseQualified(value);
        const p = ensurePhys(key);
        p.remoteName = q.name;
        if (q.schema) p.relation = q.schema; // parseQualified puts the relation in "schema"
      }
    }

    // (b) metadata-records — physical column types + relation (parent-name).
    for (const rec of findAll(connKids, 'metadata-record')) {
      if (attrsOf(rec)['@_class'] !== 'column') continue;
      const kids = childrenOf(rec, 'metadata-record');
      const remoteName = stripBrackets(textOf(findFirst(kids, 'remote-name') ?? {}));
      const localName = textOf(findFirst(kids, 'local-name') ?? {}) || `[${remoteName}]`;
      const parent = stripBrackets(textOf(findFirst(kids, 'parent-name') ?? {}));
      const type = textOf(findFirst(kids, 'local-type') ?? {});
      if (!remoteName && !localName) continue;
      const p = ensurePhys(localName);
      if (remoteName) p.remoteName = remoteName;
      if (parent) p.relation = parent;
      if (type) p.type = type;
    }

    // (c) datasource-level <column> — captions, roles, and calculated fields.
    const calculatedFields: { name: string; caption: string; formula: string }[] = [];
    for (const col of dsChildren.filter((n) => tagOf(n) === 'column')) {
      const ca = attrsOf(col);
      const localName = ca['@_name'];
      if (!localName) continue;
      const calc = findFirst(childrenOf(col, 'column'), 'calculation');
      if (calc) {
        calculatedFields.push({
          name: stripBrackets(localName),
          caption: ca['@_caption'] ?? stripBrackets(localName),
          formula: attrsOf(calc)['@_formula'] ?? '',
        });
        continue;
      }
      const p = ensurePhys(localName);
      if (ca['@_caption']) p.caption = ca['@_caption'];
      if (ca['@_datatype']) p.type = ca['@_datatype'];
      const role = ca['@_role'];
      if (role === 'measure' || role === 'dimension') p.role = role;
    }

    // Place every physical column under its relation.
    for (const p of byLocal.values()) {
      if (!p.remoteName) continue;
      const t = getTable(p.relation || firstRelation || 'Table');
      if (t.columns.some((c) => c.localName === p.localName)) continue;
      const role: 'measure' | 'dimension' =
        p.role ?? (/int|real|double|decimal|float|number|bigint/.test(p.type) ? 'measure' : 'dimension');
      t.columns.push({
        remoteName: p.remoteName,
        localName: p.localName,
        type: p.type || 'string',
        caption: p.caption,
        role,
      });
    }

    // Joins between physical tables (relation type='join' with a clause).
    const joins: SqlJoin[] = [];
    for (const jrel of findAll(connKids, 'relation')) {
      if (attrsOf(jrel)['@_type'] !== 'join') continue;
      const kids = childrenOf(jrel, 'relation');
      const childRels = kids.filter((k) => tagOf(k) === 'relation');
      const clause = kids.find((k) => tagOf(k) === 'clause');
      const kind = (attrsOf(jrel)['@_join'] ?? 'inner').toLowerCase();
      const left = childRels[0] ? attrsOf(childRels[0])['@_name'] ?? '' : '';
      const right = childRels[1] ? attrsOf(childRels[1])['@_name'] ?? '' : '';
      const expr = clause ? childrenOf(clause, 'clause').find((k) => tagOf(k) === 'expression') : undefined;
      joins.push({
        joinType: (['inner', 'left', 'right', 'full'] as const).includes(
          kind as 'inner' | 'left' | 'right' | 'full'
        )
          ? (kind as 'inner' | 'left' | 'right' | 'full')
          : 'inner',
        leftTable: stripBrackets(left),
        rightTable: stripBrackets(right),
        on: expr ? exprToString(expr) : '',
        keys: [],
      });
    }

    // Custom SQL (relation type='text') and connection-level Initial SQL.
    const customSqlParts: string[] = [];
    for (const rel of findAll(connKids, 'relation')) {
      if (attrsOf(rel)['@_type'] === 'text') {
        const t = textOf(rel).trim();
        if (t) customSqlParts.push(t);
      }
    }
    const initialSql = (sAttrs['@_one-time-sql'] ?? '').trim() || undefined;

    datasources.push({
      name,
      caption,
      connectionClass: connClass,
      sourceClass,
      server: sAttrs['@_server'],
      database: sAttrs['@_dbname'],
      tables: [...tables.values()].filter((t) => t.columns.length > 0 || t.table),
      calculatedFields,
      joins,
      hasCustomSql,
      customSql: customSqlParts.length ? customSqlParts.join('\n\n') : undefined,
      initialSql,
    });
    if (hasCustomSql)
      warnings.push(
        `Data source "${caption}" uses Custom SQL. Its table references and SQL dialect were converted to Databricks — review the query in Tableau.`
      );
    if (initialSql)
      warnings.push(
        `Data source "${caption}" has Initial SQL. It was carried over and converted to Databricks syntax — review it in Tableau.`
      );
  }

  if (datasources.length === 0)
    warnings.push('No relational data sources were found to re-point in this workbook.');

  return { workbookName, datasources, warnings };
}

// ---------------------------------------------------------------------------
// Rewrite: swap source connections to Databricks, remap tables/columns.
// ---------------------------------------------------------------------------
function el(tag: string, attrs: Attrs, children: PONode[] = []): PONode {
  const node: PONode = { [tag]: children };
  if (Object.keys(attrs).length) node[':@'] = attrs;
  return node;
}

/** Normalised lookup keys for a source table: relation name + table-name tails. */
function sourceTableKeys(relName: string, table: string | undefined): string[] {
  const norm = (s: string) => s.replace(/[[\]"`]/g, '').trim().toLowerCase();
  const keys = new Set<string>();
  if (relName) keys.add(norm(relName));
  if (table) {
    const parts = table.split('.').map(norm).filter(Boolean);
    for (let take = parts.length; take >= 1; take--) {
      keys.add(parts.slice(parts.length - take).join('.'));
    }
  }
  return [...keys];
}

function databricksConnAttrs(c: DatabricksConnection, oneTimeSql = ''): Attrs {
  return {
    '@_class': 'databricks',
    '@_server': c.host,
    '@_port': '443',
    '@_dbname': c.catalog,
    '@_schema': c.schema,
    '@_sparkservertype': 'sql_endpoint',
    '@_httppath': c.httpPath,
    '@_authentication': 'auth-oauth',
    '@_ssl': 'true',
    '@_thrifttransport': '2',
    '@_one-time-sql': oneTimeSql,
  };
}

export function rewriteTableau(
  twb: string,
  mappings: ColumnMapping[],
  connection: DatabricksConnection
): { twb: string; notes: string[] } {
  const notes: string[] = [];
  const byKey = new Map<string, ColumnMapping>();
  for (const m of mappings) byKey.set(m.sourceKey, m);

  const tree = parser().parse(twb) as PONode[];
  const workbook = findFirst(tree, 'workbook');
  if (!workbook) throw new Error('This file is not a Tableau workbook (no <workbook> element).');

  const dsNodes = findAll(childrenOf(workbook, 'workbook'), 'datasource');
  let connIndex = 0;

  for (const ds of dsNodes) {
    const dsName = attrsOf(ds)['@_name'] ?? 'datasource';
    const dsChildren = childrenOf(ds, 'datasource');
    const connection_ = findFirst(dsChildren, 'connection');
    if (!connection_) continue;
    const connAttrs = attrsOf(connection_);
    const connClass = connAttrs['@_class'] ?? 'unknown';
    if (connClass !== 'federated' && !SOURCE_CLASSES.has(connClass)) continue;

    connIndex++;

    // Capture the source dialect + original Initial SQL before we swap anything.
    let srcClass = connClass;
    let originalInitialSql = connAttrs['@_one-time-sql'] ?? '';
    if (connClass === 'federated') {
      const inner0 = findAll(childrenOf(connection_, 'connection'), 'connection').find(
        (c) => attrsOf(c)['@_class'] && attrsOf(c)['@_class'] !== 'federated'
      );
      if (inner0) {
        srcClass = attrsOf(inner0)['@_class'] ?? connClass;
        originalInitialSql = attrsOf(inner0)['@_one-time-sql'] ?? originalInitialSql;
      }
    }

    // Build source->target maps from the ORIGINAL relations/mappings, so Custom
    // SQL and Initial SQL can be repointed before relations are overwritten.
    const tableMap = new Map<string, string>();
    const columnMap = new Map<string, string>();
    for (const rel of findAll(childrenOf(connection_, 'connection'), 'relation')) {
      const ra = attrsOf(rel);
      if (ra['@_type'] && ra['@_type'] !== 'table') continue;
      const relName = ra['@_name'] ?? parseQualified(ra['@_table'] ?? '').name;
      const m = mappings.find(
        (x) => x.sourceKey.startsWith(`${dsName}::${relName}::`) && x.targetTable
      );
      if (!m?.targetTable) continue;
      const cat = m.targetCatalog ?? connection.catalog;
      const sch = m.targetSchema ?? connection.schema;
      const target = `\`${cat}\`.\`${sch}\`.\`${m.targetTable}\``;
      for (const k of sourceTableKeys(relName, ra['@_table'])) tableMap.set(k, target);
    }
    const targetTables: { catalog: string; schema: string; table: string }[] = [];
    const seenTarget = new Set<string>();
    for (const m of mappings) {
      if (m.sourceKey.split('::')[0] !== dsName) continue;
      const col = m.sourceKey.split('::').pop() ?? '';
      if (col && m.targetColumn) columnMap.set(col.toLowerCase(), m.targetColumn);
      if (m.targetTable) {
        const cat = m.targetCatalog ?? connection.catalog;
        const sch = m.targetSchema ?? connection.schema;
        const k = `${cat}.${sch}.${m.targetTable}`;
        if (!seenTarget.has(k)) {
          seenTarget.add(k);
          targetTables.push({ catalog: cat, schema: sch, table: m.targetTable });
        }
      }
    }

    const translatedInitialSql = originalInitialSql
      ? translateSqlToDatabricks(originalInitialSql, {
          tableMap,
          targetTables,
          columnMap,
          sourceClass: srcClass,
        }).sql
      : '';
    const dbAttrs = databricksConnAttrs(connection, translatedInitialSql);

    if (connClass === 'federated') {
      // Swap the inner source connection to Databricks in place.
      const inners = findAll(childrenOf(connection_, 'connection'), 'connection');
      const inner = inners.find(
        (c) => attrsOf(c)['@_class'] && attrsOf(c)['@_class'] !== 'federated'
      );
      if (inner) inner[':@'] = { ...dbAttrs };
    } else {
      // Native connection -> wrap into a federated connection.
      const kids = childrenOf(connection_, 'connection');
      const relationAndMeta = kids.filter((k) => {
        const t = tagOf(k);
        return t === 'relation' || t === 'metadata-records' || t === 'cols' || t === 'metadata-record';
      });
      const namedConn = el(
        'named-connection',
        { '@_caption': connection.host, '@_name': `databricks.${dsName}` },
        [el('connection', dbAttrs, [])]
      );
      const newChildren: PONode[] = [el('named-connections', {}, [namedConn]), ...relationAndMeta];
      connection_['connection'] = newChildren;
      connection_[':@'] = { '@_class': 'federated' };
    }

    // Remap relations (physical tables).
    const relations = findAll(childrenOf(connection_, 'connection'), 'relation');
    for (const rel of relations) {
      const ra = attrsOf(rel);
      if (ra['@_type'] && ra['@_type'] !== 'table') continue;
      const relName = ra['@_name'] ?? parseQualified(ra['@_table'] ?? '').name;
      // Find any mapped column under this relation to learn the target table.
      const m = mappings.find(
        (x) => x.sourceKey.startsWith(`${dsName}::${relName}::`) && x.targetTable
      );
      if (m?.targetTable) {
        const schema = m.targetSchema ?? connection.schema;
        ra['@_table'] = `[${schema}].[${m.targetTable}]`;
        rel[':@'] = ra;
      }
    }

    // Remap column physical names (remote-name) — keep local-name/parent-name.
    const records = findAll(childrenOf(connection_, 'connection'), 'metadata-record');
    for (const rec of records) {
      if (attrsOf(rec)['@_class'] !== 'column') continue;
      const kids = childrenOf(rec, 'metadata-record');
      const parent = stripBrackets(textOf(findFirst(kids, 'parent-name') ?? {}));
      const remoteNode = findFirst(kids, 'remote-name');
      if (!remoteNode) continue;
      const remote = stripBrackets(textOf(remoteNode));
      const m = byKey.get(`${dsName}::${parent}::${remote}`);
      if (m?.targetColumn) setText(remoteNode, m.targetColumn);
    }

    // Remap <cols> field->physical maps: value = [relation].[column]. This is
    // what Tableau resolves fields through, so it must track remote-name.
    for (const colsNode of findAll(childrenOf(connection_, 'connection'), 'cols')) {
      for (const map of childrenOf(colsNode, 'cols')) {
        if (tagOf(map) !== 'map') continue;
        const ma = attrsOf(map);
        const value = ma['@_value'];
        if (!value) continue;
        const q = parseQualified(value);
        if (!q.schema) continue;
        const m = byKey.get(`${dsName}::${q.schema}::${q.name}`);
        if (m?.targetColumn) {
          ma['@_value'] = `[${q.schema}].[${m.targetColumn}]`;
          map[':@'] = ma;
        }
      }
    }

    // Remap join-clause column references: op='[relation].[column]'. Join type
    // and structure are left untouched, so the model's joins stay intact.
    const unmappedJoinKeys = new Set<string>();
    for (const expr of findAll(childrenOf(connection_, 'connection'), 'expression')) {
      const ea = attrsOf(expr);
      const op = ea['@_op'];
      if (!op) continue;
      const mm = /^\[([^\]]+)\]\.\[([^\]]+)\]$/.exec(op);
      if (!mm) continue;
      const m = byKey.get(`${dsName}::${mm[1]}::${mm[2]}`);
      if (m?.targetColumn) {
        ea['@_op'] = `[${mm[1]}].[${m.targetColumn}]`;
        expr[':@'] = ea;
      } else {
        unmappedJoinKeys.add(`${mm[1]}.${mm[2]}`);
      }
    }
    if (unmappedJoinKeys.size)
      notes.push(
        `Join key(s) ${[...unmappedJoinKeys].join(', ')} in "${dsName}" weren't mapped — confirm the column names exist in Databricks.`
      );

    // Translate Custom SQL (relation type='text') to Databricks dialect + tables.
    for (const rel of findAll(childrenOf(connection_, 'connection'), 'relation')) {
      if (attrsOf(rel)['@_type'] !== 'text') continue;
      const original = textOf(rel);
      if (!original.trim()) continue;
      const r = translateSqlToDatabricks(original, {
        tableMap,
        targetTables,
        columnMap,
        sourceClass: srcClass,
      });
      setText(rel, r.sql);
      notes.push(`Converted Custom SQL in "${dsName}" to Databricks — review it in Tableau.`);
      for (const n of r.notes) notes.push(`Custom SQL (${dsName}): ${n}`);
    }

    if (translatedInitialSql)
      notes.push(`Initial SQL in "${dsName}" was carried over and converted to Databricks syntax.`);
  }

  if (connIndex === 0)
    notes.push('No SQL Server or Oracle data sources were found to convert in this workbook.');

  const xml = builder().build(tree);
  return { twb: xml, notes };
}

export async function packageTwbxFromTwb(twb: string, workbookName: string): Promise<Buffer> {
  const zip = new JSZip();
  const safe = workbookName.replace(/[^A-Za-z0-9_-]+/g, '_') || 'workbook';
  zip.file(`${safe}.twb`, twb);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
