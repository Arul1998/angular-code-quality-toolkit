import * as path from 'path';
import { BASELINE_FILE, Baseline, BaselineKey, applyBaseline, parseBaseline } from '../baseline';
import { filterToChangedFiles } from '../changedFiles';
import { ParsedIssue, ToolKey } from '../diagnostics';
import { baselineForTool } from '../templateDuplicates';
import { readText } from './workspace';

/**
 * Result filtering shared by the sidebar and the MCP server: the baseline file
 * (hide known findings) and the changed-files scope. No vscode import.
 */

export type BaselineLoad =
  | { kind: 'none' }
  | { kind: 'invalid'; file: string }
  | { kind: 'ok'; file: string; baseline: Baseline };

/** Read `.angular-code-quality-baseline.json` from `cwd`, if there is one. */
export async function loadBaselineFile(cwd: string): Promise<BaselineLoad> {
  const file = path.join(cwd, BASELINE_FILE);
  const text = await readText(file);
  if (text === undefined) {
    return { kind: 'none' };
  }
  const baseline = parseBaseline(text);
  return baseline ? { kind: 'ok', file, baseline } : { kind: 'invalid', file };
}

/** Folder-relative, `/`-separated path (the form stored in the baseline). */
export function relPosix(cwd: string, file: string): string {
  return path.relative(cwd, file).split(path.sep).join('/');
}

export interface FilteredIssues {
  kept: ParsedIssue[];
  baselineHidden: number;
  outsideChanged: number;
}

/**
 * Apply the baseline, then (with `changed`, a set of `pathKey`s) the changed-files
 * scope, to one tool's findings — in that order, as the sidebar always has.
 */
export function filterIssues(
  cwd: string,
  tool: ToolKey,
  issues: readonly ParsedIssue[],
  options: { baseline?: Baseline; changed?: ReadonlySet<string>; caseInsensitive: boolean }
): FilteredIssues {
  const result: FilteredIssues = { kept: [...issues], baselineHidden: 0, outsideChanged: 0 };
  if (options.baseline) {
    const keyOf = (i: ParsedIssue): BaselineKey => ({ tool, file: relPosix(cwd, i.file), message: i.message });
    const applied = applyBaseline(result.kept, keyOf, baselineForTool(options.baseline, tool));
    result.kept = applied.kept;
    result.baselineHidden = applied.suppressed;
  }
  if (options.changed) {
    const scoped = filterToChangedFiles(result.kept, options.changed, options.caseInsensitive);
    result.kept = scoped.kept;
    result.outsideChanged = scoped.hidden;
  }
  return result;
}
