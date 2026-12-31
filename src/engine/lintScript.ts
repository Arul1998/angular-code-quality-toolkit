/**
 * Reads a package.json "lint" script that is a single plain `eslint` command,
 * so "Check changes" can run the same command on just the changed files.
 * Anything else (chained commands, other programs, options that write files or
 * that this doesn't know) gives a reason to run the script as it is. No vscode
 * import.
 */

export interface EslintScript {
  /** Files, folders and globs to lint, as written. Empty for a bare `eslint`. */
  patterns: string[];
  /** Options that affect the findings, to pass on unchanged. */
  flags: string[];
  /** Extensions given with `--ext`, without dots. */
  ext?: string[];
  /** Uses options only the legacy .eslintrc mode has. */
  legacyOnly: boolean;
}

/** Options that can't change which problems are found: caching, colours and the exit code. */
const DROP = new Set(['--cache', '--color', '--no-color', '--pass-on-no-patterns', '--no-error-on-unmatched-pattern']);
const DROP_WITH_VALUE = new Set(['--cache-location', '--cache-strategy', '--cache-file', '--max-warnings']);
/** Options passed on to the changed-files command. */
const KEEP = new Set(['--quiet', '--no-inline-config', '--report-unused-disable-directives', '--no-warn-ignored']);
const KEEP_WITH_VALUE = new Set(['--config', '--ext', '--ignore-pattern', '--ignore-path', '--report-unused-disable-directives-severity']);
const LEGACY_KEEP = new Set(['--no-eslintrc']);

interface Token {
  text: string;
  quoted: boolean;
}

/** Split a command into words. Undefined when the shell would do more than that. */
function tokenize(command: string, platform: NodeJS.Platform): Token[] | undefined {
  const tokens: Token[] = [];
  const re = /\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))(?=\s|$)/y;
  const text = command.trim();
  while (re.lastIndex < text.length) {
    const m = re.exec(text);
    if (!m) {
      return undefined;
    }
    // cmd.exe passes single quotes on as part of the word.
    if (m[2] !== undefined && platform === 'win32') {
      return undefined;
    }
    tokens.push({ text: m[1] ?? m[2] ?? m[3], quoted: m[3] === undefined });
  }
  return tokens;
}

export function parseEslintScript(
  script: string,
  platform: NodeJS.Platform = process.platform
): { ok: true; script: EslintScript } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  const custom = 'your "lint" script runs a custom command';
  // Chaining, redirects, variables, escapes: leave those to the shell.
  if (/[&|;<>$`%^\\\r\n]/.test(script)) {
    return no(custom);
  }
  const tokens = tokenize(script, platform);
  if (!tokens) {
    return no(custom);
  }
  if (tokens[0]?.text === 'npx') {
    tokens.shift();
  }
  if (tokens.shift()?.text !== 'eslint') {
    return no(custom);
  }

  const out: EslintScript = { patterns: [], flags: [], legacyOnly: false };
  while (tokens.length > 0) {
    const token = tokens.shift()!;
    if (!token.text.startsWith('-')) {
      // Which files an unquoted glob covers depends on the shell that expands it.
      if (!token.quoted && /[*?[\]]/.test(token.text)) {
        return no('your "lint" script has a file pattern without quotes');
      }
      out.patterns.push(token.text);
      continue;
    }
    const eq = token.text.startsWith('--') ? token.text.indexOf('=') : -1;
    let name = eq < 0 ? token.text : token.text.slice(0, eq);
    if (name === '-c') {
      name = '--config';
    }
    const inline = eq < 0 ? undefined : token.text.slice(eq + 1);
    if (inline === undefined && DROP.has(name)) {
      continue;
    }
    if (inline === undefined && (KEEP.has(name) || LEGACY_KEEP.has(name))) {
      out.flags.push(name);
      out.legacyOnly ||= LEGACY_KEEP.has(name);
      continue;
    }
    const takesValue = DROP_WITH_VALUE.has(name) || KEEP_WITH_VALUE.has(name);
    const value = takesValue ? (inline ?? tokens.shift()?.text) : undefined;
    if (!value) {
      return no(`your "lint" script uses ${name}`);
    }
    if (DROP_WITH_VALUE.has(name)) {
      continue;
    }
    if (name === '--ext') {
      out.ext = [...(out.ext ?? []), ...value.split(',').map((e) => e.trim().replace(/^\./, ''))];
    }
    out.legacyOnly ||= name === '--ignore-path';
    out.flags.push(name, `"${value}"`);
  }
  return { ok: true, script: out };
}
