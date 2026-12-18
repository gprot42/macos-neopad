import { invoke, isTauri } from '@tauri-apps/api/core';
import { getTabs, onTabsChange } from '../tabs/tab-store';
import { getProjectRoot, onProjectChange } from '../project/project';
import { isRemotePath } from '../remote/paths';
import { log } from '../utils/logger';

/**
 * Git awareness for the open folder: which files are changed (shown in the
 * file tree) and the current branch (shown in the status bar). Read-only.
 * The change markers in the editor build on this (see gutter.ts).
 */

/** `M` modified, `A` added, `D` deleted, `R` renamed, `U` untracked, `C` conflict. */
export type FileStatus = 'M' | 'A' | 'D' | 'R' | 'U' | 'C';

interface GitStatus {
  branch: string;
  head: string;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: Change[];
}

export interface Change {
  /** Absolute path or `ssh://` URL; ends in `/` for an untracked folder. */
  path: string;
  status: FileStatus;
  /** Has changes the next commit will include. */
  staged: boolean;
  /** Has changes the next commit will not include. */
  unstaged: boolean;
}

const LOCAL_INTERVAL_MS = 5000;
/** Asking a remote host is a command over SSH: less often. */
const REMOTE_INTERVAL_MS = 15000;

let status: GitStatus | null = null;
let statusRoot: string | null = null;
const byPath = new Map<string, FileStatus>();
/** Folders that are untracked as a whole (paths ending in `/`). */
let untrackedDirs: string[] = [];
/** Folders with a change somewhere inside. */
const changedDirs = new Set<string>();
const listeners: (() => void)[] = [];
let refreshing = false;
let lastRefresh = 0;
let again = false;

export function onGitChange(fn: () => void): void {
  listeners.push(fn);
}

export function getBranch(): string | null {
  return status?.branch || null;
}

/** Identifies the last commit; changes on commit, checkout or pull. */
export function getHead(): string | null {
  return status ? status.head : null;
}

/** Where the branch stands against the one it pushes to (as of the last fetch). */
export function getSyncState(): { upstream: string | null; ahead: number; behind: number } {
  return { upstream: status?.upstream ?? null, ahead: status?.ahead ?? 0, behind: status?.behind ?? 0 };
}

/** Every changed file in the repository of the open folder. */
export function getChanges(): Change[] {
  return status?.files ?? [];
}

export function fileStatus(path: string): FileStatus | null {
  return byPath.get(path) ?? (untrackedDirs.some((d) => path.startsWith(d)) ? 'U' : null);
}

/** For a folder row: its own status if untracked, else whether anything inside changed. */
export function dirStatus(path: string): FileStatus | 'changed' | null {
  const own = fileStatus(`${path}/`);
  if (own) return own;
  return changedDirs.has(path) ? 'changed' : null;
}

function index(next: GitStatus | null): void {
  byPath.clear();
  changedDirs.clear();
  untrackedDirs = [];
  for (const file of next?.files ?? []) {
    byPath.set(file.path, file.status);
    if (file.path.endsWith('/')) untrackedDirs.push(file.path);
    let dir = file.path.replace(/\/$/, '');
    for (;;) {
      const slash = dir.lastIndexOf('/');
      if (slash <= 0) break;
      dir = dir.slice(0, slash);
      if (changedDirs.has(dir)) break;
      changedDirs.add(dir);
    }
  }
}

/** Look at the repository again. Safe to call often. */
export async function refreshGit(): Promise<void> {
  if (!isTauri()) return;
  if (refreshing) {
    again = true;
    return;
  }
  refreshing = true;
  try {
    const root = getProjectRoot();
    let next: GitStatus | null = null;
    if (root) {
      try {
        next = await invoke<GitStatus | null>('git_status', { root });
      } catch (err) {
        // A remote host that is not reachable right now: keep what is shown.
        log.info('git: status unavailable:', err instanceof Error ? err.message : String(err));
        return;
      }
    }
    if (getProjectRoot() !== root) return;
    lastRefresh = Date.now();
    if (root === statusRoot && JSON.stringify(next) === JSON.stringify(status)) return;
    status = next;
    statusRoot = root;
    index(next);
    listeners.forEach((fn) => fn());
  } finally {
    refreshing = false;
    if (again) {
      again = false;
      void refreshGit();
    }
  }
}

export function initGit(): void {
  if (!isTauri()) return;
  onProjectChange(() => void refreshGit());

  // A save changes what git reports: look again when a tab goes clean.
  let dirty = new Set<string>();
  onTabsChange(() => {
    const now = new Set(getTabs().filter((t) => t.isDirty).map((t) => t.id));
    const saved = [...dirty].some((id) => !now.has(id));
    dirty = now;
    if (saved) setTimeout(() => void refreshGit(), 300);
  });

  setInterval(() => {
    const root = getProjectRoot();
    if (!root || !document.hasFocus()) return;
    const interval = isRemotePath(root) ? REMOTE_INTERVAL_MS : LOCAL_INTERVAL_MS;
    if (Date.now() - lastRefresh >= interval) void refreshGit();
  }, 1000);
  window.addEventListener('focus', () => void refreshGit());
  void refreshGit();
}
