import { ParsedIssue, ToolKey } from './diagnostics';
import { pathKey } from './changedFiles';
import { withoutTemplateDuplicates } from './templateDuplicates';

/**
 * The single source of truth for current findings, per workspace folder and
 * tool. Every view (Problems panel, status bar, sidebar, health report, export)
 * reads from here and listens for changes. Free of any vscode import so the
 * rules below are unit-tested.
 *
 * Staleness rules — results only land when they are still the newest:
 *  - `beginScan` hands out a ticket and makes every older ticket for the same
 *    folder + tool stale;
 *  - `cancel(ticket)` makes that ticket stale;
 *  - `clear` makes every in-flight ticket it covers stale;
 *  - `commit` with a stale ticket is refused and changes nothing.
 */

export interface ScanTicket {
  readonly folder: string;
  readonly tool: ToolKey;
  readonly generation: number;
}

export type CommitResult = 'committed' | 'superseded' | 'canceled';

export interface FindingsChange {
  folder: string;
  tools: readonly ToolKey[];
}

type Listener = (change: FindingsChange) => void;

export class FindingsStore {
  /** folder → tool → findings */
  private readonly findings = new Map<string, Map<ToolKey, ParsedIssue[]>>();
  /** `${folder}|${tool}` → newest generation handed out (or invalidated) */
  private readonly generations = new Map<string, number>();
  private readonly canceled = new Set<string>();
  private readonly listeners = new Set<Listener>();
  private counter = 0;

  constructor(private readonly caseInsensitivePaths = false) {}

  onDidChange(listener: Listener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  // --- Scans ------------------------------------------------------------------

  /** Start a scan of `tool` in `folder`. Any older scan of the same pair becomes stale. */
  beginScan(folder: string, tool: ToolKey): ScanTicket {
    const generation = ++this.counter;
    const pair = this.pairKey(folder, tool);
    this.generations.set(pair, generation);
    // Older canceled tickets of this pair are stale anyway; forget them.
    for (const key of this.canceled) {
      if (key.startsWith(`${pair}#`)) {
        this.canceled.delete(key);
      }
    }
    return { folder, tool, generation };
  }

  /**
   * A ticket for a partial update (e.g. one fixed file) that does NOT make a
   * running full scan stale, but is itself stale once a newer scan begins.
   */
  peekScan(folder: string, tool: ToolKey): ScanTicket {
    return { folder, tool, generation: this.generations.get(this.pairKey(folder, tool)) ?? 0 };
  }

  /** The user canceled this scan: its results must never be committed. */
  cancel(ticket: ScanTicket): void {
    this.canceled.add(this.ticketKey(ticket));
  }

  status(ticket: ScanTicket): 'current' | CommitResult {
    if (this.canceled.has(this.ticketKey(ticket))) {
      return 'canceled';
    }
    const newest = this.generations.get(this.pairKey(ticket.folder, ticket.tool)) ?? 0;
    return ticket.generation === newest ? 'current' : 'superseded';
  }

  isCurrent(ticket: ScanTicket): boolean {
    return this.status(ticket) === 'current';
  }

  /** Replace the tool's findings for the folder, if the ticket is still current. */
  commit(ticket: ScanTicket, issues: readonly ParsedIssue[]): CommitResult {
    const status = this.status(ticket);
    if (status !== 'current') {
      return status;
    }
    this.canceled.delete(this.ticketKey(ticket));
    this.toolMap(ticket.folder).set(ticket.tool, [...issues]);
    this.emit(ticket.folder, [ticket.tool]);
    return 'committed';
  }

  /** Replace one file's findings (a partial update), if the ticket is still current. */
  commitFile(ticket: ScanTicket, file: string, issues: readonly ParsedIssue[]): CommitResult {
    return this.commitFiles(ticket, [file], issues);
  }

  /**
   * Replace the findings of `files` (a partial update, e.g. a lint of just the
   * changed files), if the ticket is still current. Other files keep theirs.
   */
  commitFiles(ticket: ScanTicket, files: readonly string[], issues: readonly ParsedIssue[]): CommitResult {
    const status = this.status(ticket);
    if (status !== 'current') {
      return status;
    }
    this.canceled.delete(this.ticketKey(ticket));
    const targets = new Set(files.map((f) => this.key(f)));
    const map = this.toolMap(ticket.folder);
    const rest = (map.get(ticket.tool) ?? []).filter((i) => !targets.has(this.key(i.file)));
    map.set(ticket.tool, [...rest, ...issues]);
    this.emit(ticket.folder, [ticket.tool]);
    return 'committed';
  }

  // --- Edits and clearing -------------------------------------------------------

  /**
   * Drop findings matching `predicate` (a quick fix made them obsolete). Does not
   * touch scan generations: a running scan will still publish fresh results.
   */
  removeWhere(tools: readonly ToolKey[], predicate: (issue: ParsedIssue) => boolean): number {
    let removed = 0;
    for (const [folder, map] of this.findings) {
      const changed: ToolKey[] = [];
      for (const tool of tools) {
        const list = map.get(tool);
        if (!list) {
          continue;
        }
        const kept = list.filter((i) => !predicate(i));
        if (kept.length !== list.length) {
          removed += list.length - kept.length;
          map.set(tool, kept);
          changed.push(tool);
        }
      }
      if (changed.length > 0) {
        this.emit(folder, changed);
      }
    }
    return removed;
  }

  /** Drop every finding in `file`, for the given tools. */
  removeFile(file: string, tools: readonly ToolKey[]): number {
    const target = this.key(file);
    return this.removeWhere(tools, (i) => this.key(i.file) === target);
  }

  /** Drop the tools' findings for one folder; scans of them already running become stale. */
  clear(folder: string, tools: readonly ToolKey[]): void {
    for (const tool of tools) {
      this.invalidate(folder, tool);
    }
    const map = this.findings.get(folder);
    if (map) {
      for (const tool of tools) {
        map.delete(tool);
      }
    }
    this.emit(folder, tools);
  }

  /** Drop everything; every running scan becomes stale. */
  clearAll(): void {
    const folders = new Set<string>(this.findings.keys());
    for (const pair of this.generations.keys()) {
      this.generations.set(pair, ++this.counter);
      folders.add(pair.slice(0, pair.lastIndexOf('|')));
    }
    const changes = [...folders].map((folder) => ({
      folder,
      tools: [...(this.findings.get(folder)?.keys() ?? [])],
    }));
    this.findings.clear();
    this.canceled.clear();
    for (const change of changes) {
      if (change.tools.length > 0) {
        this.emit(change.folder, change.tools);
      }
    }
  }

  // --- Queries --------------------------------------------------------------------

  /**
   * The tool's findings as shown everywhere. A template problem that both
   * ESLint and Templates reported is listed under Templates only.
   */
  get(folder: string, tool: ToolKey): readonly ParsedIssue[] {
    const own = this.getReported(folder, tool);
    return tool === 'eslint'
      ? withoutTemplateDuplicates(own, this.getReported(folder, 'angular-template'), this.caseInsensitivePaths)
      : own;
  }

  /** Everything the tool itself reported, including problems shown under another tool. */
  getReported(folder: string, tool: ToolKey): readonly ParsedIssue[] {
    return this.findings.get(folder)?.get(tool) ?? [];
  }

  folders(): string[] {
    return [...this.findings.keys()];
  }

  /** Findings (and how many are errors) for a tool, in one folder or all of them. */
  count(tool: ToolKey, folder?: string): { count: number; errors: number } {
    let count = 0;
    let errors = 0;
    for (const f of folder ? [folder] : this.folders()) {
      for (const issue of this.get(f, tool)) {
        count++;
        if (issue.severity === 'error') {
          errors++;
        }
      }
    }
    return { count, errors };
  }

  // --- Internals ------------------------------------------------------------------

  private invalidate(folder: string, tool: ToolKey): void {
    this.generations.set(this.pairKey(folder, tool), ++this.counter);
  }

  private toolMap(folder: string): Map<ToolKey, ParsedIssue[]> {
    let map = this.findings.get(folder);
    if (!map) {
      map = new Map();
      this.findings.set(folder, map);
    }
    return map;
  }

  private emit(folder: string, changed: readonly ToolKey[]): void {
    // What Templates reports decides which ESLint findings are shown.
    const tools: readonly ToolKey[] =
      changed.includes('angular-template') && !changed.includes('eslint') ? [...changed, 'eslint'] : changed;
    for (const listener of [...this.listeners]) {
      listener({ folder, tools });
    }
  }

  private key(file: string): string {
    return pathKey(file, this.caseInsensitivePaths);
  }

  private pairKey(folder: string, tool: ToolKey): string {
    return `${folder}|${tool}`;
  }

  private ticketKey(ticket: ScanTicket): string {
    return `${this.pairKey(ticket.folder, ticket.tool)}#${ticket.generation}`;
  }
}
