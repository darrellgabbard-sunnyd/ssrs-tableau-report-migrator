import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Label,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  Separator,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import {
  ArrowRight,
  Bot,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Code2,
  Loader2,
  Plus,
  Sparkles,
  Spline,
  TriangleAlert,
  Variable,
  Wand2,
  Wand,
  X,
} from 'lucide-react';
import { Combobox } from '@/components/Combobox';
import { useCatalog } from '@/lib/useCatalog';
import { recommendModel, translateDates, translateSql } from '@/lib/api';
import type {
  AiModelRecommendation,
  CatalogColumn,
  ColumnMapping,
  ReportModel,
  SsrsDataSet,
  TableMapping,
} from '@shared/model';

const NONE = '__none__';
const SEP = '\u001f';

function normalize(s: string | undefined): string {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * A "computed" dataset has no FROM clause — it just returns expressions
 * (e.g. SSRS parameter default dates). It isn't a data table, so there's
 * nothing to map to Databricks.
 */
function isComputedDataset(ds: { commandText?: string; referencedTables: string[] }): boolean {
  if (ds.referencedTables.length > 0) return false;
  if (!ds.commandText) return false;
  return !/\bfrom\b/i.test(ds.commandText);
}

/** Parse `<expr> as <alias>` items from a computed dataset's SELECT list. */
function parseComputedDefaults(commandText: string): { name: string; expr: string }[] {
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
  const out: { name: string; expr: string }[] = [];
  for (const part of parts) {
    const m = /^([\s\S]+?)\s+as\s+\[?([A-Za-z0-9_]+)\]?\s*$/i.exec(part.trim());
    if (m) out.push({ name: m[2], expr: m[1].trim() });
  }
  return out;
}

interface TargetTable {
  catalog?: string;
  schema?: string;
  table?: string;
  /** When set, generate a computed table (date dimension) instead of mapping. */
  generate?: 'calendar';
}

interface PooledColumn {
  catalog: string;
  schema: string;
  table: string;
  column: string;
  type: string;
}

interface MapStepProps {
  model: ReportModel;
  mappings: Record<string, ColumnMapping>;
  onMappingsChange: (next: Record<string, ColumnMapping>) => void;
  sqlOverrides: Record<string, string>;
  onSqlOverridesChange: (next: Record<string, string>) => void;
  onTableMappingsChange: (next: TableMapping[]) => void;
  dateExprOverrides: Record<string, string>;
  onDateExprOverridesChange: (next: Record<string, string>) => void;
  onBack: () => void;
  onContinue: () => void;
}

const valueOf = (catalog: string, schema: string, table: string, column: string) =>
  [catalog, schema, table, column].join(SEP);

export function MapStep({
  model,
  mappings,
  onMappingsChange,
  sqlOverrides,
  onSqlOverridesChange,
  onTableMappingsChange,
  dateExprOverrides,
  onDateExprOverridesChange,
  onBack,
  onContinue,
}: MapStepProps) {
  const {
    catalogs,
    catalogErr,
    loadingCatalogs,
    schemasByCatalog,
    tablesByKey,
    loadingKey,
    loadSchemas,
    loadTables,
  } = useCatalog();
  const [targets, setTargets] = useState<Record<string, TargetTable[]>>({});
  const [aiState, setAiState] = useState<
    Record<string, { loading?: boolean; error?: string; rec?: AiModelRecommendation }>
  >({});
  const [appliedFor, setAppliedFor] = useState<Record<string, number>>({});
  const [dateAi, setDateAi] = useState<{ loading?: boolean; error?: string }>({});

  const dialect = model.dataSources?.some((d) =>
    JSON.stringify(d).toLowerCase().includes('oracle')
  )
    ? 'Oracle'
    : 'SQL Server';

  const translateDatesAi = useCallback(
    async (defaults: { name: string; expr: string }[]) => {
      setDateAi({ loading: true });
      try {
        const exprs: Record<string, string> = {};
        for (const d of defaults) exprs[d.name] = d.expr;
        const translations = await translateDates({ exprs, dialect });
        const next = { ...dateExprOverrides };
        for (const [k, v] of Object.entries(translations)) next[k.toLowerCase()] = v;
        onDateExprOverridesChange(next);
        setDateAi({});
      } catch (err) {
        setDateAi({ error: err instanceof Error ? err.message : 'Could not translate dates.' });
      }
    },
    [dialect, dateExprOverrides, onDateExprOverridesChange]
  );

  const clearDateAi = useCallback(
    (names: string[]) => {
      const next = { ...dateExprOverrides };
      for (const n of names) delete next[n.toLowerCase()];
      onDateExprOverridesChange(next);
    },
    [dateExprOverrides, onDateExprOverridesChange]
  );

  const analyze = useCallback(
    async (ds: SsrsDataSet) => {
      setAiState((p) => ({ ...p, [ds.name]: { loading: true } }));
      try {
        const rec = await recommendModel({
          datasetName: ds.name,
          sql: ds.commandText ?? '',
          dialect,
          sourceTables: ds.referencedTables,
          joins: ds.joins,
          fields: ds.fields.filter((f) => f.kind === 'data').map((f) => f.name),
        });
        setAiState((p) => ({ ...p, [ds.name]: { rec } }));
      } catch (e) {
        setAiState((p) => ({
          ...p,
          [ds.name]: { error: e instanceof Error ? e.message : 'AI analysis failed.' },
        }));
      }
    },
    [dialect]
  );

  /** Apply the AI's per-field recommendation straight into the mapping. */
  const applyAi = useCallback(
    (ds: SsrsDataSet, rec: AiModelRecommendation) => {
      if (rec.fieldMappings.length === 0) return;
      const byField = new Map(rec.fieldMappings.map((m) => [m.field.toLowerCase(), m]));
      const next = { ...mappings };
      let applied = 0;
      for (const f of ds.fields) {
        if (f.kind !== 'data') continue;
        const hit = byField.get(f.name.toLowerCase());
        if (!hit) continue;
        // Leave catalog/schema undefined — the export connection supplies them.
        next[`${ds.name}::${f.name}`] = {
          sourceKey: `${ds.name}::${f.name}`,
          targetTable: hit.table,
          targetColumn: hit.column,
        };
        applied++;
      }
      onMappingsChange(next);
      setAppliedFor((p) => ({ ...p, [ds.name]: applied }));
      // Use the AI's remapped query as the dataset's Custom SQL on export, so
      // the new table structure (fewer/more tables) is what Tableau reads.
      const nextOverrides = { ...sqlOverrides };
      if (rec.databricksSql && rec.databricksSql.trim()) {
        nextOverrides[ds.name] = rec.databricksSql;
      } else {
        delete nextOverrides[ds.name];
      }
      onSqlOverridesChange(nextOverrides);
    },
    [mappings, onMappingsChange, sqlOverrides, onSqlOverridesChange]
  );

  const clearAi = useCallback(
    (dsName: string) => {
      setAppliedFor((p) => {
        const n = { ...p };
        delete n[dsName];
        return n;
      });
      const nextOverrides = { ...sqlOverrides };
      delete nextOverrides[dsName];
      onSqlOverridesChange(nextOverrides);
    },
    [sqlOverrides, onSqlOverridesChange]
  );

  // The source tables a dataset reads from — one target-table row per source.
  const sourceLabelsFor = useCallback(
    (dsName: string): string[] => {
      const ds = model.dataSets.find((d) => d.name === dsName);
      if (!ds) return ['source'];
      // Union of referenced tables and every table that appears in a join, so a
      // join-only table (e.g. a CROSS JOIN to `calendar`) always gets a row to
      // match — the matcher can never disagree with the joins list above.
      const seen = new Map<string, string>();
      const add = (t: string | undefined) => {
        const name = (t ?? '').trim();
        if (!name) return;
        const key = name.toLowerCase();
        if (!seen.has(key)) seen.set(key, name);
      };
      for (const t of ds.referencedTables) add(t);
      for (const j of ds.joins) {
        add(j.leftTable);
        add(j.rightTable);
      }
      const labels = [...seen.values()];
      return labels.length > 0 ? labels : ['source'];
    },
    [model.dataSets]
  );

  const targetsFor = useCallback(
    (ds: string): TargetTable[] => targets[ds] ?? sourceLabelsFor(ds).map(() => ({})),
    [targets, sourceLabelsFor]
  );

  // Publish explicit source-table -> Databricks-table matches to the parent so
  // the export can re-point joins precisely.
  const allTableMappings = useMemo(() => {
    const tms: TableMapping[] = [];
    for (const ds of model.dataSets) {
      const labels = sourceLabelsFor(ds.name);
      const list = targets[ds.name];
      if (!list) continue;
      list.forEach((t, i) => {
        if (t.generate === 'calendar') {
          tms.push({
            datasetName: ds.name,
            sourceTable: labels[i] ?? `source_${i}`,
            targetTable: '',
            generate: 'calendar',
          });
        } else if (t.table) {
          tms.push({
            datasetName: ds.name,
            sourceTable: labels[i] ?? `source_${i}`,
            targetCatalog: t.catalog,
            targetSchema: t.schema,
            targetTable: t.table,
          });
        }
      });
    }
    return tms;
  }, [targets, model.dataSets, sourceLabelsFor]);

  useEffect(() => {
    onTableMappingsChange(allTableMappings);
  }, [allTableMappings, onTableMappingsChange]);

  // Set or clear a per-dataset hand-edited SQL override.
  const setSqlOverride = useCallback(
    (dsName: string, sql: string | null) => {
      const next = { ...sqlOverrides };
      if (sql && sql.trim()) next[dsName] = sql;
      else delete next[dsName];
      onSqlOverridesChange(next);
    },
    [sqlOverrides, onSqlOverridesChange]
  );

  const columnsOf = useCallback(
    (t: TargetTable): CatalogColumn[] => {
      if (!t.catalog || !t.schema || !t.table) return [];
      return (
        tablesByKey[`${t.catalog}.${t.schema}`]?.find((x) => x.name === t.table)?.columns ?? []
      );
    },
    [tablesByKey]
  );

  const pooledFor = useCallback(
    (ds: string): PooledColumn[] => {
      const out: PooledColumn[] = [];
      for (const t of targetsFor(ds)) {
        if (!t.catalog || !t.schema || !t.table) continue;
        for (const c of columnsOf(t)) {
          out.push({ catalog: t.catalog, schema: t.schema, table: t.table, column: c.name, type: c.type });
        }
      }
      return out;
    },
    [columnsOf, targetsFor]
  );

  const autoMapUnmapped = useCallback(
    (dsName: string, pool: PooledColumn[], base: Record<string, ColumnMapping>) => {
      const ds = model.dataSets.find((d) => d.name === dsName);
      if (!ds) return base;
      const next = { ...base };
      for (const f of ds.fields) {
        if (f.kind !== 'data') continue;
        const key = `${dsName}::${f.name}`;
        if (next[key]?.targetColumn) continue;
        const match = pool.find(
          (p) => normalize(p.column) === normalize(f.dataField) || normalize(p.column) === normalize(f.name)
        );
        if (match) {
          next[key] = {
            sourceKey: key,
            targetCatalog: match.catalog,
            targetSchema: match.schema,
            targetTable: match.table,
            targetColumn: match.column,
          };
        }
      }
      return next;
    },
    [model.dataSets]
  );

  const setTargetAt = useCallback(
    async (dsName: string, idx: number, patch: TargetTable) => {
      const list = targetsFor(dsName).map((t, i) => (i === idx ? { ...t, ...patch } : t));
      setTargets((prev) => ({ ...prev, [dsName]: list }));
      const t = list[idx];
      if (t.catalog && t.schema && t.table) {
        const tbls = await loadTables(t.catalog, t.schema);
        const tbl = tbls.find((x) => x.name === t.table);
        if (tbl) {
          const pool: PooledColumn[] = [];
          for (const tt of list) {
            if (!tt.catalog || !tt.schema || !tt.table) continue;
            const cols =
              tablesByKey[`${tt.catalog}.${tt.schema}`]?.find((x) => x.name === tt.table)?.columns ??
              (tt.table === tbl.name ? tbl.columns : []);
            for (const c of cols)
              pool.push({ catalog: tt.catalog, schema: tt.schema, table: tt.table, column: c.name, type: c.type });
          }
          onMappingsChange(autoMapUnmapped(dsName, pool, mappings));
        }
      }
    },
    [autoMapUnmapped, loadTables, mappings, onMappingsChange, tablesByKey, targetsFor]
  );

  const addTable = useCallback(
    (dsName: string) => {
      setTargets((prev) => ({ ...prev, [dsName]: [...targetsFor(dsName), {}] }));
    },
    [targetsFor]
  );

  const removeTable = useCallback(
    (dsName: string, idx: number) => {
      setTargets((prev) => ({ ...prev, [dsName]: targetsFor(dsName).filter((_, i) => i !== idx) }));
    },
    [targetsFor]
  );

  const setMapping = useCallback(
    (sourceKey: string, patch: Partial<ColumnMapping>) => {
      onMappingsChange({ ...mappings, [sourceKey]: { ...mappings[sourceKey], sourceKey, ...patch } });
    },
    [mappings, onMappingsChange]
  );

  const dataFields = model.dataSets.flatMap((d) =>
    isComputedDataset(d)
      ? []
      : d.fields.filter((f) => f.kind === 'data').map((f) => ({ d, f }))
  );
  const mappedCount = dataFields.filter(
    ({ d, f }) => mappings[`${d.name}::${f.name}`]?.targetColumn
  ).length;
  const total = dataFields.length;

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5">
          <h2 className="text-2xl font-semibold text-foreground">Map sources to Databricks</h2>
          <p className="text-muted-foreground">
            For each dataset, match every source table to the Databricks table it now lives in — e.g.
            <span className="font-mono"> opportunity_stage → abc</span>. Joins are rebuilt for you on
            export, so the whole dataset stays one connected data source.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Badge variant={mappedCount === total && total > 0 ? 'default' : 'secondary'}>
            {mappedCount} / {total} columns mapped
          </Badge>
          <Button variant="outline" onClick={onBack}>
            Back
          </Button>
          <Button onClick={onContinue} disabled={mappedCount === 0}>
            Continue to export
            <ArrowRight className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {catalogErr && (
        <Alert variant="destructive">
          <TriangleAlert className="h-4 w-4" />
          <AlertTitle>Could not reach Unity Catalog</AlertTitle>
          <AlertDescription>
            {catalogErr} You can still type target names manually on the export step, or sign in with
            an account that can browse catalogs.
          </AlertDescription>
        </Alert>
      )}

      {model.dataSets.map((ds) => {
        const fields = ds.fields.filter((f) => f.kind === 'data');
        const dsMapped = fields.filter((f) => mappings[`${ds.name}::${f.name}`]?.targetColumn).length;
        const list = targetsFor(ds.name);
        const pooled = pooledFor(ds.name);
        const multiTable = ds.referencedTables.length > 1 || ds.joins.length > 0 || list.length > 1;
        const computed = isComputedDataset(ds);

        return (
          <Card key={ds.name}>
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                {dsMapped === fields.length && fields.length > 0 ? (
                  <CheckCircle2 className="h-4 w-4 text-[var(--success)]" />
                ) : (
                  <CircleDashed className="h-4 w-4 text-muted-foreground" />
                )}
                {ds.name}
                {ds.referencedTables.map((t) => (
                  <Badge key={t} variant="outline" className="font-mono text-xs font-normal">
                    was: {t}
                  </Badge>
                ))}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {ds.commandText && (
                <details className="group rounded-lg border border-border bg-muted/30 p-3">
                  <summary className="flex cursor-pointer items-center gap-2 text-sm font-medium text-foreground">
                    <Code2 className="h-4 w-4 text-muted-foreground" />
                    View source query
                    <span className="text-xs font-normal text-muted-foreground">
                      the exact data model — carried over on export
                    </span>
                  </summary>
                  <pre className="mt-2 max-h-56 overflow-auto rounded bg-background/60 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
                    {ds.commandText}
                  </pre>
                </details>
              )}

              {computed &&
                (() => {
                  const defaults = parseComputedDefaults(ds.commandText ?? '');
                  const dateDefaults = defaults.filter(
                    (d) =>
                      /date|time/.test(d.name.toLowerCase()) ||
                      /getdate|dateadd|date_|sysdate|last/i.test(d.expr)
                  );
                  const names = dateDefaults.map((d) => d.name.toLowerCase());
                  const applied = names.filter((n) => dateExprOverrides[n]);
                  return (
                    <div className="space-y-3">
                      <Alert>
                        <Variable className="h-4 w-4" />
                        <AlertTitle>Computed values — nothing to map</AlertTitle>
                        <AlertDescription>
                          This dataset has no table; it computes report parameter defaults and isn't
                          exported as a data source. The parameters it feeds stay{' '}
                          <strong>pickable filters</strong> in Tableau, defaulting to the relative
                          range SSRS used.
                        </AlertDescription>
                      </Alert>

                      {dateDefaults.length > 0 && (
                        <div className="rounded-lg border p-3">
                          <div className="mb-2 flex items-center justify-between gap-2">
                            <p className="text-sm font-medium text-foreground">Date defaults</p>
                            {applied.length > 0 ? (
                              <Button variant="ghost" size="sm" onClick={() => clearDateAi(names)}>
                                <X className="h-4 w-4" />
                                Keep as pickable filter
                              </Button>
                            ) : (
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={dateAi.loading}
                                onClick={() => translateDatesAi(dateDefaults)}
                              >
                                {dateAi.loading ? (
                                  <Loader2 className="h-4 w-4 animate-spin" />
                                ) : (
                                  <Wand className="h-4 w-4" />
                                )}
                                Make it a rolling range
                              </Button>
                            )}
                          </div>
                          <div className="space-y-2">
                            {dateDefaults.map((d) => {
                              const override = dateExprOverrides[d.name.toLowerCase()];
                              return (
                                <div key={d.name} className="text-xs">
                                  <span className="font-mono font-medium text-foreground">
                                    {d.name}
                                  </span>
                                  <div className="mt-0.5 font-mono text-muted-foreground line-clamp-2">
                                    {d.expr}
                                  </div>
                                  {override && (
                                    <div className="mt-1 flex items-start gap-1.5 font-mono text-emerald-600 dark:text-emerald-400">
                                      <Sparkles className="mt-0.5 h-3 w-3 shrink-0" />
                                      <span>→ {override}</span>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          {dateAi.error && (
                            <p className="mt-2 text-xs text-destructive">{dateAi.error}</p>
                          )}
                          <p className="mt-2 text-xs text-muted-foreground">
                            {applied.length > 0
                              ? 'These dates are computed in the query and roll forward automatically — there is no pickable parameter for them. Click “Keep as pickable filter” to switch back.'
                              : 'By default these become Tableau parameter filters you can pick, defaulting to the relative range. Choose “Make it a rolling range” to compute them in the query so they auto-update instead (removes the pick control).'}
                          </p>
                        </div>
                      )}
                    </div>
                  );
                })()}

              {!computed && (
                <>
              {ds.joins.length > 0 && (
                <div className="rounded-lg bg-muted/50 p-3">
                  <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <Spline className="h-4 w-4 text-muted-foreground" />
                    {ds.joins.length} join{ds.joins.length === 1 ? '' : 's'} — rebuilt as Custom SQL
                    on export with the same join type &amp; keys, so this stays one connected data
                    source
                  </div>
                  <ul className="mt-2 space-y-1.5">
                    {ds.joins.map((j, i) => (
                      <li key={i} className="text-xs text-muted-foreground">
                        <Badge variant="outline" className="mr-2 font-normal capitalize">
                          {j.joinType}
                        </Badge>
                        <span className="font-mono">
                          {j.leftTable} ↔ {j.rightTable}
                        </span>
                        {j.keys.length > 0 ? (
                          <span className="ml-1 font-mono">
                            · on{' '}
                            {j.keys.map((k, ki) => (
                              <span key={ki}>
                                {ki > 0 && ' and '}
                                <span className="text-foreground">{k.left}</span> = {k.right}
                              </span>
                            ))}
                          </span>
                        ) : (
                          j.joinType === 'cross' && <span className="ml-1 italic">· no key (cross join)</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {ds.parameters.length > 0 && (
                <div className="rounded-lg bg-muted/50 p-3">
                  <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                    <Variable className="h-4 w-4 text-muted-foreground" />
                    {ds.parameters.length} report parameter
                    {ds.parameters.length === 1 ? '' : 's'} — rebuilt as Tableau parameters on export
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {ds.parameters.map((p) => (
                      <Badge key={p} variant="outline" className="font-mono text-xs font-normal">
                        @{p}
                      </Badge>
                    ))}
                  </div>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Date-range filters like start/end date stay in the query and become workbook
                    parameters you can set in Tableau.
                  </p>
                </div>
              )}

              {ds.commandText && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void analyze(ds)}
                    disabled={aiState[ds.name]?.loading}
                  >
                    {aiState[ds.name]?.loading ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Bot className="h-4 w-4" />
                    )}
                    {aiState[ds.name]?.rec ? 'Re-analyze with AI' : 'Recommend a model with AI'}
                  </Button>
                  {appliedFor[ds.name] != null && (
                    <>
                      <Badge variant="secondary" className="gap-1">
                        <Wand className="h-3 w-3" />
                        AI mapping applied ({appliedFor[ds.name]} fields)
                        {sqlOverrides[ds.name] ? ' · uses AI query' : ''}
                      </Badge>
                      <Button variant="ghost" size="sm" onClick={() => clearAi(ds.name)}>
                        <X className="h-4 w-4" />
                        Undo
                      </Button>
                    </>
                  )}
                </div>
              )}

              {aiState[ds.name]?.error && (
                <Alert variant="destructive">
                  <TriangleAlert className="h-4 w-4" />
                  <AlertTitle>AI analysis unavailable</AlertTitle>
                  <AlertDescription>{aiState[ds.name]?.error}</AlertDescription>
                </Alert>
              )}
              {aiState[ds.name]?.rec && (
                <AiPanel
                  rec={aiState[ds.name]!.rec!}
                  onApply={() => applyAi(ds, aiState[ds.name]!.rec!)}
                />
              )}

              {ds.commandText && !computed && (
                <DatasetSqlEditor
                  model={model}
                  dataset={ds}
                  mappings={Object.values(mappings)}
                  tableMappings={allTableMappings.filter((t) => t.datasetName === ds.name)}
                  override={sqlOverrides[ds.name]}
                  onApply={(sql) => setSqlOverride(ds.name, sql)}
                  onClear={() => setSqlOverride(ds.name, null)}
                />
              )}

              <div className="space-y-3">
                <p className="text-sm font-medium text-foreground">
                  Match source tables to Databricks tables
                </p>
                {list.map((target, idx) => {
                  const key = target.catalog && target.schema ? `${target.catalog}.${target.schema}` : '';
                  const tables = key ? tablesByKey[key] ?? [] : [];
                  const sourceLabel = sourceLabelsFor(ds.name)[idx] ?? `source ${idx + 1}`;
                  const generated = target.generate === 'calendar';
                  const matched = !!target.table || generated;
                  const looksLikeCalendar = /calendar|date.?dim|dim.?date|\bdate\b/i.test(
                    sourceLabel
                  );
                  return (
                    <div
                      key={idx}
                      className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3"
                    >
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        {matched ? (
                          <CheckCircle2 className="h-4 w-4 text-[var(--success)]" />
                        ) : (
                          <CircleDashed className="h-4 w-4 text-muted-foreground" />
                        )}
                        <span className="text-muted-foreground">Source table</span>
                        <Badge variant="outline" className="font-mono text-xs font-normal">
                          {sourceLabel}
                        </Badge>
                        <ArrowRight className="h-3.5 w-3.5 text-muted-foreground" />
                        <span className="text-muted-foreground">
                          {generated
                            ? 'computed calendar (generated)'
                            : matched
                              ? `${target.catalog}.${target.schema}.${target.table}`
                              : 'pick a Databricks table'}
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="ml-auto"
                          onClick={() =>
                            void setTargetAt(
                              ds.name,
                              idx,
                              generated
                                ? { generate: undefined }
                                : {
                                    generate: 'calendar',
                                    catalog: undefined,
                                    schema: undefined,
                                    table: undefined,
                                  }
                            )
                          }
                        >
                          <CalendarClock className="h-4 w-4" />
                          {generated ? 'Map a table instead' : 'Generate a calendar'}
                        </Button>
                      </div>
                      {generated ? (
                        <div className="rounded-md bg-muted/40 p-2.5 text-xs text-muted-foreground">
                          A daily date dimension will be computed in the query — no Databricks table
                          needed. It provides{' '}
                          <span className="font-mono">
                            date, year, quarter, month, month_name, month_start, month_end, week,
                            day, day_of_week, is_weekend
                          </span>
                          , covering 5 years back through 1 year ahead (relative to today). Map any
                          field that comes from this table to one of those column names.
                        </div>
                      ) : (
                        <>
                          {looksLikeCalendar && (
                            <p className="text-xs text-muted-foreground">
                              No calendar table in Databricks? Use{' '}
                              <span className="font-medium">Generate a calendar</span> to compute one
                              instead.
                            </p>
                          )}
                      <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
                      <div className="space-y-1.5">
                        {idx === 0 && <Label>Catalog</Label>}
                        <Combobox
                          options={catalogs.map((c) => ({ value: c, label: c }))}
                          value={target.catalog}
                          loading={loadingCatalogs}
                          placeholder="Select catalog"
                          onChange={(v) => {
                            void loadSchemas(v);
                            void setTargetAt(ds.name, idx, {
                              catalog: v || undefined,
                              schema: undefined,
                              table: undefined,
                            });
                          }}
                        />
                      </div>
                      <div className="space-y-1.5">
                        {idx === 0 && <Label>Schema</Label>}
                        <Combobox
                          options={(target.catalog ? schemasByCatalog[target.catalog] ?? [] : []).map(
                            (s) => ({ value: s, label: s })
                          )}
                          value={target.schema}
                          disabled={!target.catalog}
                          placeholder="Select schema"
                          onChange={(v) => {
                            if (target.catalog && v) void loadTables(target.catalog, v);
                            void setTargetAt(ds.name, idx, {
                              catalog: target.catalog,
                              schema: v || undefined,
                              table: undefined,
                            });
                          }}
                        />
                      </div>
                      <div className="space-y-1.5">
                        {idx === 0 && <Label>Table</Label>}
                        <Combobox
                          options={tables.map((t) => ({
                            value: t.name,
                            label: t.name,
                            hint: `${t.columns.length} columns`,
                          }))}
                          value={target.table}
                          disabled={!target.schema}
                          loading={loadingKey === key}
                          placeholder="Select table"
                          onChange={(v) =>
                            void setTargetAt(ds.name, idx, {
                              catalog: target.catalog,
                              schema: target.schema,
                              table: v || undefined,
                            })
                          }
                        />
                      </div>
                      {ds.referencedTables.length === 0 && list.length > 1 ? (
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label="Remove table"
                          onClick={() => removeTable(ds.name, idx)}
                        >
                          <X className="h-4 w-4" />
                        </Button>
                      ) : (
                        <span />
                      )}
                      </div>
                        </>
                      )}
                    </div>
                  );
                })}

                {ds.referencedTables.length === 0 && (
                  <Button variant="outline" size="sm" onClick={() => addTable(ds.name)}>
                    <Plus className="h-4 w-4" />
                    Add another table
                  </Button>
                )}
              </div>

              {ds.joins.some((j) => j.keys.length > 0) && (
                <>
                  <Separator />
                  <div className="space-y-2">
                    <p className="text-sm font-medium text-foreground">Join key columns</p>
                    <p className="text-xs text-muted-foreground">
                      These columns link the tables above. If a key is named differently in
                      Databricks, map it here so the join still works — leave blank to keep the same
                      name.
                    </p>
                    {[
                      ...new Map(
                        ds.joins
                          .flatMap((j) => j.keys.flatMap((k) => [k.left, k.right]))
                          .map((ref) => {
                            // Keep the alias so each table's key is mapped on its
                            // own (e.g. `o.Id` and `a.Id` are separate rows).
                            const clean = ref.replace(/[[\]"`]/g, '').trim();
                            return [clean.toLowerCase(), clean] as const;
                          })
                      ).values(),
                    ].map((ref) => {
                      const mkey = `${ds.name}::__key__::${ref}`;
                      const cur = mappings[mkey]?.targetColumn;
                      const colOptions = [
                        ...new Map(pooled.map((p) => [p.column.toLowerCase(), p.column])).values(),
                      ].map((c) => ({ value: c, label: c }));
                      return (
                        <div
                          key={ref}
                          className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[1fr_auto_1fr]"
                        >
                          <span className="font-mono text-xs">{ref}</span>
                          <ArrowRight className="hidden h-3.5 w-3.5 text-muted-foreground sm:block" />
                          <Combobox
                            options={colOptions}
                            value={cur}
                            placeholder={colOptions.length ? 'same name' : 'match a table first'}
                            onChange={(v) => setMapping(mkey, { targetColumn: v || undefined })}
                          />
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {ds.filterColumns.length > 0 &&
                (() => {
                  const fieldNames = new Set(
                    fields.flatMap((f) => [f.name.toLowerCase(), (f.dataField ?? '').toLowerCase()])
                  );
                  const keyCols = new Set(
                    ds.joins
                      .flatMap((j) => j.keys.flatMap((k) => [k.left, k.right]))
                      .map((r) => (r.split('.').pop() ?? r).replace(/[[\]"`]/g, '').toLowerCase())
                  );
                  const colOptions = [
                    ...new Map(pooled.map((p) => [p.column.toLowerCase(), p.column])).values(),
                  ].map((c) => ({ value: c, label: c }));
                  // Every column from WHERE / GROUP BY / ORDER BY, labelled by how
                  // it's handled, so this mirrors the report's clause exactly.
                  // `col` may be alias-qualified (e.g. "r.name"); classify by the
                  // bare column tail.
                  const rows = ds.filterColumns.map((col) => {
                    const tail = (col.split('.').pop() ?? col).toLowerCase();
                    if (fieldNames.has(tail)) return { col, kind: 'field' as const };
                    if (keyCols.has(tail)) return { col, kind: 'key' as const };
                    return { col, kind: 'filter' as const };
                  });
                  return (
                    <>
                      <Separator />
                      <div className="space-y-2">
                        <p className="text-sm font-medium text-foreground">
                          Filter &amp; group-by columns
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Every column used in WHERE / GROUP BY / ORDER BY. The whole clause is kept
                          verbatim on export. Filter-only columns can be remapped here; columns that
                          are also output fields or join keys are renamed with those (above).
                        </p>
                        {rows.map(({ col, kind }) => {
                          const mkey = `${ds.name}::__col__::${col}`;
                          return (
                            <div
                              key={col}
                              className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[1fr_auto_1fr]"
                            >
                              <span className="font-mono text-xs">{col}</span>
                              <ArrowRight className="hidden h-3.5 w-3.5 text-muted-foreground sm:block" />
                              {kind === 'filter' ? (
                                <Combobox
                                  options={colOptions}
                                  value={mappings[mkey]?.targetColumn}
                                  placeholder={colOptions.length ? 'same name' : 'match a table first'}
                                  onChange={(v) => setMapping(mkey, { targetColumn: v || undefined })}
                                />
                              ) : (
                                <Badge variant="outline" className="w-fit font-normal text-muted-foreground">
                                  {kind === 'field' ? 'mapped as a field above' : 'mapped as a join key above'}
                                </Badge>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </>
                  );
                })()}

              {(pooled.length > 0 || dsMapped > 0) && (
                <>
                  <Separator />
                  <div className="flex items-center justify-between">
                    <p className="text-sm text-muted-foreground">
                      <Sparkles className="mr-1 inline h-3.5 w-3.5" />
                      {pooled.length > 0
                        ? 'Columns auto-matched by name across the table(s) above. Adjust below.'
                        : 'Mapped columns. Add a table above to pick from live Databricks columns.'}
                    </p>
                    {pooled.length > 0 && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => onMappingsChange(autoMapUnmapped(ds.name, pooled, mappings))}
                      >
                        <Wand2 className="h-4 w-4" />
                        Re-match
                      </Button>
                    )}
                  </div>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-1/3">Report field</TableHead>
                        <TableHead className="w-1/4">Original column</TableHead>
                        <TableHead>Databricks table &amp; column</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {fields.map((f) => {
                        const mkey = `${ds.name}::${f.name}`;
                        const m = mappings[mkey];
                        const current =
                          m?.targetColumn && m.targetTable
                            ? valueOf(
                                m.targetCatalog ?? '',
                                m.targetSchema ?? '',
                                m.targetTable,
                                m.targetColumn
                              )
                            : NONE;
                        // group pooled columns by table for the dropdown
                        const byTable = new Map<string, PooledColumn[]>();
                        for (const p of pooled) {
                          const tk = `${p.catalog}.${p.schema}.${p.table}`;
                          if (!byTable.has(tk)) byTable.set(tk, []);
                          byTable.get(tk)!.push(p);
                        }
                        return (
                          <TableRow key={f.name}>
                            <TableCell className="font-medium">{f.name}</TableCell>
                            <TableCell className="font-mono text-xs text-muted-foreground">
                              {f.dataField ?? '—'}
                            </TableCell>
                            <TableCell>
                              <Select
                                value={current}
                                onValueChange={(v) => {
                                  if (v === NONE) {
                                    setMapping(mkey, { targetColumn: undefined });
                                    return;
                                  }
                                  const [catalog, schema, table, column] = v.split(SEP);
                                  setMapping(mkey, {
                                    targetCatalog: catalog,
                                    targetSchema: schema,
                                    targetTable: table,
                                    targetColumn: column,
                                  });
                                }}
                              >
                                <SelectTrigger className="w-full">
                                  <SelectValue placeholder="Not mapped" />
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value={NONE}>— Not mapped —</SelectItem>
                                  {current !== NONE &&
                                    !pooled.some(
                                      (p) =>
                                        valueOf(p.catalog, p.schema, p.table, p.column) === current
                                    ) && (
                                      <SelectItem value={current}>
                                        {m?.targetTable}.{m?.targetColumn}
                                        <span className="ml-2 text-xs text-muted-foreground">
                                          applied
                                        </span>
                                      </SelectItem>
                                    )}
                                  {[...byTable.entries()].map(([tk, cols]) => (
                                    <SelectGroup key={tk}>
                                      {multiTable && (
                                        <SelectLabel className="font-mono text-xs">
                                          {cols[0].table}
                                        </SelectLabel>
                                      )}
                                      {cols.map((p) => (
                                        <SelectItem
                                          key={`${tk}.${p.column}`}
                                          value={valueOf(p.catalog, p.schema, p.table, p.column)}
                                        >
                                          {p.column}
                                          <span className="ml-2 text-xs text-muted-foreground">
                                            {p.type}
                                          </span>
                                        </SelectItem>
                                      ))}
                                    </SelectGroup>
                                  ))}
                                </SelectContent>
                              </Select>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </>
              )}
                </>
              )}
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}

/**
 * Advanced editor: lets the user hand-write the dataset's SQL (SELECT / FROM /
 * JOINs / WHERE). When set, the export uses this query verbatim as Tableau
 * Custom SQL for the dataset, overriding the table-mapping dropdowns. Report
 * `@parameters` are converted to Tableau parameters automatically on export.
 */
function DatasetSqlEditor({
  model,
  dataset,
  mappings,
  tableMappings,
  override,
  onApply,
  onClear,
}: {
  model: ReportModel;
  dataset: SsrsDataSet;
  mappings: ColumnMapping[];
  tableMappings: TableMapping[];
  override?: string;
  onApply: (sql: string) => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(!!override);
  const [text, setText] = useState(override ?? '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  // Keep the box in sync when the override changes elsewhere (e.g. AI apply).
  useEffect(() => {
    setText(override ?? '');
  }, [override]);

  const dirty = text.trim() !== (override ?? '').trim();

  const loadConverted = async () => {
    setLoading(true);
    setError(null);
    try {
      const first = tableMappings.find((t) => t.targetCatalog);
      const { sql } = await translateSql({
        model,
        datasetName: dataset.name,
        mappings,
        tableMappings,
        catalog: first?.targetCatalog,
        schema: first?.targetSchema,
      });
      setText(sql);
      setLoaded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the converted query.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="rounded-lg border bg-muted/30">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-lg"
      >
        {open ? (
          <ChevronDown className="h-4 w-4 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-4 w-4 text-muted-foreground" />
        )}
        <Code2 className="h-4 w-4 text-muted-foreground" />
        Edit the query SQL directly
        <span className="text-xs font-normal text-muted-foreground">(advanced)</span>
        {override && (
          <Badge variant="secondary" className="ml-auto gap-1">
            <CheckCircle2 className="h-3 w-3" />
            Custom SQL in use
          </Badge>
        )}
      </button>

      {open && (
        <div className="space-y-3 border-t px-4 py-3">
          <p className="text-xs text-muted-foreground">
            Write the <span className="font-medium text-foreground">SELECT</span>,{' '}
            <span className="font-medium text-foreground">FROM</span>,{' '}
            <span className="font-medium text-foreground">JOIN</span> and{' '}
            <span className="font-medium text-foreground">WHERE</span> yourself. When set, this exact
            query is used for the dataset as Tableau Custom SQL — it overrides the table matches
            above. Report parameters like <code className="font-mono">@startdate</code> are converted
            to Tableau parameters on export. Start from the auto-converted query and tweak it.
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => void loadConverted()} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Code2 className="h-4 w-4" />}
              {loaded || override ? 'Reload converted query' : 'Load converted query'}
            </Button>
            {override && (
              <Button variant="ghost" size="sm" onClick={onClear}>
                <X className="h-4 w-4" />
                Remove custom SQL
              </Button>
            )}
          </div>

          {error && (
            <Alert variant="destructive">
              <TriangleAlert className="h-4 w-4" />
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={12}
            spellCheck={false}
            placeholder={'SELECT ...\nFROM `catalog`.`schema`.`table` t\nJOIN ... ON ...\nWHERE ...'}
            className="w-full rounded-md border bg-background p-3 font-mono text-xs leading-relaxed text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => onApply(text)} disabled={!text.trim() || !dirty}>
              <CheckCircle2 className="h-4 w-4" />
              {override ? 'Update custom SQL' : 'Use this SQL'}
            </Button>
            {override && !dirty && (
              <span className="text-xs text-muted-foreground">Saved — used on export.</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function AiPanel({ rec, onApply }: { rec: AiModelRecommendation; onApply: () => void }) {
  return (
    <div className="space-y-4 rounded-lg border border-[var(--primary)]/30 bg-[var(--primary)]/5 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Bot className="h-4 w-4 text-[var(--primary)]" />
        <span className="text-sm font-semibold text-foreground">AI recommendation</span>
        {rec.modelType && (
          <Badge variant="outline" className="capitalize">
            {rec.modelType}
          </Badge>
        )}
        {rec.fieldMappings.length > 0 && (
          <Button size="sm" className="ml-auto" onClick={onApply}>
            <Wand className="h-4 w-4" />
            Apply this mapping
          </Button>
        )}
      </div>

      {rec.summary && <p className="text-sm text-foreground">{rec.summary}</p>}

      {rec.fieldMappings.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Field mapping ({rec.fieldMappings.length})
          </p>
          <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2">
            {rec.fieldMappings.map((m, i) => (
              <li key={i} className="text-xs">
                <span className="font-medium">{m.field}</span>
                <ArrowRight className="mx-1.5 inline h-3 w-3 text-muted-foreground" />
                <span className="font-mono text-muted-foreground">
                  {m.table}.{m.column}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {rec.tables.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Suggested tables
          </p>
          <ul className="space-y-1.5">
            {rec.tables.map((t, i) => (
              <li key={i} className="text-sm">
                <span className="font-mono text-xs text-muted-foreground">{t.source}</span>
                <ArrowRight className="mx-1.5 inline h-3 w-3 text-muted-foreground" />
                <span className="font-mono font-medium">{t.suggestedName}</span>
                {t.role && (
                  <Badge variant="secondary" className="ml-2 capitalize">
                    {t.role}
                  </Badge>
                )}
                {t.grain && <span className="ml-2 text-xs text-muted-foreground">{t.grain}</span>}
                {t.notes && (
                  <div className="text-xs text-muted-foreground">{t.notes}</div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {rec.joins.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            Joins
          </p>
          <ul className="space-y-1">
            {rec.joins.map((j, i) => (
              <li key={i} className="text-xs text-muted-foreground">
                <Badge variant="outline" className="mr-2 font-normal capitalize">
                  {j.type}
                </Badge>
                <span className="font-mono">
                  {j.left} ↔ {j.right}
                </span>
                {j.keys && <span className="font-mono"> · {j.keys}</span>}
                {j.notes && <span> — {j.notes}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {rec.recommendation && (
        <div className="space-y-1.5">
          <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
            How to model it
          </p>
          <p className="whitespace-pre-wrap text-sm text-foreground">{rec.recommendation}</p>
        </div>
      )}

      {rec.databricksSql && (
        <details className="rounded-lg border border-border bg-background/60 p-3">
          <summary className="flex cursor-pointer items-center gap-2 text-sm font-medium text-foreground">
            <Code2 className="h-4 w-4 text-muted-foreground" />
            Suggested Databricks SQL
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto"
              onClick={(e) => {
                e.preventDefault();
                void navigator.clipboard?.writeText(rec.databricksSql ?? '');
              }}
            >
              Copy
            </Button>
          </summary>
          <pre className="mt-2 max-h-72 overflow-auto rounded bg-muted/50 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
            {rec.databricksSql}
          </pre>
        </details>
      )}

      {rec.raw && (
        <pre className="max-h-72 overflow-auto rounded bg-muted/50 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
          {rec.raw}
        </pre>
      )}

      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Sparkles className="h-3 w-3" />
        AI-generated guidance — review before applying.
      </p>
    </div>
  );
}
