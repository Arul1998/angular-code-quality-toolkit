import * as fs from 'fs';
import * as path from 'path';
import { AngularProject, styleGlobsForProject, templateGlobsForProject } from '../angularWorkspace';
import { ParsedIssue, ToolKey, parseEslintOutput, parseStylelintOutput } from '../diagnostics';
import { compileGlobs } from '../globMatch';
import { FLAT_CONFIGS, eslintConfigMode, eslintEnvFor, installedVersion } from './eslintConfig';
import { parseEslintScript } from './lintScript';
import { binRunner } from '../packageManager';
import { CliToolKey, PlanContext, PlanProblem, ToolPlan, buildToolPlan, shellArg } from './plans';
import { readText } from './workspace';

/**
 * "Check changes" without linting the whole project: for ESLint, the template
 * lint and stylelint, a command that lints only the changed files the full run
 * would have linted, with the same configuration. When that can't be done
 * reliably (a custom lint script, a lint target with options this doesn't know, globs this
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

/** What a full ESLint run lints, and the options that shape its findings. */
interface EslintScope {
  /** Files, folders and globs, relative to the project folder. */
  patterns: string[];
  /** Options to pass on to the changed-files command. */
  flags: string[];
  /** Extra environment, matching how the full run starts ESLint. */
  env?: Record<string, string>;
  flat: boolean;
  /** `--ext`, which limits what a folder means in the legacy .eslintrc mode. */
  ext?: string[];
}

/** The full run's scope, mirroring planEslint. A string is the reason to fall back. */
function eslintScope(ctx: PlanContext, pkg: { scripts: Record<string, string>; eslintConfig: boolean }): EslintScope | string {
  const { cwd, workspace, project } = ctx;
  if (workspace && workspace.projects.length > 1 && project?.hasLintTarget) {
    return targetsScope(cwd, [project], pkg.eslintConfig);
  }
  const withLint = workspace?.projects.filter((p) => p.hasLintTarget) ?? [];
  const script = pkg.scripts.lint;
  if (script !== undefined) {
    if (pkg.scripts.prelint !== undefined) {
      return 'your "prelint" script has to run first';
    }
    const m = /^\s*(?:npx\s+)?ng\s+lint(?:\s+([A-Za-z0-9@._/-]+))?\s*$/.exec(script);
    if (!m) {
      return scriptScope(cwd, script);
    }
    if (m[1]) {
      const named = workspace?.projects.find((p) => p.name === m[1]);
      return named?.hasLintTarget
        ? targetsScope(cwd, [named], pkg.eslintConfig)
        : `the "lint" script lints "${m[1]}", which has no lint target`;
    }
  }
  if (withLint.length === 0) {
    return 'there is no lint target in angular.json';
  }
  return targetsScope(cwd, withLint, pkg.eslintConfig);
}

/** A "lint" script that calls ESLint directly. */
function scriptScope(cwd: string, script: string): EslintScope | string {
  const parsed = parseEslintScript(script);
  if (!parsed.ok) {
    return parsed.reason;
  }
  if (process.env.ESLINT_USE_FLAT_CONFIG !== undefined) {
    return 'ESLINT_USE_FLAT_CONFIG is set';
  }
  const version = Number(/^\d+/.exec(installedVersion(cwd, 'eslint') ?? '')?.[0]);
  if (!version) {
    return "ESLint's version couldn't be read from node_modules";
  }
  const flat = version >= 9;
  if (!flat && FLAT_CONFIGS.some((name) => fs.existsSync(path.join(cwd, name)))) {
    return `your "lint" script uses ESLint ${version} with eslint.config.*`;
  }
  const { patterns, flags, ext, legacyOnly } = parsed.script;
  if (flat && legacyOnly) {
    return 'your "lint" script uses options that need the .eslintrc format';
  }
  if (patterns.length === 0 && !flat) {
    return 'your "lint" script lists no files';
  }
  // ESLint 9+ lints the current folder when no files are given.
  return { patterns: patterns.length ? patterns : ['.'], flags, flat, ...(ext ? { ext } : {}) };
}

/** Lint-target options that can't change which problems are found: caching, output and the exit code. */
const HARMLESS_OPTIONS = new Set(['lintFilePatterns', 'cache', 'cacheLocation', 'cacheStrategy', 'force', 'format', 'maxWarnings', 'silent', 'stats', 'concurrency']);

/** Patterns and flags of a target that is an @angular-eslint lint, or the reason it can't be reproduced. */
function targetOptions(project: AngularProject): { patterns: string[]; flags: string[] } | string {
  const target = project.lintTarget;
  if (!target || target.builder !== '@angular-eslint/builder:lint') {
    return `"${project.name}" lints with ${target?.builder ?? 'an unknown builder'}`;
  }
  if (target.defaultConfiguration) {
    return `"${project.name}"'s lint target has a default configuration`;
  }
  const flags: string[] = [];
  const unknown: string[] = [];
  for (const [name, value] of Object.entries(target.options)) {
    const unset = value === undefined || value === null || value === false || value === '' || (Array.isArray(value) && value.length === 0);
    if (HARMLESS_OPTIONS.has(name) || unset) {
      continue;
    }
    if (name === 'eslintConfig' && typeof value === 'string') {
      flags.push('--config', shellArg(value));
    } else if (name === 'quiet' && value === true) {
      flags.push('--quiet');
    } else {
      unknown.push(name);
    }
  }
  if (unknown.length > 0) {
    return `"${project.name}"'s lint target sets ${unknown.join(', ')}`;
  }
  const patterns = target.options.lintFilePatterns;
  if (!Array.isArray(patterns) || patterns.length === 0 || !patterns.every((p) => typeof p === 'string')) {
    return `"${project.name}"'s lint target has no lintFilePatterns`;
  }
  return { patterns: patterns as string[], flags };
}

/** `ng lint` over one or more projects. */
function targetsScope(cwd: string, projects: readonly AngularProject[], packageJsonConfig: boolean): EslintScope | string {
  const patterns: string[] = [];
  let flags: string[] | undefined;
  for (const project of projects) {
    const options = targetOptions(project);
    if (typeof options === 'string') {
      return options;
    }
    if (flags && flags.join(' ') !== options.flags.join(' ')) {
      return 'the projects use different lint options';
    }
    flags = options.flags;
    patterns.push(...options.patterns);
  }
  // The eslint command applies this file by itself; `ng lint` doesn't.
  if (fs.existsSync(path.join(cwd, 'eslint-suppressions.json'))) {
    return 'ng lint and eslint treat eslint-suppressions.json differently';
  }
  const mode = eslintConfigMode(cwd, installedVersion(cwd, 'eslint'), packageJsonConfig);
  if (!mode.ok) {
    return mode.reason;
  }
  return { patterns, flags: flags ?? [], flat: mode.flat, ...(mode.env ? { env: mode.env } : {}) };
}

/**
 * Turn plain folders into globs. A flat config lints every file under a folder
 * that has a matching config, and skips others also when listed one by one, so
 * `src` is `src/**`. With .eslintrc, `--ext` decides. A string: can't be told.
 */
function expandFolders(cwd: string, scope: EslintScope): string[] | string {
  const out: string[] = [];
  for (const pattern of scope.patterns) {
    if (/[*?{}[\]()!]/.test(pattern)) {
      out.push(pattern);
      continue;
    }
    const rel = path.posix.normalize(pattern.replace(/\\/g, '/')).replace(/\/$/, '');
    let folder: boolean;
    try {
      folder = fs.statSync(path.join(cwd, rel)).isDirectory();
    } catch {
      return `"${pattern}" in the lint patterns doesn't exist`;
    }
    const prefix = rel === '.' ? '' : `${rel}/`;
    if (!folder) {
      out.push(rel);
    } else if (scope.flat) {
      out.push(`${prefix}**`);
    } else if (scope.ext) {
      out.push(...scope.ext.map((ext) => `${prefix}**/*.${ext}`));
    } else {
      return `which files in "${pattern}" are linted depends on the .eslintrc`;
    }
  }
  return out;
}

async function changedEslintPlan(ctx: PlanContext, changed: readonly string[]): Promise<ChangedPlanResult> {
  const { cwd, pm } = ctx;
  const pkg = await readPackageJson(cwd);
  if (!pkg) {
    return fallback('package.json is missing or unreadable');
  }
  const scope = eslintScope(ctx, pkg);
  if (typeof scope === 'string') {
    return fallback(scope);
  }
  const patterns = expandFolders(cwd, scope);
  if (typeof patterns === 'string') {
    return fallback(patterns);
  }
  const split = splitChanged(cwd, changed, patterns);
  if (!split) {
    return fallback("the lint file patterns use syntax this can't match exactly");
  }
  const command = split.existing.length
    ? `${binRunner(pm)} eslint ${[fileArgs(cwd, split.existing), ...scope.flags].join(' ')} --format json`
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
      ...(scope.env ? { env: scope.env } : {}),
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
