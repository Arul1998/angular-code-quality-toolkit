import * as path from 'path';
import * as vscode from 'vscode';
import { IssueSeverity, buildDiagnosticShape } from './diagnostics';
import { FileGroup, Finding } from './findingsGroups';
import { getTool } from './tools';

export const OPEN_FINDING_COMMAND = 'angularCodeQualityToolkit.openFinding';

/** One workspace folder's grouped findings (supplied by extension.ts). */
export interface FolderFindings {
  folder: vscode.WorkspaceFolder;
  groups: FileGroup[];
}

type Node =
  | { kind: 'folder'; entry: FolderFindings }
  | { kind: 'file'; group: FileGroup }
  | { kind: 'finding'; group: FileGroup; finding: Finding };

const SEVERITY_ICON: Record<IssueSeverity, [string, string]> = {
  error: ['error', 'problemsErrorIcon.foreground'],
  warning: ['warning', 'problemsWarningIcon.foreground'],
  info: ['info', 'problemsInfoIcon.foreground'],
  hint: ['lightbulb', 'problemsInfoIcon.foreground'],
};

function severityIcon(severity: IssueSeverity): vscode.ThemeIcon {
  const [id, color] = SEVERITY_ICON[severity];
  return new vscode.ThemeIcon(id, new vscode.ThemeColor(color));
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * The "Findings" tree: files with problems (worst first), each expanding to its
 * findings; clicking a finding opens the file at that exact line and column.
 * With more than one workspace folder, folders are the top level.
 */
export class FindingsTreeProvider implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly load: () => Promise<FolderFindings[]>) {}

  refresh(): void {
    this.changed.fire(undefined);
  }

  dispose(): void {
    this.changed.dispose();
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      const folders = (await this.load()).filter((f) => f.groups.length > 0);
      if (folders.length === 1) {
        return folders[0].groups.map((group) => ({ kind: 'file', group }));
      }
      return folders.map((entry) => ({ kind: 'folder', entry }));
    }
    if (node.kind === 'folder') {
      return node.entry.groups.map((group) => ({ kind: 'file', group }));
    }
    if (node.kind === 'file') {
      return node.group.findings.map((finding) => ({ kind: 'finding', group: node.group, finding }));
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'folder') {
      const total = node.entry.groups.reduce((sum, g) => sum + g.findings.length, 0);
      const item = new vscode.TreeItem(node.entry.folder.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `folder:${node.entry.folder.uri.toString()}`;
      item.iconPath = new vscode.ThemeIcon('root-folder');
      item.description = plural(total, 'problem');
      item.contextValue = 'findingsFolder';
      return item;
    }

    if (node.kind === 'file') {
      const { group } = node;
      const uri = vscode.Uri.file(group.file);
      const item = new vscode.TreeItem(uri, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `file:${uri.toString()}`;
      const dir = path.posix.dirname(group.label);
      item.description = `${group.findings.length}${dir && dir !== '.' ? ` · ${dir}` : ''}`;
      const parts = [
        group.errors > 0 ? plural(group.errors, 'error') : '',
        group.warnings > 0 ? plural(group.warnings, 'warning') : '',
        group.findings.length - group.errors - group.warnings > 0
          ? plural(group.findings.length - group.errors - group.warnings, 'note')
          : '',
      ].filter(Boolean);
      item.tooltip = `${group.label}\n${parts.join(', ')}`;
      item.contextValue = 'findingsFile';
      return item;
    }

    const { finding, group } = node;
    const shape = buildDiagnosticShape(finding.issue, finding.tool);
    const firstLine = shape.message.split(/\r?\n/)[0];
    const item = new vscode.TreeItem(firstLine, vscode.TreeItemCollapsibleState.None);
    item.iconPath = severityIcon(finding.issue.severity);
    const toolLabel = getTool(finding.tool).label;
    item.description = `${toolLabel} · Ln ${shape.startLine + 1}, Col ${shape.startColumn + 1}`;
    const tooltip = new vscode.MarkdownString();
    tooltip.appendText(shape.message);
    tooltip.appendMarkdown(`\n\n${toolLabel} · \`${group.label}:${shape.startLine + 1}:${shape.startColumn + 1}\``);
    item.tooltip = tooltip;
    item.contextValue = 'finding';
    item.command = {
      command: OPEN_FINDING_COMMAND,
      title: 'Open',
      arguments: [vscode.Uri.file(group.file), shape.startLine, shape.startColumn, shape.endLine, shape.endColumn],
    };
    return item;
  }
}

/** Open `uri` with the finding's range selected and scrolled into view. */
export async function openFinding(
  uri: vscode.Uri,
  startLine: number,
  startColumn: number,
  endLine = startLine,
  endColumn = startColumn
): Promise<void> {
  const document = await vscode.workspace.openTextDocument(uri);
  const range = document.validateRange(new vscode.Range(startLine, startColumn, endLine, endColumn));
  const editor = await vscode.window.showTextDocument(document, { selection: range, preview: true });
  editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}
