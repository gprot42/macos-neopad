/**
 * The file patterns a language server uses to say which files it wants to
 * hear about: `*`, `?`, `**`, `{a,b}`, `[a-z]` and `[!a-z]`.
 */

export function globToRegExp(glob: string): RegExp {
  let out = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] !== '*') {
        out += '[^/]*';
        continue;
      }
      i++;
      if (glob[i + 1] === '/') {
        i++;
        out += '(?:.*/)?';
      } else {
        out += '.*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else if (c === '{') {
      depth++;
      out += '(?:';
    } else if (c === '}' && depth) {
      depth--;
      out += ')';
    } else if (c === ',' && depth) {
      out += '|';
    } else if (c === '[' && glob.indexOf(']', i + 2) > 0) {
      const end = glob.indexOf(']', i + 2);
      const set = glob.slice(i + 1, end).replace(/[\\[\]]/g, '\\$&');
      out += `[${set.replace(/^[!^]/, '^')}]`;
      i = end;
    } else {
      out += c.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    }
  }
  // An unclosed brace is not worth failing over.
  return new RegExp(`^${out}${')'.repeat(depth)}$`);
}

/** What a server registers: a pattern, or one relative to a folder. */
export interface FileWatcher {
  globPattern: string | { baseUri: string | { uri: string }; pattern: string };
  /** 1 created + 2 changed + 4 deleted; all, if left out. */
  kind?: number;
}

export interface FileChange {
  path: string;
  /** 1 created, 2 changed, 3 deleted. */
  type: 1 | 2 | 3;
}

/** Whether a change is one the server asked for. `pathOf` reads a URI. */
export function fileMatcher(root: string, watchers: FileWatcher[], pathOf: (uri: string) => string | null): (change: FileChange) => boolean {
  const slash = (dir: string): string => (dir.endsWith('/') ? dir : `${dir}/`);
  const tests = watchers.map((w) => {
    const relative = typeof w.globPattern !== 'string';
    const pattern = typeof w.globPattern === 'string' ? w.globPattern : w.globPattern.pattern;
    let base = root;
    if (typeof w.globPattern !== 'string') {
      const uri = w.globPattern.baseUri;
      base = pathOf(typeof uri === 'string' ? uri : uri.uri) ?? root;
    }
    const re = globToRegExp(pattern);
    const kind = w.kind ?? 7;
    return ({ path, type }: FileChange): boolean => {
      if (!(kind & (1 << (type - 1)))) return false;
      if (path.startsWith(slash(base)) && re.test(path.slice(slash(base).length))) return true;
      return !relative && re.test(path);
    };
  });
  return (change) => tests.some((t) => t(change));
}
