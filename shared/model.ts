// Shared data contract between the RDL parser (server), the Tableau generator
// (server) and the converter wizard (client). Types only — no runtime code.

export interface SsrsField {
  /** Field Name attribute (how the report refers to it). */
  name: string;
  /** Source column for data fields (DataField). */
  dataField?: string;
  /** SSRS expression for calculated fields. */
  expression?: string;
  /** rd:TypeName, e.g. System.Decimal. */
  typeName?: string;
  kind: 'data' | 'calculated';
}

/** One equality pair in a join's ON predicate, as written in the source SQL. */
export interface JoinKey {
  /** Left-hand column reference, e.g. "o.RecordTypeId". */
  left: string;
  /** Right-hand column reference, e.g. "r.Id". */
  right: string;
}

export interface SqlJoin {
  joinType: 'inner' | 'left' | 'right' | 'full' | 'cross';
  leftTable: string;
  rightTable: string;
  /** The ON predicate text, as written in the source SQL. */
  on: string;
  /** Parsed key column pairs from the ON predicate (best-effort). */
  keys: JoinKey[];
}

export interface SsrsDataSet {
  name: string;
  dataSourceName?: string;
  commandType?: string;
  /** The SQL (or stored-proc name) the dataset runs. */
  commandText?: string;
  fields: SsrsField[];
  /** Tables referenced by the query (best-effort parse). */
  referencedTables: string[];
  /** Joins parsed from the query (best-effort). */
  joins: SqlJoin[];
  /** SQL parameter names used in the query (e.g. ["StartDate", "EndDate"]). */
  parameters: string[];
  /**
   * Columns referenced in WHERE / GROUP BY / ORDER BY / HAVING (best-effort).
   * Alias-qualified (e.g. "r.name") when the query qualifies them, otherwise
   * the bare column name.
   */
  filterColumns: string[];
  /** Table alias (and table-name tail) -> source table, for alias-aware renames. */
  aliases?: Record<string, string>;
}

export interface SsrsDataSource {
  name: string;
  dataProvider?: string;
  /** The connection string from the RDL, with any password redacted. */
  connectString?: string;
  /** Name of a shared data source the report references, if any. */
  reference?: string;
  /** Parsed from the connection string when possible. */
  server?: string;
  port?: string;
  database?: string;
  /** Authentication summary (e.g. "Integrated (Windows)" or "SQL login (user)"). */
  auth?: string;
  /** User id from the connection string (never the password). */
  user?: string;
}

export interface SsrsParameter {
  name: string;
  dataType?: string;
  prompt?: string;
  allowMultiple?: boolean;
}

export type ReportItemType =
  | 'textbox'
  | 'tablix'
  | 'chart'
  | 'image'
  | 'rectangle'
  | 'line'
  | 'subreport'
  | 'unknown';

export interface Style {
  color?: string;
  backgroundColor?: string;
  fontFamily?: string;
  fontSize?: string;
  fontWeight?: string;
  textAlign?: string;
}

/** Position / size in inches (converted from the RDL's native units). */
export interface Box {
  top: number;
  left: number;
  height: number;
  width: number;
}

export interface TablixColumn {
  header: string;
  field?: string;
  expression?: string;
  aggregate?: string;
}

export interface ChartSeries {
  field?: string;
  aggregate?: string;
  name?: string;
}

export interface ReportItem {
  id: string;
  type: ReportItemType;
  name: string;
  box: Box;
  style: Style;
  /** textbox */
  text?: string;
  isExpression?: boolean;
  /** tablix */
  datasetName?: string;
  columns?: TablixColumn[];
  /** chart */
  chartType?: string;
  categoryFields?: string[];
  series?: ChartSeries[];
}

export interface ReportModel {
  reportName: string;
  /** page body size in inches */
  pageWidth: number;
  pageHeight: number;
  dataSources: SsrsDataSource[];
  dataSets: SsrsDataSet[];
  parameters: SsrsParameter[];
  items: ReportItem[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Unity Catalog browsing
// ---------------------------------------------------------------------------

export interface CatalogColumn {
  name: string;
  type: string;
}

export interface CatalogTable {
  catalog: string;
  schema: string;
  name: string;
  fullName: string;
  columns: CatalogColumn[];
}

// ---------------------------------------------------------------------------
// Mapping + export
// ---------------------------------------------------------------------------

/** A distinct source field (per dataset) that needs a target in Databricks. */
export interface SourceColumnRef {
  key: string;
  datasetName: string;
  fieldName: string;
  dataField?: string;
  sourceTable?: string;
}

export interface ColumnMapping {
  sourceKey: string;
  targetCatalog?: string;
  targetSchema?: string;
  targetTable?: string;
  targetColumn?: string;
}

// ---------------------------------------------------------------------------
// AI model recommendation
// ---------------------------------------------------------------------------

export interface AiTableRec {
  /** Original source table name. */
  source: string;
  /** Suggested Databricks (lake) table name. */
  suggestedName: string;
  /** What one row represents. */
  grain?: string;
  role?: string;
  notes?: string;
}

export interface AiJoinRec {
  left: string;
  right: string;
  type: string;
  keys?: string;
  notes?: string;
}

/** How one SSRS output field maps onto the recommended Databricks model. */
export interface AiFieldMapping {
  /** SSRS output field name. */
  field: string;
  /** Recommended Databricks table (snake_case, matches a suggested table). */
  table: string;
  /** Recommended Databricks column. */
  column: string;
}

export interface AiModelRecommendation {
  summary: string;
  /** e.g. "star", "snowflake", "flat/denormalized". */
  modelType?: string;
  tables: AiTableRec[];
  joins: AiJoinRec[];
  /** Per-field target mapping, so it can be applied without manual work. */
  fieldMappings: AiFieldMapping[];
  recommendation: string;
  /** Suggested Databricks SQL implementing the model. */
  databricksSql?: string;
  /** Raw model output when JSON parsing failed. */
  raw?: string;
}

export interface DatabricksConnection {
  host: string;
  httpPath: string;
  catalog: string;
  schema: string;
}

/** Maps one source (SQL Server / Oracle) table to a Databricks table. */
export interface TableMapping {
  datasetName: string;
  /** Source table as it appears in the dataset query. */
  sourceTable: string;
  targetCatalog?: string;
  targetSchema?: string;
  targetTable: string;
  /**
   * When set, the source table is replaced by a computed subquery instead of a
   * real Databricks table. 'calendar' generates a relative daily date
   * dimension (date, year, month, month_end, …) inline in the query.
   */
  generate?: 'calendar';
}

export interface ExportRequest {
  model: ReportModel;
  mappings: ColumnMapping[];
  connection: DatabricksConnection;
  format: 'twb' | 'twbx';
  /** Explicit source-table -> Databricks-table matches, for precise re-pointing. */
  tableMappings?: TableMapping[];
  /** Optional per-dataset Custom SQL override (datasetName -> Databricks SQL), e.g. an AI-remapped query. */
  sqlOverrides?: Record<string, string>;
  /**
   * Relative Databricks date expressions for report parameters
   * (param name, lowercased -> Databricks SQL expression). When present, the
   * parameter is inlined into the query as a rolling date instead of a static
   * Tableau parameter.
   */
  dateExprOverrides?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Existing Tableau workbook -> Databricks (re-point the data source)
// ---------------------------------------------------------------------------

export interface TableauColumn {
  /** Physical column in the source database. */
  remoteName: string;
  /** The field name used throughout the workbook (preserved on rewrite). */
  localName: string;
  type: string;
  /** User-facing field name shown in Tableau, when renamed. */
  caption?: string;
  role?: 'measure' | 'dimension';
}

export interface TableauCalculatedField {
  name: string;
  caption: string;
  formula: string;
}

export interface TableauSourceTable {
  /** The relation's logical name (preserved on rewrite). */
  relationName: string;
  /** Qualified physical table, e.g. [dbo].[FactSales]. */
  table: string;
  schema?: string;
  tableName?: string;
  columns: TableauColumn[];
}

export interface TableauDatasource {
  name: string;
  caption: string;
  /** sqlserver | oracle | databricks | federated | other. */
  connectionClass: string;
  /** The underlying source class when federated (e.g. sqlserver). */
  sourceClass?: string;
  server?: string;
  database?: string;
  tables: TableauSourceTable[];
  /** Calculated fields are carried over unchanged (they reference other fields). */
  calculatedFields: TableauCalculatedField[];
  /** Joins between physical tables in this data source's model. */
  joins: SqlJoin[];
  hasCustomSql: boolean;
  /** Raw Custom SQL (relation type='text'), if the data source uses it. */
  customSql?: string;
  /** Connection-level Initial SQL carried over from the source. */
  initialSql?: string;
}

export interface TableauModel {
  workbookName: string;
  datasources: TableauDatasource[];
  warnings: string[];
}

/** sourceKey convention: `${datasource}::${relationName}::${remoteName}`. */
export interface TableauRewriteRequest {
  twb: string;
  mappings: ColumnMapping[];
  connection: DatabricksConnection;
  format: 'twb' | 'twbx';
}
