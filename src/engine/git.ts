import { execFile } from 'child_process';
import * as path from 'path';
import { changedFilesGitCommands, parseGitPaths } from '../changedFiles';

/**
 * The git side of "changed files": which files are edited, staged or untracked,
 * plus (with a base ref) everything committed on the branch since it forked.
 * Shared by the sidebar (extension.ts) and the MCP server, so both see the same
 * set. No vscode import.
 */

export interface GitRun {
  stdout?: string;
  /** The git executable itself couldn't be started (not installed / not on PATH). */
  missing?: boolean;
}

export type GitRunner = (args: string[], cwd: string) => Promise<GitRun>;

/** Run git; never rejects. `stdout` is undefined when the command failed. */
export const runGit: GitRunner = (args, cwd) =>
  new Promise((resolve) => {
    execFile('git', args, { cwd, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
      if (err) {
        resolve({ missing: (err as NodeJS.ErrnoException).code === 'ENOENT' });
      } else {
        resolve({ stdout });
      }
    });
  });

export interface ChangedFiles {
  /** The repository root. */
  root: string;
  /** Absolute paths of the changed files (may include files outside the folder). */
  files: string[];
  /** The base ref that was asked for ('' when none). */
  baseRef: string;
  /** A base ref was given but git couldn't diff against it (typo, not fetched…). */
  badBase: boolean;
}

export type ChangedFilesLookup =
  | { ok: true; changes: ChangedFiles }
  | { ok: false; reason: 'git-missing' | 'not-a-repo'; message: string };

/**
 * Look up the changed files for `cwd`: working tree and index vs HEAD, untracked
 * (non-ignored) files, and with `baseRef` the commits since it forked. A bad base
 * ref doesn't fail the lookup (the other changes still count); it is flagged in
 * `badBase` so callers can say so.
 */
export async function lookupChangedFiles(
  cwd: string,
  baseRef: string,
  git: GitRunner = runGit
): Promise<ChangedFilesLookup> {
  // --show-cdup ("../../", or "" at the root) rather than --show-toplevel: git
  // spells the top level its own way (long name for a Windows 8.3 short path,
  // symlinks and subst drives resolved), and the changed files must use the
  // same spelling as `cwd`, or they won't match the findings' paths.
  const top = await git(['rev-parse', '--show-toplevel', '--show-cdup'], cwd);
  if (top.missing) {
    return { ok: false, reason: 'git-missing', message: 'Git is not installed or not on the PATH.' };
  }
  const [toplevel, cdup = ''] = (top.stdout ?? '').split(/\r?\n/);
  if (!toplevel?.trim()) {
    return { ok: false, reason: 'not-a-repo', message: `${cwd} is not inside a git repository.` };
  }
  const root = path.resolve(cwd, cdup.trim() || '.');
  const base = baseRef.trim();
  const commands = changedFilesGitCommands(base);
  const outputs = await Promise.all(commands.map((args) => git(args, cwd)));
  const files = new Set<string>();
  for (const out of outputs) {
    for (const file of parseGitPaths(out.stdout ?? '', root)) {
      files.add(file);
    }
  }
  return {
    ok: true,
    changes: { root, files: [...files], baseRef: base, badBase: Boolean(base) && outputs[2]?.stdout === undefined },
  };
}
