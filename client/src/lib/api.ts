import type {
  AiModelRecommendation,
  CatalogTable,
  ColumnMapping,
  DatabricksConnection,
  ExportRequest,
  ReportModel,
  SqlJoin,
  TableauModel,
  TableMapping,
} from '@shared/model';

async function asError(res: Response): Promise<never> {
  let message = `Request failed (${res.status})`;
  try {
    const body = (await res.json()) as { error?: string; issues?: string[] };
    if (body.error) message = body.error;
    if (body.issues?.length) message += ` ${body.issues.join(' ')}`;
  } catch {
    // ignore
  }
  throw new Error(message);
}

export async function parseRdl(xml: string, fileName: string): Promise<ReportModel> {
  const res = await fetch('/api/rdl/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ xml, fileName }),
  });
  if (!res.ok) return asError(res);
  const data = (await res.json()) as { model: ReportModel };
  return data.model;
}

export async function fetchCatalogs(): Promise<string[]> {
  const res = await fetch('/api/catalog/catalogs');
  if (!res.ok) return asError(res);
  return ((await res.json()) as { catalogs: string[] }).catalogs;
}

export async function fetchSchemas(catalog: string): Promise<string[]> {
  const res = await fetch(`/api/catalog/schemas?catalog=${encodeURIComponent(catalog)}`);
  if (!res.ok) return asError(res);
  return ((await res.json()) as { schemas: string[] }).schemas;
}

export async function fetchTables(catalog: string, schema: string): Promise<CatalogTable[]> {
  const res = await fetch(
    `/api/catalog/tables?catalog=${encodeURIComponent(catalog)}&schema=${encodeURIComponent(schema)}`
  );
  if (!res.ok) return asError(res);
  return ((await res.json()) as { tables: CatalogTable[] }).tables;
}

export interface ExportResult {
  blob: Blob;
  fileName: string;
  notes: string[];
}

export async function exportTableau(req: ExportRequest): Promise<ExportResult> {
  const res = await fetch('/api/tableau/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (!res.ok) return asError(res);
  const blob = await res.blob();
  const safe = (req.model.reportName || 'workbook').replace(/[^A-Za-z0-9_-]+/g, '_');
  const fileName = `${safe}.${req.format}`;
  let notes: string[] = [];
  const header = res.headers.get('X-Conversion-Notes');
  if (header) {
    try {
      notes = JSON.parse(decodeURIComponent(header)) as string[];
    } catch {
      notes = [];
    }
  }
  return { blob, fileName, notes };
}

export interface TableauImportResult {
  model: TableauModel;
  twb: string;
  packaged: boolean;
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result);
      resolve(result.includes(',') ? result.split(',')[1] : result);
    };
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}

export async function importTableau(file: File): Promise<TableauImportResult> {
  const fileBase64 = await readAsBase64(file);
  const res = await fetch('/api/tableau/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileBase64, fileName: file.name }),
  });
  if (!res.ok) return asError(res);
  return (await res.json()) as TableauImportResult;
}

export async function rewriteTableau(req: {
  twb: string;
  mappings: ColumnMapping[];
  connection: DatabricksConnection;
  format: 'twb' | 'twbx';
  workbookName: string;
}): Promise<ExportResult> {
  const res = await fetch(
    `/api/tableau/rewrite?name=${encodeURIComponent(req.workbookName)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        twb: req.twb,
        mappings: req.mappings,
        connection: req.connection,
        format: req.format,
      }),
    }
  );
  if (!res.ok) return asError(res);
  const blob = await res.blob();
  const safe = (req.workbookName || 'workbook').replace(/[^A-Za-z0-9_-]+/g, '_');
  const fileName = `${safe}.${req.format}`;
  let notes: string[] = [];
  const header = res.headers.get('X-Conversion-Notes');
  if (header) {
    try {
      notes = JSON.parse(decodeURIComponent(header)) as string[];
    } catch {
      notes = [];
    }
  }
  return { blob, fileName, notes };
}

export async function recommendModel(input: {
  datasetName: string;
  sql: string;
  dialect?: string;
  sourceTables: string[];
  joins: SqlJoin[];
  fields: string[];
}): Promise<AiModelRecommendation> {
  // Submit the analysis, then poll. The AI call (and a cold warehouse) can take
  // well over a minute, so we never hold a single request open long enough to
  // hit the Databricks Apps ~60s gateway timeout.
  const res = await fetch('/api/ai/recommend', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) return asError(res);
  const started = (await res.json()) as {
    statementId?: string;
    recommendation?: AiModelRecommendation;
  };
  if (started.recommendation) return started.recommendation;
  if (!started.statementId) throw new Error('The AI analysis could not be started.');

  const deadline = Date.now() + 4 * 60 * 1000; // up to 4 minutes
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2500));
    const poll = await fetch(`/api/ai/recommend?id=${encodeURIComponent(started.statementId)}`);
    if (!poll.ok) return asError(poll);
    const body = (await poll.json()) as { done: boolean; recommendation?: AiModelRecommendation };
    if (body.done && body.recommendation) return body.recommendation;
  }
  throw new Error('The AI analysis took too long. The warehouse may be starting — please retry.');
}

export async function translateSql(input: {
  model: ReportModel;
  datasetName: string;
  mappings: ColumnMapping[];
  tableMappings?: TableMapping[];
  catalog?: string;
  schema?: string;
}): Promise<{ sql: string; unresolved: string[] }> {
  const res = await fetch('/api/sql/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) return asError(res);
  return (await res.json()) as { sql: string; unresolved: string[] };
}

export async function translateDates(input: {
  exprs: Record<string, string>;
  dialect?: string;
}): Promise<Record<string, string>> {
  const res = await fetch('/api/dates/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) return asError(res);
  return ((await res.json()) as { translations: Record<string, string> }).translations;
}

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
