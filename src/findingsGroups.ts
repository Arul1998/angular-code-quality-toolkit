import * as path from 'path';
import { IssueSeverity, ParsedIssue, ToolKey } from './diagnostics';
import { pathKey } from './changedFiles';

/**
 * Grouping findings by file for the Findings view. Pure and vscode-free so the
 * ordering and scoping rules are unit-tested; the tree in findingsView.ts only
 * turns these groups into tree items.
 */

export type FindingsScope = 'changes' | 'all';

export interface Finding {
  tool: ToolKey;
  issue: ParsedIssue;
}

export interface FileGroup {
  /** Absolute path. */
  file: string;
  /** Folder-relative, `/`-separated (for display). */
  label: string;
  folder: string;
  findings: Finding[];
  errors: number;
  warnings: number;
  /** The worst severity in the file. */
  severity: IssueSeverity;
}

const RANK: Record<IssueSeverity, number> = { error: 0, warning: 1, info: 2, hint: 3 };

export function worstSeverity(severities: readonly IssueSeverity[]): IssueSeverity {
  return severities.reduce<IssueSeverity>((worst, s) => (RANK[s] < RANK[worst] ? s : worst), 'hint');
}

/**
 * Group one folder's findings by file. With `changed` (a set of `pathKey`s),
 * only files in it are kept. Files are ordered errors first, then by number of
 * findings, then by path; findings within a file by line, then column.
 */
export function groupFindingsByFile(
  folder: string,
  findings: readonly Finding[],
  options: { changed?: ReadonlySet<string>; caseInsensitive: boolean }
): FileGroup[] {
  const byFile = new Map<string, FileGroup>();
  for (const finding of findings) {
    const key = pathKey(finding.issue.file, options.caseInsensitive);
    if (options.changed && !options.changed.has(key)) {
      continue;
    }
    let group = byFile.get(key);
    if (!group) {
      const rel = path.relative(folder, finding.issue.file);
      group = {
        file: finding.issue.file,
        label: (rel && !rel.startsWith('..') ? rel : finding.issue.file).split(path.sep).join('/'),
        folder,
        findings: [],
        errors: 0,
        warnings: 0,
        severity: 'hint',
      };
      byFile.set(key, group);
    }
    group.findings.push(finding);
    if (finding.issue.severity === 'error') {
      group.errors++;
    } else if (finding.issue.severity === 'warning') {
      group.warnings++;
    }
  }

  const groups = [...byFile.values()];
  for (const group of groups) {
    group.severity = worstSeverity(group.findings.map((f) => f.issue.severity));
    group.findings.sort((a, b) => a.issue.line - b.issue.line || a.issue.column - b.issue.column);
  }
  return groups.sort(
    (a, b) =>
      RANK[a.severity] - RANK[b.severity] ||
      b.errors - a.errors ||
      b.findings.length - a.findings.length ||
      a.label.localeCompare(b.label)
  );
}

/** Total findings across groups. */
export function countFindings(groups: readonly FileGroup[]): number {
  return groups.reduce((sum, g) => sum + g.findings.length, 0);
}

/** "3 problems in 2 files" / "No problems". */
export function describeGroups(groups: readonly FileGroup[]): string {
  const total = countFindings(groups);
  if (total === 0) {
    return 'No problems';
  }
  const files = groups.length;
  return `${total} problem${total === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}`;
}
