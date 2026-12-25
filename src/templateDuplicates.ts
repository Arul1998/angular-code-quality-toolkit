import { Baseline, BaselineEntry, baselineKey } from './baseline';
import { pathKey } from './changedFiles';
import { ParsedIssue, ToolKey } from './diagnostics';

/**
 * ESLint and the Templates check both run ESLint with the project's config, so
 * when `ng lint` covers `*.html` they report the same template problems. These
 * helpers show such a problem once, as a Templates finding. Shared by the
 * sidebar and the MCP server; no vscode import.
 */

/** The other tool that can report the same template problem, if any. */
export function templateSibling(tool: ToolKey): ToolKey | undefined {
  if (tool === 'eslint') {
    return 'angular-template';
  }
  return tool === 'angular-template' ? 'eslint' : undefined;
}

/** ESLint's findings without the ones Templates reports too (same place, same message). */
export function withoutTemplateDuplicates<T extends ParsedIssue>(
  eslint: readonly T[],
  templates: readonly ParsedIssue[],
  caseInsensitive: boolean
): readonly T[] {
  if (eslint.length === 0 || templates.length === 0) {
    return eslint;
  }
  const keyOf = (i: ParsedIssue): string =>
    `${pathKey(i.file, caseInsensitive)}\u0000${i.line}\u0000${i.column}\u0000${i.message}`;
  const seen = new Set(templates.map(keyOf));
  return eslint.filter((i) => !seen.has(keyOf(i)));
}

/**
 * The baseline as `tool` should see it: a template problem baselined under
 * either tool is hidden for both. Otherwise one recorded only as an ESLint
 * finding (say, while Templates couldn't run) would come back under Templates.
 */
export function baselineForTool(baseline: Baseline, tool: ToolKey): Baseline {
  const sibling = templateSibling(tool);
  if (!sibling) {
    return baseline;
  }
  const own = new Map<string, BaselineEntry>();
  const add = (entries: readonly BaselineEntry[], combine: (a: number, b: number) => number): void => {
    for (const e of entries) {
      const entry = { ...e, tool };
      const key = baselineKey(entry);
      const existing = own.get(key);
      own.set(key, existing ? { ...entry, count: combine(existing.count, e.count) } : entry);
    }
  };
  add(baseline.entries.filter((e) => e.tool === tool), (a, b) => a + b);
  add(baseline.entries.filter((e) => e.tool === sibling && /\.html$/i.test(e.file)), Math.max);
  return { ...baseline, entries: [...own.values()] };
}
