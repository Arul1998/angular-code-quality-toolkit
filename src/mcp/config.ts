import { FormattingOptions, ParseError, applyEdits, format, modify, parse as parseJsonc } from 'jsonc-parser';
import { LAUNCHER_PATH_VARIABLE } from './launcher';

/**
 * Writing the MCP server into an AI tool's config file without disturbing what
 * is already there: other servers, comments and formatting are kept (edits go
 * through jsonc-parser). No vscode import.
 */

export const MCP_SERVER_NAME = 'angular-code-quality';

export type ConfigTarget = 'cursor' | 'vscode';

/** Project-relative config file per target. */
export const CONFIG_FILES: Record<ConfigTarget, string> = {
  cursor: '.cursor/mcp.json',
  vscode: '.vscode/mcp.json',
};

/** The key holding the servers: Cursor uses `mcpServers`, VS Code `servers`. */
const SERVERS_KEY: Record<ConfigTarget, string> = { cursor: 'mcpServers', vscode: 'servers' };

/**
 * The server entry. Only editor variables, no absolute paths, so the file can be
 * committed: `${userHome}` is each person's home folder, `${workspaceFolder}`
 * the project.
 */
export function serverEntry(target: ConfigTarget): Record<string, unknown> {
  const entry = {
    command: 'node',
    args: [LAUNCHER_PATH_VARIABLE, '--workspace', '${workspaceFolder}'],
  };
  return target === 'vscode' ? { type: 'stdio', ...entry } : entry;
}

export type MergeResult =
  | { ok: true; text: string; status: 'added' | 'replaced' | 'unchanged'; otherServers: string[] }
  | { ok: false; error: string };

function detectFormatting(text: string): FormattingOptions {
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? '  ';
  return {
    insertSpaces: !indent.includes('\t'),
    tabSize: indent.includes('\t') ? 1 : indent.length,
    eol: text.includes('\r\n') ? '\r\n' : '\n',
  };
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Add (or update) our server in `existing` (the file's current text; undefined
 * when the file doesn't exist). Refuses files that aren't a JSON object, rather
 * than overwriting them.
 */
export function mergeServerConfig(existing: string | undefined, target: ConfigTarget): MergeResult {
  const key = SERVERS_KEY[target];
  const entry = serverEntry(target);
  const text = existing && existing.trim() ? existing : '{}';
  const errors: ParseError[] = [];
  const data = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: `${CONFIG_FILES[target]} isn't valid JSON, so it was left alone. Fix it and try again.` };
  }
  const servers = (data as Record<string, unknown>)[key];
  if (servers !== undefined && (servers === null || typeof servers !== 'object' || Array.isArray(servers))) {
    return { ok: false, error: `"${key}" in ${CONFIG_FILES[target]} isn't an object, so the file was left alone.` };
  }
  const current = (servers as Record<string, unknown> | undefined)?.[MCP_SERVER_NAME];
  const otherServers = Object.keys((servers as Record<string, unknown> | undefined) ?? {}).filter((n) => n !== MCP_SERVER_NAME);
  if (current !== undefined && sameJson(current, entry)) {
    return { ok: true, text: existing ?? '', status: 'unchanged', otherServers };
  }
  const formatting = detectFormatting(text);
  if (Object.keys(data).length === 0 && !/\/[/*]/.test(text)) {
    // New (or empty) file: write it out cleanly.
    const fresh = JSON.stringify({ [key]: { [MCP_SERVER_NAME]: entry } }, null, 2).replace(/\n/g, formatting.eol ?? '\n');
    return { ok: true, text: fresh + (formatting.eol ?? '\n'), status: 'added', otherServers };
  }
  // Insert without formatting, then format only the inserted text, so the rest
  // of the file (other servers, comments) keeps its exact layout.
  const edits = modify(text, [key, MCP_SERVER_NAME], entry, {});
  let next = applyEdits(text, edits);
  for (const edit of [...edits].sort((a, b) => b.offset - a.offset)) {
    const shift = edits.filter((e) => e.offset < edit.offset).reduce((n, e) => n + e.content.length - e.length, 0);
    next = applyEdits(next, format(next, { offset: edit.offset + shift, length: edit.content.length }, formatting));
  }
  if (!next.endsWith(formatting.eol ?? '\n')) {
    next += formatting.eol ?? '\n';
  }
  return { ok: true, text: next, status: current === undefined ? 'added' : 'replaced', otherServers };
}

/** Quote an argument for the user's shell (PowerShell / cmd / POSIX all accept double quotes here). */
function quote(arg: string): string {
  return /[\s"'$`]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

/**
 * The Claude Code setup command. `--scope local` keeps it in the user's own
 * Claude Code config for this project (not in a shared file), so the absolute
 * launcher path never lands in the repository.
 */
export function claudeCodeCommand(launcherFile: string): string {
  return `claude mcp add --scope local ${MCP_SERVER_NAME} -- node ${quote(launcherFile)}`;
}
