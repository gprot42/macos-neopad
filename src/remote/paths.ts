/**
 * Remote files are named by `ssh://[user@]host[:port]/absolute/path` wherever
 * a local path would be used (tab paths, the project root). The Rust side
 * (src-tauri/src/remote.rs) does the actual work.
 */

export function isRemotePath(path: string | null | undefined): path is string {
  return !!path && path.startsWith('ssh://');
}

/** `ssh://host[:port]` of a remote path, or null for a local one. */
export function remoteBase(path: string | null | undefined): string | null {
  if (!isRemotePath(path)) return null;
  const slash = path.indexOf('/', 6);
  return slash === -1 ? path : path.slice(0, slash);
}

/** `host` or `user@host[:port]`, for display. */
export function remoteHostLabel(path: string | null | undefined): string {
  return remoteBase(path)?.slice(6) ?? '';
}

/** The path on the remote machine (`/` if none), or the path itself if local. */
export function pathOnHost(path: string): string {
  const base = remoteBase(path);
  return base ? path.slice(base.length) || '/' : path;
}

/** Parent folder of a local path or remote URL. */
export function parentDir(path: string): string {
  const base = remoteBase(path) ?? '';
  const local = path.slice(base.length);
  const parent = local.replace(/\/[^/]*$/, '');
  return base + (parent || '/');
}

/** `dir` + `/` + `rel`, without doubling the slash of a root folder. */
export function joinPath(dir: string, rel: string): string {
  return dir.endsWith('/') ? dir + rel : `${dir}/${rel}`;
}
