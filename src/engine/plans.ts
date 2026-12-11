import * as path from 'path';
import {
  ANGULAR_IMPLICIT_PATTERNS,
  ParsedIssue,
  ToolKey,
  parseDepcheckOutput,
  parseEslintOutput,
  parseKnipOutput,
  parseMadgeOutput,
  parseStylelintOutput,
  parseTsPruneOutput,
} from '../diagnostics';
import {
  AngularProject,
  AngularWorkspace,
  sourceDirForProject,
  styleGlobsForProject,
  templateGlobsForProject,
} from '../angularWorkspace';
import { PackageManager, addDevCommand, binRunner, scriptCommand } from '../packageManager';
import { eslintEnvFor } from './eslintConfig';
import { fileExists, readText } from './workspace';

/**
 * Deciding *what command to run* for each CLI tool, and how to read its output.
 * Pure apart from reading project files from disk, so it has no vscode import
 * and is shared by the extension and any future CLI / MCP server. The caller
 * resolves settings, the package manager and the Angular project first.
 */

/** The settings that shape the commands, already resolved by the caller. */
export interface PlanSettings {
  tsconfigPath: string;
  /** True when the user set it explicitly (then it beats angular.json). */
  tsconfigPathExplicit: boolean;
  stylelintGlobs: string[];
  stylelintGlobsExplicit: boolean;
  templateGlobs: string[];
  templateGlobsExplicit: boolean;
  eslintUseJson: boolean;
  stylelintUseJson: boolean;
  depcheckIgnoreAngularImplicit: boolean;
  depcheckIgnores: string[];
}

export interface PlanContext {
  cwd: string;
  pm: PackageManager;
  workspace: AngularWorkspace | null;
  /** The selected Angular project, if the folder has an angular.json. */
  project?: AngularProject;
  settings: PlanSettings;
  /** Run with `--fix` (ESLint and stylelint only). */
  fix?: boolean;
}

/** Everything needed to run one CLI tool once. */
export interface ToolPlan {
  toolKey: ToolKey;
  label: string;
  command: string;
  /** Singular noun for the findings ("lint issue"), for summaries. */
  noun: string;
  packageManager: PackageManager;
  installHint?: string;
  /** Turn the tool's output into findings. */
  parse: (raw: string) => ParsedIssue[];
  /** Lines worth logging before the run (which script or target is used). */
  notes: string[];
  /** Problems worth showing the user before the run (it still runs). */
  warnings: string[];
  /** ESLint only: check the output for a leftover TSLint setup. */
  detectTslint?: boolean;
  /** Extra environment variables for the command. */
  env?: Readonly<Record<string, string>>;
  /**
   * Set for a changed-files run: the absolute paths whose findings this run
   * replaces (every changed file the tool would lint, including deleted ones).
   * Findings for other files are left as they are. Unset: the whole project.
   */
  targetFiles?: string[];
}

export type PlanProblem = 'no-package-json' | 'bad-package-json' | 'eslint-not-set-up';

export type PlanResult = { ok: true; plan: ToolPlan } | { ok: false; problem: PlanProblem; message: string };

/** The CLI tools: every ToolKey except the built-in Angular checks. */
export type CliToolKey = Exclude<ToolKey, 'angular'>;

/** Quote a value coming from user settings so paths/globs with spaces survive the shell. */
export function shellArg(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

function plan(fields: Omit<ToolPlan, 'notes' | 'warnings'> & Partial<Pick<ToolPlan, 'notes' | 'warnings'>>): PlanResult {
  return { ok: true, plan: { notes: [], warnings: [], ...fields } };
}

async function readPackageScripts(cwd: string): Promise<Record<string, string> | undefined> {
  const text = await readText(path.join(cwd, 'package.json'));
  if (!text) {
    return undefined;
  }
  try {
    return (JSON.parse(text) as { scripts?: Record<string, string> }).scripts ?? {};
  } catch {
    return undefined;
  }
}

async function planDepcheck(ctx: PlanContext): Promise<PlanResult> {
  const { cwd, pm, settings } = ctx;
  const packageJsonPath = path.join(cwd, 'package.json');
  const packageJsonContent = await readText(packageJsonPath);
  // Known-implicit packages aren't reported as unused: curated Angular
  // packages + builders discovered in angular.json + user-configured patterns.
  const ignorePatterns = [
    ...(settings.depcheckIgnoreAngularImplicit ? ANGULAR_IMPLICIT_PATTERNS : []),
    ...(ctx.workspace?.builders ?? []),
    ...settings.depcheckIgnores,
  ];
  return plan({
    toolKey: 'depcheck',
    label: 'depcheck',
    command: `${binRunner(pm)} depcheck --json`,
    noun: 'dependency issue',
    packageManager: pm,
    installHint: `Install it with: ${addDevCommand(pm, 'depcheck')}`,
    parse: (raw) => parseDepcheckOutput(raw, cwd, packageJsonPath, packageJsonContent, ignorePatterns),
  });
}

async function planTsPrune(ctx: PlanContext): Promise<PlanResult> {
  const { cwd, pm, settings, project } = ctx;
  // Prefer an explicit user setting; otherwise use the active project's tsConfig
  // from angular.json (crucial in monorepos where it isn't at the root).
  let tsconfigPath = settings.tsconfigPath;
  if (!settings.tsconfigPathExplicit && project?.tsConfig) {
    tsconfigPath = project.tsConfig;
  }
  const exists = await fileExists(path.join(cwd, tsconfigPath));
  const warnings = exists
    ? []
    : [
        `Angular Code Quality: "${tsconfigPath}" was not found in the workspace root. ` +
          'Running ts-prune without a project file (results may be less precise). ' +
          'You can set "angularCodeQuality.tsPrune.tsconfigPath" in Settings.',
      ];
  return plan({
    toolKey: 'ts-prune',
    label: 'ts-prune',
    command: exists ? `${binRunner(pm)} ts-prune -p ${shellArg(tsconfigPath)}` : `${binRunner(pm)} ts-prune`,
    noun: 'unused export',
    packageManager: pm,
    installHint: `Install it with: ${addDevCommand(pm, 'ts-prune')}`,
    parse: (raw) => parseTsPruneOutput(raw, cwd),
    warnings,
  });
}

async function planEslint(ctx: PlanContext): Promise<PlanResult> {
  const { cwd, pm, settings, project, workspace } = ctx;
  const fix = ctx.fix ?? false;
  const fixFlag = fix ? ' --fix' : '';
  const json = settings.eslintUseJson ? ' --format json' : '';
  const eslint = (command: string, notes: string[] = []): PlanResult =>
    plan({
      toolKey: 'eslint',
      label: fix ? 'ESLint (--fix)' : 'ESLint',
      command,
      noun: 'lint issue',
      packageManager: pm,
      installHint: 'Ensure ESLint is installed (run "Add ESLint to Angular project").',
      parse: (raw) => parseEslintOutput(raw, cwd),
      notes,
      detectTslint: true,
    });

  // In a multi-project workspace, lint the *selected* project via the Angular CLI
  // so the picker actually scopes ESLint. The root "lint" script lints everything.
  if (workspace && workspace.projects.length > 1 && project?.hasLintTarget) {
    return eslint(`${binRunner(pm)} ng lint ${project.name}${fixFlag}${json}`, [
      `${fix ? 'Fixing' : 'Linting'} Angular project "${project.name}" (ng lint ${project.name}${fixFlag}).`,
    ]);
  }

  const text = await readText(path.join(cwd, 'package.json'));
  if (!text) {
    return {
      ok: false,
      problem: 'no-package-json',
      message:
        'Angular Code Quality: package.json was not found in the workspace root. ESLint is typically run via an npm "lint" script.',
    };
  }
  let scripts: Record<string, string> | undefined;
  try {
    scripts = (JSON.parse(text) as { scripts?: Record<string, string> }).scripts;
  } catch {
    return {
      ok: false,
      problem: 'bad-package-json',
      message: 'Angular Code Quality: Could not parse package.json. Check that it is valid JSON.',
    };
  }

  if (scripts?.lint) {
    const lintArgs = [fixFlag.trim(), json.trim()].filter(Boolean).join(' ');
    return eslint(scriptCommand(pm, 'lint', lintArgs || undefined));
  }

  // No "lint" script (the default for `ng new` projects): use the Angular CLI's
  // lint target directly when angular.json has one.
  if (workspace?.projects.some((p) => p.hasLintTarget)) {
    return eslint(`${binRunner(pm)} ng lint${fixFlag}${json}`, [
      `No "lint" script in package.json — using ng lint${fixFlag}.`,
    ]);
  }

  return {
    ok: false,
    problem: 'eslint-not-set-up',
    message:
      'Angular Code Quality: ESLint isn\'t set up — there is no "lint" script in package.json and no lint target in angular.json.',
  };
}

async function planStylelint(ctx: PlanContext): Promise<PlanResult> {
  const { cwd, pm, settings, project } = ctx;
  const fix = ctx.fix ?? false;
  // Prefer an explicit user setting; otherwise scope globs to the active
  // project's source root (e.g. apps/web/src) instead of always src/.
  let globs = settings.stylelintGlobs;
  if (!settings.stylelintGlobsExplicit && project) {
    globs = styleGlobsForProject(project);
  }

  const scripts = await readPackageScripts(cwd);
  const styleScript = scripts?.['lint:styles'] ? 'lint:styles' : scripts?.stylelint ? 'stylelint' : undefined;

  let command: string;
  const notes: string[] = [];
  if (styleScript) {
    const styleArgs = [fix ? '--fix' : '', settings.stylelintUseJson ? '--formatter json' : '']
      .filter(Boolean)
      .join(' ');
    command = scriptCommand(pm, styleScript, styleArgs || undefined);
    if (project && !settings.stylelintGlobsExplicit) {
      notes.push(
        `[Angular Code Quality] Using your "${styleScript}" script — its file patterns win over the ` +
          `selected project (${project.name}). Remove that script to scope stylelint to the project.`
      );
    }
  } else {
    const fixArg = fix ? ' --fix' : '';
    const jsonArg = settings.stylelintUseJson ? ' --formatter json' : '';
    command = `${binRunner(pm)} stylelint ${globs.map(shellArg).join(' ')}${fixArg} --allow-empty-input${jsonArg}`;
  }

  return plan({
    toolKey: 'stylelint',
    label: fix ? 'stylelint (--fix)' : 'stylelint',
    command,
    noun: 'style issue',
    packageManager: pm,
    installHint: `Install it with: ${addDevCommand(pm, 'stylelint stylelint-config-standard-scss')}`,
    parse: (raw) => parseStylelintOutput(raw, cwd),
    notes,
  });
}

function planKnip(ctx: PlanContext): PlanResult {
  const { cwd, pm } = ctx;
  return plan({
    toolKey: 'knip',
    label: 'knip',
    command: `${binRunner(pm)} knip --reporter json --no-exit-code`,
    noun: 'issue',
    packageManager: pm,
    installHint: `Install it with: ${addDevCommand(pm, 'knip')}`,
    parse: (raw) => parseKnipOutput(raw, cwd),
  });
}

function planTemplateLint(ctx: PlanContext): PlanResult {
  const { cwd, pm, settings, project } = ctx;
  let globs = settings.templateGlobs;
  if (!settings.templateGlobsExplicit && project) {
    globs = templateGlobsForProject(project);
  }
  const json = settings.eslintUseJson ? ' --format json' : '';
  const env = eslintEnvFor(cwd);
  return plan({
    toolKey: 'angular-template',
    label: 'Angular templates',
    // --no-error-on-unmatched-pattern: a project with no matching templates is a
    // clean result, not a failure.
    command: `${binRunner(pm)} eslint ${globs.map(shellArg).join(' ')} --no-error-on-unmatched-pattern${json}`,
    noun: 'template issue',
    packageManager: pm,
    installHint: `Install it with: ${addDevCommand(pm, '@angular-eslint/eslint-plugin-template @angular-eslint/template-parser')}`,
    parse: (raw) => parseEslintOutput(raw, cwd),
    // Read a legacy .eslintrc / flat config the way `ng lint` does.
    ...(env ? { env } : {}),
  });
}

function planMadge(ctx: PlanContext): PlanResult {
  const { cwd, pm, project } = ctx;
  const sourceDir = project ? sourceDirForProject(project) : 'src';
  return plan({
    toolKey: 'madge',
    label: 'madge (circular deps)',
    command: `${binRunner(pm)} madge --circular --extensions ts --json ${shellArg(sourceDir)}`,
    noun: 'circular dependency',
    packageManager: pm,
    installHint: `Install it with: ${addDevCommand(pm, 'madge')}`,
    parse: (raw) => parseMadgeOutput(raw, cwd),
  });
}

/** Work out the command for one CLI tool in `ctx.cwd`. */
export async function buildToolPlan(key: CliToolKey, ctx: PlanContext): Promise<PlanResult> {
  switch (key) {
    case 'depcheck':
      return planDepcheck(ctx);
    case 'ts-prune':
      return planTsPrune(ctx);
    case 'eslint':
      return planEslint(ctx);
    case 'stylelint':
      return planStylelint(ctx);
    case 'knip':
      return planKnip(ctx);
    case 'angular-template':
      return planTemplateLint(ctx);
    case 'madge':
      return planMadge(ctx);
  }
}

/** Tools that can auto-fix a single file. */
export type FileFixToolKey = 'eslint' | 'angular-template' | 'stylelint';

/** Command + parser for `--fix` on one file (`relPath` is relative to `cwd`). */
export function fileFixPlan(
  key: FileFixToolKey,
  cwd: string,
  pm: PackageManager,
  relPath: string
): { command: string; parse: (raw: string) => ParsedIssue[]; env?: Record<string, string> } {
  const rel = shellArg(relPath);
  if (key === 'stylelint') {
    return { command: `${binRunner(pm)} stylelint ${rel} --fix --formatter json`, parse: (raw) => parseStylelintOutput(raw, cwd) };
  }
  const env = eslintEnvFor(cwd);
  return {
    command: `${binRunner(pm)} eslint ${rel} --fix --format json`,
    parse: (raw) => parseEslintOutput(raw, cwd),
    ...(env ? { env } : {}),
  };
}
