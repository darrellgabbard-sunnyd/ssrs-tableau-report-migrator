import { ArrowRight, FileBarChart, Replace } from 'lucide-react';

export type ConverterMode = 'ssrs' | 'tableau';

interface ModeSelectProps {
  onSelect: (mode: ConverterMode) => void;
}

const MODES = [
  {
    id: 'ssrs' as const,
    icon: FileBarChart,
    title: 'SSRS report → Tableau',
    desc: 'Upload an SSRS .rdl report. Map its datasets and calculated fields onto Databricks and build a brand-new Tableau workbook.',
    tag: 'Builds a new .twb / .twbx',
  },
  {
    id: 'tableau' as const,
    icon: Replace,
    title: 'Existing Tableau workbook → Databricks',
    desc: 'Upload a .twb / .twbx that connects to SQL Server or Oracle. Re-point its data sources to Databricks while keeping every sheet and format.',
    tag: 'Re-points an existing workbook',
  },
];

export function ModeSelect({ onSelect }: ModeSelectProps) {
  return (
    <div className="max-w-4xl mx-auto space-y-8">
      <div className="space-y-2 text-center">
        <h2 className="text-2xl font-semibold text-foreground">What are you converting today?</h2>
        <p className="text-muted-foreground">
          Move Reporting Services reports or existing Tableau workbooks off SQL Server and Oracle,
          onto Databricks.
        </p>
      </div>
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        {MODES.map((m) => (
          <button
            key={m.id}
            type="button"
            onClick={() => onSelect(m.id)}
            className="group flex flex-col items-start gap-4 rounded-xl border border-border bg-card p-6 text-left transition-all hover:border-primary hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="brand-gradient flex h-11 w-11 items-center justify-center rounded-lg text-[#221806] shadow-sm">
              <m.icon className="h-5 w-5" />
            </span>
            <div className="space-y-1.5">
              <h3 className="text-lg font-semibold text-foreground">{m.title}</h3>
              <p className="text-sm text-muted-foreground">{m.desc}</p>
            </div>
            <div className="mt-auto flex w-full items-center justify-between pt-2">
              <span className="text-xs font-medium text-muted-foreground">{m.tag}</span>
              <ArrowRight className="h-4 w-4 text-primary transition-transform group-hover:translate-x-1" />
            </div>
          </button>
        ))}
      </div>
    </div>
  );
}
