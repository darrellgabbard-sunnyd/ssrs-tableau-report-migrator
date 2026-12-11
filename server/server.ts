import { createApp, server } from '@databricks/appkit';
import { z } from 'zod';
import type { Request, Response } from 'express';
import { parseRdl } from './convert/rdl.js';
import { generateTwb, packageTwbx, translateDatasetSql } from './convert/tableau.js';
import {
  extractTwb,
  packageTwbxFromTwb,
  parseTableau,
  rewriteTableau,
} from './convert/tableauImport.js';
import { validateTwb } from './convert/validate.js';
import { listCatalogs, listSchemas, listTables, userWorkspaceClient } from './catalog.js';
import { startModelRecommendation, pollModelRecommendation, translateDateExprs } from './ai.js';
import type { ReportModel, SqlJoin } from '../shared/model.js';

/** Reject cross-origin state-changing requests. */
function sameOrigin(req: Request): boolean {
  const origin = req.header('origin');
  if (!origin) return true;
  try {
    const originHost = new URL(origin).hostname;
    const fwd = req.header('x-forwarded-host');
    const host = (fwd ?? req.header('host') ?? '').split(',')[0].trim();
    const appHost = host.includes('://') ? new URL(host).hostname : host.split(':')[0];
    return originHost === appHost;
  } catch {
    return false;
  }
}

function guard(req: Request, res: Response): boolean {
  if (!sameOrigin(req)) {
    res.status(403).json({ error: 'Cross-origin request rejected.' });
    return false;
  }
  return true;
}

const parseSchema = z.object({
  xml: z.string().min(1).max(30_000_000),
  fileName: z.string().max(400).optional(),
});

const connectionSchema = z.object({
  host: z.string().min(1).max(400),
  httpPath: z.string().min(1).max(400),
  catalog: z.string().min(1).max(200),
  schema: z.string().min(1).max(200),
});

const mappingSchema = z.object({
  sourceKey: z.string().max(400),
  targetCatalog: z.string().max(200).optional(),
  targetSchema: z.string().max(200).optional(),
  targetTable: z.string().max(400).optional(),
  targetColumn: z.string().max(400).optional(),
});

const tableMappingSchema = z.object({
  datasetName: z.string().max(400),
  sourceTable: z.string().max(400),
  targetCatalog: z.string().max(200).optional(),
  targetSchema: z.string().max(200).optional(),
  targetTable: z.string().max(400),
  generate: z.enum(['calendar']).optional(),
});

const exportSchema = z.object({
  model: z.unknown(),
  mappings: z.array(mappingSchema).max(5000),
  connection: connectionSchema,
  format: z.enum(['twb', 'twbx']),
  tableMappings: z.array(tableMappingSchema).max(2000).optional(),
  sqlOverrides: z.record(z.string(), z.string().max(100_000)).optional(),
  dateExprOverrides: z.record(z.string(), z.string().max(4000)).optional(),
});

const sqlTranslateSchema = z.object({
  model: z.unknown(),
  datasetName: z.string().max(400),
  mappings: z.array(mappingSchema).max(5000),
  catalog: z.string().max(200).optional(),
  schema: z.string().max(200).optional(),
  tableMappings: z.array(tableMappingSchema).max(2000).optional(),
});

const datesSchema = z.object({
  exprs: z.record(z.string().max(400), z.string().max(4000)),
  dialect: z.string().max(100).optional(),
});

const importSchema = z.object({
  fileBase64: z.string().min(1).max(90_000_000),
  fileName: z.string().max(400),
});

const rewriteSchema = z.object({
  twb: z.string().min(1).max(60_000_000),
  mappings: z.array(mappingSchema).max(20000),
  connection: connectionSchema,
  format: z.enum(['twb', 'twbx']),
});

const joinSchema = z.object({
  joinType: z.enum(['inner', 'left', 'right', 'full', 'cross']),
  leftTable: z.string().max(400),
  rightTable: z.string().max(400),
  on: z.string().max(2000),
  keys: z
    .array(z.object({ left: z.string().max(400), right: z.string().max(400) }))
    .max(50)
    .optional()
    .default([]),
});

const recommendSchema = z.object({
  datasetName: z.string().max(400),
  sql: z.string().min(1).max(100_000),
  dialect: z.string().max(100).optional(),
  sourceTables: z.array(z.string().max(400)).max(200),
  joins: z.array(joinSchema).max(200),
  fields: z.array(z.string().max(400)).max(2000),
});

await createApp({
  plugins: [server({ bodyLimit: '128mb' })],
  onPluginsReady(appkit) {
    appkit.server.extend((app) => {
      app.use((_req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        next();
      });

      // -- Parse an uploaded RDL -------------------------------------------
      app.post('/api/rdl/parse', (req, res) => {
        if (!guard(req, res)) return;
        const parsed = parseSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Please upload a valid .rdl file.' });
          return;
        }
        try {
          const name =
            parsed.data.fileName?.replace(/\.rdl$/i, '').replace(/^.*[\\/]/, '') || 'SSRS Report';
          const model = parseRdl(parsed.data.xml, name);
          res.json({ model });
        } catch (err) {
          console.error('RDL parse failed:', err);
          res.status(422).json({
            error: err instanceof Error ? err.message : 'Could not parse the report file.',
          });
        }
      });

      // -- Unity Catalog browsing (OBO) ------------------------------------
      app.get('/api/catalog/catalogs', async (req, res) => {
        try {
          const client = userWorkspaceClient(req);
          res.json({ catalogs: await listCatalogs(client) });
        } catch (err) {
          console.error('List catalogs failed:', err);
          const status = (err as { status?: number }).status ?? 502;
          res.status(status).json({ error: 'Could not list catalogs.' });
        }
      });

      app.get('/api/catalog/schemas', async (req, res) => {
        const catalog = z.string().min(1).safeParse(req.query.catalog);
        if (!catalog.success) {
          res.status(400).json({ error: 'A catalog is required.' });
          return;
        }
        try {
          const client = userWorkspaceClient(req);
          res.json({ schemas: await listSchemas(client, catalog.data) });
        } catch (err) {
          console.error('List schemas failed:', err);
          const status = (err as { status?: number }).status ?? 502;
          res.status(status).json({ error: 'Could not list schemas.' });
        }
      });

      app.get('/api/catalog/tables', async (req, res) => {
        const q = z
          .object({ catalog: z.string().min(1), schema: z.string().min(1) })
          .safeParse(req.query);
        if (!q.success) {
          res.status(400).json({ error: 'A catalog and schema are required.' });
          return;
        }
        try {
          const client = userWorkspaceClient(req);
          res.json({ tables: await listTables(client, q.data.catalog, q.data.schema) });
        } catch (err) {
          console.error('List tables failed:', err);
          const status = (err as { status?: number }).status ?? 502;
          res.status(status).json({ error: 'Could not list tables.' });
        }
      });

      // -- Export to Tableau -----------------------------------------------
      app.post('/api/tableau/export', async (req, res) => {
        if (!guard(req, res)) return;
        const parsed = exportSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'The export request was invalid.' });
          return;
        }
        const model = parsed.data.model as ReportModel;
        const { mappings, connection, format, tableMappings, sqlOverrides, dateExprOverrides } =
          parsed.data;
        try {
          const { xml, notes } = generateTwb(
            model,
            mappings,
            connection,
            tableMappings,
            sqlOverrides,
            dateExprOverrides
          );
          // Validate the generated workbook before handing it back, so a
          // malformed .twb never reaches Tableau.
          const check = validateTwb(xml);
          if (!check.valid) {
            console.error('Generated Tableau workbook failed validation:', check.errors);
            res.status(422).json({
              error: 'The generated Tableau workbook failed validation.',
              issues: check.errors,
            });
            return;
          }
          notes.push(...check.warnings);
          const safe = model.reportName?.replace(/[^A-Za-z0-9_-]+/g, '_') || 'workbook';
          if (format === 'twbx') {
            const buf = await packageTwbx(xml, model.reportName ?? 'workbook');
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Content-Disposition', `attachment; filename="${safe}.twbx"`);
            res.setHeader('X-Conversion-Notes', encodeURIComponent(JSON.stringify(notes)));
            res.send(buf);
          } else {
            res.setHeader('Content-Type', 'application/xml');
            res.setHeader('Content-Disposition', `attachment; filename="${safe}.twb"`);
            res.setHeader('X-Conversion-Notes', encodeURIComponent(JSON.stringify(notes)));
            res.send(xml);
          }
        } catch (err) {
          console.error('Tableau export failed:', err);
          res.status(500).json({ error: 'Could not generate the Tableau workbook.' });
        }
      });

      // -- Translate one dataset's SQL for the manual editor -----------------
      app.post('/api/sql/translate', (req, res) => {
        if (!guard(req, res)) return;
        const parsed = sqlTranslateSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'The SQL translation request was invalid.' });
          return;
        }
        const model = parsed.data.model as ReportModel;
        const dataset = model.dataSets?.find((d) => d.name === parsed.data.datasetName);
        if (!dataset) {
          res.status(404).json({ error: 'That dataset was not found in the report.' });
          return;
        }
        try {
          const dsTableMaps = (parsed.data.tableMappings ?? []).filter(
            (tm) => tm.datasetName === dataset.name
          );
          const result = translateDatasetSql(
            dataset,
            parsed.data.mappings,
            dsTableMaps,
            // host/httpPath aren't used by SQL translation — only catalog/schema
            // as fallbacks when a table mapping doesn't specify them.
            {
              host: '',
              httpPath: '',
              catalog: parsed.data.catalog || 'catalog',
              schema: parsed.data.schema || 'schema',
            },
            model.dataSources ?? []
          );
          res.json({ sql: result.sql, unresolved: result.unresolved });
        } catch (err) {
          console.error('SQL translate failed:', err);
          res.status(500).json({ error: 'Could not translate the query to Databricks SQL.' });
        }
      });

      // -- Import an existing Tableau workbook to re-point --------------------
      app.post('/api/tableau/import', async (req, res) => {
        if (!guard(req, res)) return;
        const parsed = importSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'Please upload a valid .twb or .twbx file.' });
          return;
        }
        try {
          const buffer = Buffer.from(parsed.data.fileBase64, 'base64');
          const { twb, packaged } = await extractTwb(buffer, parsed.data.fileName);
          const name =
            parsed.data.fileName.replace(/\.(twb|twbx)$/i, '').replace(/^.*[\\/]/, '') || 'Workbook';
          const model = parseTableau(twb, name);
          res.json({ model, twb, packaged });
        } catch (err) {
          console.error('Tableau import failed:', err);
          res.status(422).json({
            error: err instanceof Error ? err.message : 'Could not read the Tableau workbook.',
          });
        }
      });

      // -- Rewrite the workbook's connection to Databricks -------------------
      app.post('/api/tableau/rewrite', async (req, res) => {
        if (!guard(req, res)) return;
        const parsed = rewriteSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'The rewrite request was invalid.' });
          return;
        }
        const { twb, mappings, connection, format } = parsed.data;
        const workbookName = z.string().max(400).safeParse(req.query.name).data ?? 'workbook';
        const safe = workbookName.replace(/[^A-Za-z0-9_-]+/g, '_') || 'workbook';
        try {
          const result = rewriteTableau(twb, mappings, connection);
          // Validate the re-pointed workbook before download.
          const check = validateTwb(result.twb);
          if (!check.valid) {
            console.error('Rewritten Tableau workbook failed validation:', check.errors);
            res.status(422).json({
              error: 'The re-pointed Tableau workbook failed validation.',
              issues: check.errors,
            });
            return;
          }
          result.notes.push(...check.warnings);
          res.setHeader('X-Conversion-Notes', encodeURIComponent(JSON.stringify(result.notes)));
          if (format === 'twbx') {
            const buf = await packageTwbxFromTwb(result.twb, workbookName);
            res.setHeader('Content-Type', 'application/octet-stream');
            res.setHeader('Content-Disposition', `attachment; filename="${safe}.twbx"`);
            res.send(buf);
          } else {
            res.setHeader('Content-Type', 'application/xml');
            res.setHeader('Content-Disposition', `attachment; filename="${safe}.twb"`);
            res.send(result.twb);
          }
        } catch (err) {
          console.error('Tableau rewrite failed:', err);
          res.status(500).json({ error: 'Could not rewrite the Tableau workbook.' });
        }
      });

      // -- AI: recommend a target data model (OBO ai_gen) --------------------
      app.post('/api/ai/recommend', async (req, res) => {
        if (!guard(req, res)) return;
        const parsed = recommendSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'The analysis request was invalid.' });
          return;
        }
        try {
          // Submit the ai_gen statement and return fast. If it's not done within
          // a few seconds the client polls GET /api/ai/recommend, so no single
          // request blocks long enough to hit the Apps ~60s front-door timeout.
          const result = await startModelRecommendation({
            datasetName: parsed.data.datasetName,
            sql: parsed.data.sql,
            dialect: parsed.data.dialect,
            sourceTables: parsed.data.sourceTables,
            joins: parsed.data.joins as SqlJoin[],
            fields: parsed.data.fields,
          });
          res.json(result);
        } catch (err) {
          console.error('AI recommend failed:', err);
          const status = (err as { status?: number }).status ?? 502;
          res.status(status).json({
            error:
              err instanceof Error ? err.message : 'Could not analyze the query with AI right now.',
          });
        }
      });

      // -- AI: poll a submitted recommendation statement --------------------
      app.get('/api/ai/recommend', async (req, res) => {
        if (!guard(req, res)) return;
        const id = z
          .string()
          .regex(/^[A-Za-z0-9_-]{1,80}$/)
          .safeParse(req.query.id);
        if (!id.success) {
          res.status(400).json({ error: 'A valid statement id is required.' });
          return;
        }
        try {
          const result = await pollModelRecommendation(id.data);
          res.json(result);
        } catch (err) {
          console.error('AI recommend poll failed:', err);
          const status = (err as { status?: number }).status ?? 502;
          res.status(status).json({
            error:
              err instanceof Error ? err.message : 'Could not analyze the query with AI right now.',
          });
        }
      });

      // -- AI: translate SSRS date defaults into relative Databricks SQL -----
      app.post('/api/dates/translate', async (req, res) => {
        if (!guard(req, res)) return;
        const parsed = datesSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({ error: 'The date translation request was invalid.' });
          return;
        }
        try {
          const translations = await translateDateExprs({
            exprs: parsed.data.exprs,
            dialect: parsed.data.dialect,
          });
          res.json({ translations });
        } catch (err) {
          console.error('AI date translate failed:', err);
          const status = (err as { status?: number }).status ?? 502;
          res.status(status).json({
            error:
              err instanceof Error
                ? err.message
                : 'Could not translate the date defaults with AI right now.',
          });
        }
      });

    });
  },
}).catch(console.error);
