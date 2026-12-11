import * as fs from 'fs';
import * as path from 'path';
import { defaultProject } from '../angularWorkspace';
import { pathKey } from '../changedFiles';
import { ToolKey } from '../diagnostics';
import { ChecksResult, ToolReport, runChecks } from '../engine/checks';
import { loadBaselineFile } from '../engine/filters';
import { ChangedFilesLookup, lookupChangedFiles } from '../engine/git';
import { detectToolInstall } from '../engine/runner';
import { ResolvedSettings, readWorkspaceSettings } from '../engine/settings';
import { readAngularWorkspace, resolvePackageManager } from '../engine/workspace';
import { describeGroups, groupFindingsByFile } from '../findingsGroups';
import { TOOLS, TOOL_KEYS, isToolKey, selectChecks } from '../tools';
import { ToolCallContext, ToolDefinition, ToolResult } from './protocol';

/**
 * The MCP tools: check_changes, run_checks and list_tools. They never pass --fix,
 * never install or download anything and never edit files themselves. The
 * checks do run the project's own lint commands and scripts, which can write
 * files (caches, reports, or whatever a script does), so check_changes and
 * run_checks are not marked read-only. list_tools runs nothing. Results use the same selection, baseline and changed-file
 * rules as the sidebar.
 */

const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const DEFAULT_MAX_FINDINGS = 200;
const MAX_FINDINGS_LIMIT = 2000;

/** Why a call returned what it did. Anything but 'clean' / 'problems' is not a verdict on the code. */
export type ResultStatus =
  /** list_tools answered. */
  | 'ok'
  | 'clean'
  | 'problems'
  /** Some checks failed or were skipped: the findings are incomplete. */
  | 'partial'
  | 'no-changes'
  | 'not-a-git-repo'
  | 'git-missing'
  | 'invalid-base-ref'
  /** Every check failed: nothing is known about the code. */
  | 'checks-failed'
  | 'no-tools'
  | 'invalid-folder'
  | 'invalid-arguments'
  | 'canceled';

export interface ServerDefaults {
  /** Folder from the command line (`--workspace`), if any. */
  workspace?: string;
  cwd: string;
}

// --- Arguments ------------------------------------------------------------------

const FOLDER_PROP = {
  type: 'string',
  description:
    'Absolute path of the Angular project folder (the one with package.json / angular.json). Must be the open workspace or a folder inside it. Defaults to the open workspace.',
};
const TOOLS_PROP = {
  type: 'array',
  items: { type: 'string', enum: [...TOOL_KEYS] },
  description: 'Run only these checks. Default: the same checks as "Run all checks" in the editor.',
};
const PROJECT_PROP = {
  type: 'string',
  description: 'Angular project name from angular.json. Default: the default project.',
};
const MAX_PROP = {
  type: 'integer',
  minimum: 1,
  maximum: MAX_FINDINGS_LIMIT,
  description: `Most findings to return (default ${DEFAULT_MAX_FINDINGS}). Counts always cover all of them.`,
};

class ArgError extends Error {}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new ArgError(`"${name}" must be a string.`);
  }
  return value;
}

function toolsArg(args: Record<string, unknown>): ToolKey[] | undefined {
  const value = args.tools;
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new ArgError(`"tools" must be a non-empty array of: ${TOOL_KEYS.join(', ')}.`);
  }
  const bad = value.filter((v) => !isToolKey(v));
  if (bad.length > 0) {
    throw new ArgError(`Unknown tool(s): ${bad.join(', ')}. Use: ${TOOL_KEYS.join(', ')}.`);
  }
  return value as ToolKey[];
}

function maxArg(args: Record<string, unknown>): number {
  const value = args.max_findings;
  if (value === undefined || value === null) {
    return DEFAULT_MAX_FINDINGS;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new ArgError('"max_findings" must be a positive integer.');
  }
  return Math.min(value, MAX_FINDINGS_LIMIT);
}

/** Real path (symlinks and junctions resolved), compared case-insensitively where the file system is. */
function realKey(p: string): string | undefined {
  try {
    const real = fs.realpathSync.native(path.resolve(p));
    return CASE_INSENSITIVE ? real.toLowerCase() : real;
  } catch {
    return undefined;
  }
}

function isInside(folder: string, root: string): boolean {
  const rel = path.relative(root, folder);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The folders the server may check: the --workspace folder and the client's
 * roots; when the client gives neither, the folder the server was started in.
 * Checking runs the project's own lint scripts, so a "folder" argument outside
 * these is refused: an assistant can't point the server at some other project
 * on disk.
 */
export async function workspaceRoots(defaults: ServerDefaults, ctx: Pick<ToolCallContext, 'roots'>): Promise<string[]> {
  const roots: string[] = [];
  if (defaults.workspace && !defaults.workspace.includes('${')) {
    roots.push(path.resolve(defaults.workspace));
  }
  for (const root of await ctx.roots()) {
    roots.push(path.resolve(root));
  }
  if (roots.length === 0) {
    roots.push(path.resolve(defaults.cwd));
  }
  return roots;
}

/** Folder: argument (inside the workspace), else --workspace, else the client's first root, else the server's cwd. */
async function resolveFolder(
  args: Record<string, unknown>,
  defaults: ServerDefaults,
  ctx: ToolCallContext
): Promise<{ folder: string } | { error: string }> {
  const given = optionalString(args, 'folder');
  if (given !== undefined && !path.isAbsolute(given)) {
    return { error: `"folder" must be an absolute path (got "${given}").` };
  }
  const roots = await workspaceRoots(defaults, ctx);
  const folder = path.resolve(given ?? roots[0]);
  if (given !== undefined) {
    const key = realKey(folder);
    const inside = key !== undefined && roots.some((root) => {
      const rootKey = realKey(root);
      return rootKey !== undefined && isInside(key, rootKey);
    });
    if (key !== undefined && !inside) {
      return {
        error: `${folder} is outside the open workspace (${roots.join(', ')}), so it can't be checked: checking runs that project's own lint scripts. Open it as the workspace, or pass a folder inside it.`,
      };
    }
  }
  let isDir = false;
  try {
    isDir = fs.statSync(folder).isDirectory();
  } catch {
    // reported below
  }
  if (!isDir) {
    return { error: `Folder not found: ${folder}` };
  }
  if (!fs.existsSync(path.join(folder, 'package.json')) && !fs.existsSync(path.join(folder, 'angular.json'))) {
    return {
      error: `${folder} has no package.json or angular.json. Pass "folder" with the Angular project's absolute path.`,
    };
  }
  return { folder };
}

// --- Results --------------------------------------------------------------------

function settingsInfo(resolved: ResolvedSettings): Record<string, unknown> {
  return {
    source: resolved.file ? path.basename(path.dirname(resolved.file)) + '/settings.json' : 'defaults',
    invalidFile: resolved.invalid ?? false,
    note: "Workspace settings (.vscode/settings.json) are applied; user-level editor settings aren't visible to this server.",
  };
}

function toolSummary(r: ToolReport): Record<string, unknown> {
  return {
    tool: r.tool,
    label: r.label,
    status: r.status,
    findings: r.findings,
    ...(r.hiddenByBaseline ? { hiddenByBaseline: r.hiddenByBaseline } : {}),
    ...(r.outsideScope ? { outsideScope: r.outsideScope } : {}),
    ...(r.message ? { message: r.message } : {}),
    ...(r.scope ? { scope: r.scope } : {}),
    ...(r.filesChecked !== undefined ? { filesChecked: r.filesChecked } : {}),
    ...(r.fullScanReason ? { fullScanReason: r.fullScanReason } : {}),
    durationMs: r.durationMs,
  };
}

function result(status: ResultStatus, summary: string, data: Record<string, unknown>, isError: boolean): ToolResult {
  const structured = { status, summary, ...data };
  return {
    content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(structured, null, 1)}` }],
    structuredContent: structured,
    isError,
  };
}

function failure(status: ResultStatus, summary: string, data: Record<string, unknown> = {}): ToolResult {
  return result(status, summary, data, true);
}

/** Turn a checks run into the tool result: status, per-tool outcome and findings grouped by file. */
function checksResult(
  folder: string,
  run: ChecksResult,
  scope: Record<string, unknown>,
  scopeWords: string,
  maxFindings: number,
  settings: ResolvedSettings
): ToolResult {
  const selected = run.tools.filter((t) => run.selection.run.includes(t.tool));
  // Attempted = the check's command actually ran (or was planned and failed).
  // Skipped / not installed / not set up were never attempted.
  const attempted = selected.filter((t) => t.status === 'ok' || t.status === 'failed');
  const ok = attempted.filter((t) => t.status === 'ok');
  const notOk = selected.filter((t) => t.status !== 'ok' && t.status !== 'canceled');
  const groups = groupFindingsByFile(folder, run.findings, { caseInsensitive: CASE_INSENSITIVE });

  let remaining = maxFindings;
  const files = groups.map((g) => {
    const take = g.findings.slice(0, Math.max(0, remaining));
    remaining -= take.length;
    return {
      file: g.label,
      errors: g.errors,
      warnings: g.warnings,
      total: g.findings.length,
      findings: take.map((f) => ({
        line: f.issue.line + 1,
        column: f.issue.column + 1,
        severity: f.issue.severity,
        tool: f.tool,
        message: f.issue.message,
      })),
    };
  });
  const total = run.findings.length;
  const data: Record<string, unknown> = {
    folder,
    scope,
    project: run.project ?? null,
    packageManager: run.packageManager,
    baseline: run.baseline === 'ok' ? 'applied' : run.baseline,
    tools: run.tools.map(toolSummary),
    totals: { problems: total, files: groups.length },
    files: files.filter((f) => f.findings.length > 0),
    truncated: total > maxFindings,
    positions: 'line and column are 1-based',
    settings: settingsInfo(settings),
  };

  const failedNote = notOk.length
    ? ` ${notOk.map((t) => `${t.label} ${t.status === 'failed' ? 'failed' : t.status === 'skipped' ? 'was skipped' : t.status === 'not-set-up' ? "isn't set up" : "isn't installed"}`).join('; ')} — those results are missing, so this is not a clean bill of health.`
    : '';

  if (run.canceled) {
    return failure('canceled', 'The check was canceled before it finished.', data);
  }
  if (attempted.length === 0) {
    const why = selected.length
      ? `none of the selected checks could run (${selected.map((t) => `${t.label}: ${t.message ?? t.status}`).join(' ')})`
      : 'none of the code-quality tools are installed in this project';
    return failure(
      'no-tools',
      `No checks ran: ${why}. Nothing is known about the code. Install the tools (list_tools shows what's missing) and try again.`,
      data
    );
  }
  if (ok.length === 0) {
    return failure('checks-failed', `Every check that ran failed, so nothing is known about the code.${failedNote}`, data);
  }
  const found = total > 0 ? `${describeGroups(groups)} ${scopeWords}.` : `No problems ${scopeWords}.`;
  if (notOk.length > 0) {
    return result('partial', `${found}${failedNote}`, data, false);
  }
  return result(total > 0 ? 'problems' : 'clean', `${found} Checks run: ${ok.map((t) => t.label).join(', ')}.`, data, false);
}

function gitFailure(lookup: Extract<ChangedFilesLookup, { ok: false }>, folder: string): ToolResult {
  return lookup.reason === 'git-missing'
    ? failure('git-missing', 'Git is not installed or not on the PATH, so changed files are unknown. Use run_checks to check the whole project.', { folder })
    : failure('not-a-git-repo', `${folder} is not a git repository, so there are no changes to check. Use run_checks to check the whole project.`, { folder });
}

// --- Tools ----------------------------------------------------------------------

export function createTools(defaults: ServerDefaults): ToolDefinition[] {
  const progressFor = (ctx: ToolCallContext) => (tool: ToolKey, index: number, total: number) =>
    ctx.progress(index, total, `Running ${TOOLS.find((t) => t.key === tool)?.label ?? tool}`);

  const guard = async (fn: () => Promise<ToolResult>): Promise<ToolResult> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ArgError) {
        return failure('invalid-arguments', err.message);
      }
      throw err;
    }
  };

  const checkChanges: ToolDefinition = {
    name: 'check_changes',
    title: 'Check changed files',
    description:
      'Run the Angular code-quality checks (ESLint, stylelint, knip, built-in Angular checks… whatever the project has) and report the problems in files changed in git: edited, staged and untracked files, plus commits since the base ref when one is set. Where the project\'s setup allows it, ESLint, the template lint and stylelint lint only the changed files (each tool\'s "scope" says which); project-wide checks such as knip and madge always look at the whole project. Returns findings grouped by file with 1-based line/column. Never fixes, installs or edits files itself, but runs the project\'s own lint commands and scripts, which may write files such as caches. "status" tells clean results apart from no changes, missing git, a bad base ref or failed checks.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: FOLDER_PROP,
        base: {
          type: 'string',
          description:
            'Also include everything committed since this git ref (e.g. "origin/main"). Default: the angularCodeQuality.changedFilesBase setting. Pass "" for uncommitted changes only.',
        },
        tools: TOOLS_PROP,
        project: PROJECT_PROP,
        max_findings: MAX_PROP,
      },
      additionalProperties: false,
    },
    annotations: { title: 'Check changed files', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (args, ctx) =>
      guard(async () => {
        const resolved = await resolveFolder(args, defaults, ctx);
        if ('error' in resolved) {
          return failure('invalid-folder', resolved.error);
        }
        const { folder } = resolved;
        const tools = toolsArg(args);
        const max = maxArg(args);
        const project = optionalString(args, 'project');
        const settings = await readWorkspaceSettings(folder);
        const base = optionalString(args, 'base') ?? settings.settings.changedFilesBase;

        const lookup = await lookupChangedFiles(folder, base);
        if (!lookup.ok) {
          return gitFailure(lookup, folder);
        }
        if (lookup.changes.badBase) {
          return failure(
            'invalid-base-ref',
            `Git couldn't compare with "${base}" (is the ref spelled right, and fetched?). Nothing was checked. Pass "base": "" for uncommitted changes only, or a valid ref.`,
            { folder, base }
          );
        }
        const scope = { kind: 'changes', base: base.trim() || null, changedFiles: lookup.changes.files.length };
        if (lookup.changes.files.length === 0) {
          return result(
            'no-changes',
            `No changed files${base.trim() ? ` (compared with ${base.trim()})` : ''}, so there was nothing to check. This is not a verdict on the code; use run_checks for the whole project.`,
            { folder, scope },
            false
          );
        }
        const changed = new Set(lookup.changes.files.map((f) => pathKey(f, CASE_INSENSITIVE)));
        const run = await runChecks({
          cwd: folder,
          settings,
          tools,
          project,
          changed,
          changedFiles: lookup.changes.files,
          caseInsensitive: CASE_INSENSITIVE,
          requireInstalled: true,
          signal: ctx.signal,
          onProgress: progressFor(ctx),
        });
        const files = lookup.changes.files.length;
        return checksResult(folder, run, scope, `in the ${files} changed file${files === 1 ? '' : 's'}`, max, settings);
      }),
  };

  const runChecksTool: ToolDefinition = {
    name: 'run_checks',
    title: 'Run all checks',
    description:
      'Run the Angular code-quality checks on the whole project, like "Run all checks" in the editor (honours the baseline file and the project\'s angularCodeQuality settings). Returns findings grouped by file with 1-based line/column and the outcome of each check. Never fixes, installs or edits files itself, but runs the project\'s own lint commands and scripts, which may write files such as caches.',
    inputSchema: {
      type: 'object',
      properties: { folder: FOLDER_PROP, tools: TOOLS_PROP, project: PROJECT_PROP, max_findings: MAX_PROP },
      additionalProperties: false,
    },
    annotations: { title: 'Run all checks', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (args, ctx) =>
      guard(async () => {
        const resolved = await resolveFolder(args, defaults, ctx);
        if ('error' in resolved) {
          return failure('invalid-folder', resolved.error);
        }
        const { folder } = resolved;
        const tools = toolsArg(args);
        const max = maxArg(args);
        const project = optionalString(args, 'project');
        const settings = await readWorkspaceSettings(folder);

        // Same as the sidebar: the onlyChangedFiles setting scopes "Run all checks" too.
        let changed: Set<string> | undefined;
        let scope: Record<string, unknown> = { kind: 'all' };
        let scopeWords = 'in the project';
        if (settings.settings.onlyChangedFiles) {
          const lookup = await lookupChangedFiles(folder, settings.settings.changedFilesBase);
          if (lookup.ok) {
            changed = new Set(lookup.changes.files.map((f) => pathKey(f, CASE_INSENSITIVE)));
            scope = { kind: 'changes (onlyChangedFiles setting)', base: settings.settings.changedFilesBase || null, changedFiles: changed.size, badBase: lookup.changes.badBase };
            scopeWords = 'in changed files (the onlyChangedFiles setting is on)';
          } else {
            scope = { kind: 'all', note: `onlyChangedFiles is on, but ${lookup.message} Showing all files, like the editor.` };
          }
        }
        const run = await runChecks({
          cwd: folder,
          settings,
          tools,
          project,
          changed,
          caseInsensitive: CASE_INSENSITIVE,
          requireInstalled: true,
          signal: ctx.signal,
          onProgress: progressFor(ctx),
        });
        return checksResult(folder, run, scope, scopeWords, max, settings);
      }),
  };

  const listTools: ToolDefinition = {
    name: 'list_tools',
    title: 'List code-quality tools',
    description:
      'Show which code-quality tools are installed in the Angular project and which ones run_checks / check_changes would run, plus the Angular projects, package manager, baseline and git status. Fast; runs no checks.',
    inputSchema: { type: 'object', properties: { folder: FOLDER_PROP }, additionalProperties: false },
    annotations: { title: 'List code-quality tools', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: (args, ctx) =>
      guard(async () => {
        const resolved = await resolveFolder(args, defaults, ctx);
        if ('error' in resolved) {
          return failure('invalid-folder', resolved.error);
        }
        const { folder } = resolved;
        const settings = await readWorkspaceSettings(folder);
        const states = new Map(TOOL_KEYS.map((k) => [k, detectToolInstall(folder, k)]));
        const selection = selectChecks(settings.settings.checks, (k) => states.get(k) ?? 'unknown');
        const workspace = await readAngularWorkspace(folder);
        const lookup = await lookupChangedFiles(folder, settings.settings.changedFilesBase);
        const baseline = await loadBaselineFile(folder);
        const tools = TOOLS.map((t) => {
          const skip = selection.skipped.find((s) => s.key === t.key);
          const runs = selection.run.includes(t.key);
          return {
            tool: t.key,
            label: t.label,
            finds: t.description,
            installed: states.get(t.key),
            willRun: runs && states.get(t.key) === 'installed',
            ...(skip ? { skipReason: skip.reason } : {}),
            ...(runs && states.get(t.key) !== 'installed' ? { skipReason: 'install-not-confirmed' } : {}),
            ...(t.builtin ? { builtin: true } : {}),
          };
        });
        const willRun = tools.filter((t) => t.willRun).map((t) => t.label);
        const data = {
          folder,
          tools,
          projects: workspace?.projects.map((p) => ({ name: p.name, type: p.projectType ?? null, root: p.root })) ?? [],
          defaultProject: workspace ? defaultProject(workspace)?.name ?? null : null,
          packageManager: await resolvePackageManager(folder, settings.settings.packageManager),
          baseline: baseline.kind === 'ok' ? 'present' : baseline.kind,
          git: lookup.ok
            ? { repository: true, changedFiles: lookup.changes.files.length, base: lookup.changes.baseRef || null, badBase: lookup.changes.badBase }
            : { repository: false, reason: lookup.reason },
          settings: settingsInfo(settings),
        };
        const summary = willRun.length
          ? `Checks that would run: ${willRun.join(', ')}.`
          : 'No code-quality tools are installed in this project, so no checks would run.';
        return result('ok', summary, data, false);
      }),
  };

  return [checkChanges, runChecksTool, listTools];
}
