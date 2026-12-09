import { useMemo, useState } from 'react';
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
  Input,
  Label,
  Spinner,
} from '@databricks/appkit-ui/react';
import { CheckCircle2, Download, FileCode2, Info, Package, TriangleAlert } from 'lucide-react';
import { downloadBlob, rewriteTableau } from '@/lib/api';
import type { ColumnMapping, DatabricksConnection, TableauModel } from '@shared/model';

interface TableauExportStepProps {
  model: TableauModel;
  twb: string;
  mappings: Record<string, ColumnMapping>;
  onBack: () => void;
}

export function TableauExportStep({ model, twb, mappings, onBack }: TableauExportStepProps) {
  const mapped = Object.values(mappings).filter((m) => m.targetColumn);
  const firstMapped = mapped[0];

  const [host, setHost] = useState('');
  const [httpPath, setHttpPath] = useState('');
  const [catalog, setCatalog] = useState(firstMapped?.targetCatalog ?? '');
  const [schema, setSchema] = useState(firstMapped?.targetSchema ?? '');
  const [format, setFormat] = useState<'twb' | 'twbx'>('twb');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ fileName: string; notes: string[] } | null>(null);

  const stats = useMemo(() => {
    const tables = new Set(mapped.map((m) => `${m.targetCatalog}.${m.targetSchema}.${m.targetTable}`));
    return { datasources: model.datasources.length, tables: tables.size, columns: mapped.length };
  }, [mapped, model]);

  const canExport = host.trim() && httpPath.trim() && mapped.length > 0;

  async function handleExport() {
    setError(null);
    setDone(null);
    setBusy(true);
    try {
      const connection: DatabricksConnection = {
        host: host.trim(),
        httpPath: httpPath.trim(),
        catalog: catalog.trim() || firstMapped?.targetCatalog || '',
        schema: schema.trim() || firstMapped?.targetSchema || '',
      };
      const result = await rewriteTableau({
        twb,
        mappings: mapped,
        connection,
        format,
        workbookName: model.workbookName,
      });
      downloadBlob(result.blob, result.fileName);
      setDone({ fileName: result.fileName, notes: result.notes });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Rewrite failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div className="space-y-1.5">
        <h2 className="text-2xl font-semibold text-foreground">Rebuild the workbook on Databricks</h2>
        <p className="text-muted-foreground">
          We swap every SQL Server / Oracle connection for a live Databricks connection and repoint
          the mapped tables and columns. Everything else in the workbook is preserved.
        </p>
      </div>

      <div className="grid grid-cols-3 gap-4">
        {[
          { label: 'Data sources', value: stats.datasources },
          { label: 'Target tables', value: stats.tables },
          { label: 'Columns mapped', value: stats.columns },
        ].map((s) => (
          <Card key={s.label}>
            <CardContent className="pt-6">
              <div className="text-2xl font-semibold text-foreground">{s.value}</div>
              <div className="text-sm text-muted-foreground">{s.label}</div>
            </CardContent>
          </Card>
        ))}
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Databricks SQL connection</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="t-host">Server hostname</Label>
              <Input
                id="t-host"
                placeholder="dbc-xxxx.cloud.databricks.com"
                value={host}
                onChange={(e) => setHost(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-httpPath">HTTP path</Label>
              <Input
                id="t-httpPath"
                placeholder="/sql/1.0/warehouses/abc123"
                value={httpPath}
                onChange={(e) => setHttpPath(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-catalog">Default catalog</Label>
              <Input id="t-catalog" value={catalog} onChange={(e) => setCatalog(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="t-schema">Default schema</Label>
              <Input id="t-schema" value={schema} onChange={(e) => setSchema(e.target.value)} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            Find these under your SQL warehouse’s <em>Connection details</em> in Databricks.
          </p>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">File type</CardTitle>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {(
              [
                {
                  value: 'twb' as const,
                  icon: FileCode2,
                  title: '.twb workbook',
                  desc: 'XML workbook with a live Databricks connection.',
                },
                {
                  value: 'twbx' as const,
                  icon: Package,
                  title: '.twbx package',
                  desc: 'Packaged workbook as a single portable file.',
                },
              ]
            ).map((opt) => {
              const active = format === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setFormat(opt.value)}
                  className={`flex items-start gap-3 rounded-lg border p-4 text-left transition-colors ${
                    active ? 'border-primary bg-accent' : 'border-border hover:bg-muted'
                  }`}
                >
                  <opt.icon
                    className={`h-5 w-5 shrink-0 ${active ? 'text-primary' : 'text-muted-foreground'}`}
                  />
                  <div>
                    <div className="font-medium text-foreground">{opt.title}</div>
                    <div className="text-sm text-muted-foreground">{opt.desc}</div>
                  </div>
                </button>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {error && (
        <Alert variant="destructive">
          <TriangleAlert className="h-4 w-4" />
          <AlertTitle>Rewrite failed</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {done && (
        <Alert>
          <CheckCircle2 className="h-4 w-4 text-[var(--success)]" />
          <AlertTitle>Downloaded {done.fileName}</AlertTitle>
          <AlertDescription>
            {done.notes.length > 0 ? (
              <>
                <div className="mb-1 flex items-center gap-1 font-medium">
                  <Info className="h-3.5 w-3.5" /> A few things to review in Tableau:
                </div>
                <ul className="list-disc pl-4 space-y-1">
                  {done.notes.map((n, i) => (
                    <li key={i}>{n}</li>
                  ))}
                </ul>
              </>
            ) : (
              'Open it in Tableau Desktop and sign in to your Databricks warehouse when prompted.'
            )}
          </AlertDescription>
        </Alert>
      )}

      <div className="flex items-center justify-between">
        <Button variant="outline" onClick={onBack}>
          Back
        </Button>
        <div className="flex items-center gap-3">
          {!canExport && <Badge variant="secondary">Add a server & HTTP path to export</Badge>}
          <Button onClick={() => void handleExport()} disabled={!canExport || busy}>
            {busy ? <Spinner className="h-4 w-4" /> : <Download className="h-4 w-4" />}
            Export {format === 'twbx' ? '.twbx' : '.twb'}
          </Button>
        </div>
      </div>
    </div>
  );
}
