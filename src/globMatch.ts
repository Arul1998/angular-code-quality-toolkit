/**
 * A small glob matcher for the patterns lint tools are configured with
 * (`src/**\/*.ts`, `projects/*\/src/**\/*.{scss,css}`), used to decide which
 * changed files a tool would have linted in a full run. It supports `**`, `*`,
 * `?` and `{a,b}`. Anything it can't match exactly (negations, character
 * classes, extglobs) makes `compileGlobs` return undefined, so the caller falls
 * back to the full scan instead of guessing. No vscode import.
 */

const UNSUPPORTED = /^!|[[\]]|[@!+*?]\(/;

/** Expand `{a,b}` groups (not nested) into separate patterns. */
function expandBraces(pattern: string): string[] | undefined {
  const open = pattern.indexOf('{');
  if (open < 0) {
    return pattern.includes('}') ? undefined : [pattern];
  }
  const close = pattern.indexOf('}', open);
  if (close < 0) {
    return undefined;
  }
  const inner = pattern.slice(open + 1, close);
  if (inner.includes('{')) {
    return undefined;
  }
  const out: string[] = [];
  for (const option of inner.split(',')) {
    const expanded = expandBraces(pattern.slice(0, open) + option + pattern.slice(close + 1));
    if (!expanded) {
      return undefined;
    }
    out.push(...expanded);
  }
  return out;
}

function escape(text: string): string {
  return text.replace(/[.+^$()|\\]/g, '\\$&');
}

/** One brace-free pattern → RegExp over a `/`-separated relative path. */
function toRegExp(pattern: string): RegExp {
  let source = '';
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith('**/', i)) {
      source += '(?:.*/)?';
      i += 3;
    } else if (pattern.startsWith('**', i)) {
      source += '.*';
      i += 2;
    } else if (pattern[i] === '*') {
      source += '[^/]*';
      i += 1;
    } else if (pattern[i] === '?') {
      source += '[^/]';
      i += 1;
    } else {
      source += escape(pattern[i]);
      i += 1;
    }
  }
  return new RegExp(`^${source}$`);
}

export interface GlobSet {
  matches(relPosixPath: string, caseInsensitive?: boolean): boolean;
}

/** Normalize a configured pattern: forward slashes, no leading `./`. */
function normalize(pattern: string): string {
  return pattern.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

/**
 * Compile patterns (relative to the project folder) into a matcher, or
 * undefined when any of them uses syntax this matcher doesn't support.
 */
export function compileGlobs(patterns: readonly string[]): GlobSet | undefined {
  const sensitive: RegExp[] = [];
  const insensitive: RegExp[] = [];
  for (const raw of patterns) {
    const pattern = normalize(raw);
    if (!pattern || UNSUPPORTED.test(pattern) || pattern.startsWith('/') || pattern.startsWith('../')) {
      return undefined;
    }
    const expanded = expandBraces(pattern);
    if (!expanded) {
      return undefined;
    }
    for (const p of expanded) {
      const re = toRegExp(p);
      sensitive.push(re);
      insensitive.push(new RegExp(re.source, 'i'));
    }
  }
  return {
    matches(relPosixPath, caseInsensitive = false) {
      const list = caseInsensitive ? insensitive : sensitive;
      return list.some((re) => re.test(relPosixPath));
    },
  };
}
