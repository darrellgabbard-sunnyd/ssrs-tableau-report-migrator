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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import {
  ArrowRight,
  BarChart3,
  Code2,
  Database,
  FunctionSquare,
  Info,
  Spline,
  Table2,
  Type,
} from 'lucide-react';
import type { ReportItem, ReportModel } from '@shared/model';

const ITEM_ICON: Record<string, typeof Type> = {
  textbox: Type,
  tablix: Table2,
  chart: BarChart3,
};

function itemSummary(item: ReportItem): string {
  if (item.type === 'chart')
    return `${item.chartType ?? 'Chart'} · ${item.series?.length ?? 0} measure(s), ${
      item.categoryFields?.length ?? 0
    } category`;
  if (item.type === 'tablix') return `Table · ${item.columns?.length ?? 0} column(s)`;
  if (item.type === 'textbox') return item.isExpression ? 'Text (expression)' : `“${item.text}”`;
  return item.type;
}

interface ReviewStepProps {
  model: ReportModel;
  onBack: () => void;
  onContinue: () => void;
}

export function ReviewStep({ model, onBack, onContinue }: ReviewStepProps) {
  const dataFieldCount = model.dataSets.reduce(
    (n, d) => n + d.fields.filter((f) => f.kind === 'data').length,
    0
  );
  const calcCount = model.dataSets.reduce(
    (n, d) => n + d.fields.filter((f) => f.kind === 'calculated').length,
    0
  );
  const visuals = model.items.filter((i) => i.type === 'chart' || i.type === 'tablix');

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-1.5">
          <h2 className="text-2xl font-semibold text-foreground">{model.reportName}</h2>
          <p className="text-muted-foreground">
            Here is what we found in the report. Review it, then map the sources to Databricks.
          </p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" onClick={onBack}>
            Back
          </Button>
          <Button onClick={onContinue}>
            Map to Databricks
            <ArrowRight className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        {[
          { label: 'Datasets', value: model.dataSets.length },
          { label: 'Source fields', value: dataFieldCount },
          { label: 'Calculated fields', value: calcCount },
          { label: 'Visuals', value: visuals.length },
        ].map((kpi) => (
          <Card key={kpi.label}>
            <CardContent className="pt-6">
              <div className="text-3xl font-semibold text-foreground">{kpi.value}</div>
              <div className="text-sm text-muted-foreground">{kpi.label}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      {model.warnings.length > 0 && (
        <Alert>
          <Info className="h-4 w-4" />
          <AlertTitle>Things to check</AlertTitle>
          <AlertDescription>
            <ul className="list-disc pl-4 space-y-1">
              {model.warnings.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {model.dataSources.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Database className="h-4 w-4 text-muted-foreground" />
              Original report data sources
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {model.dataSources.map((ds) => {
              const shared = !!ds.reference;
              const sharedName = ds.reference?.split('/').filter(Boolean).pop();
              const usedBy = model.dataSets.filter((d) => d.dataSourceName === ds.name);
              const hasEmbedded = !!(ds.server || ds.database || ds.connectString);
              return (
                <div
                  key={ds.name}
                  className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="secondary">{ds.name}</Badge>
                    {ds.dataProvider && <Badge variant="outline">{ds.dataProvider}</Badge>}
                    {shared && <Badge variant="outline">Shared</Badge>}
                  </div>

                  <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                    {shared && (
                      <>
                        <dt className="text-muted-foreground">Shared source</dt>
                        <dd className="font-mono text-xs">{sharedName}</dd>
                        <dt className="text-muted-foreground">Path</dt>
                        <dd className="font-mono text-xs">{ds.reference}</dd>
                      </>
                    )}
                    {hasEmbedded && (
                      <>
                        <dt className="text-muted-foreground">Server</dt>
                        <dd className="font-mono text-xs">
                          {ds.server ?? '—'}
                          {ds.port ? `:${ds.port}` : ''}
                        </dd>
                      </>
                    )}
                    {ds.database && (
                      <>
                        <dt className="text-muted-foreground">Database</dt>
                        <dd className="font-mono text-xs">{ds.database}</dd>
                      </>
                    )}
                    {ds.auth && (
                      <>
                        <dt className="text-muted-foreground">Auth</dt>
                        <dd className="text-xs">{ds.auth}</dd>
                      </>
                    )}
                    {usedBy.length > 0 && (
                      <>
                        <dt className="text-muted-foreground">Used by</dt>
                        <dd className="flex flex-wrap gap-1">
                          {usedBy.map((d) => (
                            <Badge key={d.name} variant="outline" className="font-normal">
                              {d.name}
                              {d.commandType && d.commandType !== 'Text'
                                ? ` · ${d.commandType}`
                                : ''}
                            </Badge>
                          ))}
                        </dd>
                      </>
                    )}
                  </dl>

                  {ds.connectString && (
                    <div className="space-y-1">
                      <p className="text-xs text-muted-foreground">
                        Connection string (password redacted)
                      </p>
                      <code className="block break-all rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
                        {ds.connectString}
                      </code>
                    </div>
                  )}

                  {shared && !hasEmbedded && (
                    <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
                      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      The server and database aren't stored in this report — they live in the shared
                      data source <span className="font-mono">{sharedName}</span> on the SSRS server.
                      You'll set the Databricks target directly in the next step, so this isn't
                      needed to convert.
                    </p>
                  )}
                </div>
              );
            })}
            <p className="text-xs text-muted-foreground">
              This is the report's original source. You'll pick the Databricks catalog, schema and
              tables to re-point to in the next step.
            </p>
          </CardContent>
        </Card>
      )}

      {model.dataSets.map((ds) => (
        <Card key={ds.name}>
          <CardHeader>
            <CardTitle className="flex flex-wrap items-center gap-2 text-base">
              {ds.name}
              {ds.referencedTables.map((t) => (
                <Badge key={t} variant="outline" className="font-mono text-xs">
                  {t}
                </Badge>
              ))}
            </CardTitle>
          </CardHeader>
          <CardContent>
            {ds.commandText && (
              <details className="mb-4 rounded-lg border border-border bg-muted/30 p-3">
                <summary className="flex cursor-pointer items-center gap-2 text-sm font-medium text-foreground">
                  <Code2 className="h-4 w-4 text-muted-foreground" />
                  View source query
                </summary>
                <pre className="mt-2 max-h-56 overflow-auto rounded bg-background/60 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">
                  {ds.commandText}
                </pre>
              </details>
            )}
            {ds.joins.length > 0 && (
              <div className="mb-4 rounded-lg bg-muted/50 p-3">
                <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <Spline className="h-4 w-4 text-muted-foreground" />
                  {ds.joins.length} join{ds.joins.length === 1 ? '' : 's'} in this dataset — kept
                  when exporting to Tableau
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
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Field</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Source column / expression</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {ds.fields.map((f) => (
                  <TableRow key={f.name}>
                    <TableCell className="font-medium">{f.name}</TableCell>
                    <TableCell>
                      {f.kind === 'calculated' ? (
                        <Badge variant="secondary" className="gap-1">
                          <FunctionSquare className="h-3 w-3" />
                          Calculated
                        </Badge>
                      ) : (
                        <span className="text-xs text-muted-foreground">
                          {f.typeName?.replace(/^System\./, '') ?? 'field'}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground break-all">
                      {f.kind === 'calculated' ? f.expression : f.dataField}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ))}

      {visuals.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Dashboard items</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {model.items
              .filter((i) => i.type !== 'rectangle')
              .map((item) => {
                const Icon = ITEM_ICON[item.type] ?? Info;
                return (
                  <div key={item.id} className="flex items-center gap-3 text-sm">
                    <Icon className="h-4 w-4 text-muted-foreground shrink-0" />
                    <span className="font-medium text-foreground">{item.name}</span>
                    <span className="text-muted-foreground truncate">{itemSummary(item)}</span>
                  </div>
                );
              })}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
