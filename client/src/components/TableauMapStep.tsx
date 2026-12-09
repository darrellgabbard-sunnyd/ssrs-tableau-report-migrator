import { useCallback, useMemo, useState } from 'react';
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
  SelectItem,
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
  CheckCircle2,
  CircleDashed,
  Database,
  FunctionSquare,
  Sparkles,
  Spline,
  TerminalSquare,
  TriangleAlert,
  Wand2,
} from 'lucide-react';
import { Combobox } from '@/components/Combobox';
import { useCatalog } from '@/lib/useCatalog';
import type { CatalogTable, ColumnMapping, TableauModel } from '@shared/model';

const NONE = '__none__';

function normalize(s: string | undefined): string {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

interface Target {
  catalog?: string;
  schema?: string;
  table?: string;
}

interface TableauMapStepProps {
  model: TableauModel;
  mappings: Record<string, ColumnMapping>;
  onMappingsChange: (next: Record<string, ColumnMapping>) => void;
  onBack: () => void;
  onContinue: () => void;
}

export function TableauMapStep({
  model,
  mappings,
  onMappingsChange,
  onBack,
  onContinue,
}: TableauMapStepProps) {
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
  const [targets, setTargets] = useState<Record<string, Target>>({});

  const setMapping = useCallback(
    (sourceKey: string, patch: Partial<ColumnMapping>) => {
      onMappingsChange({ ...mappings, [sourceKey]: { ...mappings[sourceKey], sourceKey, ...patch } });
    },
    [mappings, onMappingsChange]
  );

  const autoMap = useCallback(
    (dsName: string, relationName: string, cols: { remoteName: string; localName: string }[], target: Target, table: CatalogTable) => {
      if (!target.catalog || !target.schema) return;
      const next = { ...mappings };
      for (const c of cols) {
        const key = `${dsName}::${relationName}::${c.remoteName}`;
        const match = table.columns.find(
          (col) =>
            normalize(col.name) === normalize(c.remoteName) ||
            normalize(col.name) === normalize(c.localName)
        );
        next[key] = {
          sourceKey: key,
          targetCatalog: target.catalog,
          targetSchema: target.schema,
          targetTable: table.name,
          targetColumn: match?.name,
        };
      }
      onMappingsChange(next);
    },
    [mappings, onMappingsChange]
  );

  const selectTarget = useCallback(
    async (
      tableKey: string,
      dsName: string,
      relationName: string,
      cols: { remoteName: string; localName: string }[],
      target: Target
    ) => {
      setTargets((p) => ({ ...p, [tableKey]: target }));
      if (target.catalog && target.schema && target.table) {
        const tables = await loadTables(target.catalog, target.schema);
        const table = tables.find((t) => t.name === target.table);
        if (table) autoMap(dsName, relationName, cols, target, table);
      }
    },
    [autoMap, loadTables]
  );

  const columnsFor = (t: Target): CatalogTable['columns'] => {
    if (!t.catalog || !t.schema || !t.table) return [];
    return tablesByKey[`${t.catalog}.${t.schema}`]?.find((x) => x.name === t.table)?.columns ?? [];
  };

  const allCols = useMemo(
    () =>
      model.datasources.flatMap((ds) =>
        ds.tables.flatMap((t) =>
          t.columns.map((c) => `${ds.name}::${t.relationName}::${c.remoteName}`)
        )
      ),
    [model]
  );
  const mappedCount = allCols.filter((k) => mappings[k]?.targetColumn).length;

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5">
          <h2 className="text-2xl font-semibold text-foreground">Re-point to Databricks</h2>
          <p className="text-muted-foreground">
            For each source table, choose where it now lives in Databricks. Columns are matched by
            name — the workbook’s fields, calculations and layout are untouched.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <Badge variant={mappedCount === allCols.length && allCols.length > 0 ? 'default' : 'secondary'}>
            {mappedCount} / {allCols.length} columns mapped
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
            {catalogErr} Sign in with an account that can browse catalogs, or set target names on the
            export step.
          </AlertDescription>
        </Alert>
      )}

      {model.datasources.map((ds) => (
        <Card key={ds.name}>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2 text-base">
              <Database className="h-4 w-4 text-muted-foreground" />
              {ds.caption}
              <Badge variant="outline" className="font-normal capitalize">
                {ds.sourceClass ?? ds.connectionClass}
              </Badge>
              {ds.server && (
                <span className="text-xs text-muted-foreground">
                  {ds.server}
                  {ds.database ? ` · ${ds.database}` : ''}
                </span>
              )}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-6">
            {ds.joins.length > 0 && (
              <div className="rounded-lg bg-muted/50 p-3">
                <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <Spline className="h-4 w-4 text-muted-foreground" />
                  {ds.joins.length} join{ds.joins.length === 1 ? '' : 's'} in this data model — kept,
                  with join keys re-pointed to Databricks
                </div>
                <ul className="mt-2 space-y-1">
                  {ds.joins.map((j, i) => (
                    <li key={i} className="text-xs text-muted-foreground">
                      <Badge variant="outline" className="mr-2 font-normal capitalize">
                        {j.joinType}
                      </Badge>
                      <span className="font-mono">
                        {j.leftTable} ↔ {j.rightTable}
                      </span>
                      {j.on && <span className="font-mono"> · on {j.on}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {ds.hasCustomSql && (
              <Alert>
                <TriangleAlert className="h-4 w-4" />
                <AlertTitle>Custom SQL converted</AlertTitle>
                <AlertDescription>
                  Its table references and dialect are rewritten for Databricks on export. Review the
                  query in Tableau afterwards.
                  {ds.customSql && (
                    <pre className="mt-2 max-h-40 overflow-auto rounded bg-background/60 p-2 font-mono text-[11px] leading-relaxed">
                      {ds.customSql}
                    </pre>
                  )}
                </AlertDescription>
              </Alert>
            )}
            {ds.initialSql && (
              <Alert>
                <TerminalSquare className="h-4 w-4" />
                <AlertTitle>Initial SQL carried over</AlertTitle>
                <AlertDescription>
                  This connection runs Initial SQL. It’s preserved and converted to Databricks syntax.
                  <pre className="mt-2 max-h-40 overflow-auto rounded bg-background/60 p-2 font-mono text-[11px] leading-relaxed">
                    {ds.initialSql}
                  </pre>
                </AlertDescription>
              </Alert>
            )}
            {ds.tables.map((t) => {
              const tableKey = `${ds.name}::${t.relationName}`;
              const target = targets[tableKey] ?? {};
              const key = target.catalog && target.schema ? `${target.catalog}.${target.schema}` : '';
              const tables = key ? tablesByKey[key] ?? [] : [];
              const columns = columnsFor(target);
              const tMapped = t.columns.filter(
                (c) => mappings[`${ds.name}::${t.relationName}::${c.remoteName}`]?.targetColumn
              ).length;

              return (
                <div key={tableKey} className="rounded-lg border border-border p-4 space-y-4">
                  <div className="flex items-center gap-2">
                    {tMapped === t.columns.length && t.columns.length > 0 ? (
                      <CheckCircle2 className="h-4 w-4 text-[var(--success)]" />
                    ) : (
                      <CircleDashed className="h-4 w-4 text-muted-foreground" />
                    )}
                    <span className="font-medium text-foreground">{t.relationName}</span>
                    {t.table && (
                      <Badge variant="outline" className="font-mono text-xs font-normal">
                        was: {t.table}
                      </Badge>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor={`cat-${tableKey}`}>Catalog</Label>
                      <Combobox
                        id={`cat-${tableKey}`}
                        options={catalogs.map((c) => ({ value: c, label: c }))}
                        value={target.catalog}
                        loading={loadingCatalogs}
                        placeholder="Select catalog"
                        onChange={(v) => {
                          void loadSchemas(v);
                          void selectTarget(tableKey, ds.name, t.relationName, t.columns, {
                            catalog: v || undefined,
                          });
                        }}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`sch-${tableKey}`}>Schema</Label>
                      <Combobox
                        id={`sch-${tableKey}`}
                        options={(target.catalog ? schemasByCatalog[target.catalog] ?? [] : []).map(
                          (s) => ({ value: s, label: s })
                        )}
                        value={target.schema}
                        disabled={!target.catalog}
                        placeholder="Select schema"
                        onChange={(v) => {
                          if (target.catalog && v) void loadTables(target.catalog, v);
                          void selectTarget(tableKey, ds.name, t.relationName, t.columns, {
                            catalog: target.catalog,
                            schema: v || undefined,
                          });
                        }}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={`tbl-${tableKey}`}>Table</Label>
                      <Combobox
                        id={`tbl-${tableKey}`}
                        options={tables.map((tb) => ({
                          value: tb.name,
                          label: tb.name,
                          hint: `${tb.columns.length} columns`,
                        }))}
                        value={target.table}
                        disabled={!target.schema}
                        loading={loadingKey === key}
                        placeholder="Select table"
                        onChange={(v) =>
                          void selectTarget(tableKey, ds.name, t.relationName, t.columns, {
                            catalog: target.catalog,
                            schema: target.schema,
                            table: v || undefined,
                          })
                        }
                      />
                    </div>
                  </div>

                  {target.table && columns.length > 0 && (
                    <>
                      <Separator />
                      <div className="flex items-center justify-between">
                        <p className="text-sm text-muted-foreground">
                          <Sparkles className="mr-1 inline h-3.5 w-3.5" />
                          Columns auto-matched by name.
                        </p>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => {
                            const table = tables.find((tb) => tb.name === target.table);
                            if (table) autoMap(ds.name, t.relationName, t.columns, target, table);
                          }}
                        >
                          <Wand2 className="h-4 w-4" />
                          Re-match
                        </Button>
                      </div>
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-1/3">Workbook field</TableHead>
                            <TableHead className="w-1/3">Original column</TableHead>
                            <TableHead>Databricks column</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {t.columns.map((c) => {
                            const mkey = `${ds.name}::${t.relationName}::${c.remoteName}`;
                            const current = mappings[mkey]?.targetColumn ?? NONE;
                            return (
                              <TableRow key={c.remoteName}>
                                <TableCell>
                                  <div className="flex items-center gap-2">
                                    <span className="font-medium">
                                      {c.caption || c.localName.replace(/^\[|\]$/g, '')}
                                    </span>
                                    <Badge
                                      variant="outline"
                                      className="font-normal text-[10px] capitalize"
                                    >
                                      {c.role ?? 'dimension'}
                                    </Badge>
                                  </div>
                                </TableCell>
                                <TableCell className="font-mono text-xs text-muted-foreground">
                                  {c.remoteName}
                                </TableCell>
                                <TableCell>
                                  <Select
                                    value={current}
                                    onValueChange={(v) =>
                                      setMapping(mkey, {
                                        targetCatalog: target.catalog,
                                        targetSchema: target.schema,
                                        targetTable: target.table,
                                        targetColumn: v === NONE ? undefined : v,
                                      })
                                    }
                                  >
                                    <SelectTrigger className="w-full">
                                      <SelectValue placeholder="Not mapped" />
                                    </SelectTrigger>
                                    <SelectContent>
                                      <SelectItem value={NONE}>— Not mapped —</SelectItem>
                                      {columns.map((col) => (
                                        <SelectItem key={col.name} value={col.name}>
                                          {col.name}
                                          <span className="ml-2 text-xs text-muted-foreground">
                                            {col.type}
                                          </span>
                                        </SelectItem>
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
                </div>
              );
            })}

            {ds.calculatedFields.length > 0 && (
              <div className="rounded-lg bg-muted/50 p-4">
                <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <FunctionSquare className="h-4 w-4 text-muted-foreground" />
                  {ds.calculatedFields.length} calculated field
                  {ds.calculatedFields.length === 1 ? '' : 's'} carried over unchanged
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  These reference other fields, so they keep working automatically:{' '}
                  {ds.calculatedFields
                    .slice(0, 8)
                    .map((c) => c.caption)
                    .join(', ')}
                  {ds.calculatedFields.length > 8 ? '…' : ''}
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
