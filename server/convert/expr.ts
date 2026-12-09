// Best-effort translation of SSRS (VB.NET-style) expressions into Tableau
// calculation formulas. Perfect fidelity is impossible; the goal is a formula
// a user can open and finish by hand, with a note when we were unsure.

const FUNCTION_MAP: Record<string, string> = {
  sum: 'SUM',
  avg: 'AVG',
  count: 'COUNT',
  countdistinct: 'COUNTD',
  max: 'MAX',
  min: 'MIN',
  ucase: 'UPPER',
  lcase: 'LOWER',
  trim: 'TRIM',
  ltrim: 'LTRIM',
  rtrim: 'RTRIM',
  len: 'LEN',
  left: 'LEFT',
  right: 'RIGHT',
  mid: 'MID',
  iif: 'IIF',
  isnothing: 'ISNULL',
  abs: 'ABS',
  round: 'ROUND',
  ceiling: 'CEILING',
  floor: 'FLOOR',
  year: 'YEAR',
  month: 'MONTH',
  day: 'DAY',
  now: 'NOW',
  today: 'TODAY',
};

export interface TranslationResult {
  formula: string;
  confident: boolean;
  note?: string;
}

export function translateExpression(input: string): TranslationResult {
  let expr = (input ?? '').trim();
  if (expr.startsWith('=')) expr = expr.slice(1).trim();
  if (!expr) return { formula: '', confident: true };

  const original = expr;

  // Field references: Fields!Name.Value -> [Name]
  expr = expr.replace(/Fields!([A-Za-z0-9_]+)\.Value/g, '[$1]');
  // Parameters: Parameters!Name.Value -> [Parameters].[Name] (left as a named ref)
  expr = expr.replace(/Parameters!([A-Za-z0-9_]+)\.Value/g, '[$1]');

  // Function name mapping (word boundary before an opening paren).
  expr = expr.replace(/\b([A-Za-z]+)\s*\(/g, (match, name: string) => {
    const mapped = FUNCTION_MAP[name.toLowerCase()];
    return mapped ? `${mapped}(` : match;
  });

  // String concatenation operator & -> +
  expr = expr.replace(/\s&\s/g, ' + ');

  // Logical operators
  expr = expr
    .replace(/\bAndAlso\b/gi, 'AND')
    .replace(/\bOrElse\b/gi, 'OR')
    .replace(/\bAnd\b/g, 'AND')
    .replace(/\bOr\b/g, 'OR')
    .replace(/\bNot\b/g, 'NOT');

  // Detect constructs we could not translate reliably.
  const risky = /\b(Code\.|ReportItems!|Format\s*\(|Switch\s*\(|RowNumber|RunningValue|Lookup\s*\()/i;
  const confident = !risky.test(original);

  return {
    formula: expr,
    confident,
    note: confident
      ? undefined
      : 'This expression uses an SSRS feature with no direct Tableau equivalent — review the generated formula.',
  };
}
