import * as fs from 'fs';
import * as path from 'path';
import { ParsedIssue, ToolKey } from '../diagnostics';
import { SourceFile, analyzeAngular } from '../angularAnalyzer';
import { InstallState, detectInstallState, getTool } from '../tools';
import { ToolResult, isToolMissing, spawnCommand } from './process';
import { ToolPlan } from './plans';

/**
 * Running a planned tool and classifying the result. No vscode import: the
 * caller owns presentation (output channel, progress, toasts) and maps an
 * editor's cancellation onto the `AbortSignal`.
 */

/** Is `key`'s package installed for the project at `cwd`? Checks node_modules, no spawning. */
export function detectToolInstall(cwd: string, key: ToolKey): InstallState {
  return detectInstallState(cwd, getTool(key).detectPackage, (p) => fs.existsSync(p));
}

export type RunOutcome =
  /** The tool isn't installed. `preflight`: known from node_modules without running anything. */
  | { kind: 'missing'; preflight: boolean }
  | { kind: 'canceled' }
  /** Exited non-zero with nothing parseable: the command itself failed. */
  | { kind: 'failed'; code: number; raw: string }
  | { kind: 'ok'; issues: ParsedIssue[]; raw: string; code: number | null };

export interface ExecuteOptions {
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
  /** Called after the install preflight passes, right before the command starts. */
  onStart?: () => void;
}

/**
 * Parse a finished command's findings. Normally they're on stdout (or on
 * stderr when stdout is empty). stylelint 16+ prints its report on stderr, so
 * through a package script stdout holds only npm's "> name lint:styles" header:
 * when the command failed and stdout has no findings, stderr is parsed too. A
 * clean run (exit 0) never reads stderr, so warnings there can't become findings.
 */
export function parseToolOutput(
  result: Pick<ToolResult, 'stdout' | 'stderr' | 'code'>,
  parse: (raw: string) => ParsedIssue[]
): { issues: ParsedIssue[]; raw: string } {
  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const raw = stdout || stderr;
  const issues = parse(raw);
  if (issues.length === 0 && stdout && stderr && result.code !== 0 && result.code !== null) {
    const fromStderr = parse(stderr);
    if (fromStderr.length > 0) {
      return { issues: fromStderr, raw: stderr };
    }
    return { issues, raw: `${stdout}\n${stderr}` };
  }
  return { issues, raw };
}

/** Classify a finished run (exported for tests). */
export function classifyResult(result: ToolResult, parse: (raw: string) => ParsedIssue[]): RunOutcome {
  if (result.canceled) {
    return { kind: 'canceled' };
  }
  if (isToolMissing(result)) {
    return { kind: 'missing', preflight: false };
  }
  const { issues, raw } = parseToolOutput(result, parse);
  // A non-zero exit with nothing parseable almost always means the command
  // itself errored (e.g. `ng lint` rejecting `--format json`, a bad config, or a
  // crash) rather than a clean project. Never report that as clean.
  if (issues.length === 0 && result.code !== 0 && result.code !== null) {
    return { kind: 'failed', code: result.code, raw };
  }
  return { kind: 'ok', issues, raw, code: result.code };
}

/** Run one planned CLI tool in `cwd`. Never rejects. */
export async function executePlan(plan: ToolPlan, cwd: string, options: ExecuteOptions = {}): Promise<RunOutcome> {
  // Preflight: if node_modules clearly lacks the tool, say so without spawning
  // (fast, and doesn't depend on the OS language of shell error messages).
  if (detectToolInstall(cwd, plan.toolKey) === 'missing') {
    return { kind: 'missing', preflight: true };
  }
  if (options.signal?.aborted) {
    return { kind: 'canceled' };
  }
  options.onStart?.();
  const result = await spawnCommand(plan.command, cwd, { signal: options.signal, onOutput: options.onOutput, env: plan.env });
  return classifyResult(result, plan.parse);
}

// --- Built-in Angular checks ------------------------------------------------

/** Folders never scanned for sources (build output, caches, dependencies). */
export const SOURCE_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  'dist',
  'out',
  'coverage',
  'tmp',
  '.angular',
  '.nx',
  '.git',
]);
export const MAX_SOURCE_FILES = 20000;

/**
 * Read every .ts / .html file under `cwd`, skipping the excluded folders at any
 * depth and stopping at `max` files. Undefined when aborted.
 */
export async function collectSourceFiles(
  cwd: string,
  signal?: AbortSignal,
  max = MAX_SOURCE_FILES
): Promise<SourceFile[] | undefined> {
  const paths: string[] = [];
  const pending = [cwd];
  while (pending.length > 0 && paths.length < max) {
    if (signal?.aborted) {
      return undefined;
    }
    const dir = pending.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SOURCE_EXCLUDED_DIRS.has(entry.name)) {
          pending.push(full);
        }
      } else if (entry.isFile() && /\.(ts|html)$/.test(entry.name) && paths.length < max) {
        paths.push(full);
      }
    }
  }

  const files: SourceFile[] = [];
  const BATCH = 64;
  for (let i = 0; i < paths.length; i += BATCH) {
    if (signal?.aborted) {
      return undefined;
    }
    const batch = await Promise.all(
      paths.slice(i, i + BATCH).map(async (p) => {
        try {
          return { path: p, content: await fs.promises.readFile(p, 'utf8') };
        } catch {
          return undefined;
        }
      })
    );
    for (const f of batch) {
      if (f) {
        files.push(f);
      }
    }
  }
  return files;
}

export interface AngularScanResult {
  issues: ParsedIssue[];
  fileCount: number;
  /** True when the file limit was hit (results may be incomplete). */
  truncated: boolean;
}

/** Built-in Angular checks over the folder's sources. Undefined when aborted. */
export async function scanAngular(
  cwd: string,
  options: { suggestOnPush: boolean; signal?: AbortSignal; onFiles?: (count: number, truncated: boolean) => void }
): Promise<AngularScanResult | undefined> {
  const files = await collectSourceFiles(cwd, options.signal);
  if (!files || options.signal?.aborted) {
    return undefined;
  }
  const truncated = files.length >= MAX_SOURCE_FILES;
  options.onFiles?.(files.length, truncated);
  const issues = analyzeAngular(files, { suggestOnPush: options.suggestOnPush });
  return { issues, fileCount: files.length, truncated };
}
