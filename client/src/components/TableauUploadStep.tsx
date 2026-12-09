import { useRef, useState } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  Spinner,
} from '@databricks/appkit-ui/react';
import { FileUp, TriangleAlert, Upload } from 'lucide-react';
import { importTableau, type TableauImportResult } from '@/lib/api';

interface TableauUploadStepProps {
  onImported: (result: TableauImportResult, fileName: string) => void;
}

export function TableauUploadStep({ onImported }: TableauUploadStepProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);

  async function handleFile(file: File) {
    setError(null);
    setFileName(file.name);
    if (!/\.(twb|twbx)$/i.test(file.name)) {
      setError('That file is not a Tableau workbook. Choose a .twb or .twbx file.');
      return;
    }
    setBusy(true);
    try {
      const result = await importTableau(file);
      onImported(result, file.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not read the workbook.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      <div className="space-y-1.5">
        <h2 className="text-2xl font-semibold text-foreground">Upload a Tableau workbook</h2>
        <p className="text-muted-foreground">
          Drop a <code className="text-sm">.twb</code> or <code className="text-sm">.twbx</code>{' '}
          that connects to SQL Server or Oracle. We’ll read its data sources so you can re-point them
          to Databricks — sheets, calculations and formatting stay exactly as they are.
        </p>
      </div>

      <Card>
        <CardContent className="pt-6">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const file = e.dataTransfer.files?.[0];
              if (file) void handleFile(file);
            }}
            className={`flex flex-col items-center justify-center gap-4 rounded-lg border-2 border-dashed p-10 text-center transition-colors ${
              dragOver ? 'border-primary bg-accent' : 'border-border'
            }`}
          >
            <div className="flex h-14 w-14 items-center justify-center rounded-full bg-accent text-accent-foreground">
              {busy ? <Spinner className="h-6 w-6" /> : <FileUp className="h-6 w-6" />}
            </div>
            <div>
              <p className="font-medium text-foreground">
                {busy ? 'Reading workbook…' : 'Drag your .twb or .twbx here'}
              </p>
              <p className="text-sm text-muted-foreground">or choose it from your computer</p>
            </div>
            <Button onClick={() => inputRef.current?.click()} disabled={busy}>
              <Upload className="h-4 w-4" />
              Choose workbook
            </Button>
            <input
              ref={inputRef}
              type="file"
              accept=".twb,.twbx"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleFile(file);
                e.target.value = '';
              }}
            />
            {fileName && !error && (
              <p className="text-sm text-muted-foreground" aria-live="polite">
                Selected: <span className="font-medium text-foreground">{fileName}</span>
              </p>
            )}
          </div>
        </CardContent>
      </Card>

      {error && (
        <Alert variant="destructive">
          <TriangleAlert className="h-4 w-4" />
          <AlertTitle>Could not read the workbook</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
