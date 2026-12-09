import { useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { ArrowLeftRight, Check, RotateCcw } from 'lucide-react';
import { ModeSelect, type ConverterMode } from '@/components/ModeSelect';
import { UploadStep } from '@/components/UploadStep';
import { ReviewStep } from '@/components/ReviewStep';
import { MapStep } from '@/components/MapStep';
import { ExportStep } from '@/components/ExportStep';
import { TableauUploadStep } from '@/components/TableauUploadStep';
import { TableauMapStep } from '@/components/TableauMapStep';
import { TableauExportStep } from '@/components/TableauExportStep';
import type { ColumnMapping, ReportModel, TableauModel, TableMapping } from '@shared/model';

function Stepper({
  labels,
  step,
  onJump,
}: {
  labels: string[];
  step: number;
  onJump: (s: number) => void;
}) {
  return (
    <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
      {labels.map((label, i) => {
        const state = i < step ? 'done' : i === step ? 'current' : 'todo';
        return (
          <li key={label} className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => i <= step && onJump(i)}
              disabled={i > step}
              className={`flex items-center gap-2 rounded-md px-2 py-1 transition-colors ${
                i <= step ? 'cursor-pointer hover:bg-muted' : 'cursor-default'
              }`}
            >
              <span
                className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-semibold ${
                  state === 'done'
                    ? 'bg-primary text-primary-foreground'
                    : state === 'current'
                      ? 'border-2 border-primary text-primary'
                      : 'border border-border text-muted-foreground'
                }`}
              >
                {state === 'done' ? <Check className="h-3.5 w-3.5" /> : i + 1}
              </span>
              <span
                className={
                  state === 'current'
                    ? 'font-medium text-foreground'
                    : state === 'done'
                      ? 'text-foreground'
                      : 'text-muted-foreground'
                }
              >
                {label}
              </span>
            </button>
            {i < labels.length - 1 && <span className="mx-1 h-px w-6 bg-border" aria-hidden />}
          </li>
        );
      })}
    </ol>
  );
}

export default function App() {
  const [mode, setMode] = useState<ConverterMode | null>(null);
  const [step, setStep] = useState(0);

  // SSRS flow state
  const [model, setModel] = useState<ReportModel | null>(null);
  const [mappings, setMappings] = useState<Record<string, ColumnMapping>>({});
  // Per-dataset AI-remapped Databricks SQL, used as Custom SQL on export.
  const [sqlOverrides, setSqlOverrides] = useState<Record<string, string>>({});
  // Explicit source-table -> Databricks-table matches.
  const [tableMappings, setTableMappings] = useState<TableMapping[]>([]);
  // Relative Databricks date expressions for parameters (param name -> SQL).
  const [dateExprOverrides, setDateExprOverrides] = useState<Record<string, string>>({});

  // Tableau flow state
  const [tModel, setTModel] = useState<TableauModel | null>(null);
  const [tTwb, setTTwb] = useState('');
  const [tMappings, setTMappings] = useState<Record<string, ColumnMapping>>({});

  const [fileName, setFileName] = useState('');

  function reset() {
    setMode(null);
    setStep(0);
    setModel(null);
    setMappings({});
    setSqlOverrides({});
    setTableMappings([]);
    setDateExprOverrides({});
    setTModel(null);
    setTTwb('');
    setTMappings({});
    setFileName('');
  }

  const labels =
    mode === 'tableau' ? ['Upload', 'Map', 'Export'] : ['Upload', 'Review', 'Map', 'Export'];

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="border-b bg-card">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-4 px-4 py-3 md:px-6">
          <button
            type="button"
            onClick={reset}
            className="flex items-center gap-2.5 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="brand-gradient flex h-8 w-8 items-center justify-center rounded-lg text-[#221806]">
              <ArrowLeftRight className="h-4 w-4" />
            </span>
            <div className="text-left leading-tight">
              <h1 className="font-semibold text-foreground">Report Migrator</h1>
              <p className="text-xs text-muted-foreground">SQL Server &amp; Oracle → Databricks</p>
            </div>
          </button>
          <div className="ml-auto flex items-center gap-4">
            {mode && (
              <Button variant="ghost" size="sm" onClick={reset}>
                <RotateCcw className="h-4 w-4" />
                Start over
              </Button>
            )}
          </div>
        </div>
        {mode && (
          <div className="mx-auto max-w-6xl px-4 pb-3 md:px-6">
            <Stepper labels={labels} step={step} onJump={setStep} />
          </div>
        )}
      </header>

      <main className="flex-1 px-4 py-8 md:px-6">
        {!mode && (
          <ModeSelect
            onSelect={(m) => {
              setMode(m);
              setStep(0);
            }}
          />
        )}

        {/* SSRS → Tableau */}
        {mode === 'ssrs' && step === 0 && (
          <UploadStep
            onParsed={(m, name) => {
              setModel(m);
              setFileName(name);
              setMappings({});
              setStep(1);
            }}
          />
        )}
        {mode === 'ssrs' && step === 1 && model && (
          <ReviewStep model={model} onBack={() => setStep(0)} onContinue={() => setStep(2)} />
        )}
        {mode === 'ssrs' && step === 2 && model && (
          <MapStep
            model={model}
            mappings={mappings}
            onMappingsChange={setMappings}
            sqlOverrides={sqlOverrides}
            onSqlOverridesChange={setSqlOverrides}
            onTableMappingsChange={setTableMappings}
            dateExprOverrides={dateExprOverrides}
            onDateExprOverridesChange={setDateExprOverrides}
            onBack={() => setStep(1)}
            onContinue={() => setStep(3)}
          />
        )}
        {mode === 'ssrs' && step === 3 && model && (
          <ExportStep
            model={model}
            mappings={mappings}
            sqlOverrides={sqlOverrides}
            tableMappings={tableMappings}
            dateExprOverrides={dateExprOverrides}
            onBack={() => setStep(2)}
          />
        )}

        {/* Existing Tableau → Databricks */}
        {mode === 'tableau' && step === 0 && (
          <TableauUploadStep
            onImported={(result, name) => {
              setTModel(result.model);
              setTTwb(result.twb);
              setFileName(name);
              setTMappings({});
              setStep(1);
            }}
          />
        )}
        {mode === 'tableau' && step === 1 && tModel && (
          <TableauMapStep
            model={tModel}
            mappings={tMappings}
            onMappingsChange={setTMappings}
            onBack={() => setStep(0)}
            onContinue={() => setStep(2)}
          />
        )}
        {mode === 'tableau' && step === 2 && tModel && (
          <TableauExportStep
            model={tModel}
            twb={tTwb}
            mappings={tMappings}
            onBack={() => setStep(1)}
          />
        )}
      </main>

      <footer className="border-t px-4 py-3 text-center text-xs text-muted-foreground md:px-6">
        {fileName ? `Working on ${fileName}` : 'No file loaded'} · Files are processed in memory, not
        stored.
      </footer>
    </div>
  );
}
