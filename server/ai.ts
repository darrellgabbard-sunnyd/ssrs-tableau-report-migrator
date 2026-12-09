import { createWorkspaceClient, type WorkspaceClient } from '@databricks/appkit';
import type { AiModelRecommendation, SqlJoin } from '../shared/model.js';
import { translateDateExpr } from './convert/sql.js';

interface StatementResponse {
  statement_id?: string;
  status?: { state?: string; error?: { message?: string } };
  result?: { data_array?: string[][] };
}

/** Run a read-only SQL statement on-behalf-of the user and return the first scalar cell. */
async function runScalar(
  client: WorkspaceClient,
  warehouseId: string,
  statement: string,
  parameters: { name: string; value: string; type?: string }[]
): Promise<string> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const submit = await client.request({
    method: 'POST',
    path: '/api/2.0/sql/statements',
    headers,
    body: JSON.stringify({
      warehouse_id: warehouseId,
      statement,
      parameters,
      wait_timeout: '30s',
      on_wait_timeout: 'CONTINUE',
      disposition: 'INLINE',
      format: 'JSON_ARRAY',
    }),
  });
  let data = (await submit.json()) as StatementResponse;

  // Poll while the statement is still running.
  for (let i = 0; i < 40; i++) {
    const state = data.status?.state;
    if (state === 'SUCCEEDED') break;
    if (state === 'FAILED' || state === 'CANCELED' || state === 'CLOSED') {
      throw new Error(data.status?.error?.message ?? `Statement ${state?.toLowerCase()}.`);
    }
    if (!data.statement_id) throw new Error('No statement id returned.');
    await new Promise((r) => setTimeout(r, 2000));
    const poll = await client.request({
      method: 'GET',
      path: `/api/2.0/sql/statements/${data.statement_id}`,
    });
    data = (await poll.json()) as StatementResponse;
  }
  if (data.status?.state !== 'SUCCEEDED') {
    throw new Error('The AI request timed out. Please try again.');
  }
  const cell = data.result?.data_array?.[0]?.[0];
  if (cell == null) throw new Error('The AI returned an empty response.');
  return cell;
}

/** Strip markdown code fences and isolate the first JSON object in a string. */
function extractJson(text: string): string | undefined {
  let t = text.trim();
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t);
  if (fence) t = fence[1].trim();
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) return t.slice(start, end + 1);
  return undefined;
}

interface RecommendInput {
  datasetName: string;
  sql: string;
  dialect?: string;
  sourceTables: string[];
  joins: SqlJoin[];
  fields: string[];
}

function buildPrompt(input: RecommendInput): string {
  const joinText = input.joins
    .map((j) => `${j.joinType.toUpperCase()} JOIN ${j.leftTable} <-> ${j.rightTable}${j.on ? ` ON ${j.on}` : ''}`)
    .join('; ');
  return [
    'You are a senior data architect helping migrate a Microsoft SSRS report to Databricks (Lakehouse, Unity Catalog, Delta tables).',
    'Analyse the dataset query below and recommend how to model this data on Databricks.',
    '',
    `Source SQL dialect: ${input.dialect || 'SQL Server'}`,
    `Dataset name: ${input.datasetName}`,
    `Source tables detected: ${input.sourceTables.join(', ') || '(none)'}`,
    `Joins detected: ${joinText || '(none)'}`,
    `Output fields: ${input.fields.join(', ') || '(none)'}`,
    '',
    'Source query:',
    '"""',
    input.sql.slice(0, 15000),
    '"""',
    '',
    'Return ONLY a single valid minified JSON object (no markdown, no commentary) with exactly this shape:',
    '{',
    '"summary": string (2-3 sentences describing what this report/data represents),',
    '"modelType": string (one of "star", "snowflake", or "flat/denormalized" with a short reason),',
    '"tables": [{"source": string, "suggestedName": string (snake_case Databricks table name), "grain": string, "role": string ("fact" or "dimension"), "notes": string}],',
    '"joins": [{"left": string, "right": string, "type": string, "keys": string, "notes": string}],',
    '"fieldMappings": [{"field": string (one of the output fields listed above, exactly), "table": string (the suggestedName of the table it should come from), "column": string (snake_case Databricks column name)}],',
    '"recommendation": string (how to structure the target model, partitioning/keys, and anything to watch when re-pointing to Databricks),',
    '"databricksSql": string (a Databricks SQL SELECT equivalent of the source query, using backtick identifiers and Spark SQL functions)',
    '}',
    'IMPORTANT: fieldMappings MUST contain exactly one entry for EVERY output field listed above.',
  ].join('\n');
}

/**
 * Translate SSRS / SQL Server scalar *date* expressions (often parameter
 * defaults built from getdate() and custom UDFs) into equivalent **relative**
 * Databricks SQL expressions. Returns a map of the same keys to Databricks SQL.
 */
export async function translateDateExprs(input: {
  exprs: Record<string, string>;
  dialect?: string;
}): Promise<Record<string, string>> {
  const names = Object.keys(input.exprs);
  if (names.length === 0) return {};

  // Deterministic translation first; only ask the AI about expressions it
  // can't confidently handle (e.g. custom scalar UDFs).
  const out: Record<string, string> = {};
  const needsAi: string[] = [];
  for (const n of names) {
    const t = translateDateExpr(String(input.exprs[n]));
    if (t.confident) out[n] = t.sql;
    else needsAi.push(n);
  }
  if (needsAi.length === 0) return out;

  const warehouseId = process.env.DATABRICKS_SQL_WAREHOUSE_ID;
  if (!warehouseId) {
    throw Object.assign(
      new Error('No SQL warehouse is configured for AI analysis (DATABRICKS_SQL_WAREHOUSE_ID).'),
      { status: 503 }
    );
  }
  const client = createWorkspaceClient({ host: process.env.DATABRICKS_HOST });
  const listing = needsAi
    .map((n) => `- ${n}: ${String(input.exprs[n]).slice(0, 2000)}`)
    .join('\n');
  const prompt = [
    `You are converting Microsoft SSRS / ${input.dialect || 'SQL Server'} scalar DATE expressions`,
    'into equivalent Databricks (Spark) SQL scalar expressions.',
    'These expressions compute report date-range defaults and MUST stay RELATIVE to the current',
    'date so they roll forward automatically. Use current_date(), add_months(), date_add(),',
    'date_sub(), last_day(), date_trunc() and cast(... as date) as needed. Preserve the intent',
    '(for example "last day of the month N months ago" => last_day(add_months(current_date(), -N))).',
    'Do NOT reference any custom scalar function or table; return a self-contained expression.',
    'Each expression must evaluate to a DATE.',
    '',
    'Expressions (name: SQL):',
    listing,
    '',
    'Return ONLY a single valid minified JSON object mapping each name to its Databricks SQL',
    'expression string, no markdown and no commentary. Example: {"enddate":"last_day(add_months(current_date(), -1))"}',
  ].join('\n');

  const raw = await runScalar(client, warehouseId, 'SELECT ai_gen(:prompt) AS result', [
    { name: 'prompt', value: prompt, type: 'STRING' },
  ]);
  const json = extractJson(raw);
  if (json) {
    try {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      for (const n of needsAi) {
        const v = parsed[n];
        if (typeof v === 'string' && v.trim()) out[n] = v.trim();
      }
    } catch {
      // return whatever we have (possibly empty)
    }
  }
  return out;
}

/** Turn the raw ai_gen text into a structured recommendation (best-effort). */
function parseRecommendation(raw: string): AiModelRecommendation {
  const json = extractJson(raw);
  if (json) {
    try {
      const parsed = JSON.parse(json) as Partial<AiModelRecommendation>;
      return {
        summary: String(parsed.summary ?? '').trim() || 'The AI did not return a summary.',
        modelType: parsed.modelType ? String(parsed.modelType) : undefined,
        tables: Array.isArray(parsed.tables)
          ? parsed.tables.map((t) => ({
              source: String(t.source ?? ''),
              suggestedName: String(t.suggestedName ?? ''),
              grain: t.grain ? String(t.grain) : undefined,
              role: t.role ? String(t.role) : undefined,
              notes: t.notes ? String(t.notes) : undefined,
            }))
          : [],
        joins: Array.isArray(parsed.joins)
          ? parsed.joins.map((j) => ({
              left: String(j.left ?? ''),
              right: String(j.right ?? ''),
              type: String(j.type ?? 'inner'),
              keys: j.keys ? String(j.keys) : undefined,
              notes: j.notes ? String(j.notes) : undefined,
            }))
          : [],
        fieldMappings: Array.isArray(parsed.fieldMappings)
          ? parsed.fieldMappings
              .map((f) => ({
                field: String(f.field ?? ''),
                table: String(f.table ?? ''),
                column: String(f.column ?? ''),
              }))
              .filter((f) => f.field && f.column)
          : [],
        recommendation: String(parsed.recommendation ?? '').trim(),
        databricksSql: parsed.databricksSql ? String(parsed.databricksSql) : undefined,
      };
    } catch {
      // fall through to raw
    }
  }
  return {
    summary: 'The AI response could not be structured; showing its raw output.',
    tables: [],
    joins: [],
    fieldMappings: [],
    recommendation: '',
    raw: raw.slice(0, 8000),
  };
}

function aiClient(): { client: WorkspaceClient; warehouseId: string } {
  const warehouseId = process.env.DATABRICKS_SQL_WAREHOUSE_ID;
  if (!warehouseId) {
    throw Object.assign(
      new Error('No SQL warehouse is configured for AI analysis (DATABRICKS_SQL_WAREHOUSE_ID).'),
      { status: 503 }
    );
  }
  // Run the AI function as the app's own identity (M2M). The function calls a
  // foundation-model serving endpoint under the hood, which a scope-limited
  // on-behalf-of-user token can't reach in the default app space.
  const client = createWorkspaceClient({ host: process.env.DATABRICKS_HOST });
  return { client, warehouseId };
}

const RUNNING_STATES = new Set(['PENDING', 'RUNNING']);

/**
 * Submit the model-recommendation `ai_gen` statement and return quickly. The
 * SQL Statement API waits only a few seconds; if the model (or a cold
 * warehouse) needs longer the caller polls `pollModelRecommendation`, so the
 * work never hangs on one long HTTP request (which the Apps front-door would
 * cut off at ~60s).
 */
export async function startModelRecommendation(
  input: RecommendInput
): Promise<{ statementId?: string; recommendation?: AiModelRecommendation }> {
  const { client, warehouseId } = aiClient();
  const prompt = buildPrompt(input);
  const res = await client.request({
    method: 'POST',
    path: '/api/2.0/sql/statements',
    headers: new Headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      warehouse_id: warehouseId,
      statement: 'SELECT ai_gen(:prompt) AS result',
      parameters: [{ name: 'prompt', value: prompt, type: 'STRING' }],
      wait_timeout: '5s',
      on_wait_timeout: 'CONTINUE',
      disposition: 'INLINE',
      format: 'JSON_ARRAY',
    }),
  });
  const data = (await res.json()) as StatementResponse;
  const state = data.status?.state;
  if (state === 'FAILED' || state === 'CANCELED' || state === 'CLOSED') {
    throw new Error(data.status?.error?.message ?? `The AI request ${state.toLowerCase()}.`);
  }
  if (state === 'SUCCEEDED') {
    const cell = data.result?.data_array?.[0]?.[0];
    if (cell == null) throw new Error('The AI returned an empty response.');
    return { recommendation: parseRecommendation(cell) };
  }
  if (!data.statement_id) throw new Error('No statement id was returned for the AI request.');
  return { statementId: data.statement_id };
}

/** Poll a previously-submitted recommendation statement. */
export async function pollModelRecommendation(
  statementId: string
): Promise<{ done: boolean; recommendation?: AiModelRecommendation }> {
  const { client } = aiClient();
  const res = await client.request({
    method: 'GET',
    path: `/api/2.0/sql/statements/${encodeURIComponent(statementId)}`,
  });
  const data = (await res.json()) as StatementResponse;
  const state = data.status?.state;
  if (state === 'SUCCEEDED') {
    const cell = data.result?.data_array?.[0]?.[0];
    if (cell == null) throw new Error('The AI returned an empty response.');
    return { done: true, recommendation: parseRecommendation(cell) };
  }
  if (!state || RUNNING_STATES.has(state)) return { done: false };
  throw new Error(data.status?.error?.message ?? `The AI request ${state.toLowerCase()}.`);
}
