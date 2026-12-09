import { XMLParser } from 'fast-xml-parser';
import type {
  ReportItem,
  ReportItemType,
  ReportModel,
  SsrsDataSet,
  SsrsDataSource,
  SsrsField,
  SsrsParameter,
  Style,
  TablixColumn,
  ChartSeries,
} from '../../shared/model.js';
import { analyzeSql } from './sql.js';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  textNodeName: '#text',
});

/** Normalise fast-xml-parser's "single object OR array" shape to an array. */
function arr<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

function text(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object' && '#text' in (v as Record<string, unknown>)) {
    return text((v as Record<string, unknown>)['#text']);
  }
  return undefined;
}

/** Convert an RDL size token (e.g. "2in", "5.08cm", "72pt", "96px") to inches. */
function toInches(v: unknown): number {
  const s = text(v);
  if (!s) return 0;
  const m = s.match(/^([\d.]+)\s*(in|cm|mm|pt|px)?$/i);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  switch ((m[2] || 'in').toLowerCase()) {
    case 'cm':
      return n / 2.54;
    case 'mm':
      return n / 25.4;
    case 'pt':
      return n / 72;
    case 'px':
      return n / 96;
    default:
      return n;
  }
}

function parseStyle(node: Record<string, unknown> | undefined): Style {
  const style: Style = {};
  const s = node?.Style as Record<string, unknown> | undefined;
  if (!s) return style;
  style.color = text(s.Color);
  style.backgroundColor = text(s.BackgroundColor);
  style.fontFamily = text(s.FontFamily);
  style.fontSize = text(s.FontSize);
  style.fontWeight = text(s.FontWeight);
  style.textAlign = text(s.TextAlign);
  return style;
}

const FIELD_RE = /(?:(Sum|Avg|Count|CountDistinct|Max|Min|First|Last|StDev|Var)\s*\()?\s*Fields!([A-Za-z0-9_]+)\.Value/i;

function extractFieldRef(expr: string | undefined): { field?: string; aggregate?: string } {
  if (!expr) return {};
  const m = expr.match(FIELD_RE);
  if (!m) return {};
  return { aggregate: m[1] ? m[1] : undefined, field: m[2] };
}

function parseFields(dataSetNode: Record<string, unknown>): SsrsField[] {
  const fieldsNode = dataSetNode.Fields as Record<string, unknown> | undefined;
  return arr(fieldsNode?.Field as Record<string, unknown> | Record<string, unknown>[]).map((f) => {
    const name = String(f['@_Name'] ?? 'Field');
    const dataField = text(f.DataField);
    const expression = text(f.Value);
    const typeName = text(f.TypeName);
    return {
      name,
      dataField: dataField || undefined,
      expression: expression || undefined,
      typeName: typeName || undefined,
      kind: expression && !dataField ? 'calculated' : 'data',
    } satisfies SsrsField;
  });
}

/** Remove any password/credential from a connection string before it's shown. */
function redactConnectString(connect: string): string {
  return connect.replace(/\b(password|pwd)\s*=\s*[^;]*/gi, '$1=***');
}

function parseConnectString(connect: string | undefined): {
  server?: string;
  port?: string;
  database?: string;
  auth?: string;
  user?: string;
} {
  if (!connect) return {};
  const serverRaw = connect
    .match(/(?:Data Source|Server|Address|Addr|Network Address)\s*=\s*([^;]+)/i)?.[1]
    ?.trim();
  let server = serverRaw;
  let port: string | undefined;
  if (serverRaw) {
    // SQL Server uses `host,port`; others use `host:port`.
    const m = serverRaw.match(/^(.*?)\s*[,:]\s*(\d{1,5})$/);
    if (m) {
      server = m[1].trim();
      port = m[2];
    }
  }
  const database = connect.match(/(?:Initial Catalog|Database)\s*=\s*([^;]+)/i)?.[1]?.trim();
  const user = connect.match(/(?:User Id|User ID|UID|User)\s*=\s*([^;]+)/i)?.[1]?.trim();
  const integrated = /(?:Integrated Security|Trusted_Connection)\s*=\s*(?:SSPI|true|yes)/i.test(
    connect
  );
  const auth = integrated
    ? 'Integrated (Windows)'
    : user
      ? `SQL login (${user})`
      : undefined;
  return { server, port, database, auth, user };
}

let itemCounter = 0;
function nextId(): string {
  itemCounter += 1;
  return `item_${itemCounter}`;
}

function cellExpressions(node: Record<string, unknown>): string[] {
  // Collect all textbox Value strings found anywhere under this tablix cell.
  const out: string[] = [];
  const walk = (n: unknown) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    const rec = n as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'TextRun') {
        for (const tr of arr<Record<string, unknown>>(v as Record<string, unknown>)) {
          const val = text(tr.Value);
          if (val !== undefined) out.push(val);
        }
      } else if (typeof v === 'object') {
        walk(v);
      }
    }
  };
  walk(node);
  return out;
}

function parseTablix(node: Record<string, unknown>, box: ReturnType<typeof getBox>): ReportItem {
  const datasetName = text(node.DataSetName);
  const body = node.TablixBody as Record<string, unknown> | undefined;
  const colCount = arr(
    (body?.TablixColumns as Record<string, unknown> | undefined)?.TablixColumn as
      | Record<string, unknown>
      | Record<string, unknown>[]
  ).length;
  const rows = arr(
    (body?.TablixRows as Record<string, unknown> | undefined)?.TablixRow as
      | Record<string, unknown>
      | Record<string, unknown>[]
  );

  // Row 0 is typically the header; a following row holds the data expressions.
  const rowValues: string[][] = rows.map((row) => {
    const cells = arr(
      (row.TablixCells as Record<string, unknown> | undefined)?.TablixCell as
        | Record<string, unknown>
        | Record<string, unknown>[]
    );
    return cells.map((cell) => cellExpressions(cell).join(' ') || '');
  });

  const headerRow = rowValues[0] ?? [];
  const dataRow =
    rowValues.find((r, i) => i > 0 && r.some((v) => /Fields!/.test(v))) ?? rowValues[1] ?? [];

  const columns: TablixColumn[] = [];
  const n = Math.max(colCount, headerRow.length, dataRow.length);
  for (let i = 0; i < n; i++) {
    const header = (headerRow[i] ?? '').replace(/^=/, '').trim();
    const expr = (dataRow[i] ?? '').trim();
    const { field, aggregate } = extractFieldRef(expr);
    columns.push({
      header: header && !/Fields!/.test(header) ? header : field ?? `Column ${i + 1}`,
      field,
      expression: expr || undefined,
      aggregate,
    });
  }

  return {
    id: nextId(),
    type: 'tablix',
    name: String(node['@_Name'] ?? 'Table'),
    box,
    style: parseStyle(node),
    datasetName,
    columns: columns.filter((c) => c.field || c.header),
  };
}

const CHART_TYPE_MAP: Record<string, string> = {
  Column: 'Column',
  Bar: 'Bar',
  Line: 'Line',
  Area: 'Area',
  Shape: 'Pie',
  Pie: 'Pie',
  Scatter: 'Scatter',
  Range: 'Area',
};

function parseChart(node: Record<string, unknown>, box: ReturnType<typeof getBox>): ReportItem {
  const datasetName = text(node.DataSetName);
  const seriesCol = arr(
    (
      (node.ChartData as Record<string, unknown> | undefined)?.ChartSeriesCollection as
        | Record<string, unknown>
        | undefined
    )?.ChartSeries as Record<string, unknown> | Record<string, unknown>[]
  );

  const series: ChartSeries[] = [];
  let chartType = 'Column';
  for (const s of seriesCol) {
    const t = text(s.Type);
    if (t && CHART_TYPE_MAP[t]) chartType = CHART_TYPE_MAP[t];
    const points = arr(
      (s.ChartDataPoints as Record<string, unknown> | undefined)?.ChartDataPoint as
        | Record<string, unknown>
        | Record<string, unknown>[]
    );
    for (const p of points) {
      const yExpr = text(
        (p.ChartDataPointValues as Record<string, unknown> | undefined)?.Y
      );
      const { field, aggregate } = extractFieldRef(yExpr);
      series.push({ field, aggregate, name: text(s['@_Name']) });
    }
  }

  // Category fields from the category hierarchy group expressions.
  // Canonical path: Chart > ChartCategoryHierarchy > ChartMembers > ChartMember.
  const categoryFields: string[] = [];
  const hierarchy = node.ChartCategoryHierarchy as Record<string, unknown> | undefined;
  const members = arr<Record<string, unknown>>(
    (hierarchy?.ChartMembers as Record<string, unknown> | undefined)?.ChartMember as
      | Record<string, unknown>
      | Record<string, unknown>[]
  );
  for (const member of members) {
    const groupExpr = text(
      (
        (member.Group as Record<string, unknown> | undefined)?.GroupExpressions as
          | Record<string, unknown>
          | undefined
      )?.GroupExpression
    );
    const { field } = extractFieldRef(groupExpr);
    if (field && !categoryFields.includes(field)) categoryFields.push(field);
  }

  return {
    id: nextId(),
    type: 'chart',
    name: String(node['@_Name'] ?? 'Chart'),
    box,
    style: parseStyle(node),
    datasetName,
    chartType,
    categoryFields,
    series: series.filter((s) => s.field),
  };
}

function parseTextbox(node: Record<string, unknown>, box: ReturnType<typeof getBox>): ReportItem {
  const values = cellExpressions(node);
  const raw = values.join(' ').trim();
  const isExpression = raw.startsWith('=');
  return {
    id: nextId(),
    type: 'textbox',
    name: String(node['@_Name'] ?? 'Text'),
    box,
    style: parseStyle(node),
    text: raw.replace(/^=/, '') || String(node['@_Name'] ?? ''),
    isExpression,
  };
}

function getBox(node: Record<string, unknown>, offsetTop: number, offsetLeft: number) {
  return {
    top: offsetTop + toInches(node.Top),
    left: offsetLeft + toInches(node.Left),
    height: toInches(node.Height) || 0.5,
    width: toInches(node.Width) || 1,
  };
}

const ITEM_HANDLERS: Record<string, ReportItemType> = {
  Textbox: 'textbox',
  Tablix: 'tablix',
  Chart: 'chart',
  Image: 'image',
  Line: 'line',
  Subreport: 'subreport',
};

function parseReportItems(
  reportItemsNode: Record<string, unknown> | undefined,
  offsetTop: number,
  offsetLeft: number,
  out: ReportItem[]
) {
  if (!reportItemsNode) return;
  for (const [tag, value] of Object.entries(reportItemsNode)) {
    for (const node of arr(value as Record<string, unknown> | Record<string, unknown>[])) {
      if (typeof node !== 'object') continue;
      const box = getBox(node, offsetTop, offsetLeft);
      if (tag === 'Rectangle') {
        // Descend into the container, keeping absolute positions.
        parseReportItems(
          node.ReportItems as Record<string, unknown> | undefined,
          box.top,
          box.left,
          out
        );
        continue;
      }
      const type = ITEM_HANDLERS[tag];
      if (!type) continue;
      if (type === 'tablix') out.push(parseTablix(node, box));
      else if (type === 'chart') out.push(parseChart(node, box));
      else if (type === 'textbox') out.push(parseTextbox(node, box));
      else
        out.push({
          id: nextId(),
          type,
          name: String(node['@_Name'] ?? tag),
          box,
          style: parseStyle(node),
        });
    }
  }
}

export function parseRdl(xml: string, reportName = 'SSRS Report'): ReportModel {
  itemCounter = 0;
  const doc = parser.parse(xml) as Record<string, unknown>;
  const report = doc.Report as Record<string, unknown> | undefined;
  if (!report) {
    throw new Error('Not a valid RDL file: no <Report> root element found.');
  }

  const warnings: string[] = [];

  // Data sources
  const dsNodes = arr(
    (report.DataSources as Record<string, unknown> | undefined)?.DataSource as
      | Record<string, unknown>
      | Record<string, unknown>[]
  );
  const dataSources: SsrsDataSource[] = dsNodes.map((ds) => {
    const cp = ds.ConnectionProperties as Record<string, unknown> | undefined;
    const connectString = text(cp?.ConnectString);
    const reference = text(ds.DataSourceReference);
    const parsed = parseConnectString(connectString);
    return {
      name: String(ds['@_Name'] ?? 'DataSource'),
      dataProvider: text(cp?.DataProvider) ?? (reference ? 'Shared data source' : undefined),
      reference,
      // Never surface credentials — redact any password before it leaves the server.
      connectString: connectString ? redactConnectString(connectString) : undefined,
      ...parsed,
    };
  });

  // Data sets
  const dataSetNodes = arr(
    (report.DataSets as Record<string, unknown> | undefined)?.DataSet as
      | Record<string, unknown>
      | Record<string, unknown>[]
  );
  const dataSets: SsrsDataSet[] = dataSetNodes.map((d) => {
    const q = d.Query as Record<string, unknown> | undefined;
    const commandText = text(q?.CommandText);
    const analyzed = analyzeSql(commandText);
    return {
      name: String(d['@_Name'] ?? 'DataSet'),
      dataSourceName: text(q?.DataSourceName),
      commandType: text(q?.CommandType) ?? 'Text',
      commandText,
      fields: parseFields(d),
      referencedTables: analyzed.tables,
      joins: analyzed.joins,
      parameters: analyzed.parameters,
      filterColumns: analyzed.filterColumns,
      aliases: analyzed.aliases,
    };
  });

  // Parameters
  const paramNodes = arr(
    (report.ReportParameters as Record<string, unknown> | undefined)?.ReportParameter as
      | Record<string, unknown>
      | Record<string, unknown>[]
  );
  const parameters: SsrsParameter[] = paramNodes.map((p) => ({
    name: String(p['@_Name'] ?? 'Parameter'),
    dataType: text(p.DataType),
    prompt: text(p.Prompt),
    allowMultiple: text(p.MultiValue) === 'true',
  }));

  // Report items — RDL 2016 nests under ReportSections, older puts Body at root.
  const items: ReportItem[] = [];
  let pageWidth = 0;
  let pageHeight = 0;
  const sections = arr(
    (report.ReportSections as Record<string, unknown> | undefined)?.ReportSection as
      | Record<string, unknown>
      | Record<string, unknown>[]
  );
  const bodies: Record<string, unknown>[] = sections.length
    ? sections
        .map((s) => s.Body as Record<string, unknown> | undefined)
        .filter((b): b is Record<string, unknown> => !!b)
    : [report.Body as Record<string, unknown>].filter(
        (b): b is Record<string, unknown> => !!b
      );

  for (const body of bodies) {
    pageHeight += toInches(body.Height);
    pageWidth = Math.max(pageWidth, toInches(body.Width));
    parseReportItems(body.ReportItems as Record<string, unknown> | undefined, 0, 0, items);
  }
  if (sections.length) {
    const section = sections[0];
    pageWidth = Math.max(pageWidth, toInches(section.Width));
  } else {
    pageWidth = Math.max(pageWidth, toInches(report.Width));
  }
  if (!pageWidth) pageWidth = 8.5;
  if (!pageHeight) pageHeight = 11;

  if (!dataSets.length) warnings.push('No datasets were found in this report.');
  if (!items.length) warnings.push('No visual report items (tables, charts, text) were found.');
  const hasStoredProc = dataSets.some((d) => d.commandType === 'StoredProcedure');
  if (hasStoredProc)
    warnings.push(
      'One or more datasets use a stored procedure. Map the columns it returns to Databricks tables manually.'
    );

  return {
    reportName,
    pageWidth,
    pageHeight,
    dataSources,
    dataSets,
    parameters,
    items,
    warnings,
  };
}
