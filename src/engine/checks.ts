import { AngularProject, defaultProject } from '../angularWorkspace';
import { ToolKey } from '../diagnostics';
import { Finding } from '../findingsGroups';
import { PackageManager } from '../packageManager';
import { withoutTemplateDuplicates } from '../templateDuplicates';
import { CheckSelection, InstallState, getTool, selectChecks } from '../tools';
import { BaselineLoad, filterIssues, loadBaselineFile } from './filters';
import { planToolRun } from './changedPlans';
import { CliToolKey } from './plans';
import { detectToolInstall, executePlan, scanAngular } from './runner';
import { ResolvedSettings, toPlanSettings } from './settings';
import { readAngularWorkspace, resolvePackageManager } from './workspace';

/**
 * Run checks headlessly (for the MCP server): the same selection, commands,
 * parsers and filters as the sidebar's "Run all checks", without the editor.
 * Never passes `--fix` and never installs; with `requireInstalled` it never
 * downloads either. It does run the project's own lint scripts, which can write
 * files (caches, reports, or anything else the script does). No vscode import.
 */

/** Tools whose command depends on the selected Angular project. */
export const PROJECT_SCOPED: ReadonlySet<CliToolKey> = new Set([
  'ts-prune',
  'eslint',
  'stylelint',
  'angular-template',
  'madge',
]);

export type ToolStatus =
  /** Ran and its output was parsed (it may have findings, or none). */
  | 'ok'
  /** Ran but failed (bad config, crash…): its findings are unknown, NOT zero. */
  | 'failed'
  | 'not-installed'
  /** ESLint isn't configured in the project. */
  | 'not-set-up'
  /** Not run: covered by knip, or couldn't be confirmed as installed. */
  | 'skipped'
  | 'canceled';

export interface ToolReport {
  tool: ToolKey;
  label: string;
  status: ToolStatus;
  /** Findings shown after the baseline and scope (0 unless status is 'ok'). */
  findings: number;
  hiddenByBaseline: number;
  /** Findings in files outside the changed-files scope. */
  outsideScope: number;
  /** Why it failed / was skipped, in plain words. */
  message?: string;
  /**
   * What it linted: only the changed files (ESLint, templates, stylelint during
   * a changes check, when the project's setup allows it) or the whole project.
   */
  scope?: 'changed-files' | 'project';
  /** With scope 'changed-files': how many files it linted. */
  filesChecked?: number;
  /** During a changes check: why this tool still linted the whole project. */
  fullScanReason?: string;
  command?: string;
  durationMs: number;
}

export interface ChecksOptions {
  cwd: string;
  settings: ResolvedSettings;
  /** Run exactly these tools; default: what "Run all checks" runs. */
  tools?: readonly ToolKey[];
  /** Angular project name; default: the workspace's default project. */
  project?: string;
  /** Keep only findings in these files (`pathKey`s). */
  changed?: ReadonlySet<string>;
  /**
   * A changes check: the changed files (absolute paths). ESLint, the template
   * lint and stylelint then lint only these where the setup allows it.
   */
  changedFiles?: readonly string[];
  caseInsensitive: boolean;
  /**
   * Run only tools found in node_modules. Tools whose install state is unknown
   * (e.g. Yarn PnP) are skipped, so nothing can be downloaded on the fly.
   */
  requireInstalled?: boolean;
  signal?: AbortSignal;
  onProgress?: (tool: ToolKey, index: number, total: number) => void;
}

export interface ChecksResult {
  selection: CheckSelection;
  tools: ToolReport[];
  findings: Finding[];
  baseline: BaselineLoad['kind'];
  project?: string;
  packageManager: PackageManager;
  canceled: boolean;
}

const MAX_MESSAGE = 600;

/**
 * Make a command run only what's already installed. `npx --yes x` downloads a
 * package named `x` when the project has no such bin (for `ng` that would be an
 * unrelated package), and `bunx` does the same; `npx --no` and `bun run` don't.
 * `pnpm exec`, `yarn exec` and package scripts never download.
 */
export function withoutDownloads(command: string): string {
  if (command.startsWith('npx --yes ')) {
    return `npx --no ${command.slice('npx --yes '.length)}`;
  }
  if (command.startsWith('bunx ')) {
    return `bun run ${command.slice('bunx '.length)}`;
  }
  return command;
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > MAX_MESSAGE ? `…${trimmed.slice(-MAX_MESSAGE)}` : trimmed;
}

export async function runChecks(options: ChecksOptions): Promise<ChecksResult> {
  const { cwd, settings } = options;
  const pm = await resolvePackageManager(cwd, settings.settings.packageManager);
  const workspace = await readAngularWorkspace(cwd);
  const project: AngularProject | undefined = workspace
    ? (options.project ? workspace.projects.find((p) => p.name === options.project) : undefined) ??
      defaultProject(workspace)
    : undefined;

  const states = new Map<ToolKey, InstallState>();
  const installState = (key: ToolKey): InstallState => {
    let state = states.get(key);
    if (!state) {
      state = detectToolInstall(cwd, key);
      states.set(key, state);
    }
    return state;
  };
  const selection = selectChecks(options.tools ?? settings.settings.checks, installState);

  const baselineLoad = await loadBaselineFile(cwd);
  const baseline = baselineLoad.kind === 'ok' ? baselineLoad.baseline : undefined;
  const planSettings = toPlanSettings(settings);

  const reports: ToolReport[] = [];
  let findings: Finding[] = [];
  for (const skip of selection.skipped) {
    reports.push({
      tool: skip.key,
      label: getTool(skip.key).label,
      status: skip.reason === 'covered-by-knip' ? 'skipped' : 'not-installed',
      findings: 0,
      hiddenByBaseline: 0,
      outsideScope: 0,
      message: skip.reason === 'covered-by-knip' ? 'knip reports the same things.' : 'Not installed in this project.',
      durationMs: 0,
    });
  }

  let canceled = false;
  const total = selection.run.length;
  for (const [index, key] of selection.run.entries()) {
    const label = getTool(key).label;
    const started = Date.now();
    const report: ToolReport = { tool: key, label, status: 'ok', findings: 0, hiddenByBaseline: 0, outsideScope: 0, durationMs: 0 };
    reports.push(report);
    if (canceled || options.signal?.aborted) {
      canceled = true;
      report.status = 'canceled';
      continue;
    }
    options.onProgress?.(key, index, total);

    if (options.requireInstalled && installState(key) !== 'installed') {
      report.status = 'skipped';
      report.message =
        "Couldn't confirm it's installed in node_modules, so it wasn't run (the MCP tools never download packages).";
      continue;
    }

    let issues;
    if (key === 'angular') {
      const scan = await scanAngular(cwd, { suggestOnPush: settings.settings.suggestOnPush, signal: options.signal });
      if (!scan) {
        canceled = true;
        report.status = 'canceled';
        continue;
      }
      issues = scan.issues;
    } else {
      const planned = await planToolRun(
        key,
        { cwd, pm, workspace, project: PROJECT_SCOPED.has(key) ? project : undefined, settings: planSettings, fix: false },
        options.changedFiles
      );
      if (!planned.ok) {
        report.status = planned.problem === 'eslint-not-set-up' ? 'not-set-up' : 'failed';
        report.message = planned.message;
        report.durationMs = Date.now() - started;
        continue;
      }
      if (options.changedFiles) {
        report.scope = planned.scope;
        if (planned.scope === 'changed-files') {
          report.filesChecked = planned.files.length;
        } else if (planned.fullScanReason) {
          report.fullScanReason = planned.fullScanReason;
        }
      }
      if (planned.scope === 'changed-files' && planned.files.length === 0) {
        // None of the changed files is one this tool lints.
        report.durationMs = Date.now() - started;
        continue;
      }
      const plan = options.requireInstalled
        ? { ...planned.plan, command: withoutDownloads(planned.plan.command) }
        : planned.plan;
      report.command = plan.command;
      const outcome = await executePlan(plan, cwd, { signal: options.signal });
      report.durationMs = Date.now() - started;
      if (outcome.kind === 'canceled') {
        canceled = true;
        report.status = 'canceled';
        continue;
      }
      if (outcome.kind === 'missing') {
        report.status = 'not-installed';
        report.message = planned.plan.installHint ?? `${label} could not be started.`;
        continue;
      }
      if (outcome.kind === 'failed') {
        report.status = 'failed';
        report.message = `Exited with code ${outcome.code} and produced no recognizable results. Output: ${tail(outcome.raw) || '(none)'}`;
        continue;
      }
      issues = outcome.issues;
    }

    const filtered = filterIssues(cwd, key, issues, {
      baseline,
      changed: options.changed,
      caseInsensitive: options.caseInsensitive,
    });
    report.findings = filtered.kept.length;
    report.hiddenByBaseline = filtered.baselineHidden;
    report.outsideScope = filtered.outsideChanged;
    report.durationMs = Date.now() - started;
    for (const issue of filtered.kept) {
      findings.push({ tool: key, issue });
    }
  }

  // A template problem reported by both ESLint and Templates counts once, as in the sidebar.
  const issuesOf = (tool: ToolKey) => findings.filter((f) => f.tool === tool).map((f) => f.issue);
  const eslint = new Set(withoutTemplateDuplicates(issuesOf('eslint'), issuesOf('angular-template'), options.caseInsensitive));
  findings = findings.filter((f) => f.tool !== 'eslint' || eslint.has(f.issue));
  const eslintReport = reports.find((r) => r.tool === 'eslint' && r.status === 'ok');
  if (eslintReport) {
    eslintReport.findings = eslint.size;
  }

  return {
    selection,
    tools: reports,
    findings,
    baseline: baselineLoad.kind,
    project: project?.name,
    packageManager: pm,
    canceled,
  };
}
