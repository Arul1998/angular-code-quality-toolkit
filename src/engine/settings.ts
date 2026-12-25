import * as path from 'path';
import { ParseError, parse as parseJsonc } from 'jsonc-parser';
import { ConfigurablePackageManager } from '../packageManager';
import { PlanSettings } from './plans';
import { readText } from './workspace';

/**
 * The toolkit's settings outside the editor (for the MCP server): the defaults
 * from package.json, overridden by `angularCodeQuality.*` keys in the folder's
 * `.vscode/settings.json`. User-level settings live in the editor's profile and
 * aren't visible here, which callers report. No vscode import.
 */

export type PackageManagerSetting = 'auto' | ConfigurablePackageManager;

export interface CheckSettings {
  checks: string[];
  packageManager: PackageManagerSetting;
  tsconfigPath: string;
  stylelintGlobs: string[];
  templateGlobs: string[];
  eslintUseJson: boolean;
  stylelintUseJson: boolean;
  depcheckIgnoreAngularImplicit: boolean;
  depcheckIgnores: string[];
  onlyChangedFiles: boolean;
  changedFilesBase: string;
  suggestOnPush: boolean;
}

/** Same defaults as `contributes.configuration` in package.json. */
export const DEFAULT_CHECK_SETTINGS: Readonly<CheckSettings> = {
  checks: [],
  packageManager: 'auto',
  tsconfigPath: 'tsconfig.app.json',
  stylelintGlobs: ['src/**/*.scss', 'src/**/*.css'],
  templateGlobs: ['src/**/*.html'],
  eslintUseJson: true,
  stylelintUseJson: true,
  depcheckIgnoreAngularImplicit: true,
  depcheckIgnores: [],
  onlyChangedFiles: false,
  changedFilesBase: '',
  suggestOnPush: false,
};

/** Setting id (after `angularCodeQuality.`) → field. */
const KEYS: Record<string, keyof CheckSettings> = {
  checks: 'checks',
  packageManager: 'packageManager',
  'tsPrune.tsconfigPath': 'tsconfigPath',
  'stylelint.globs': 'stylelintGlobs',
  'template.globs': 'templateGlobs',
  'eslint.useJsonFormat': 'eslintUseJson',
  'stylelint.useJsonFormat': 'stylelintUseJson',
  'depcheck.ignoreAngularImplicit': 'depcheckIgnoreAngularImplicit',
  'depcheck.ignores': 'depcheckIgnores',
  onlyChangedFiles: 'onlyChangedFiles',
  changedFilesBase: 'changedFilesBase',
  'angular.suggestOnPush': 'suggestOnPush',
};

const PACKAGE_MANAGERS: readonly string[] = ['auto', 'npm', 'yarn', 'pnpm', 'bun'];

export interface ResolvedSettings {
  settings: CheckSettings;
  /** Settings ids (e.g. `checks`) found in the workspace file. */
  explicit: Set<string>;
  /** The workspace settings file, when it exists. */
  file?: string;
  /** The file exists but couldn't be parsed (defaults were used). */
  invalid?: boolean;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

/** Merge `angularCodeQuality.*` values from a parsed settings object over the defaults. */
export function settingsFromObject(data: unknown): { settings: CheckSettings; explicit: Set<string> } {
  const settings: CheckSettings = { ...DEFAULT_CHECK_SETTINGS };
  const explicit = new Set<string>();
  if (!data || typeof data !== 'object') {
    return { settings, explicit };
  }
  const record = data as Record<string, unknown>;
  for (const [id, field] of Object.entries(KEYS)) {
    const value = record[`angularCodeQuality.${id}`];
    if (value === undefined) {
      continue;
    }
    const current = DEFAULT_CHECK_SETTINGS[field];
    const ok =
      (Array.isArray(current) && isStringArray(value)) ||
      (typeof current === 'boolean' && typeof value === 'boolean') ||
      (typeof current === 'string' && typeof value === 'string');
    if (!ok || (field === 'packageManager' && !PACKAGE_MANAGERS.includes(value as string))) {
      continue;
    }
    (settings as unknown as Record<string, unknown>)[field] = value;
    explicit.add(id);
  }
  return { settings, explicit };
}

/** Read the folder's `.vscode/settings.json` (JSON with comments) and resolve the toolkit settings. */
export async function readWorkspaceSettings(cwd: string): Promise<ResolvedSettings> {
  const file = path.join(cwd, '.vscode', 'settings.json');
  const text = await readText(file);
  if (text === undefined) {
    return { ...settingsFromObject(undefined) };
  }
  const errors: ParseError[] = [];
  const data = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 && (data === undefined || typeof data !== 'object')) {
    return { ...settingsFromObject(undefined), file, invalid: true };
  }
  return { ...settingsFromObject(data), file };
}

/** The settings the engine needs to plan commands. */
export function toPlanSettings(resolved: { settings: CheckSettings; explicit: ReadonlySet<string> }): PlanSettings {
  const s = resolved.settings;
  return {
    tsconfigPath: s.tsconfigPath,
    tsconfigPathExplicit: resolved.explicit.has('tsPrune.tsconfigPath'),
    stylelintGlobs: s.stylelintGlobs,
    stylelintGlobsExplicit: resolved.explicit.has('stylelint.globs'),
    templateGlobs: s.templateGlobs,
    templateGlobsExplicit: resolved.explicit.has('template.globs'),
    eslintUseJson: s.eslintUseJson,
    stylelintUseJson: s.stylelintUseJson,
    depcheckIgnoreAngularImplicit: s.depcheckIgnoreAngularImplicit,
    depcheckIgnores: s.depcheckIgnores,
  };
}
