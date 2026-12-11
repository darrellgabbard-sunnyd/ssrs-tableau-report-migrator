// Validate a generated / rewritten Tableau workbook (.twb XML) before it's
// handed back for download, so a malformed workbook never reaches Tableau.
import { XMLValidator } from 'fast-xml-parser';

export interface TwbValidation {
  valid: boolean;
  /** Fatal problems — the workbook would not open / is corrupt. */
  errors: string[];
  /** Non-fatal problems worth surfacing to the user as notes. */
  warnings: string[];
}

/**
 * Check that a Tableau workbook XML string is well-formed and structurally
 * sane. `errors` are blocking; `warnings` are advisory.
 */
export function validateTwb(xml: string): TwbValidation {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!xml || !xml.trim()) {
    return { valid: false, errors: ['The generated workbook was empty.'], warnings };
  }

  // 1) Well-formedness — catches unbalanced tags, bad entities, stray `<`/`&`.
  const wf = XMLValidator.validate(xml, { allowBooleanAttributes: true });
  if (wf !== true) {
    const e = wf.err;
    errors.push(
      `The workbook XML is not well-formed: ${e.msg}${e.line ? ` (line ${e.line})` : ''}.`
    );
    // If it isn't even well-formed, the structural checks below are unreliable.
    return { valid: false, errors, warnings };
  }

  // 2) Required top-level structure.
  const workbookTag = xml.match(/<workbook\b[^>]*>/i)?.[0];
  if (!workbookTag || !/<\/workbook>\s*$/i.test(xml.trim())) {
    errors.push('The workbook is missing its <workbook> root element.');
  } else if (!/\bsource-build\s*=/.test(workbookTag)) {
    // Tableau requires a source-build attribute on the root or refuses to load.
    errors.push("The <workbook> root is missing the required 'source-build' attribute.");
  }

  // 2b) Worksheet windows must contain <cards> — Tableau's content model is
  // `(cards, viewpoint?)` for worksheet windows; <viewpoints> is only valid in
  // dashboard windows. The wrong element makes Tableau refuse to load.
  for (const m of xml.matchAll(/<window\b[^>]*class=['"]worksheet['"][^>]*>([\s\S]*?)<\/window>/gi)) {
    if (!/<cards[\s>/]/i.test(m[1])) {
      errors.push('A worksheet window is missing its required <cards> section.');
      break;
    }
  }
  if (!/<datasources>[\s\S]*<datasource[\s>]/i.test(xml)) {
    errors.push('The workbook has no data sources.');
  }
  if (!/<connection[\s>]|<named-connection[\s>]/i.test(xml)) {
    errors.push('The workbook has no connection defined.');
  }

  // 3) Internal placeholders that should never reach the output.
  if (/::__(?:key|col)__::/.test(xml)) {
    errors.push('An internal column-mapping marker leaked into the workbook.');
  }

  // 4) Custom SQL relations must not be empty.
  const emptyCustomSql = /type=['"]text['"][^>]*>\s*<\/relation>/i.test(xml);
  if (emptyCustomSql) {
    errors.push('A Custom SQL data source has an empty query.');
  }

  // 5) Advisory: unresolved SSRS expressions / parameters left in Custom SQL.
  for (const m of xml.matchAll(/&lt;&lt;[^&]*&gt;&gt;|<<[^>]*>>/g)) {
    warnings.push(`A source expression may need manual review in Tableau: ${m[0]}`);
  }

  return { valid: errors.length === 0, errors, warnings };
}
