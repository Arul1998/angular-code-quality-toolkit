import * as fs from 'fs';
import * as path from 'path';
import { AngularProject, styleGlobsForProject, templateGlobsForProject } from '../angularWorkspace';
import { ParsedIssue, ToolKey, parseEslintOutput, parseStylelintOutput } from '../diagnostics';
import { compileGlobs } from '../globMatch';
import { eslintConfigMode, eslintEnvFor, installedVersion } from './eslintConfig';
import { binRunner } from '../packageManager';
import { CliToolKey, PlanContext, PlanProblem, ToolPlan, buildToolPlan, shellArg } from './plans';
import { readText } from './workspace';

/**
 * "Check changes" without linting the whole project: for ESLint, the template
 * lint and stylelint, a command that lints only the changed files the full run
 * would have linted, with the same configuration. When that can't be done
 * reliably (a custom lint script, a lint target with extra options, globs this
 * can't match exactly, too many files…) the result says why, and the caller
 * runs the usual full scan and filters it. Project-wide tools (knip, madge,
 * ts-prune, depcheck, the Angular checks) always run in full: whether a file
 * is unused depends on the whole project. No vscode import.
 */

/** Tools that can lint a list of files. */
export const FILE_SCOPED_TOOLS: ReadonlySet<ToolKey> = new Set<ToolKey>(['eslint', 'angular-template', 'stylelint']);

/** More files than this, or a longer command, and the full scan is used instead. */
export const MAX_CHANGED_FILES = 150;
const MAX_COMMAND_LENGTH = 7000;


export type ChangedPlanResult =
  /** `files` is what gets linted; when empty there is nothing to run (no changed file is linted by this tool). */
  | { ok: true; plan: ToolPlan; files: string[] }
  | { ok: false; reason: string };

function fallback(reason: string): ChangedPlanResult {
  return { ok: false, reason };
}

/** ESLint's "File ignored because of a matching ignore pattern" warning for an explicitly passed file. A full run never reports it. */
function isIgnoredFileWarning(issue: ParsedIssue): boolean {
  return /^File ignored (because|by default)/.test(issue.message);
}

/** Version of a package installed in `cwd` or a parent folder's node_modules. */
interface ChangedSplit {
  /** Changed files the tool would lint (absolute; deleted ones included, to clear their findings). */
  target: string[];
  /** The ones that still exist: what gets passed to the tool. */
  existing: string[];
}

/** Which changed files fall under the patterns (relative to `cwd`). Undefined: patterns not supported. */
function splitChanged(cwd: string, changed: readonly string[], patterns: readonly string[]): ChangedSplit | undefined {
  const globs = compileGlobs(patterns);
  if (!globs) {
    return undefined;
  }
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin';
  const target: string[] = [];
  const existing: string[] = [];
  for (const file of changed) {
    const rel = path.relative(cwd, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      continue;
    }
    if (globs.matches(rel.split(path.sep).join('/'), caseInsensitive)) {
      target.push(file);
      if (fs.existsSync(file)) {
        existing.push(file);
      }
    }
  }
  return { target, existing };
}

function fileArgs(cwd: string, files: readonly string[]): string {
  return files.map((f) => shellArg(path.relative(cwd, f).split(path.sep).join('/'))).join(' ');
}

function tooMany(command: string, files: readonly string[]): string | undefined {
  if (files.length > MAX_CHANGED_FILES) {
    return `${files.length} changed files to lint (more than ${MAX_CHANGED_FILES})`;
  }
  if (command.length > MAX_COMMAND_LENGTH) {
    return 'the list of changed files is too long for one command';
  }
  return undefined;
}

async function readPackageJson(cwd: string): Promise<{ scripts: Record<string, string>; eslintConfig: boolean } | undefined> {
  const text = await readText(path.join(cwd, 'package.json'));
  if (!text) {
    return undefined;
  }
  try {
    const json = JSON.parse(text) as { scripts?: Record<string, string>; eslintConfig?: unknown };
    return { scripts: json.scripts ?? {}, eslintConfig: json.eslintConfig !== undefined };
  } catch {
    return undefined;
  }
}

/** The projects a full ESLint run lints, mirroring planEslint. A string is the reason to fall back. */
function eslintTargets(ctx: PlanContext, scripts: Record<string, string>): AngularProject[] | string {
  const { workspace, project } = ctx;
  if (workspace && workspace.projects.length > 1 && project?.hasLintTarget) {
    return [project];
  }
  const withLint = workspace?.projects.filter((p) => p.hasLintTarget) ?? [];
  const script = scripts.lint;
  if (script !== undefined) {
    const m = /^\s*(?:npx\s+)?ng\s+lint(?:\s+([A-Za-z0-9@._/-]+))?\s*$/.exec(script);
    if (!m) {
      return 'your "lint" script runs a custom command';
    }
    if (m[1]) {
      const named = workspace?.projects.find((p) => p.name === m[1]);
      return named?.hasLintTarget ? [named] : `the "lint" script lints "${m[1]}", which has no lint target`;
    }
  }
  if (withLint.length === 0) {
    return 'there is no lint target in angular.json';
  }
  return withLint;
}

/** Lint patterns of a target that is a plain @angular-eslint lint, or the reason it isn't. */
function lintPatterns(project: AngularProject): string[] | string {
  const target = project.lintTarget;
  if (!target || target.builder !== '@angular-eslint/builder:lint') {
    return `"${project.name}" lints with ${target?.builder ?? 'an unknown builder'}`;
  }
  if (target.defaultConfiguration) {
    return `"${project.name}"'s lint target has a default configuration`;
  }
  const extra = Object.keys(target.options).filter((k) => k !== 'lintFilePatterns');
  if (extra.length > 0) {
    return `"${project.name}"'s lint target sets ${extra.join(', ')}`;
  }
  const patterns = target.options.lintFilePatterns;
  if (!Array.isArray(patterns) || patterns.length === 0 || !patterns.every((p) => typeof p === 'string')) {
    return `"${project.name}"'s lint target has no lintFilePatterns`;
  }
  return patterns as string[];
}

async function changedEslintPlan(ctx: PlanContext, changed: readonly string[]): Promise<ChangedPlanResult> {
  const { cwd, pm } = ctx;
  const pkg = await readPackageJson(cwd);
  if (!pkg) {
    return fallback('package.json is missing or unreadable');
  }
  const targets = eslintTargets(ctx, pkg.scripts);
  if (typeof targets === 'string') {
    return fallback(targets);
  }
  const patterns: string[] = [];
  for (const project of targets) {
    const p = lintPatterns(project);
    if (typeof p === 'string') {
      return fallback(p);
    }
    patterns.push(...p);
  }
  const mode = eslintConfigMode(cwd, installedVersion(cwd, 'eslint'), pkg.eslintConfig);
  if (!mode.ok) {
    return fallback(mode.reason);
  }
  const split = splitChanged(cwd, changed, patterns);
  if (!split) {
    return fallback("the lint target's file patterns use syntax this can't match exactly");
  }
  const command = split.existing.length
    ? `${binRunner(pm)} eslint ${fileArgs(cwd, split.existing)} --format json`
    : '';
  const tooLong = tooMany(command, split.existing);
  if (tooLong) {
    return fallback(tooLong);
  }
  return {
    ok: true,
    files: split.existing,
    plan: {
      toolKey: 'eslint',
      label: 'ESLint',
      command,
      noun: 'lint issue',
      packageManager: pm,
      installHint: 'Ensure ESLint is installed (run "Add ESLint to Angular project").',
      parse: (raw) => parseEslintOutput(raw, cwd).filter((i) => !isIgnoredFileWarning(i)),
      notes: [],
      warnings: [],
      detectTslint: true,
      ...(mode.env ? { env: mode.env } : {}),
      targetFiles: split.target,
    },
  };
}

function changedTemplatePlan(ctx: PlanContext, changed: readonly string[]): ChangedPlanResult {
  const { cwd, pm, settings, project } = ctx;
  const globs = !settings.templateGlobsExplicit && project ? templateGlobsForProject(project) : settings.templateGlobs;
  const split = splitChanged(cwd, changed, globs);
  if (!split) {
    return fallback("the template globs use syntax this can't match exactly");
  }
  const json = settings.eslintUseJson ? ' --format json' : '';
  const env = eslintEnvFor(cwd);
  // Same command as the full run (eslint on the globs), with the files instead.
  const command = split.existing.length
    ? `${binRunner(pm)} eslint ${fileArgs(cwd, split.existing)} --no-error-on-unmatched-pattern${json}`
    : '';
  const tooLong = tooMany(command, split.existing);
  if (tooLong) {
    return fallback(tooLong);
  }
  return {
    ok: true,
    files: split.existing,
    plan: {
      toolKey: 'angular-template',
      label: 'Angular templates',
      command,
      noun: 'template issue',
      packageManager: pm,
      parse: (raw) => parseEslintOutput(raw, cwd).filter((i) => !isIgnoredFileWarning(i)),
      notes: [],
      warnings: [],
      ...(env ? { env } : {}),
      targetFiles: split.target,
    },
  };
}

async function changedStylelintPlan(ctx: PlanContext, changed: readonly string[]): Promise<ChangedPlanResult> {
  const { cwd, pm, settings, project } = ctx;
  const pkg = await readPackageJson(cwd);
  if (pkg && (pkg.scripts['lint:styles'] || pkg.scripts.stylelint)) {
    return fallback(`your "${pkg.scripts['lint:styles'] ? 'lint:styles' : 'stylelint'}" script decides which files to lint`);
  }
  const globs = !settings.stylelintGlobsExplicit && project ? styleGlobsForProject(project) : settings.stylelintGlobs;
  const split = splitChanged(cwd, changed, globs);
  if (!split) {
    return fallback("the stylelint globs use syntax this can't match exactly");
  }
  const json = settings.stylelintUseJson ? ' --formatter json' : '';
  const command = split.existing.length
    ? `${binRunner(pm)} stylelint ${fileArgs(cwd, split.existing)} --allow-empty-input${json}`
    : '';
  const tooLong = tooMany(command, split.existing);
  if (tooLong) {
    return fallback(tooLong);
  }
  return {
    ok: true,
    files: split.existing,
    plan: {
      toolKey: 'stylelint',
      label: 'stylelint',
      command,
      noun: 'style issue',
      packageManager: pm,
      parse: (raw) => parseStylelintOutput(raw, cwd),
      notes: [],
      warnings: [],
      targetFiles: split.target,
    },
  };
}

/**
 * A plan that lints only `changed` (absolute paths) for a file-scoped tool, or
 * why the full scan should be used instead. Never for `--fix` runs.
 */
export async function buildChangedFilesPlan(
  key: CliToolKey,
  ctx: PlanContext,
  changed: readonly string[]
): Promise<ChangedPlanResult> {
  if (ctx.fix) {
    return fallback('fixing always covers the whole project');
  }
  switch (key) {
    case 'eslint':
      return changedEslintPlan(ctx, changed);
    case 'angular-template':
      return changedTemplatePlan(ctx, changed);
    case 'stylelint':
      return changedStylelintPlan(ctx, changed);
    default:
      return fallback('it checks the whole project');
  }
}

export type ToolRunPlan =
  /** Lints only `files` (the changed files it would lint); an empty list means there's nothing to run. */
  | { ok: true; plan: ToolPlan; scope: 'changed-files'; files: string[] }
  /** The usual whole-project run; `fullScanReason` says why a changed-files run wasn't possible. */
  | { ok: true; plan: ToolPlan; scope: 'project'; fullScanReason?: string }
  | { ok: false; problem: PlanProblem; message: string };

/**
 * The plan for one tool run. With `changed` (absolute paths of the changed
 * files), file-scoped tools lint just those files when that's reliable, and
 * otherwise fall back to the usual whole-project plan.
 */
export async function planToolRun(
  key: CliToolKey,
  ctx: PlanContext,
  changed?: readonly string[]
): Promise<ToolRunPlan> {
  let fullScanReason: string | undefined;
  if (changed && FILE_SCOPED_TOOLS.has(key)) {
    const fast = await buildChangedFilesPlan(key, ctx, changed);
    if (fast.ok) {
      return { ok: true, plan: fast.plan, scope: 'changed-files', files: fast.files };
    }
    fullScanReason = fast.reason;
  }
  const full = await buildToolPlan(key, ctx);
  if (!full.ok) {
    return full;
  }
  return fullScanReason === undefined
    ? { ok: true, plan: full.plan, scope: 'project' }
    : { ok: true, plan: full.plan, scope: 'project', fullScanReason };
}
