import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  ParsedIssue,
  IssueSeverity,
  ToolKey,
  buildDiagnosticShape,
  DIAGNOSTIC_SOURCES,
  formatProblemSummary,
} from './diagnostics';
import { ConfigurablePackageManager, PackageManager, binRunner, addDevCommand } from './packageManager';
import { AngularProject, defaultProject } from './angularWorkspace';
import { toolsForSavedFile } from './runOnSave';
import {
  UNUSED_DEPENDENCY_PREFIX,
  UNUSED_EXPORT_PREFIX,
  UNUSED_FILE_MESSAGE,
  addIgnorePattern,
  dependencyNameFromMessage,
  removeDependencyFromPackageJson,
  removeExportKeywordFromLine,
} from './codeActions';
import { ReportFinding, buildReport } from './report';
import { BASELINE_FILE, Baseline, BaselineKey, buildBaseline } from './baseline';
import { pathKey } from './changedFiles';
import { lookupChangedFiles } from './engine/git';
import { PROJECT_SCOPED } from './engine/checks';
import { templateSibling } from './templateDuplicates';
import { FilteredIssues, filterIssues as filterIssuesWith, loadBaselineFile, relPosix } from './engine/filters';
import {
  HealthReportData,
  HealthSnapshot,
  appendHistory,
  renderHealthHtml,
  snapshotFindings,
  topFiles,
} from './health';
import {
  DEFAULT_STYLELINT_CONFIG,
  InstallState,
  STYLELINT_CONFIG_FILES,
  TOOLS,
  TOOL_KEYS,
  CheckSelection,
  getTool,
  isToolKey,
  missingRecommended,
  selectChecks,
} from './tools';
import { RunRegistry } from './runRegistry';
import { FindingsStore, ScanTicket } from './findingsStore';
import { isToolMissing, spawnCommand } from './engine/process';
import { CliToolKey, FileFixToolKey, PlanSettings, ToolPlan, fileFixPlan } from './engine/plans';
import { FILE_SCOPED_TOOLS, planToolRun } from './engine/changedPlans';
import { MAX_SOURCE_FILES, detectToolInstall, executePlan, parseToolOutput, scanAngular } from './engine/runner';
import {
  readAngularWorkspace as readAngularWorkspaceFromDisk,
  resolvePackageManager as resolvePackageManagerFromDisk,
} from './engine/workspace';
import {
  INSTALL_TOOL_COMMAND,
  RUN_TOOL_COMMAND,
  ToolRunStatus,
  ToolViewState,
  ToolsTreeProvider,
} from './sidebar';
import { FindingsScope, Finding, describeGroups, groupFindingsByFile, countFindings } from './findingsGroups';
import { FindingsTreeProvider, FolderFindings, openFinding } from './findingsView';
import { AiConnect } from './aiConnect';

const DIAGNOSTIC_SOURCE = 'Angular Code Quality';

/** A run that failed / was canceled / couldn't start. */
const RUN_FAILED = -1;
/** A run that was replaced by a newer run of the same tool (its results were discarded). */
const RUN_SUPERSEDED = -2;

/** Paths compare case-insensitively on Windows and macOS (default filesystems). */
const CASE_INSENSITIVE_PATHS = process.platform === 'win32' || process.platform === 'darwin';

/**
 * Current findings per folder and tool: the one source every view reads. Runs
 * commit through scan tickets, so a canceled or superseded run can never
 * overwrite the results of a newer one.
 */
const store = new FindingsStore(CASE_INSENSITIVE_PATHS);

/**
 * One diagnostic collection per tool, mirrored from `store` (see
 * `syncCollection`). Separate collections keep each tool's entries apart in the
 * Problems panel and never touch diagnostics from other extensions.
 */
const collections = new Map<ToolKey, vscode.DiagnosticCollection>();
let outputChannel: vscode.OutputChannel | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
/** This extension's version, captured at activation for the exported report. */
let extensionVersion = '0.0.0';

/** Remembered Angular project selection per workspace folder (by fsPath -> project name). */
const activeProjectByFolder = new Map<string, string>();
let projectStatusBar: vscode.StatusBarItem | undefined;
let summaryStatusBar: vscode.StatusBarItem | undefined;

/** Guards against the same tool (or "Run all checks") running twice at once in a folder. */
const runRegistry = new RunRegistry();
/** Last run status per tool, for the sidebar. */
const runStatus = new Map<ToolKey, ToolRunStatus>();
/** Install state per tool for `currentFolder`, for the sidebar. */
const installStates = new Map<ToolKey, InstallState>();
/** The folder the sidebar and status bar describe (the last folder checks ran in). */
let currentFolder: vscode.WorkspaceFolder | undefined;
/** In a multi-root workspace, the folder the user last picked. */
let pickedFolderUri: string | undefined;
let toolsTree: ToolsTreeProvider | undefined;
let toolsView: vscode.TreeView<ToolKey> | undefined;

/** Background (quiet) runs report a missing tool / failure once per session, not on every save. */
const notifiedMissing = new Set<ToolKey>();
const notifiedFailure = new Set<ToolKey>();

/** Findings hidden by the baseline on each tool's last run, per `<folder>|<tool>`. */
const baselineHidden = new Map<string, number>();
/** Folders being baselined right now: their runs must publish unfiltered results. */
const unfilteredFolders = new Set<string>();
/** One-time notes (e.g. "not a git repo") so background runs don't repeat them. */
const loggedOnce = new Set<string>();

/** True if the setting has an explicit user value (workspace/global), not just its default. */
function isConfigExplicitlySet(section: string): boolean {
  const info = vscode.workspace.getConfiguration('angularCodeQuality').inspect(section);
  return Boolean(
    info &&
      (info.globalValue !== undefined ||
        info.workspaceValue !== undefined ||
        info.workspaceFolderValue !== undefined)
  );
}

type PackageManagerSetting = 'auto' | ConfigurablePackageManager;

interface ToolkitConfig {
  tsconfigPath: string;
  stylelintGlobs: string[];
  templateGlobs: string[];
  eslintUseJson: boolean;
  stylelintUseJson: boolean;
  revealOutput: boolean;
  packageManager: PackageManagerSetting;
  depcheckIgnoreAngularImplicit: boolean;
  depcheckIgnores: string[];
  runOnActivation: boolean;
  runOnSave: boolean;
  checks: string[];
  onlyChangedFiles: boolean;
  changedFilesBase: string;
  suggestOnPush: boolean;
}

function getConfig(): ToolkitConfig {
  const c = vscode.workspace.getConfiguration('angularCodeQuality');
  return {
    tsconfigPath: c.get<string>('tsPrune.tsconfigPath', 'tsconfig.app.json'),
    stylelintGlobs: c.get<string[]>('stylelint.globs', ['src/**/*.scss', 'src/**/*.css']),
    templateGlobs: c.get<string[]>('template.globs', ['src/**/*.html']),
    eslintUseJson: c.get<boolean>('eslint.useJsonFormat', true),
    stylelintUseJson: c.get<boolean>('stylelint.useJsonFormat', true),
    revealOutput: c.get<boolean>('revealOutputOnRun', false),
    packageManager: c.get<PackageManagerSetting>('packageManager', 'auto'),
    depcheckIgnoreAngularImplicit: c.get<boolean>('depcheck.ignoreAngularImplicit', true),
    depcheckIgnores: c.get<string[]>('depcheck.ignores', []),
    runOnActivation: c.get<boolean>('runOnActivation', false),
    runOnSave: c.get<boolean>('runOnSave', false),
    checks: c.get<string[]>('checks', []),
    onlyChangedFiles: c.get<boolean>('onlyChangedFiles', false),
    changedFilesBase: c.get<string>('changedFilesBase', ''),
    suggestOnPush: c.get<boolean>('angular.suggestOnPush', false),
  };
}

/** Resolve the package manager: honor the explicit setting, else detect from lockfiles. */
function resolvePackageManager(cwd: string): Promise<PackageManager> {
  return resolvePackageManagerFromDisk(cwd, getConfig().packageManager);
}

function readAngularWorkspace(cwd: string) {
  return readAngularWorkspaceFromDisk(cwd);
}

/** The settings the engine needs to plan a tool's command. */
function planSettings(): PlanSettings {
  const c = getConfig();
  return {
    tsconfigPath: c.tsconfigPath,
    tsconfigPathExplicit: isConfigExplicitlySet('tsPrune.tsconfigPath'),
    stylelintGlobs: c.stylelintGlobs,
    stylelintGlobsExplicit: isConfigExplicitlySet('stylelint.globs'),
    templateGlobs: c.templateGlobs,
    templateGlobsExplicit: isConfigExplicitlySet('template.globs'),
    eslintUseJson: c.eslintUseJson,
    stylelintUseJson: c.stylelintUseJson,
    depcheckIgnoreAngularImplicit: c.depcheckIgnoreAngularImplicit,
    depcheckIgnores: c.depcheckIgnores,
  };
}

// --- Install detection -------------------------------------------------------

function installStateFn(cwd: string): (key: ToolKey) => InstallState {
  const cache = new Map<ToolKey, InstallState>();
  return (key) => {
    let state = cache.get(key);
    if (!state) {
      state = detectToolInstall(cwd, key);
      cache.set(key, state);
    }
    return state;
  };
}

/** What "Run all checks" (and run-on-save / export) should run in `cwd`. */
function checkSelectionFor(cwd: string): CheckSelection {
  return selectChecks(getConfig().checks, installStateFn(cwd));
}

/** Re-detect installed tools for the current folder and refresh the sidebar. */
function refreshInstallStates(): void {
  installStates.clear();
  if (currentFolder) {
    const state = installStateFn(currentFolder.uri.fsPath);
    for (const key of TOOL_KEYS) {
      installStates.set(key, state(key));
    }
  }
  toolsTree?.refresh();
}

// --- Workspace folder / project --------------------------------------------

function setCurrentFolder(folder: vscode.WorkspaceFolder): void {
  if (currentFolder?.uri.toString() === folder.uri.toString()) {
    return;
  }
  currentFolder = folder;
  refreshInstallStates();
  updateViewDescription();
  updateSummaryStatusBar();
  void getActiveProject(folder.uri.fsPath);
}

/**
 * Pick the workspace folder a command acts on:
 *  1. the only folder, in a single-folder workspace;
 *  2. the folder of the active editor's file;
 *  3. the folder the user picked last time;
 *  4. quiet (background) callers: the first folder containing angular.json;
 *     otherwise, ask.
 */
async function resolveFolder(options: { quiet?: boolean } = {}): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    if (!options.quiet) {
      vscode.window.showErrorMessage(
        'Angular Code Quality Toolkit: No workspace folder is open. Open your Angular project folder and try again.'
      );
    }
    return undefined;
  }

  let folder: vscode.WorkspaceFolder | undefined;
  if (folders.length === 1) {
    folder = folders[0];
  } else {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    folder =
      (activeUri && vscode.workspace.getWorkspaceFolder(activeUri)) ||
      folders.find((f) => f.uri.toString() === pickedFolderUri);
    if (!folder && options.quiet) {
      folder =
        folders.find((f) => fs.existsSync(path.join(f.uri.fsPath, 'angular.json'))) ?? folders[0];
    }
    if (!folder) {
      folder = await vscode.window.showWorkspaceFolderPick({
        placeHolder: 'Which folder should Angular Code Quality check?',
      });
      if (folder) {
        pickedFolderUri = folder.uri.toString();
      }
    }
  }

  if (folder) {
    setCurrentFolder(folder);
  }
  return folder;
}

function updateProjectStatusBar(project?: AngularProject): void {
  if (!projectStatusBar) {
    return;
  }
  if (project) {
    projectStatusBar.text = `$(symbol-namespace) NG: ${project.name}`;
    projectStatusBar.tooltip = 'Angular Code Quality: active project (click to change)';
    projectStatusBar.show();
  } else {
    projectStatusBar.hide();
  }
  updateViewDescription();
}

/** Sidebar subtitle: active Angular project, plus the folder name in multi-root workspaces. */
function updateViewDescription(): void {
  if (!toolsView) {
    return;
  }
  const parts: string[] = [];
  if (currentFolder) {
    const project = activeProjectByFolder.get(currentFolder.uri.fsPath);
    if (project) {
      parts.push(project);
    }
    if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
      parts.push(currentFolder.name);
    }
    if (fs.existsSync(path.join(currentFolder.uri.fsPath, BASELINE_FILE))) {
      parts.push('baseline');
    }
  }
  if (getConfig().onlyChangedFiles) {
    parts.push('changed files');
  }
  toolsView.description = parts.join(' · ') || undefined;
}

/**
 * Resolve the active Angular project for a workspace. Returns undefined when
 * there is no `angular.json`. Does not prompt unless `forcePick` is set — normal
 * runs reuse the remembered selection, or default to the primary application.
 */
async function getActiveProject(cwd: string, forcePick = false): Promise<AngularProject | undefined> {
  const workspace = await readAngularWorkspace(cwd);
  if (!workspace) {
    activeProjectByFolder.delete(cwd);
    updateProjectStatusBar(undefined);
    return undefined;
  }

  if (forcePick) {
    const items = workspace.projects.map((p) => ({
      label: p.name,
      description: `${p.projectType ?? 'project'}${p.root ? ` · ${p.root}` : ''}`,
      project: p,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Select the Angular project for code-quality checks',
    });
    if (picked) {
      activeProjectByFolder.set(cwd, picked.project.name);
      updateProjectStatusBar(picked.project);
      return picked.project;
    }
    // Canceled: fall through and keep the current selection.
  }

  const remembered = activeProjectByFolder.get(cwd);
  const found = remembered ? workspace.projects.find((p) => p.name === remembered) : undefined;
  const chosen = found ?? defaultProject(workspace);
  if (chosen) {
    activeProjectByFolder.set(cwd, chosen.name);
    updateProjectStatusBar(chosen);
  }
  return chosen;
}

async function selectAngularProject(): Promise<void> {
  const folder = await resolveFolder();
  if (!folder) {
    return;
  }
  const project = await getActiveProject(folder.uri.fsPath, true);
  if (!project) {
    vscode.window.showInformationMessage(
      'Angular Code Quality: No angular.json projects were found in this workspace.'
    );
  } else {
    vscode.window.setStatusBarMessage(
      `Angular Code Quality: active project → ${project.name}`,
      3000
    );
  }
}

function getOutputChannel(reveal: boolean): vscode.OutputChannel {
  if (!outputChannel) {
    outputChannel = vscode.window.createOutputChannel('Angular Code Quality');
  }
  if (reveal) {
    outputChannel.show(true);
  }
  return outputChannel;
}

async function readFileText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    const buffer = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(buffer).toString('utf8');
  } catch {
    return undefined;
  }
}

async function pathExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

/**
 * Turn a parsed issue into a `vscode.Diagnostic` plus the file URI it belongs
 * to. The range/severity/source are computed by the pure `buildDiagnosticShape`
 * so the mapping is unit-tested; here we only adapt it to vscode types. The
 * `severityRank` values match `vscode.DiagnosticSeverity` exactly.
 */
function toDiagnostic(
  issue: ParsedIssue,
  toolKey: ToolKey
): { uri: vscode.Uri; diagnostic: vscode.Diagnostic } {
  const shape = buildDiagnosticShape(issue, toolKey);
  const diagnostic = new vscode.Diagnostic(
    new vscode.Range(shape.startLine, shape.startColumn, shape.endLine, shape.endColumn),
    shape.message,
    shape.severityRank as vscode.DiagnosticSeverity
  );
  diagnostic.source = shape.source;
  return { uri: vscode.Uri.file(shape.file), diagnostic };
}

/**
 * Mirror the store's findings for one tool (all folders) into its diagnostic
 * collection. URIs that no longer have findings are removed, so a file that is
 * now clean loses its stale squiggles.
 */
function syncCollection(toolKey: ToolKey): void {
  const collection = collections.get(toolKey);
  if (!collection) {
    return;
  }
  const byUri = new Map<string, vscode.Diagnostic[]>();
  for (const folder of store.folders()) {
    for (const issue of store.get(folder, toolKey)) {
      let uri: vscode.Uri;
      let diagnostic: vscode.Diagnostic;
      try {
        ({ uri, diagnostic } = toDiagnostic(issue, toolKey));
      } catch {
        // A single unrepresentable issue (e.g. an unusable file path) must not
        // sink the whole batch.
        continue;
      }
      const key = uri.toString();
      const list = byUri.get(key) ?? [];
      list.push(diagnostic);
      byUri.set(key, list);
    }
  }
  const entries: [vscode.Uri, vscode.Diagnostic[] | undefined][] = [];
  // `set(entries)` only touches the listed URIs, so explicitly clear the rest.
  collection.forEach((uri) => {
    if (!byUri.has(uri.toString())) {
      entries.push([uri, undefined]);
    }
  });
  for (const [uriStr, diagnostics] of byUri) {
    entries.push([vscode.Uri.parse(uriStr), diagnostics]);
  }
  collection.set(entries);
}

/** Drop the given tools' findings for one folder (other folders are untouched). */
function clearFolderDiagnostics(cwd: string, keys: readonly ToolKey[]): void {
  store.clear(cwd, keys);
}

/** Findings (and how many are errors) for a tool, optionally limited to one folder. */
function countDiagnostics(key: ToolKey, cwd?: string): { count: number; errors: number } {
  return store.count(key, cwd);
}

function toolViewState(key: ToolKey): ToolViewState {
  const { count, errors } = countDiagnostics(key, currentFolder?.uri.fsPath);
  return {
    status: runStatus.get(key) ?? 'idle',
    install: installStates.get(key) ?? 'unknown',
    count,
    errors,
  };
}

function setRunStatus(key: ToolKey, status: ToolRunStatus): void {
  runStatus.set(key, status);
  toolsTree?.refresh();
  updateCheckingContext();
}

/**
 * Context keys for the empty Findings view: `checking` while any check runs, and
 * `hasRun` once any check has finished. Without them the view would say "No
 * problems" while checks are still running or before anything has run, which
 * reads as a clean result.
 */
const CHECKING_KEY = 'angularCodeQuality.checking';
const HAS_RUN_KEY = 'angularCodeQuality.hasRun';
let checkingContext: boolean | undefined;
let hasRunContext: boolean | undefined;

function updateCheckingContext(): void {
  let checking = false;
  let hasRun = false;
  for (const status of runStatus.values()) {
    checking ||= status === 'running';
    hasRun ||= status === 'done' || status === 'failed';
  }
  if (checking !== checkingContext) {
    checkingContext = checking;
    void vscode.commands.executeCommand('setContext', CHECKING_KEY, checking);
  }
  if (hasRun !== hasRunContext) {
    hasRunContext = hasRun;
    void vscode.commands.executeCommand('setContext', HAS_RUN_KEY, hasRun);
  }
}

/**
 * Refresh the status-bar summary from the current diagnostics across every tool.
 * Shows a grand total (error icon when any error-severity problem exists, warning
 * icon otherwise, check when clean) with a per-tool breakdown in the tooltip for
 * every tool that has run or has findings. Hidden until something has run.
 */
function updateSummaryStatusBar(): void {
  toolsTree?.refresh();
  if (!summaryStatusBar) {
    return;
  }
  let errors = 0;
  const perTool: { label: string; count: number }[] = [];
  for (const tool of TOOLS) {
    const counts = countDiagnostics(tool.key);
    const ran = (runStatus.get(tool.key) ?? 'idle') !== 'idle';
    if (ran || counts.count > 0) {
      perTool.push({ label: tool.label, count: counts.count });
      errors += counts.errors;
    }
  }
  if (perTool.length === 0) {
    summaryStatusBar.hide();
    return;
  }

  const { total, text, tooltip } = formatProblemSummary(perTool);
  const icon = errors > 0 ? '$(error)' : total > 0 ? '$(warning)' : '$(check)';
  summaryStatusBar.text = `${icon} ${text}`;

  const md = new vscode.MarkdownString();
  md.appendMarkdown('**Angular Code Quality — current findings**\n\n');
  md.appendMarkdown(`${tooltip}\n\nClick to open the Problems panel.`);
  summaryStatusBar.tooltip = md;
  summaryStatusBar.show();
}

/** "1 problem" / "3 problems" / "0 problems". */
function pluralizeProblems(count: number): string {
  return `${count} problem${count === 1 ? '' : 's'}`;
}

function reportSummary(
  label: string,
  noun: string,
  count: number,
  output: vscode.OutputChannel,
  quiet: boolean
): void {
  const plural = count === 1 ? '' : 's';
  if (count > 0) {
    output.appendLine(
      `\n[Angular Code Quality] ${label}: ${count} ${noun}${plural}. See the Problems view (View → Problems).`
    );
    if (!quiet) {
      // Concise completion notification; the detailed findings live in the
      // Problems panel and the editor, not in this toast.
      void vscode.window
        .showInformationMessage(
          `Code quality scan completed: ${pluralizeProblems(count)} found (${label}).`,
          'Show problems'
        )
        .then((choice) => {
          if (choice) {
            void vscode.commands.executeCommand('workbench.actions.view.problems');
          }
        });
    }
  } else {
    output.appendLine(`\n[Angular Code Quality] ${label}: no ${noun}s found. ✓`);
    if (!quiet) {
      vscode.window.setStatusBarMessage(`Angular Code Quality — ${label}: clean ✓`, 4000);
    }
  }
}

/** Tell the user a tool isn't installed, with a one-click Install. Background runs say it once per session. */
function notifyToolMissing(key: ToolKey, folder: vscode.WorkspaceFolder, quiet: boolean): void {
  if (quiet && notifiedMissing.has(key)) {
    return;
  }
  notifiedMissing.add(key);
  const tool = getTool(key);
  void vscode.window
    .showErrorMessage(
      `Angular Code Quality — ${tool.label} isn't installed in this project.`,
      'Install',
      'Show output'
    )
    .then((choice) => {
      if (choice === 'Install') {
        void installTools([key], folder);
      } else if (choice === 'Show output') {
        getOutputChannel(true);
      }
    });
}

/** A run exited non-zero with nothing parseable. Background runs say it once until the tool succeeds again. */
function notifyToolFailed(key: ToolKey, message: string, quiet: boolean): void {
  if (quiet && notifiedFailure.has(key)) {
    return;
  }
  notifiedFailure.add(key);
  void vscode.window
    .showWarningMessage(message, 'Show output', 'Open settings')
    .then((choice) => {
      if (choice === 'Show output') {
        getOutputChannel(true);
      } else if (choice === 'Open settings') {
        void openSettings();
      }
    });
}

// --- Result filtering: baseline + changed files only ------------------------

function logOnce(key: string, message: string): void {
  if (!loggedOnce.has(key)) {
    loggedOnce.add(key);
    getOutputChannel(false).appendLine(`\n[Angular Code Quality] ${message}`);
  }
}

function baselineUri(cwd: string): vscode.Uri {
  return vscode.Uri.file(path.join(cwd, BASELINE_FILE));
}

async function loadBaseline(cwd: string): Promise<Baseline | undefined> {
  const loaded = await loadBaselineFile(cwd);
  if (loaded.kind === 'invalid') {
    logOnce(`bad-baseline|${cwd}`, `${BASELINE_FILE} isn't a valid baseline file — ignoring it.`);
  }
  return loaded.kind === 'ok' ? loaded.baseline : undefined;
}

/** Short-lived cache so "Run all checks" asks git once, not once per tool. */
/**
 * `${folder}|${tool}` whose current findings come from a changed-files run (so
 * they cover only the files checked since the last whole-project run). Such a
 * mix isn't recorded as a health snapshot.
 */
const changedFilesOnlyFindings = new Set<string>();

interface ChangedFiles {
  /** `pathKey`s, for filtering findings. */
  keys: Set<string>;
  /** The changed files' absolute paths, as git listed them. */
  paths: string[];
}

const changedFilesCache = new Map<string, { at: number; files: Promise<ChangedFiles | undefined> }>();

/**
 * Files changed in git (edited, staged, untracked, plus commits since
 * `changedFilesBase` when set), as `pathKey`s. Undefined when the folder isn't a
 * git repository (or git is missing), in which case nothing is filtered. The
 * lookup itself is shared with the MCP server (engine/git.ts).
 */
function getChangedFiles(cwd: string): Promise<Set<string> | undefined> {
  return lookupChanged(cwd).then((changed) => changed?.keys);
}

/** The changed files' absolute paths (see getChangedFiles). */
function getChangedPaths(cwd: string): Promise<string[] | undefined> {
  return lookupChanged(cwd).then((changed) => changed?.paths);
}

function lookupChanged(cwd: string): Promise<ChangedFiles | undefined> {
  const cached = changedFilesCache.get(cwd);
  if (cached && Date.now() - cached.at < 3000) {
    return cached.files;
  }
  const files = (async () => {
    const base = getConfig().changedFilesBase;
    const lookup = await lookupChangedFiles(cwd, base);
    if (!lookup.ok) {
      logOnce(`no-git|${cwd}`, `${lookup.message} Changed-file filtering is off there (showing all files).`);
      return undefined;
    }
    if (lookup.changes.badBase) {
      logOnce(`bad-base|${cwd}|${base}`, `Couldn't diff against "${base}" (angularCodeQuality.changedFilesBase) — is it a valid git ref?`);
    }
    return {
      keys: new Set(lookup.changes.files.map((file) => pathKey(file, CASE_INSENSITIVE_PATHS))),
      paths: lookup.changes.files,
    };
  })();
  changedFilesCache.set(cwd, { at: Date.now(), files });
  return files;
}

/** Apply the baseline, then the "only changed files" scope, to a tool's findings. */
async function filterIssues(
  folder: vscode.WorkspaceFolder,
  toolKey: ToolKey,
  issues: ParsedIssue[]
): Promise<FilteredIssues> {
  const cwd = folder.uri.fsPath;
  if (unfilteredFolders.has(cwd)) {
    return { kept: issues, baselineHidden: 0, outsideChanged: 0 };
  }
  const baseline = await loadBaseline(cwd);
  const changed = getConfig().onlyChangedFiles ? await getChangedFiles(cwd) : undefined;
  return filterIssuesWith(cwd, toolKey, issues, { baseline, changed, caseInsensitive: CASE_INSENSITIVE_PATHS });
}

/**
 * Last step of every run: filter, commit to the store (which refreshes the
 * Problems panel and every view), update status, and report. Returns the number
 * of findings shown, or the store's reason for refusing the commit: a newer run
 * of the tool started ('superseded') or this run was canceled ('canceled').
 */
async function publishIssues(
  folder: vscode.WorkspaceFolder,
  ticket: ScanTicket,
  issues: ParsedIssue[],
  presentation: { label: string; noun: string; quiet: boolean },
  targetFiles?: readonly string[]
): Promise<number | 'superseded' | 'canceled'> {
  const cwd = folder.uri.fsPath;
  const toolKey = ticket.tool;
  const filtered = await filterIssues(folder, toolKey, issues);
  // A changed-files run replaces only those files' findings.
  const committed = targetFiles ? store.commitFiles(ticket, targetFiles, filtered.kept) : store.commit(ticket, filtered.kept);
  if (committed !== 'committed') {
    return committed;
  }
  if (targetFiles) {
    changedFilesOnlyFindings.add(`${cwd}|${toolKey}`);
  } else {
    changedFilesOnlyFindings.delete(`${cwd}|${toolKey}`);
  }
  baselineHidden.set(`${cwd}|${toolKey}`, filtered.baselineHidden);
  notifiedFailure.delete(toolKey);
  notifiedMissing.delete(toolKey);
  if (folder === currentFolder) {
    installStates.set(toolKey, 'installed');
  }
  setRunStatus(toolKey, 'done');

  const output = getOutputChannel(false);
  const hidden: string[] = [];
  if (filtered.baselineHidden > 0) {
    hidden.push(`${filtered.baselineHidden} hidden by the baseline`);
  }
  if (filtered.outsideChanged > 0) {
    hidden.push(`${filtered.outsideChanged} in unchanged files hidden`);
  }
  if (hidden.length > 0) {
    output.appendLine(`\n[Angular Code Quality] ${presentation.label}: ${hidden.join(', ')}.`);
  }
  reportSummary(presentation.label, presentation.noun, filtered.kept.length, output, presentation.quiet);
  return filtered.kept.length;
}

/** Everything a tool runner needs: which folder, and how to present the run. */
interface RunContext {
  folder: vscode.WorkspaceFolder;
  /**
   * When set, the tool run does not show its own progress toast or success
   * notification (used by "Run all checks" / run-on-save, which own their own
   * presentation). The provided token drives cancellation.
   */
  quiet?: boolean;
  token?: vscode.CancellationToken;
  /**
   * "Check changes": the changed files (absolute paths). ESLint, the template
   * lint and stylelint then lint only these when the project's setup allows it.
   */
  changed?: readonly string[];
}

/** Bridge a vscode cancellation token to the engine's AbortSignal. */
function abortSignalFor(token: vscode.CancellationToken): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  if (token.isCancellationRequested) {
    controller.abort();
  }
  const sub = token.onCancellationRequested(() => controller.abort());
  return { signal: controller.signal, dispose: () => sub.dispose() };
}

/**
 * The editor side of one tool run: a cancellation source fed by the caller's
 * token, the per-tool run guard (a newer run cancels this one), and a store
 * ticket (so this run's results only land if nothing newer started and it
 * wasn't canceled).
 */
function beginRun(cwd: string, toolKey: ToolKey, external?: vscode.CancellationToken) {
  const cts = new vscode.CancellationTokenSource();
  const externalSub = external?.onCancellationRequested(() => cts.cancel());
  if (external?.isCancellationRequested) {
    cts.cancel();
  }
  const handle = runRegistry.begin(`${cwd}|${toolKey}`, () => cts.cancel());
  const ticket = store.beginScan(cwd, toolKey);
  const cancelSub = cts.token.onCancellationRequested(() => store.cancel(ticket));
  if (cts.token.isCancellationRequested) {
    store.cancel(ticket);
  }
  return {
    cts,
    handle,
    ticket,
    dispose(): void {
      handle.end();
      cancelSub.dispose();
      externalSub?.dispose();
      cts.dispose();
    },
  };
}

/** Show progress for a non-quiet run (cancellable), or just run it. */
function withRunProgress<T>(
  label: string,
  quiet: boolean,
  cts: vscode.CancellationTokenSource,
  task: () => Promise<T>
): Thenable<T> {
  if (quiet) {
    return task();
  }
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `Angular Code Quality: ${label}…`, cancellable: true },
    (_progress, token) => {
      const sub = token.onCancellationRequested(() => cts.cancel());
      return task().finally(() => sub.dispose());
    }
  );
}

/**
 * Shared execution + reporting pipeline for a single CLI tool run. The engine
 * runs the command; this layer owns output, progress, notifications and
 * cancellation. Returns the issue count, RUN_FAILED, or RUN_SUPERSEDED (a newer
 * run of the same tool in the same folder started, so this one was canceled and
 * its results discarded).
 */
async function runTool(ctx: RunContext, plan: ToolPlan): Promise<number> {
  const { folder } = ctx;
  const { toolKey, label } = plan;
  const cwd = folder.uri.fsPath;
  const quiet = ctx.quiet ?? false;
  const output = getOutputChannel(getConfig().revealOutput);
  const previousStatus = runStatus.get(toolKey) ?? 'idle';

  // Preflight: if node_modules clearly lacks the tool, say so without spawning
  // (fast, and doesn't depend on the OS language of shell error messages).
  if (detectToolInstall(cwd, toolKey) === 'missing') {
    const hint = plan.installHint ? ` ${plan.installHint}` : '';
    output.appendLine(`\n[Angular Code Quality] ${label} is not installed in ${cwd}.${hint}`);
    if (folder === currentFolder) {
      installStates.set(toolKey, 'missing');
    }
    setRunStatus(toolKey, 'idle');
    notifyToolMissing(toolKey, folder, quiet);
    return RUN_FAILED;
  }

  output.appendLine(`\n> ${plan.command}`);
  output.appendLine(`Running in ${cwd} (package manager: ${plan.packageManager}) ...`);

  const run = beginRun(cwd, toolKey, ctx.token);
  setRunStatus(toolKey, 'running');
  const canceled = (): number => {
    output.appendLine('\n[Angular Code Quality] Canceled.');
    setRunStatus(toolKey, previousStatus === 'running' ? 'idle' : previousStatus);
    return RUN_FAILED;
  };
  const superseded = (): number => {
    // A newer run of this tool owns the status and the Problems panel now.
    output.appendLine(`\n[Angular Code Quality] ${label}: restarted by a newer run.`);
    return RUN_SUPERSEDED;
  };

  try {
    const abort = abortSignalFor(run.cts.token);
    const outcome = await withRunProgress(label, quiet, run.cts, () =>
      executePlan(plan, cwd, { signal: abort.signal, onOutput: (s) => output.append(s) }).finally(() =>
        abort.dispose()
      )
    );

    if (!run.handle.isCurrent() || store.status(run.ticket) === 'superseded') {
      return superseded();
    }
    if (outcome.kind === 'canceled') {
      return canceled();
    }
    if (outcome.kind === 'missing') {
      const hint = plan.installHint
        ? ` ${plan.installHint}`
        : ' Make sure the required tool is installed and available on your PATH.';
      output.appendLine(`\n[Angular Code Quality] ${label} could not run.${hint}`);
      setRunStatus(toolKey, 'failed');
      notifyToolMissing(toolKey, folder, quiet);
      return RUN_FAILED;
    }

    if (plan.detectTslint) {
      warnIfTslint(outcome.raw);
    }

    if (outcome.kind === 'failed') {
      // Keep the previous findings rather than wiping them.
      const message =
        `Angular Code Quality — ${label} exited with code ${outcome.code} but produced no recognizable results. ` +
        'It likely failed — see the output channel.';
      output.appendLine(`\n[Angular Code Quality] ${message}`);
      setRunStatus(toolKey, 'failed');
      notifyToolFailed(toolKey, message, quiet);
      return RUN_FAILED;
    }

    const published = await publishIssues(
      folder,
      run.ticket,
      outcome.issues,
      { label, noun: plan.noun, quiet },
      plan.targetFiles
    );
    if (published === 'superseded') {
      return superseded();
    }
    if (published === 'canceled') {
      return run.handle.isCurrent() ? canceled() : superseded();
    }
    return published;
  } finally {
    run.dispose();
    updateSummaryStatusBar();
  }
}

/**
 * A changed-files run with nothing to lint: record "no findings" for its
 * target files (deleted files lose theirs) and mark the tool done.
 */
async function publishNothing(ctx: RunContext, plan: ToolPlan): Promise<number> {
  const run = beginRun(ctx.folder.uri.fsPath, plan.toolKey, ctx.token);
  try {
    const published = await publishIssues(
      ctx.folder,
      run.ticket,
      [],
      { label: plan.label, noun: plan.noun, quiet: ctx.quiet ?? false },
      plan.targetFiles ?? []
    );
    if (published === 'superseded') {
      return RUN_SUPERSEDED;
    }
    return published === 'canceled' ? RUN_FAILED : published;
  } finally {
    run.dispose();
    updateSummaryStatusBar();
  }
}

/** ESLint output mentioning TSLint: offer the migration. */
function warnIfTslint(raw: string): void {
  if (raw.includes('tslint') || raw.includes('Cannot find builder')) {
    vscode.window
      .showErrorMessage(
        'Angular Code Quality: This project still uses TSLint (removed in Angular 12+). Migrate to ESLint?',
        'Add ESLint to Angular project'
      )
      .then((choice) => {
        if (choice) {
          void addEslintToAngular();
        }
      });
  }
}


/**
 * Run one CLI tool: resolve settings, package manager and Angular project, ask
 * the engine for the command, then run it. `fix` adds `--fix` (ESLint and
 * stylelint).
 */
async function runCliTool(key: CliToolKey, ctx: RunContext, fix = false): Promise<number> {
  const cwd = ctx.folder.uri.fsPath;
  const pm = await resolvePackageManager(cwd);
  const workspace = await readAngularWorkspace(cwd);
  const project = PROJECT_SCOPED.has(key) ? await getActiveProject(cwd) : undefined;
  const output = getOutputChannel(getConfig().revealOutput);

  const planned = await planToolRun(key, { cwd, pm, workspace, project, settings: planSettings(), fix }, ctx.changed);
  if (!planned.ok) {
    output.appendLine(`\n${planned.message}`);
    if (planned.problem !== 'eslint-not-set-up') {
      vscode.window.showErrorMessage(planned.message);
      return RUN_FAILED;
    }
    setRunStatus('eslint', 'failed');
    if (!ctx.quiet || !notifiedFailure.has('eslint')) {
      notifiedFailure.add('eslint');
      // Not awaited: "Run all checks" must not stall until the toast is dismissed.
      void vscode.window.showWarningMessage(planned.message, 'Add ESLint to Angular project').then((choice) => {
        if (choice) {
          void addEslintToAngular();
        }
      });
    }
    return RUN_FAILED;
  }

  const { plan } = planned;
  if (planned.scope === 'changed-files') {
    if (planned.files.length === 0) {
      // None of the changed files is one this tool lints: nothing to run, and
      // deleted ones (if any) have no findings any more.
      output.appendLine(`\n[Angular Code Quality] ${plan.label}: none of the changed files is one it lints.`);
      return publishNothing(ctx, plan);
    }
    output.appendLine(
      `\n[Angular Code Quality] ${plan.label}: linting the ${planned.files.length} changed file${planned.files.length === 1 ? '' : 's'} it covers.`
    );
  } else if (planned.fullScanReason) {
    output.appendLine(`\n[Angular Code Quality] ${plan.label}: linting the whole project, because ${planned.fullScanReason}.`);
  }
  for (const note of plan.notes) {
    output.appendLine(`\n${note}`);
  }
  for (const warning of plan.warnings) {
    output.appendLine(`\n${warning}`);
    if (!ctx.quiet) {
      vscode.window.showWarningMessage(warning);
    }
  }
  return runTool(ctx, plan);
}

/**
 * Built-in Angular checks (see angularAnalyzer.ts): unused components,
 * directives and pipes, plus opt-in OnPush suggestions. Nothing to install; it
 * applies to any folder where @angular/core is installed.
 */
async function runAngularChecks(ctx: RunContext): Promise<number> {
  const { folder } = ctx;
  const cwd = folder.uri.fsPath;
  const quiet = ctx.quiet ?? false;
  const output = getOutputChannel(getConfig().revealOutput);
  const label = 'Angular checks';

  if (detectToolInstall(cwd, 'angular') === 'missing') {
    const message = `Angular Code Quality: ${label} skipped — @angular/core isn't installed in ${folder.name}.`;
    output.appendLine(`\n${message}`);
    if (!quiet) {
      vscode.window.showInformationMessage(message);
    }
    return RUN_FAILED;
  }

  const previousStatus = runStatus.get('angular') ?? 'idle';
  const run = beginRun(cwd, 'angular', ctx.token);
  setRunStatus('angular', 'running');
  const canceled = (): number => {
    output.appendLine('\n[Angular Code Quality] Canceled.');
    setRunStatus('angular', previousStatus === 'running' ? 'idle' : previousStatus);
    return RUN_FAILED;
  };

  try {
    const abort = abortSignalFor(run.cts.token);
    const scan = await withRunProgress(label, quiet, run.cts, () =>
      scanAngular(cwd, {
        suggestOnPush: getConfig().suggestOnPush,
        signal: abort.signal,
        onFiles: (count, truncated) => {
          output.appendLine(`\n> ${label} (built in): scanning ${count} .ts/.html files in ${cwd}`);
          if (truncated) {
            output.appendLine(`  Stopped at ${MAX_SOURCE_FILES} files; results may be incomplete.`);
          }
        },
      }).finally(() => abort.dispose())
    );
    if (!run.handle.isCurrent() || store.status(run.ticket) === 'superseded') {
      return RUN_SUPERSEDED;
    }
    if (!scan) {
      return canceled();
    }
    const published = await publishIssues(folder, run.ticket, scan.issues, { label, noun: 'finding', quiet });
    if (published === 'superseded') {
      return RUN_SUPERSEDED;
    }
    if (published === 'canceled') {
      return run.handle.isCurrent() ? canceled() : RUN_SUPERSEDED;
    }
    return published;
  } catch (err) {
    const message = `Angular Code Quality — ${label} failed: ${err instanceof Error ? err.message : String(err)}`;
    output.appendLine(`\n${message}`);
    setRunStatus('angular', 'failed');
    notifyToolFailed('angular', message, quiet);
    return RUN_FAILED;
  } finally {
    run.dispose();
    updateSummaryStatusBar();
  }
}

/** The runner for each tool. Adding a tool = an entry in tools.ts + a plan in engine/plans.ts. */
const TOOL_RUNNERS: Record<ToolKey, (ctx: RunContext) => Promise<number>> = {
  eslint: (ctx) => runCliTool('eslint', ctx),
  stylelint: (ctx) => runCliTool('stylelint', ctx),
  knip: (ctx) => runCliTool('knip', ctx),
  angular: runAngularChecks,
  'angular-template': (ctx) => runCliTool('angular-template', ctx),
  madge: (ctx) => runCliTool('madge', ctx),
  'ts-prune': (ctx) => runCliTool('ts-prune', ctx),
  depcheck: (ctx) => runCliTool('depcheck', ctx),
};

/** Command entry point: run one tool in the resolved folder (with its own progress + toast). */
async function runSingleTool(key: ToolKey): Promise<void> {
  const folder = await resolveFolder();
  if (folder) {
    await TOOL_RUNNERS[key]({ folder });
  }
}

/**
 * Run ESLint / stylelint with `--fix` to auto-repair fixable problems, then let
 * the normal parse step refresh the Problems panel with whatever remains. Open
 * files are saved first so the tools don't overwrite unsaved editor changes on
 * disk; VS Code reloads the (now clean) files after they're fixed.
 */
async function fixTool(key: ToolKey): Promise<void> {
  if (key !== 'eslint' && key !== 'stylelint') {
    return;
  }
  const folder = await resolveFolder();
  if (!folder) {
    return;
  }
  await vscode.workspace.saveAll(false);
  await runCliTool(key, { folder }, true);
}

async function addEslintToAngular(): Promise<void> {
  const folder = await resolveFolder();
  if (!folder) {
    return;
  }
  const pm = await resolvePackageManager(folder.uri.fsPath);
  const command = `${binRunner(pm)} ng add @angular-eslint/schematics`;
  // `ng add` is interactive (it prompts). Run it in a real terminal so the user can answer.
  const terminal = vscode.window.createTerminal({
    name: 'Angular Code Quality: Add ESLint',
    cwd: folder.uri.fsPath,
  });
  terminal.show();
  terminal.sendText(command);
  vscode.window.showInformationMessage(
    'Angular Code Quality: Running "ng add @angular-eslint/schematics" in the terminal. Answer the prompts, then run "Run ESLint".'
  );
}

// --- Setup: detect and install tools ------------------------------------------

const INSTALL_TERMINAL_NAME = 'Angular Code Quality: Install tools';

async function hasStylelintConfig(cwd: string): Promise<boolean> {
  for (const name of STYLELINT_CONFIG_FILES) {
    if (await pathExists(vscode.Uri.file(path.join(cwd, name)))) {
      return true;
    }
  }
  const pkgText = await readFileText(vscode.Uri.file(path.join(cwd, 'package.json')));
  try {
    return Boolean(pkgText && (JSON.parse(pkgText) as { stylelint?: unknown }).stylelint);
  } catch {
    return false;
  }
}

/**
 * Install the given tools in a terminal (so the user sees progress and can answer
 * prompts). Plain tools go in one dev-install; ESLint uses `ng add
 * @angular-eslint/schematics`, which also wires up the lint target and config.
 * When stylelint is installed into a project without a stylelint config, a
 * minimal `.stylelintrc.json` is written so the first run works.
 */
async function installTools(requested: ToolKey[], folderArg?: vscode.WorkspaceFolder): Promise<void> {
  const keys = requested.filter((k) => !getTool(k).builtin);
  const folder = folderArg ?? (await resolveFolder());
  if (!folder || keys.length === 0) {
    return;
  }
  const cwd = folder.uri.fsPath;
  const pm = await resolvePackageManager(cwd);

  const plain = keys.filter((k) => !getTool(k).installViaNgAdd);
  const packages = [...new Set(plain.flatMap((k) => getTool(k).packages))];
  const commands: string[] = [];
  if (packages.length > 0) {
    commands.push(addDevCommand(pm, packages.join(' ')));
  }
  for (const key of keys.filter((k) => getTool(k).installViaNgAdd)) {
    commands.push(`${binRunner(pm)} ng add ${getTool(key).packages.join(' ')}`);
  }

  let wroteConfig = false;
  if (keys.includes('stylelint') && !(await hasStylelintConfig(cwd))) {
    try {
      await vscode.workspace.fs.writeFile(
        vscode.Uri.file(path.join(cwd, '.stylelintrc.json')),
        Buffer.from(DEFAULT_STYLELINT_CONFIG, 'utf8')
      );
      wroteConfig = true;
    } catch {
      // Not fatal: stylelint will report the missing config on its first run.
    }
  }

  vscode.window.terminals.find((t) => t.name === INSTALL_TERMINAL_NAME)?.dispose();
  const terminal = vscode.window.createTerminal({ name: INSTALL_TERMINAL_NAME, cwd });
  terminal.show();
  // Separate lines rather than `&&`, which Windows PowerShell 5.1 doesn't support;
  // the shell runs them one after another.
  for (const command of commands) {
    terminal.sendText(command);
  }

  const names = keys.map((k) => getTool(k).label).join(', ');
  vscode.window.showInformationMessage(
    `Angular Code Quality: installing ${names} in the terminal` +
      (wroteConfig ? ' (and created .stylelintrc.json)' : '') +
      '. The Code Quality view updates when it finishes.'
  );
}

/**
 * "Install / check tools…": show which tools are missing in this project and
 * install the ones the user picks (recommended ones are pre-selected).
 */
async function setupTools(): Promise<void> {
  const folder = await resolveFolder();
  if (!folder) {
    return;
  }
  const state = installStateFn(folder.uri.fsPath);
  const installable = TOOLS.filter((t) => !t.builtin);
  const missing = installable.filter((t) => state(t.key) === 'missing');

  if (missing.length === 0) {
    const allUnknown = installable.every((t) => state(t.key) === 'unknown');
    vscode.window.showInformationMessage(
      allUnknown
        ? 'Angular Code Quality: couldn\'t check which tools are installed (no node_modules, or Yarn Plug\'n\'Play). Run your package manager\'s install first.'
        : 'Angular Code Quality: every supported tool is installed ✓'
    );
    return;
  }

  const items = missing.map((t) => ({
    label: t.label,
    description: t.recommended ? 'recommended' : t.legacy ? 'legacy' : 'optional',
    detail: `${t.description} — ${t.installViaNgAdd ? 'ng add ' : ''}${t.packages.join(' ')}`,
    picked: Boolean(t.recommended),
    key: t.key,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    title: 'Angular Code Quality: install tools',
    placeHolder: 'Pick the tools to install as devDependencies (recommended ones are pre-selected)',
  });
  if (picked && picked.length > 0) {
    await installTools(
      picked.map((p) => p.key),
      folder
    );
  }
}

const SETUP_PROMPT_SHOWN_KEY = 'angularCodeQuality.setupPromptShown';
const SETUP_PROMPT_NEVER_KEY = 'angularCodeQuality.setupPromptNever';

/**
 * First open of an Angular workspace: if recommended tools are missing, offer to
 * install them. Shown at most once per workspace, and never again after "Don't
 * show again".
 */
async function maybePromptSetup(folder: vscode.WorkspaceFolder): Promise<void> {
  const context = extensionContext;
  if (!context) {
    return;
  }
  if (
    context.globalState.get<boolean>(SETUP_PROMPT_NEVER_KEY) ||
    context.workspaceState.get<boolean>(SETUP_PROMPT_SHOWN_KEY)
  ) {
    return;
  }
  if (!(await pathExists(vscode.Uri.file(path.join(folder.uri.fsPath, 'angular.json'))))) {
    return;
  }
  const missing = missingRecommended(installStateFn(folder.uri.fsPath));
  if (missing.length === 0) {
    return;
  }
  await context.workspaceState.update(SETUP_PROMPT_SHOWN_KEY, true);

  const names = missing.map((k) => getTool(k).label).join(', ');
  const choice = await vscode.window.showInformationMessage(
    `Angular Code Quality: ${names} ${missing.length === 1 ? "isn't" : "aren't"} installed in this project. Install to get the full set of checks?`,
    'Install…',
    "Don't show again"
  );
  if (choice === 'Install…') {
    await setupTools();
  } else if (choice === "Don't show again") {
    await context.globalState.update(SETUP_PROMPT_NEVER_KEY, true);
  }
}

async function openSettings(): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.openSettings', 'angularCodeQuality');
}

async function openWalkthrough(): Promise<void> {
  const id = extensionContext?.extension.id ?? 'arul1998.angular-code-quality-toolkit';
  await vscode.commands.executeCommand('workbench.action.openWalkthrough', `${id}#gettingStarted`, false);
}

// --- Run all checks / export -------------------------------------------------

interface RunAllOptions {
  /**
   * Quieter presentation for the run-on-activation path: a status-bar progress
   * spinner instead of a notification, and no final toast (a brief status-bar
   * message instead), so opening a workspace isn't interrupted by popups.
   */
  background?: boolean;
}

interface ChecksRun {
  selection: CheckSelection;
  counts: Map<ToolKey, number>;
  /** False when canceled by the user or superseded by a newer "Run all checks". */
  completed: boolean;
  /** True when a newer "Run all checks" for the same folder replaced this one. */
  superseded: boolean;
}

/**
 * Run the selected checks (see `selectChecks`) one after another in `folder`,
 * starting from a clean slate for those tools. A newer call for the same folder
 * cancels this one.
 */
async function runSelectedChecks(
  folder: vscode.WorkspaceFolder,
  progress: vscode.Progress<{ message?: string }>,
  userToken: vscode.CancellationToken,
  changed?: readonly string[]
): Promise<ChecksRun> {
  const cwd = folder.uri.fsPath;
  const selection = checkSelectionFor(cwd);
  const counts = new Map<ToolKey, number>();

  const cts = new vscode.CancellationTokenSource();
  const userSub = userToken.onCancellationRequested(() => cts.cancel());
  const handle = runRegistry.begin(`${cwd}|*all`, () => cts.cancel());
  try {
    // Start from a clean slate so results from a previous run — including tools
    // that fail to launch this time and therefore never re-populate their own
    // collection — cannot linger in the Problems panel.
    // A changes check may lint only the changed files with ESLint, the template
    // lint and stylelint; those keep the other files' findings, so only the
    // changed files start clean for them.
    const partial = changed ? selection.run.filter((k) => FILE_SCOPED_TOOLS.has(k)) : [];
    clearFolderDiagnostics(cwd, selection.run.filter((k) => !partial.includes(k)));
    if (changed && partial.length > 0) {
      const keys = new Set(changed.map((f) => pathKey(f, CASE_INSENSITIVE_PATHS)));
      store.removeWhere(partial, (issue) => keys.has(pathKey(issue.file, CASE_INSENSITIVE_PATHS)));
    }
    for (const key of selection.run) {
      if (cts.token.isCancellationRequested) {
        break;
      }
      progress.report({ message: getTool(key).label });
      counts.set(key, await TOOL_RUNNERS[key]({ folder, quiet: true, token: cts.token, changed }));
    }
    const superseded = !handle.isCurrent();
    return { selection, counts, completed: !cts.token.isCancellationRequested, superseded };
  } finally {
    handle.end();
    userSub.dispose();
    cts.dispose();
  }
}

/** False (after telling the user, with an Install button) when no tool would run in `folder`. */
async function ensureChecksAvailable(folder: vscode.WorkspaceFolder, background: boolean): Promise<boolean> {
  if (checkSelectionFor(folder.uri.fsPath).run.length > 0) {
    return true;
  }
  const message = 'Angular Code Quality: no code-quality tools are installed in this project yet.';
  getOutputChannel(false).appendLine(`\n${message}`);
  if (background) {
    vscode.window.setStatusBarMessage(message, 5000);
  } else {
    void vscode.window.showInformationMessage(message, 'Install tools…').then((choice) => {
      if (choice) {
        void setupTools();
      }
    });
  }
  return false;
}

async function runAllChecks(opts: RunAllOptions = {}): Promise<void> {
  const folder = await resolveFolder({ quiet: opts.background });
  if (!folder) {
    return;
  }
  const output = getOutputChannel(getConfig().revealOutput);
  if (!(await ensureChecksAvailable(folder, opts.background ?? false))) {
    return;
  }
  output.appendLine('\n[Angular Code Quality] Running all checks (cleared previous results)…');

  await vscode.window.withProgress(
    {
      location: opts.background
        ? vscode.ProgressLocation.Window
        : vscode.ProgressLocation.Notification,
      title: 'Angular Code Quality: running all checks…',
      cancellable: true,
    },
    async (progress, token) => {
      const run = await runSelectedChecks(folder, progress, token);

      if (run.superseded) {
        output.appendLine('\n[Angular Code Quality] Restarted by a newer "Run all checks".');
        return;
      }
      if (!run.completed) {
        output.appendLine(
          '\n[Angular Code Quality] Canceled — the Problems panel shows only partial results from this run.'
        );
        vscode.window.showWarningMessage('Angular Code Quality — checks canceled (partial results).');
        return;
      }
      await recordHealthSnapshot(folder);
      refreshHealthPanel();

      // Build a per-tool breakdown plus a grand total. A tool that failed to run
      // reports a negative count; surface that as "not run" rather than folding it into 0.
      let total = 0;
      const outputLines: string[] = [];
      const toastParts: string[] = [];
      for (const key of run.selection.run) {
        const label = getTool(key).label;
        const result = run.counts.get(key);
        if (result === undefined) {
          continue;
        }
        // Count what's shown: a problem two tools reported counts once.
        const count = result < 0 ? result : store.count(key, folder.uri.fsPath).count;
        if (count === RUN_SUPERSEDED) {
          outputLines.push(`${label}: re-run separately (see its own result)`);
        } else if (count < 0) {
          outputLines.push(`${label}: not run (see output)`);
          toastParts.push(`${label} not run`);
        } else {
          total += count;
          outputLines.push(`${label}: ${pluralizeProblems(count)}`);
          toastParts.push(`${label} ${count}`);
        }
      }
      const notInstalled = run.selection.skipped
        .filter((s) => s.reason === 'not-installed')
        .map((s) => s.key);
      for (const skip of run.selection.skipped) {
        outputLines.push(
          `${getTool(skip.key).label}: skipped (${skip.reason === 'covered-by-knip' ? 'knip covers it' : 'not installed'})`
        );
      }

      // Full breakdown → output channel (multi-line survives there).
      output.appendLine('\n[Angular Code Quality] Scan completed.');
      for (const line of outputLines) {
        output.appendLine(`  ${line}`);
      }
      output.appendLine(`  Total: ${pluralizeProblems(total)}`);
      output.appendLine('See the Problems view (View → Problems) for details.');

      const missingNote =
        notInstalled.length > 0
          ? ` Not installed: ${notInstalled.map((k) => getTool(k).label).join(', ')}.`
          : '';
      const summaryText = `Angular Code Quality — scan completed: ${pluralizeProblems(total)} (${toastParts.join(', ')}).${missingNote}`;
      if (opts.background) {
        // Activation path: don't interrupt with a popup; the status-bar summary
        // already reflects the totals.
        vscode.window.setStatusBarMessage(summaryText, 5000);
        return;
      }
      // Concise single-line toast (VS Code collapses newlines in notifications).
      const actions = [total > 0 ? 'Show problems' : undefined, notInstalled.length > 0 ? 'Install missing' : undefined]
        .filter((a): a is string => Boolean(a));
      void vscode.window.showInformationMessage(summaryText, ...actions).then((choice) => {
        if (choice === 'Show problems') {
          void vscode.commands.executeCommand('workbench.actions.view.problems');
        } else if (choice === 'Install missing') {
          void installTools(notInstalled, folder);
        }
      });
    }
  );
}

/** vscode severity → the report's textual severity. */
function severityToText(severity: vscode.DiagnosticSeverity): IssueSeverity {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Hint:
      return 'hint';
    default:
      return 'info';
  }
}

/** Flatten this folder's current findings into serializable report findings (paths folder-relative). */
function gatherReportFindings(cwd: string): ReportFinding[] {
  const findings: ReportFinding[] = [];
  for (const key of TOOL_KEYS) {
    for (const issue of store.get(cwd, key)) {
      const shape = buildDiagnosticShape(issue, key);
      const rel = path.relative(cwd, shape.file) || shape.file;
      findings.push({
        tool: DIAGNOSTIC_SOURCES[key],
        file: rel.split(path.sep).join('/'),
        line: shape.startLine + 1,
        column: shape.startColumn + 1,
        severity: severityToText(shape.severityRank as vscode.DiagnosticSeverity),
        message: shape.message,
      });
    }
  }
  return findings;
}

/**
 * CI-parity export: run the selected checks, then write every current finding
 * for the folder (including any results already present from other tools) to
 * `angular-code-quality-report.json` in the folder root and open it. The JSON
 * is deterministic so it can be committed or diffed in CI.
 */
async function exportReport(): Promise<void> {
  const folder = await resolveFolder();
  if (!folder) {
    return;
  }
  const cwd = folder.uri.fsPath;
  const output = getOutputChannel(getConfig().revealOutput);
  if (!(await ensureChecksAvailable(folder, false))) {
    return;
  }

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Angular Code Quality: building report…',
      cancellable: true,
    },
    async (progress, token) => {
      const run = await runSelectedChecks(folder, progress, token);
      if (!run.completed) {
        return;
      }

      const findings = gatherReportFindings(cwd);
      const report = buildReport(findings, {
        version: extensionVersion,
        generatedAt: new Date().toISOString(),
      });
      const json = JSON.stringify(report, null, 2) + '\n';
      const reportUri = vscode.Uri.file(path.join(cwd, 'angular-code-quality-report.json'));
      try {
        await vscode.workspace.fs.writeFile(reportUri, Buffer.from(json, 'utf8'));
      } catch (err) {
        const message = `Angular Code Quality: could not write the report — ${
          err instanceof Error ? err.message : String(err)
        }`;
        output.appendLine(`\n${message}`);
        vscode.window.showErrorMessage(message);
        return;
      }

      output.appendLine(
        `\n[Angular Code Quality] Report written to ${reportUri.fsPath} (${report.summary.total} findings).`
      );
      const doc = await vscode.workspace.openTextDocument(reportUri);
      await vscode.window.showTextDocument(doc, { preview: false });
      vscode.window.showInformationMessage(
        `Angular Code Quality — report saved: ${pluralizeProblems(report.summary.total)} across ${
          Object.keys(report.summary.byTool).length
        } tool(s).`
      );
    }
  );
}

/**
 * Clear only the diagnostics this extension created. Because each collection is
 * owned by this extension, `.clear()` never touches diagnostics contributed by
 * TypeScript, the Angular Language Service, the ESLint extension, or anything else.
 */
function clearAllDiagnostics(): void {
  store.clearAll();
  runStatus.clear();
  updateCheckingContext();
  baselineHidden.clear();
  updateSummaryStatusBar();
  refreshHealthPanel();
  vscode.window.setStatusBarMessage('Angular Code Quality: cleared all results.', 3000);
}

// --- Baseline ---------------------------------------------------------------

/** Every current finding in a folder, keyed the way the baseline stores them. */
function gatherBaselineFindings(cwd: string): BaselineKey[] {
  const findings: BaselineKey[] = [];
  for (const key of TOOL_KEYS) {
    // Under every tool that reported it, so the file also works for one tool on its own.
    for (const issue of store.getReported(cwd, key)) {
      findings.push({ tool: key, file: relPosix(cwd, issue.file), message: issue.message });
    }
  }
  return findings;
}

/**
 * Run the selected checks without any filtering, record every finding in
 * `.angular-code-quality-baseline.json`, and hide them. From then on only new
 * findings show. Re-running it updates the baseline.
 */
async function createBaseline(): Promise<void> {
  const folder = await resolveFolder();
  if (!folder || !(await ensureChecksAvailable(folder, false))) {
    return;
  }
  const cwd = folder.uri.fsPath;

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Angular Code Quality: creating baseline…', cancellable: true },
    async (progress, token) => {
      unfilteredFolders.add(cwd);
      let run: ChecksRun;
      try {
        run = await runSelectedChecks(folder, progress, token);
      } finally {
        unfilteredFolders.delete(cwd);
      }
      if (!run.completed) {
        return;
      }
      const findings = gatherBaselineFindings(cwd);
      const baseline = buildBaseline(findings, new Date().toISOString());
      try {
        await vscode.workspace.fs.writeFile(baselineUri(cwd), Buffer.from(JSON.stringify(baseline, null, 2) + '\n', 'utf8'));
      } catch (err) {
        vscode.window.showErrorMessage(
          `Angular Code Quality: couldn't write ${BASELINE_FILE} — ${err instanceof Error ? err.message : String(err)}`
        );
        return;
      }
      const shown = TOOL_KEYS.reduce((sum, key) => sum + store.count(key, cwd).count, 0);
      // Everything current is now baselined: hide it.
      clearFolderDiagnostics(cwd, TOOL_KEYS);
      for (const key of TOOL_KEYS) {
        baselineHidden.delete(`${cwd}|${key}`);
      }
      updateViewDescription();
      const choice = await vscode.window.showInformationMessage(
        `Angular Code Quality: baseline saved — ${pluralizeProblems(shown)} hidden. From now on only new problems show. ` +
          `Commit ${BASELINE_FILE} to share it with your team.`,
        'Open baseline'
      );
      if (choice) {
        await vscode.window.showTextDocument(baselineUri(cwd));
      }
    }
  );
}

async function clearBaseline(): Promise<void> {
  const folder = await resolveFolder();
  if (!folder) {
    return;
  }
  const uri = baselineUri(folder.uri.fsPath);
  if (!(await pathExists(uri))) {
    vscode.window.showInformationMessage(`Angular Code Quality: there is no baseline (${BASELINE_FILE}) in ${folder.name}.`);
    return;
  }
  await vscode.workspace.fs.delete(uri);
  updateViewDescription();
  const choice = await vscode.window.showInformationMessage(
    'Angular Code Quality: baseline removed. Run the checks again to see every finding.',
    'Run all checks'
  );
  if (choice) {
    await runAllChecks();
  }
}

// --- Changed files only ------------------------------------------------------

async function toggleChangedFilesOnly(): Promise<void> {
  const config = vscode.workspace.getConfiguration('angularCodeQuality');
  const next = !config.get<boolean>('onlyChangedFiles', false);
  await config.update(
    'onlyChangedFiles',
    next,
    vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global
  );
  changedFilesCache.clear();
  const choice = await vscode.window.showInformationMessage(
    next
      ? 'Angular Code Quality: showing only problems in files changed in git. Run the checks again to apply.'
      : 'Angular Code Quality: showing problems in all files. Run the checks again to apply.',
    'Run all checks'
  );
  if (choice) {
    await runAllChecks();
  }
}

// --- Health report ------------------------------------------------------------

const HEALTH_HISTORY_PREFIX = 'angularCodeQuality.history:';
let healthPanel: vscode.WebviewPanel | undefined;
let healthPanelFolder: vscode.WorkspaceFolder | undefined;

function toolLabelForSource(source: string): string {
  return TOOLS.find((t) => DIAGNOSTIC_SOURCES[t.key] === source)?.label ?? source;
}

function healthHistory(cwd: string): HealthSnapshot[] {
  return extensionContext?.workspaceState.get<HealthSnapshot[]>(HEALTH_HISTORY_PREFIX + cwd) ?? [];
}

/** Remember this run's totals (after a completed "Run all checks") for the trend. */
async function recordHealthSnapshot(folder: vscode.WorkspaceFolder): Promise<void> {
  const cwd = folder.uri.fsPath;
  if (TOOL_KEYS.some((key) => changedFilesOnlyFindings.has(`${cwd}|${key}`))) {
    return; // Some findings cover only changed files: not a whole-project snapshot.
  }
  const snapshot = snapshotFindings(gatherReportFindings(cwd), new Date().toISOString(), toolLabelForSource);
  await extensionContext?.workspaceState.update(HEALTH_HISTORY_PREFIX + cwd, appendHistory(healthHistory(cwd), snapshot));
}

function buildHealthData(folder: vscode.WorkspaceFolder): HealthReportData {
  const cwd = folder.uri.fsPath;
  const findings = gatherReportFindings(cwd);
  const now = new Date().toISOString();
  const current = snapshotFindings(findings, now, toolLabelForSource);
  // The latest recorded run usually *is* the current state; compare against the one before it.
  let history = healthHistory(cwd);
  const last = history[history.length - 1];
  if (last && last.total === current.total && last.errors === current.errors) {
    history = history.slice(0, -1);
  }
  let suppressed = 0;
  for (const key of TOOL_KEYS) {
    suppressed += baselineHidden.get(`${cwd}|${key}`) ?? 0;
  }
  return {
    title: activeProjectByFolder.get(cwd) ?? folder.name,
    generatedAt: new Date(now).toLocaleString(),
    current,
    history,
    topFiles: topFiles(findings),
    baselineSuppressed: suppressed,
    changedFilesOnly: getConfig().onlyChangedFiles,
  };
}

function refreshHealthPanel(): void {
  if (healthPanel && healthPanelFolder) {
    healthPanel.webview.html = renderHealthHtml(buildHealthData(healthPanelFolder), {
      cspSource: healthPanel.webview.cspSource,
    });
  }
}

/** Show the health report (score, per-tool counts, trend, worst files) in an editor tab. */
async function showHealthReport(): Promise<void> {
  const folder = await resolveFolder();
  if (!folder) {
    return;
  }
  // Nothing has run yet this session: run the checks first so the numbers mean something.
  if (TOOL_KEYS.every((k) => (runStatus.get(k) ?? 'idle') === 'idle') && countAllFindings(folder.uri.fsPath) === 0) {
    await runAllChecks();
  }
  healthPanelFolder = folder;
  if (healthPanel) {
    healthPanel.reveal();
  } else {
    healthPanel = vscode.window.createWebviewPanel(
      'angularCodeQuality.health',
      'Code Health',
      vscode.ViewColumn.Active,
      { enableScripts: false, retainContextWhenHidden: false }
    );
    healthPanel.onDidDispose(() => {
      healthPanel = undefined;
      healthPanelFolder = undefined;
    });
  }
  healthPanel.title = `Code Health — ${activeProjectByFolder.get(folder.uri.fsPath) ?? folder.name}`;
  refreshHealthPanel();
}

/** Write the same report as a standalone HTML file (for sharing, or CI artifacts). */
async function exportHtmlReport(): Promise<void> {
  const folder = await resolveFolder();
  if (!folder) {
    return;
  }
  const uri = vscode.Uri.file(path.join(folder.uri.fsPath, 'angular-code-quality-report.html'));
  try {
    await vscode.workspace.fs.writeFile(uri, Buffer.from(renderHealthHtml(buildHealthData(folder)), 'utf8'));
  } catch (err) {
    vscode.window.showErrorMessage(
      `Angular Code Quality: couldn't write the HTML report — ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }
  const choice = await vscode.window.showInformationMessage(
    `Angular Code Quality: report saved to ${path.basename(uri.fsPath)}.`,
    'Open in browser'
  );
  if (choice) {
    await vscode.env.openExternal(uri);
  }
}

function countAllFindings(cwd: string): number {
  return TOOL_KEYS.reduce((sum, key) => sum + countDiagnostics(key, cwd).count, 0);
}

// --- Findings view ------------------------------------------------------------

const FINDINGS_VIEW_ID = 'angularCodeQuality.findings';
const FINDINGS_SCOPE_KEY = 'angularCodeQuality.findingsScope';

let findingsTree: FindingsTreeProvider | undefined;
let findingsView: vscode.TreeView<unknown> | undefined;
let findingsScope: FindingsScope = 'all';
let findingsData: Promise<FolderFindings[]> = Promise.resolve([]);
let findingsTimer: ReturnType<typeof setTimeout> | undefined;

/** Group every folder's findings by file, keeping only changed files in the "changes" scope. */
async function computeFindings(): Promise<FolderFindings[]> {
  const result: FolderFindings[] = [];
  let notGit = false;
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const cwd = folder.uri.fsPath;
    const findings: Finding[] = [];
    for (const tool of TOOL_KEYS) {
      for (const issue of store.get(cwd, tool)) {
        findings.push({ tool, issue });
      }
    }
    let changed: Set<string> | undefined;
    if (findingsScope === 'changes' && findings.length > 0) {
      changed = await getChangedFiles(cwd);
      notGit ||= changed === undefined;
    }
    result.push({ folder, groups: groupFindingsByFile(cwd, findings, { changed, caseInsensitive: CASE_INSENSITIVE_PATHS }) });
  }

  if (findingsView) {
    const total = result.reduce((sum, f) => sum + countFindings(f.groups), 0);
    const inScope = findingsScope === 'changes' ? ' in changed files' : '';
    findingsView.badge = total > 0 ? { value: total, tooltip: `${pluralizeProblems(total)}${inScope}` } : undefined;
    findingsView.description = findingsScope === 'changes' ? 'Changed files' : 'All files';
    findingsView.message = notGit
      ? "Not a git repository, so there are no changes to compare: showing every file's findings."
      : undefined;
  }
  return result;
}

/** Recompute the Findings view now; resolves with the new data. */
function refreshFindingsNow(): Promise<FolderFindings[]> {
  if (findingsTimer) {
    clearTimeout(findingsTimer);
    findingsTimer = undefined;
  }
  findingsData = computeFindings();
  findingsTree?.refresh();
  return findingsData;
}

/** Recompute the Findings view soon (coalesces bursts of store changes during a run). */
function scheduleFindingsRefresh(): void {
  if (findingsTimer) {
    clearTimeout(findingsTimer);
  }
  findingsTimer = setTimeout(() => {
    findingsTimer = undefined;
    void refreshFindingsNow();
  }, 150);
}

async function setFindingsScope(scope: FindingsScope): Promise<void> {
  findingsScope = scope;
  await vscode.commands.executeCommand('setContext', FINDINGS_SCOPE_KEY, scope);
  await extensionContext?.workspaceState.update(FINDINGS_SCOPE_KEY, scope);
  await refreshFindingsNow();
}

/**
 * "Check changes": run the selected checks, then show the findings in the files
 * changed in git (edited, staged, untracked, plus commits since
 * `changedFilesBase`), grouped by file in the Findings view.
 */
async function checkChanges(): Promise<void> {
  const folder = await resolveFolder();
  if (!folder) {
    return;
  }
  const cwd = folder.uri.fsPath;
  changedFilesCache.delete(cwd);
  const changed = await getChangedFiles(cwd);
  const changedPaths = await getChangedPaths(cwd);
  if (!changed) {
    const choice = await vscode.window.showWarningMessage(
      `Angular Code Quality: ${folder.name} isn't a git repository, so there are no changes to check.`,
      'Run all checks'
    );
    if (choice) {
      await runAllChecks();
    }
    return;
  }
  if (changed.size === 0) {
    const base = getConfig().changedFilesBase.trim();
    vscode.window.showInformationMessage(
      `Angular Code Quality: no changed files${base ? ` (compared with ${base})` : ''}. Edit a file, or run all checks.`
    );
    return;
  }
  if (!(await ensureChecksAvailable(folder, false))) {
    return;
  }
  const output = getOutputChannel(getConfig().revealOutput);
  output.appendLine(`\n[Angular Code Quality] Checking changes (${changed.size} changed file${changed.size === 1 ? '' : 's'})…`);
  await setFindingsScope('changes');

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Angular Code Quality: checking changes…', cancellable: true },
    async (progress, token) => {
      const run = await runSelectedChecks(folder, progress, token, changedPaths);
      if (run.superseded) {
        return;
      }
      if (!run.completed) {
        vscode.window.showWarningMessage('Angular Code Quality — check canceled (partial results).');
        return;
      }
      await recordHealthSnapshot(folder);
      refreshHealthPanel();

      const data = await refreshFindingsNow();
      const groups = data.find((f) => f.folder.uri.toString() === folder.uri.toString())?.groups ?? [];
      const notRun = run.selection.run.filter((k) => {
        const count = run.counts.get(k);
        return count !== undefined && count < 0 && count !== RUN_SUPERSEDED;
      });
      const notRunNote = notRun.length > 0 ? ` Not run: ${notRun.map((k) => getTool(k).label).join(', ')} (see output).` : '';
      const summary =
        groups.length > 0
          ? `Angular Code Quality — ${describeGroups(groups)} you changed.${notRunNote}`
          : `Angular Code Quality — no problems in your changed files.${notRunNote}`;
      output.appendLine(`[Angular Code Quality] ${summary.replace('Angular Code Quality — ', '')}`);
      if (groups.length > 0) {
        void vscode.commands.executeCommand(`${FINDINGS_VIEW_ID}.focus`);
      }
      void vscode.window.showInformationMessage(summary);
    }
  );
}

/** The Findings tree's click target: [uri, startLine, startColumn, endLine?, endColumn?] (0-based). */
async function openFindingCommand(...args: unknown[]): Promise<void> {
  const [uri, startLine, startColumn, endLine, endColumn] = args;
  const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  if (!(uri instanceof vscode.Uri) || !isNum(startLine) || !isNum(startColumn)) {
    return;
  }
  try {
    await openFinding(
      uri,
      startLine,
      startColumn,
      isNum(endLine) ? endLine : startLine,
      isNum(endColumn) ? endColumn : startColumn
    );
  } catch (err) {
    vscode.window.showErrorMessage(`Angular Code Quality: couldn't open ${uri.fsPath}: ${String(err)}`);
  }
}

// --- Run on save ------------------------------------------------------------

/** Coalesce rapid saves (e.g. Save All, formatters re-saving) into one run. */
const RUN_ON_SAVE_DEBOUNCE_MS = 800;
let runOnSaveTimer: ReturnType<typeof setTimeout> | undefined;
/** Pending tools per workspace folder (keyed by folder URI). */
const pendingRunOnSave = new Map<string, { folder: vscode.WorkspaceFolder; tools: Set<ToolKey> }>();

async function flushRunOnSave(): Promise<void> {
  runOnSaveTimer = undefined;
  const batches = [...pendingRunOnSave.values()];
  pendingRunOnSave.clear();
  // Run sequentially so several tools don't contend for the same package manager.
  for (const { folder, tools } of batches) {
    for (const tool of tools) {
      await TOOL_RUNNERS[tool]({ folder, quiet: true });
    }
  }
}

/** Queue the given tools for `folder` and (re)start the debounce window. */
function scheduleRunOnSave(folder: vscode.WorkspaceFolder, tools: ToolKey[]): void {
  const key = folder.uri.toString();
  const pending = pendingRunOnSave.get(key) ?? { folder, tools: new Set<ToolKey>() };
  for (const tool of tools) {
    pending.tools.add(tool);
  }
  pendingRunOnSave.set(key, pending);
  if (runOnSaveTimer) {
    clearTimeout(runOnSaveTimer);
  }
  runOnSaveTimer = setTimeout(() => void flushRunOnSave(), RUN_ON_SAVE_DEBOUNCE_MS);
}

function handleDidSave(document: vscode.TextDocument): void {
  if (!getConfig().runOnSave || document.uri.scheme !== 'file') {
    return;
  }
  // Only react to files inside a workspace folder; run in *that* folder.
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (!folder) {
    return;
  }
  // Only re-run tools that "Run all checks" would run here, so a save never
  // triggers a tool that isn't installed or that the user turned off.
  const enabled = new Set(checkSelectionFor(folder.uri.fsPath).run);
  const tools = toolsForSavedFile(document.uri.fsPath).filter((t) => enabled.has(t));
  if (tools.length > 0) {
    scheduleRunOnSave(folder, tools);
  }
}

// --- Quick fixes ------------------------------------------------------------

const REMOVE_UNUSED_DEPENDENCY_COMMAND = 'angularCodeQualityToolkit.removeUnusedDependency';

/**
 * Offers a "Remove unused dependency" quick fix on each depcheck
 * "Unused dependency: <name>" diagnostic in a package.json. The heavy lifting
 * (editing the file) runs in the bound command so the pure removal logic stays
 * unit-tested in codeActions.ts.
 */
class UnusedDependencyCodeActionProvider implements vscode.CodeActionProvider {
  static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      const fromDepcheck = diagnostic.source === DIAGNOSTIC_SOURCES.depcheck;
      if (!fromDepcheck && diagnostic.source !== DIAGNOSTIC_SOURCES.knip) {
        continue;
      }
      const depName = dependencyNameFromMessage(diagnostic.message);
      if (!depName) {
        continue;
      }
      const action = new vscode.CodeAction(
        `Remove unused dependency "${depName}"`,
        vscode.CodeActionKind.QuickFix
      );
      action.diagnostics = [diagnostic];
      action.isPreferred = true;
      action.command = {
        command: REMOVE_UNUSED_DEPENDENCY_COMMAND,
        title: 'Remove unused dependency',
        arguments: [document.uri, depName],
      };
      actions.push(action);

      // depcheck false positives (packages used only via config or CLI) can be
      // silenced with the existing ignore setting.
      if (fromDepcheck) {
        const ignore = new vscode.CodeAction(
          `Ignore "${depName}" in depcheck results`,
          vscode.CodeActionKind.QuickFix
        );
        ignore.diagnostics = [diagnostic];
        ignore.command = {
          command: IGNORE_DEPENDENCY_COMMAND,
          title: 'Ignore dependency',
          arguments: [document.uri, depName],
        };
        actions.push(ignore);
      }
    }
    return actions;
  }
}

/**
 * Command bound to the quick fix: remove `depName` from the package.json at
 * `uri` and drop the matching depcheck diagnostic so it disappears immediately.
 */
async function removeUnusedDependency(uri: vscode.Uri, depName: string): Promise<void> {
  let document: vscode.TextDocument;
  try {
    document = await vscode.workspace.openTextDocument(uri);
  } catch {
    void vscode.window.showErrorMessage(`Could not open ${uri.fsPath} to remove "${depName}".`);
    return;
  }

  const updated = removeDependencyFromPackageJson(document.getText(), depName);
  if (updated === undefined) {
    void vscode.window.showWarningMessage(
      `Couldn't remove "${depName}" automatically — edit package.json by hand (it may appear more than once).`
    );
    return;
  }

  const edit = new vscode.WorkspaceEdit();
  const fullRange = new vscode.Range(
    document.positionAt(0),
    document.positionAt(document.getText().length)
  );
  edit.replace(uri, fullRange, updated);
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    void vscode.window.showErrorMessage(`Failed to update ${uri.fsPath}.`);
    return;
  }

  dropDependencyFinding(uri, depName);
}

function isSameFile(file: string, uri: vscode.Uri): boolean {
  return pathKey(file, CASE_INSENSITIVE_PATHS) === pathKey(uri.fsPath, CASE_INSENSITIVE_PATHS);
}

/** Drop the depcheck/knip "unused dependency" finding so it clears without waiting for the next run. */
function dropDependencyFinding(uri: vscode.Uri, depName: string): void {
  const expected = `${UNUSED_DEPENDENCY_PREFIX}${depName}`;
  store.removeWhere(['depcheck', 'knip'], (i) => i.message === expected && isSameFile(i.file, uri));
  updateSummaryStatusBar();
}

const IGNORE_DEPENDENCY_COMMAND = 'angularCodeQualityToolkit.ignoreDependency';

/** Quick fix: add the package to `angularCodeQuality.depcheck.ignores` (workspace settings). */
async function ignoreDependency(uri: vscode.Uri, depName: string): Promise<void> {
  const config = vscode.workspace.getConfiguration('angularCodeQuality', uri);
  const current = config.get<string[]>('depcheck.ignores', []);
  await config.update(
    'depcheck.ignores',
    addIgnorePattern(current, depName),
    vscode.ConfigurationTarget.Workspace
  );
  const expected = `${UNUSED_DEPENDENCY_PREFIX}${depName}`;
  store.removeWhere(['depcheck'], (i) => i.message === expected && isSameFile(i.file, uri));
  updateSummaryStatusBar();
  vscode.window.setStatusBarMessage(`Angular Code Quality: depcheck will ignore "${depName}".`, 4000);
}

const DELETE_UNUSED_FILE_COMMAND = 'angularCodeQualityToolkit.deleteUnusedFile';

/** Offers "Delete unused file" on knip's "Unused file" findings. */
class UnusedFileCodeActionProvider implements vscode.CodeActionProvider {
  static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const diagnostic = context.diagnostics.find(
      (d) => d.source === DIAGNOSTIC_SOURCES.knip && d.message === UNUSED_FILE_MESSAGE
    );
    if (!diagnostic) {
      return [];
    }
    const action = new vscode.CodeAction(
      `Delete unused file "${path.basename(document.uri.fsPath)}"`,
      vscode.CodeActionKind.QuickFix
    );
    action.diagnostics = [diagnostic];
    action.command = { command: DELETE_UNUSED_FILE_COMMAND, title: 'Delete unused file', arguments: [document.uri] };
    return [action];
  }
}

/** Quick fix: move an unused file to the trash (after confirming) and drop its findings. */
async function deleteUnusedFile(uri: vscode.Uri): Promise<void> {
  const name = path.basename(uri.fsPath);
  const choice = await vscode.window.showWarningMessage(
    `Delete "${name}"? knip found no references to it. It will be moved to the trash, so you can restore it.`,
    { modal: true },
    'Move to Trash'
  );
  if (choice !== 'Move to Trash') {
    return;
  }
  try {
    await vscode.workspace.fs.delete(uri, { useTrash: true });
  } catch (err) {
    void vscode.window.showErrorMessage(
      `Couldn't delete ${name}: ${err instanceof Error ? err.message : String(err)}`
    );
    return;
  }
  store.removeFile(uri.fsPath, TOOL_KEYS);
  updateSummaryStatusBar();
}

const FIX_FILE_COMMAND = 'angularCodeQualityToolkit.fixFile';
/** Tools whose findings can be auto-fixed one file at a time. */
const FILE_FIXABLE: readonly FileFixToolKey[] = ['eslint', 'angular-template', 'stylelint'];

/** Offers "Fix all auto-fixable … problems in this file" on ESLint / stylelint findings. */
class FixFileCodeActionProvider implements vscode.CodeActionProvider {
  static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const key of FILE_FIXABLE) {
      const diagnostics = context.diagnostics.filter((d) => d.source === DIAGNOSTIC_SOURCES[key]);
      if (diagnostics.length === 0) {
        continue;
      }
      const label = key === 'stylelint' ? 'stylelint' : 'ESLint';
      const action = new vscode.CodeAction(
        `Fix all auto-fixable ${label} problems in this file`,
        vscode.CodeActionKind.QuickFix
      );
      action.diagnostics = diagnostics;
      action.command = { command: FIX_FILE_COMMAND, title: 'Fix file', arguments: [document.uri, key] };
      actions.push(action);
    }
    return actions;
  }
}

/**
 * Run `eslint --fix` / `stylelint --fix` on one file and replace that file's
 * findings with what's left (the tools print the remaining problems after
 * fixing). Much faster than a whole-project `--fix` when you're on one file.
 */
async function fixFile(uri: vscode.Uri, key: ToolKey): Promise<void> {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder || !(FILE_FIXABLE as readonly ToolKey[]).includes(key)) {
    return;
  }
  const document = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
  if (document?.isDirty) {
    await document.save();
  }
  const cwd = folder.uri.fsPath;
  const isStyle = key === 'stylelint';
  const toolForInstall: ToolKey = isStyle ? 'stylelint' : 'eslint';
  if (detectToolInstall(cwd, toolForInstall) === 'missing') {
    notifyToolMissing(toolForInstall, folder, false);
    return;
  }
  const pm = await resolvePackageManager(cwd);
  const fixPlan = fileFixPlan(key as FileFixToolKey, cwd, pm, path.relative(cwd, uri.fsPath));
  const output = getOutputChannel(getConfig().revealOutput);
  output.appendLine(`
> ${fixPlan.command}`);

  // Results only land if no full scan of this tool started meanwhile (that one is fresher).
  const ticket = store.peekScan(cwd, key);
  // ESLint and Templates can both list this file's template problems. The fix
  // reports what's left for the whole file, so it updates both.
  const sibling = templateSibling(key);
  const siblingTicket = sibling && store.peekScan(cwd, sibling);
  const name = path.basename(uri.fsPath);
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: `Angular Code Quality: fixing ${name}…` },
    () => spawnCommand(fixPlan.command, cwd, { onOutput: (chunk) => output.append(chunk), env: fixPlan.env })
  );

  if (isToolMissing(result)) {
    notifyToolMissing(toolForInstall, folder, false);
    return;
  }
  const issues = parseToolOutput(result, fixPlan.parse).issues.filter((i) => isSameFile(i.file, uri));
  if (issues.length === 0 && result.code !== 0 && result.code !== null) {
    notifyToolFailed(key, `Angular Code Quality — couldn't fix ${name} (exit code ${result.code}). See the output channel.`, false);
    return;
  }

  const filtered = await filterIssues(folder, key, issues);
  store.commitFile(ticket, uri.fsPath, filtered.kept);
  if (siblingTicket && store.getReported(cwd, siblingTicket.tool).some((i) => isSameFile(i.file, uri))) {
    store.commitFile(siblingTicket, uri.fsPath, (await filterIssues(folder, siblingTicket.tool, issues)).kept);
  }
  updateSummaryStatusBar();
  vscode.window.setStatusBarMessage(
    `Angular Code Quality: fixed ${name} — ${pluralizeProblems(filtered.kept.length)} left.`,
    5000
  );
}

const REMOVE_UNUSED_EXPORT_COMMAND = 'angularCodeQualityToolkit.removeUnusedExport';

/**
 * Offers a "Remove export keyword" quick fix on each ts-prune "Unused export"
 * diagnostic whose declaration line is a safely-demotable form. The transform
 * itself lives (and is unit-tested) in codeActions.ts; here we only decide
 * whether to offer it, based on the current text of the diagnostic's line.
 */
class UnusedExportCodeActionProvider implements vscode.CodeActionProvider {
  static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];
    for (const diagnostic of context.diagnostics) {
      const fromTsPrune = diagnostic.source === DIAGNOSTIC_SOURCES['ts-prune'];
      const fromKnip =
        diagnostic.source === DIAGNOSTIC_SOURCES.knip &&
        (diagnostic.message.startsWith(UNUSED_EXPORT_PREFIX) || diagnostic.message.startsWith('Unused type: '));
      if (!fromTsPrune && !fromKnip) {
        continue;
      }
      const lineNo = diagnostic.range.start.line;
      if (lineNo >= document.lineCount) {
        continue;
      }
      const lineText = document.lineAt(lineNo).text;
      if (removeExportKeywordFromLine(lineText) === undefined) {
        continue;
      }
      const action = new vscode.CodeAction(
        'Remove export keyword (keep as file-private)',
        vscode.CodeActionKind.QuickFix
      );
      action.diagnostics = [diagnostic];
      action.command = {
        command: REMOVE_UNUSED_EXPORT_COMMAND,
        title: 'Remove export keyword',
        arguments: [document.uri, lineNo],
      };
      actions.push(action);
    }
    return actions;
  }
}

/**
 * Command bound to the quick fix: strip the `export` keyword from `lineNo` of
 * the document at `uri`, then drop the ts-prune diagnostic on that line so it
 * clears immediately. Recomputes the transform against the live text so it stays
 * correct even if the line moved since the diagnostic was produced.
 */
async function removeUnusedExport(uri: vscode.Uri, lineNo: number): Promise<void> {
  let document: vscode.TextDocument;
  try {
    document = await vscode.workspace.openTextDocument(uri);
  } catch {
    void vscode.window.showErrorMessage(`Could not open ${uri.fsPath} to remove the export.`);
    return;
  }
  if (lineNo < 0 || lineNo >= document.lineCount) {
    return;
  }

  const line = document.lineAt(lineNo);
  const updated = removeExportKeywordFromLine(line.text);
  if (updated === undefined) {
    void vscode.window.showWarningMessage(
      "Couldn't remove the export automatically — this isn't a simple declaration. Edit it by hand."
    );
    return;
  }

  const edit = new vscode.WorkspaceEdit();
  edit.replace(uri, line.range, updated);
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    void vscode.window.showErrorMessage(`Failed to update ${uri.fsPath}.`);
    return;
  }

  store.removeWhere(['ts-prune'], (i) => isSameFile(i.file, uri) && Math.max(0, i.line) === lineNo);
  store.removeWhere(
    ['knip'],
    (i) => isSameFile(i.file, uri) && Math.max(0, i.line) === lineNo && i.message !== UNUSED_FILE_MESSAGE
  );
  updateSummaryStatusBar();
}

// --- Activation -------------------------------------------------------------

/** Accepts a ToolKey from a tree item / command argument; ignores anything else. */
function asToolKey(arg: unknown): ToolKey | undefined {
  return isToolKey(arg) ? arg : undefined;
}

export function activate(context: vscode.ExtensionContext): void {
  extensionContext = context;
  extensionVersion =
    (context.extension?.packageJSON as { version?: string } | undefined)?.version ?? extensionVersion;

  for (const key of TOOL_KEYS) {
    const collection = vscode.languages.createDiagnosticCollection(`${DIAGNOSTIC_SOURCE}: ${key}`);
    collections.set(key, collection);
    context.subscriptions.push(collection);
  }
  // Every change to the findings (a run, a quick fix, a clear) flows to the
  // Problems panel, the status bar, the sidebar and an open health report.
  context.subscriptions.push(
    store.onDidChange((change) => {
      for (const tool of change.tools) {
        syncCollection(tool);
      }
      updateSummaryStatusBar();
      scheduleFindingsRefresh();
    })
  );

  projectStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  projectStatusBar.command = 'angularCodeQualityToolkit.selectProject';
  context.subscriptions.push(projectStatusBar);

  // Problem-count summary, just right of the project item. Hidden until the first
  // run populates it; clicking opens the Problems panel.
  summaryStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 89);
  summaryStatusBar.command = 'workbench.actions.view.problems';
  context.subscriptions.push(summaryStatusBar);

  // Sidebar: the "Tools" tree in the Code Quality activity-bar container.
  toolsTree = new ToolsTreeProvider(toolViewState);
  toolsView = vscode.window.createTreeView('angularCodeQuality.tools', {
    treeDataProvider: toolsTree,
  });
  context.subscriptions.push(toolsTree, toolsView);

  // Sidebar: the "Findings" tree — problems grouped by file, click to open the line.
  findingsScope = context.workspaceState.get<FindingsScope>(FINDINGS_SCOPE_KEY) === 'changes' ? 'changes' : 'all';
  void vscode.commands.executeCommand('setContext', FINDINGS_SCOPE_KEY, findingsScope);
  findingsTree = new FindingsTreeProvider(() => findingsData);
  findingsView = vscode.window.createTreeView(FINDINGS_VIEW_ID, {
    treeDataProvider: findingsTree,
    showCollapseAll: true,
  }) as vscode.TreeView<unknown>;
  context.subscriptions.push(findingsTree, findingsView);
  void refreshFindingsNow();

  // MCP: the bundled server for AI tools (provider on VS Code 1.101+, launcher copy kept current).
  const aiConnect = new AiConnect(context, (message) => getOutputChannel(false).appendLine(`\n[Angular Code Quality] ${message}`));
  context.subscriptions.push(aiConnect);

  const cmd = (id: string, fn: (...args: unknown[]) => unknown): vscode.Disposable =>
    vscode.commands.registerCommand(`angularCodeQualityToolkit.${id}`, fn);

  context.subscriptions.push(
    cmd('runDepcheck', () => runSingleTool('depcheck')),
    cmd('runTsPrune', () => runSingleTool('ts-prune')),
    cmd('runEslint', () => runSingleTool('eslint')),
    cmd('runStylelint', () => runSingleTool('stylelint')),
    cmd('runKnip', () => runSingleTool('knip')),
    cmd('runTemplateLint', () => runSingleTool('angular-template')),
    cmd('runMadge', () => runSingleTool('madge')),
    cmd('runAngularChecks', () => runSingleTool('angular')),
    cmd('createBaseline', () => createBaseline()),
    cmd('clearBaseline', () => clearBaseline()),
    cmd('toggleChangedFilesOnly', () => toggleChangedFilesOnly()),
    cmd('showHealthReport', () => showHealthReport()),
    cmd('exportHtmlReport', () => exportHtmlReport()),
    cmd('ignoreDependency', (uri: unknown, name: unknown) =>
      uri instanceof vscode.Uri && typeof name === 'string' ? ignoreDependency(uri, name) : undefined
    ),
    cmd('deleteUnusedFile', (uri: unknown) => (uri instanceof vscode.Uri ? deleteUnusedFile(uri) : undefined)),
    cmd('fixFile', (uri: unknown, key: unknown) => {
      const tool = asToolKey(key);
      return uri instanceof vscode.Uri && tool ? fixFile(uri, tool) : undefined;
    }),
    cmd('exportReport', () => exportReport()),
    cmd('fixEslint', () => fixTool('eslint')),
    cmd('fixStylelint', () => fixTool('stylelint')),
    cmd('addEslintToAngular', () => addEslintToAngular()),
    cmd('runAllChecks', () => runAllChecks()),
    cmd('checkChanges', () => checkChanges()),
    cmd('connectAiTools', async () => aiConnect.connect(await resolveFolder())),
    // Internal (not in package.json): MCP connection details, for diagnostics and tests.
    cmd('mcpInfo', () => aiConnect.info()),
    cmd('openFinding', openFindingCommand),
    cmd('findingsShowChanges', () => setFindingsScope('changes')),
    cmd('findingsShowAll', () => setFindingsScope('all')),
    cmd('findingsRefresh', () => {
      changedFilesCache.clear();
      return refreshFindingsNow();
    }),
    cmd('clearDiagnostics', () => clearAllDiagnostics()),
    cmd('selectProject', () => selectAngularProject()),
    cmd('setupTools', () => setupTools()),
    cmd('openSettings', () => openSettings()),
    cmd('openWalkthrough', () => openWalkthrough()),
    cmd('refreshTools', () => {
      refreshInstallStates();
      updateSummaryStatusBar();
    }),
    // Sidebar row actions (argument: the row's ToolKey).
    vscode.commands.registerCommand(RUN_TOOL_COMMAND, (key: unknown) => {
      const tool = asToolKey(key);
      return tool ? runSingleTool(tool) : undefined;
    }),
    vscode.commands.registerCommand(INSTALL_TOOL_COMMAND, (key: unknown) => {
      const tool = asToolKey(key);
      if (tool === 'eslint') {
        return addEslintToAngular();
      }
      return tool ? installTools([tool]) : undefined;
    }),
    cmd('fixTool', (key: unknown) => {
      const tool = asToolKey(key);
      return tool ? fixTool(tool) : undefined;
    }),
    vscode.commands.registerCommand(
      REMOVE_UNUSED_DEPENDENCY_COMMAND,
      (uri: vscode.Uri, depName: string) => removeUnusedDependency(uri, depName)
    ),
    vscode.commands.registerCommand(
      REMOVE_UNUSED_EXPORT_COMMAND,
      (uri: vscode.Uri, lineNo: number) => removeUnusedExport(uri, lineNo)
    ),
    // Quick fix: "Remove unused dependency" on depcheck findings in package.json.
    vscode.languages.registerCodeActionsProvider(
      { pattern: '**/package.json' },
      new UnusedDependencyCodeActionProvider(),
      { providedCodeActionKinds: UnusedDependencyCodeActionProvider.providedCodeActionKinds }
    ),
    // Quick fix: "Remove export keyword" on ts-prune findings in .ts files.
    vscode.languages.registerCodeActionsProvider(
      { pattern: '**/*.ts' },
      new UnusedExportCodeActionProvider(),
      { providedCodeActionKinds: UnusedExportCodeActionProvider.providedCodeActionKinds }
    ),
    // Quick fix: "Delete unused file" on knip findings (any file type).
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      new UnusedFileCodeActionProvider(),
      { providedCodeActionKinds: UnusedFileCodeActionProvider.providedCodeActionKinds }
    ),
    // Quick fix: "Fix all auto-fixable … problems in this file" on ESLint / stylelint findings.
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      new FixFileCodeActionProvider(),
      { providedCodeActionKinds: FixFileCodeActionProvider.providedCodeActionKinds }
    ),
    // Run-on-save: re-run the relevant tool(s) when a file is saved (opt-in).
    vscode.workspace.onDidSaveTextDocument(handleDidSave),
    // A save can add a file to (or drop it from) the changed set.
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (findingsScope === 'changes') {
        const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
        if (folder) {
          changedFilesCache.delete(folder.uri.fsPath);
        }
        scheduleFindingsRefresh();
      }
    }),
    // Commits / checkouts made outside the editor: re-check when the window regains focus.
    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused && findingsScope === 'changes') {
        changedFilesCache.clear();
        scheduleFindingsRefresh();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => scheduleFindingsRefresh()),
    // Multi-root: the sidebar follows the folder of the file being edited.
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const folder = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
      if (folder) {
        setCurrentFolder(folder);
      }
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('angularCodeQuality')) {
        changedFilesCache.clear();
        toolsTree?.refresh();
        updateViewDescription();
        scheduleFindingsRefresh();
      }
    })
  );

  // Installs (from our terminal or the user's) change package.json / node_modules;
  // re-detect the tools shortly after so the sidebar updates by itself.
  let installRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleInstallRefresh = (): void => {
    if (installRefreshTimer) {
      clearTimeout(installRefreshTimer);
    }
    installRefreshTimer = setTimeout(() => {
      refreshInstallStates();
      updateViewDescription();
    }, 1500);
  };
  const watcher = vscode.workspace.createFileSystemWatcher(
    `**/{package.json,${BASELINE_FILE},node_modules/.package-lock.json,node_modules/.modules.yaml,node_modules/.yarn-state.yml}`
  );
  context.subscriptions.push(
    watcher,
    watcher.onDidChange(scheduleInstallRefresh),
    watcher.onDidCreate(scheduleInstallRefresh),
    watcher.onDidDelete(scheduleInstallRefresh),
    vscode.window.onDidCloseTerminal((t) => {
      if (t.name === INSTALL_TERMINAL_NAME || t.name === 'Angular Code Quality: Add ESLint') {
        scheduleInstallRefresh();
      }
    }),
    { dispose: () => installRefreshTimer && clearTimeout(installRefreshTimer) }
  );

  // Initial state: pick the folder, show its project and tools, then (opt-in)
  // run all checks and (once per workspace) offer to install missing tools.
  void (async () => {
    const folder = await resolveFolder({ quiet: true });
    if (!folder) {
      return;
    }
    if (getConfig().runOnActivation) {
      void runAllChecks({ background: true });
    }
    await maybePromptSetup(folder);
  })();
}

export function deactivate(): void {
  if (runOnSaveTimer) {
    clearTimeout(runOnSaveTimer);
    runOnSaveTimer = undefined;
  }
  pendingRunOnSave.clear();
  runRegistry.cancelAll();
  healthPanel?.dispose();
  healthPanel = undefined;
  changedFilesCache.clear();
  baselineHidden.clear();
  outputChannel?.dispose();
  projectStatusBar?.dispose();
  projectStatusBar = undefined;
  summaryStatusBar?.dispose();
  summaryStatusBar = undefined;
  for (const collection of collections.values()) {
    collection.dispose();
  }
  collections.clear();
  store.clearAll();
  activeProjectByFolder.clear();
  runStatus.clear();
  installStates.clear();
  currentFolder = undefined;
  toolsTree = undefined;
  if (findingsTimer) {
    clearTimeout(findingsTimer);
    findingsTimer = undefined;
  }
  findingsTree = undefined;
  findingsView = undefined;
  toolsView = undefined;
  extensionContext = undefined;
}
