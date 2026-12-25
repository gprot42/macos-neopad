import { invoke } from '@tauri-apps/api/core';
import { getActiveTab, getTabs, onTabsChange, updateTabInfo } from '../tabs/tab-store';
import {
  getProjectName,
  getProjectRoot,
  getProjectState,
  onProjectChange,
  openProjectFile,
  pickFolder,
  saveProjectState,
  setProjectRoot,
} from './project';
import { isRemotePath, joinPath, parentDir, pathOnHost, remoteHostLabel } from '../remote/paths';
import { openAsHex } from '../hex/hex-ops';
import { trackSave } from '../file/disk-watch';
import { isDocxTab } from '../file/file-ops';
import { isNeoFile } from '../crypto/crypto-manager';
import { detectLanguage } from '../editor/languages';
import { dirStatus, fileStatus, getBranch, onGitChange, refreshGit } from '../git/git';
import { renderGitPanel, updateGitPanel } from '../git/panel';
import { showFileHistory } from '../git/history';
import { codeViewAvailable } from '../lsp/lsp';
import { renderCodePanel } from '../lsp/results';
import { promptText, showContextMenu, type MenuItem } from '../utils/dialogs';
import { connectRemote, showOpenRemoteDialog } from '../remote/remote';
import { log } from '../utils/logger';

/**
 * The project sidebar: the open folder's file tree, and Find in Files.
 *
 * The tree reads one directory at a time as folders are expanded, and
 * re-reads the visible ones on a timer so files created outside NeoPad (or in
 * the terminal panel) show up.
 */

const REFRESH_INTERVAL_MS = 3000;
/** A remote folder's tree is re-read every this many refreshes. */
const REMOTE_REFRESH_EVERY = 4;
const SEARCH_DEBOUNCE_MS = 300;
const MIN_WIDTH = 160;
const MAX_WIDTH = 600;

interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
}

interface SearchMatch {
  line: number;
  startColumn: number;
  endColumn: number;
  preview: string;
  previewStart: number;
  previewEnd: number;
}

interface FileMatches {
  path: string;
  rel: string;
  matches: SearchMatch[];
}

interface SearchResults {
  files: FileMatches[];
  matchCount: number;
  truncated: boolean;
}

type View = 'files' | 'search' | 'git' | 'code';

let sidebarEl: HTMLElement;
let handleEl: HTMLElement;
let bodyEl: HTMLElement;
let view: View = 'files';

// ── File tree ───────────────────────────────────────────────────────────────

/** Directory listings read so far, by directory path. */
const listings = new Map<string, DirEntry[]>();
/** Why a directory could not be read, by directory path. */
const readErrors = new Map<string, string>();
const rows = new Map<string, HTMLElement>();
let treeEl: HTMLElement | null = null;
let refreshing = false;

async function readDir(path: string): Promise<boolean> {
  try {
    const entries = await invoke<DirEntry[]>('project_read_dir', { path });
    const changed = readErrors.delete(path) || JSON.stringify(entries) !== JSON.stringify(listings.get(path));
    listings.set(path, entries);
    return changed;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const disconnected = isRemotePath(path) && msg.startsWith('Not connected');
    if (readErrors.get(path) !== msg) log.warn('sidebar: cannot read', path, msg);
    const changed = readErrors.get(path) !== msg;
    readErrors.set(path, msg);
    // A dropped connection says nothing about the folder: keep showing
    // what was last read. Anything else means the folder is gone.
    if (disconnected) return changed;
    return listings.delete(path) || changed;
  }
}

/** The root and every expanded folder that is actually on screen. */
function visibleDirs(root: string): string[] {
  const expanded = new Set(getProjectState().expanded);
  const dirs: string[] = [];
  const visit = (dir: string): void => {
    dirs.push(dir);
    for (const entry of listings.get(dir) ?? []) {
      if (entry.isDir && expanded.has(entry.path)) visit(entry.path);
    }
  };
  visit(root);
  return dirs;
}

async function refreshTree(): Promise<void> {
  const root = getProjectRoot();
  if (!root || refreshing) return;
  refreshing = true;
  try {
    let changed = false;
    // Reading a folder can reveal expanded subfolders not read yet, so go
    // round until nothing new turns up.
    const seen = new Set<string>();
    for (;;) {
      const todo = visibleDirs(root).filter((d) => !seen.has(d));
      if (todo.length === 0) break;
      todo.forEach((d) => seen.add(d));
      const results = await Promise.all(todo.map(readDir));
      if (getProjectRoot() !== root) return;
      changed = changed || results.some(Boolean);
    }
    if (changed) renderTree();
  } finally {
    refreshing = false;
  }
}

async function toggleDir(path: string): Promise<void> {
  const state = getProjectState();
  if (state.expanded.includes(path)) {
    state.expanded = state.expanded.filter((p) => p !== path);
  } else {
    state.expanded.push(path);
    if (!listings.has(path)) await readDir(path);
  }
  saveProjectState();
  renderTree();
}

function renderTree(): void {
  const root = getProjectRoot();
  if (!treeEl || !root) return;
  const expanded = new Set(getProjectState().expanded);
  const scrollTop = treeEl.scrollTop;
  rows.clear();
  treeEl.replaceChildren();

  const addDir = (dir: string, depth: number): void => {
    for (const entry of listings.get(dir) ?? []) {
      const open = entry.isDir && expanded.has(entry.path);
      const row = document.createElement('div');
      row.className = `tree-row ${entry.isDir ? 'tree-dir' : 'tree-file'}`;
      row.style.paddingLeft = `${8 + depth * 12}px`;
      row.title = entry.path;
      const twist = document.createElement('span');
      twist.className = 'tree-twist';
      twist.textContent = entry.isDir ? (open ? '▾' : '▸') : '';
      const name = document.createElement('span');
      name.className = 'tree-name';
      name.textContent = entry.name;
      row.append(twist, name);
      const git = entry.isDir ? dirStatus(entry.path) : fileStatus(entry.path);
      if (git) {
        row.classList.add(`git-${git === 'changed' ? 'changed' : GIT_CLASS[git]}`);
        if (git !== 'changed') {
          const badge = document.createElement('span');
          badge.className = 'tree-git';
          badge.textContent = git;
          badge.title = GIT_TITLE[git];
          row.appendChild(badge);
        }
      }
      row.dataset.path = entry.path;
      if (entry.isDir) row.dataset.dir = '1';
      row.addEventListener('click', () => {
        if (suppressClick) return;
        if (entry.isDir) void toggleDir(entry.path);
        else void openProjectFile(entry.path);
      });
      row.addEventListener('pointerdown', (e) => beginDrag(e, entry));
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showContextMenu(e.clientX, e.clientY, entryMenu(root, entry));
      });
      treeEl!.appendChild(row);
      rows.set(entry.path, row);
      if (open) addDir(entry.path, depth + 1);
    }
  };
  addDir(root, 0);

  if (treeEl.childElementCount === 0) {
    const empty = document.createElement('div');
    empty.className = 'project-empty';
    const error = readErrors.get(root);
    empty.textContent = error ?? (listings.has(root) ? 'This folder is empty.' : 'Reading folder…');
    if (error && isRemotePath(root)) empty.appendChild(connectButton(root));
    treeEl.appendChild(empty);
  } else if (isRemotePath(root) && readErrors.get(root)?.startsWith('Not connected')) {
    // The tree on screen is from before the connection dropped.
    const stale = document.createElement('div');
    stale.className = 'project-empty project-stale';
    stale.textContent = `Not connected to ${remoteHostLabel(root)}.`;
    stale.appendChild(connectButton(root));
    treeEl.prepend(stale);
  }
  treeEl.scrollTop = scrollTop;
  markActiveFile();
}

// ── File management ─────────────────────────────────────────────────────────

const GIT_CLASS = { M: 'modified', A: 'added', D: 'deleted', R: 'added', U: 'untracked', C: 'conflict' } as const;
const GIT_TITLE = {
  M: 'Modified since the last commit',
  A: 'Added, not yet committed',
  D: 'Deleted',
  R: 'Renamed, not yet committed',
  U: 'Untracked: not in Git yet',
  C: 'Merge conflict',
} as const;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function badName(name: string): string | null {
  if (name.includes('/')) return 'A name cannot contain a slash.';
  if (name === '.' || name === '..') return 'That name is not allowed.';
  return null;
}

/** Re-read the tree (and Git's view of it) after a change made here. */
async function afterChange(): Promise<void> {
  await refreshTree();
  void refreshGit();
}

async function createIn(dir: string, isDir: boolean): Promise<void> {
  const name = await promptText({
    title: isDir ? 'New Folder' : 'New File',
    message: `In ${pathOnHost(dir).split('/').pop() || '/'}`,
    placeholder: isDir ? 'Folder name' : 'File name',
    confirmLabel: 'Create',
    validate: badName,
  });
  if (!name) return;
  const path = joinPath(dir, name);
  try {
    await invoke('project_create', { path, isDir });
  } catch (err) {
    alert(errorText(err));
    return;
  }
  // Show it: open the folder it went into.
  const state = getProjectState();
  if (dir !== getProjectRoot() && !state.expanded.includes(dir)) {
    state.expanded.push(dir);
    saveProjectState();
  }
  await afterChange();
  if (!isDir) await openProjectFile(path);
}

/** Point open tabs, and the remembered open folders, at a renamed path. */
async function followRename(from: string, to: string): Promise<void> {
  const moved = (p: string): string | null =>
    p === from ? to : p.startsWith(`${from}/`) ? to + p.slice(from.length) : null;
  for (const tab of getTabs()) {
    const next = tab.filePath ? moved(tab.filePath) : null;
    if (!next) continue;
    const keep = isNeoFile(next) || isDocxTab(tab.id);
    // Inside trackSave so the change watcher takes the new path as its baseline.
    await trackSave(tab, async () => updateTabInfo(tab.id, next, keep ? tab.language : detectLanguage(next)));
  }
  const state = getProjectState();
  state.expanded = state.expanded.map((p) => moved(p) ?? p);
  saveProjectState();
}

async function renameEntry(entry: DirEntry): Promise<void> {
  const name = await promptText({
    title: `Rename "${entry.name}"`,
    value: entry.name,
    confirmLabel: 'Rename',
    selectStem: !entry.isDir,
    validate: badName,
  });
  if (!name || name === entry.name) return;
  const to = joinPath(parentDir(entry.path), name);
  try {
    await invoke('project_rename', { from: entry.path, to });
  } catch (err) {
    alert(errorText(err));
    return;
  }
  await followRename(entry.path, to);
  listings.delete(entry.path);
  await afterChange();
}

async function deleteEntry(root: string, entry: DirEntry): Promise<void> {
  const inside = (p: string | null): boolean => !!p && (p === entry.path || p.startsWith(`${entry.path}/`));
  const unsaved = getTabs().filter((t) => t.isDirty && inside(t.filePath)).length;
  const what = entry.isDir ? `the folder "${entry.name}" and everything in it` : `"${entry.name}"`;
  const where = isRemotePath(entry.path)
    ? `This removes it from ${remoteHostLabel(entry.path)} for good — there is no Trash there.`
    : 'It will be moved to the Trash.';
  const warn = unsaved ? `\n\n${unsaved === 1 ? 'An open tab has' : `${unsaved} open tabs have`} unsaved changes to it.` : '';
  if (!confirm(`Delete ${what}?\n\n${where}${warn}`)) return;
  try {
    await invoke('project_delete', { root, path: entry.path });
  } catch (err) {
    alert(errorText(err));
    return;
  }
  const state = getProjectState();
  state.expanded = state.expanded.filter((p) => !inside(p));
  saveProjectState();
  await afterChange();
}

// ── Drag and drop ───────────────────────────────────────────────────────────

const DRAG_THRESHOLD_PX = 5;
/** Set for the click that ends a drag, so it does not also open the file. */
let suppressClick = false;

/** The folder a drop at this point would move `entry` into, if that is a real move. */
function dropTarget(x: number, y: number, entry: DirEntry, root: string): string | null {
  const el = document.elementFromPoint(x, y);
  if (!el || !treeEl?.contains(el)) return null;
  const row = el.closest<HTMLElement>('.tree-row');
  // On a folder: into it. On a file: beside it. On the empty part: the top.
  const dir = row?.dataset.path ? (row.dataset.dir ? row.dataset.path : parentDir(row.dataset.path)) : root;
  if (dir === parentDir(entry.path)) return null;
  if (dir === entry.path || dir.startsWith(`${entry.path}/`)) return null;
  return dir;
}

function markDropTarget(dir: string | null, root: string): void {
  treeEl?.classList.toggle('drop-target', dir === root);
  for (const [path, row] of rows) row.classList.toggle('drop-target', path === dir);
}

async function moveEntry(entry: DirEntry, dir: string, root: string): Promise<void> {
  const into = dir === root ? `the top of ${getProjectName()}` : `"${dir.split('/').pop()}"`;
  if (!confirm(`Move "${entry.name}" into ${into}?`)) return;
  const to = joinPath(dir, entry.name);
  try {
    await invoke('project_rename', { from: entry.path, to });
  } catch (err) {
    alert(errorText(err));
    return;
  }
  await followRename(entry.path, to);
  const state = getProjectState();
  if (dir !== root && !state.expanded.includes(dir)) {
    state.expanded.push(dir);
    saveProjectState();
  }
  listings.delete(entry.path);
  await afterChange();
}

function beginDrag(e: PointerEvent, entry: DirEntry): void {
  const root = getProjectRoot();
  if (e.button !== 0 || !root) return;
  const startX = e.clientX;
  const startY = e.clientY;
  let ghost: HTMLElement | null = null;
  let target: string | null = null;

  const move = (ev: PointerEvent): void => {
    if (!ghost) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
      ghost = document.createElement('div');
      ghost.className = 'tree-drag-ghost';
      ghost.textContent = entry.name;
      document.body.appendChild(ghost);
      document.body.classList.add('tree-dragging');
    }
    ghost.style.left = `${ev.clientX + 12}px`;
    ghost.style.top = `${ev.clientY + 8}px`;
    target = dropTarget(ev.clientX, ev.clientY, entry, root);
    markDropTarget(target, root);
  };
  const finish = (drop: boolean): void => {
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('pointerup', up, true);
    window.removeEventListener('pointercancel', cancel, true);
    window.removeEventListener('keydown', key, true);
    if (!ghost) return; // a plain click
    ghost.remove();
    document.body.classList.remove('tree-dragging');
    markDropTarget(null, root);
    suppressClick = true;
    setTimeout(() => (suppressClick = false), 0);
    if (drop && target && getProjectRoot() === root) void moveEntry(entry, target, root);
  };
  const up = (): void => finish(true);
  const cancel = (): void => finish(false);
  const key = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape' && ghost) {
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    }
  };
  window.addEventListener('pointermove', move, true);
  window.addEventListener('pointerup', up, true);
  window.addEventListener('pointercancel', cancel, true);
  window.addEventListener('keydown', key, true);
}

function entryMenu(root: string, entry: DirEntry): (MenuItem | null)[] {
  const dir = entry.isDir ? entry.path : parentDir(entry.path);
  const items: (MenuItem | null)[] = [
    { label: 'New File…', onClick: () => void createIn(dir, false) },
    { label: 'New Folder…', onClick: () => void createIn(dir, true) },
    null,
    { label: 'Rename…', onClick: () => void renameEntry(entry) },
    { label: 'Copy Path', onClick: () => void navigator.clipboard.writeText(pathOnHost(entry.path)) },
  ];
  if (!entry.isDir) items.push({ label: 'Open as Hex', onClick: () => void openAsHex(entry.path) });
  if (!isRemotePath(entry.path)) {
    items.push({
      label: 'Reveal in Finder',
      onClick: () => void invoke('project_reveal', { path: entry.path }).catch((e) => alert(errorText(e))),
    });
  }
  if (!entry.isDir && getBranch() !== null && fileStatus(entry.path) !== 'U') {
    items.push({ label: 'File History…', onClick: () => showFileHistory(entry.path) });
  }
  items.push(null, {
    label: isRemotePath(entry.path) ? 'Delete…' : 'Move to Trash…',
    onClick: () => void deleteEntry(root, entry),
    danger: true,
  });
  return items;
}

function connectButton(root: string): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'project-open-btn';
  btn.textContent = 'Connect';
  btn.addEventListener('click', () => {
    void connectRemote(root).then((ok) => {
      if (ok && getProjectRoot() === root) void refreshTree();
    });
  });
  return btn;
}

function markActiveFile(): void {
  const active = getActiveTab()?.filePath ?? null;
  for (const [path, row] of rows) {
    row.classList.toggle('active', path === active);
  }
}

// ── Find in Files ───────────────────────────────────────────────────────────

const search = {
  query: '',
  replacement: '',
  /** What the last replace did; shown until the next search is typed. */
  notice: '',
  caseSensitive: false,
  regex: false,
  results: null as SearchResults | null,
  error: '',
  busy: false,
  collapsed: new Set<string>(),
};
let searchSeq = 0;
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let resultsEl: HTMLElement | null = null;

async function runSearch(): Promise<void> {
  const root = getProjectRoot();
  const seq = ++searchSeq;
  if (searchTimer) clearTimeout(searchTimer);
  search.error = '';
  search.collapsed.clear();
  if (!root || !search.query) {
    search.results = null;
    search.busy = false;
    renderResults();
    return;
  }
  search.busy = true;
  renderResults();
  try {
    const results = await invoke<SearchResults>('project_search', {
      root,
      query: search.query,
      caseSensitive: search.caseSensitive,
      regex: search.regex,
    });
    if (seq !== searchSeq) return;
    search.results = results;
  } catch (err) {
    if (seq !== searchSeq) return;
    search.results = null;
    search.error = err instanceof Error ? err.message : String(err);
  }
  search.busy = false;
  renderResults();
}

/**
 * Replace every match in the given files (some or all of the results).
 * Files are rewritten on disk; open tabs pick the change up like any other
 * outside change, and tabs with unsaved edits are left out.
 */
async function replaceIn(files: FileMatches[], all: boolean): Promise<void> {
  const root = getProjectRoot();
  if (!root || !search.query || files.length === 0 || search.busy) return;
  const unsaved = new Set(getTabs().filter((t) => t.isDirty && t.filePath).map((t) => t.filePath!));
  const paths = files.map((f) => f.path).filter((p) => !unsaved.has(p));
  const left = files.length - paths.length;
  const leftNote = left ? `${left} file${left === 1 ? ' has' : 's have'} unsaved changes and will be left alone` : '';
  if (paths.length === 0) {
    alert(`Nothing replaced: ${leftNote}. Save or close ${left === 1 ? 'it' : 'them'} first.`);
    return;
  }
  const where = paths.length === 1 ? `"${paths[0].split('/').pop()}"` : `${paths.length} files`;
  const partial = all && search.results?.truncated ? '\n\nOnly the files listed are changed; there are more matches than the search shows.' : '';
  const ok = confirm(
    `Replace "${search.query}" with "${search.replacement}" in ${where}?\n\nThe files are changed on disk straight away.${leftNote ? `\n\n${leftNote[0].toUpperCase()}${leftNote.slice(1)}.` : ''}${partial}`,
  );
  if (!ok) return;
  search.busy = true;
  renderResults();
  try {
    const done = await invoke<{ files: number; replacements: number; skipped: { path: string; reason: string }[] }>(
      'project_replace',
      {
        root,
        paths,
        query: search.query,
        replacement: search.replacement,
        caseSensitive: search.caseSensitive,
        regex: search.regex,
      },
    );
    search.notice = `Replaced ${done.replacements} in ${done.files} file${done.files === 1 ? '' : 's'}`;
    if (done.skipped.length) {
      search.notice += `; ${done.skipped.length} skipped (${done.skipped[0].path.split('/').pop()}: ${done.skipped[0].reason})`;
      log.warn('replace: skipped', JSON.stringify(done.skipped));
    }
    if (left) search.notice += `; ${left} with unsaved changes left alone`;
  } catch (err) {
    search.notice = '';
    search.error = errorText(err);
    search.busy = false;
    renderResults();
    return;
  }
  search.busy = false;
  const notice = search.notice;
  await runSearch();
  search.notice = notice;
  renderResults();
  void refreshGit();
}

function scheduleSearch(): void {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void runSearch(), SEARCH_DEBOUNCE_MS);
}

function renderResults(): void {
  if (!resultsEl) return;
  resultsEl.replaceChildren();

  if (search.notice) {
    const notice = document.createElement('div');
    notice.className = 'search-status search-notice';
    notice.textContent = search.notice;
    resultsEl.appendChild(notice);
  }
  const status = document.createElement('div');
  status.className = 'search-status';
  const results = search.results;
  if (search.error) {
    status.textContent = search.error;
    status.classList.add('error');
  } else if (search.busy) {
    status.textContent = 'Searching…';
  } else if (!results) {
    status.textContent = '';
  } else if (results.matchCount === 0) {
    status.textContent = 'No results';
  } else {
    const lines = results.matchCount === 1 ? '1 line' : `${results.matchCount} lines`;
    const files = results.files.length === 1 ? '1 file' : `${results.files.length} files`;
    status.textContent = `${lines} in ${files}${results.truncated ? ' (first results only)' : ''}`;
  }
  resultsEl.appendChild(status);
  if (!results) return;

  for (const file of results.files) {
    const collapsed = search.collapsed.has(file.path);
    const slash = file.rel.lastIndexOf('/');
    const head = document.createElement('div');
    head.className = 'search-file';
    head.title = file.path;
    const twist = document.createElement('span');
    twist.className = 'tree-twist';
    twist.textContent = collapsed ? '▸' : '▾';
    const name = document.createElement('span');
    name.className = 'search-file-name';
    name.textContent = file.rel.slice(slash + 1);
    const dir = document.createElement('span');
    dir.className = 'search-file-dir';
    dir.textContent = slash === -1 ? '' : file.rel.slice(0, slash);
    const count = document.createElement('span');
    count.className = 'search-file-count';
    count.textContent = String(file.matches.length);
    const swap = document.createElement('button');
    swap.type = 'button';
    swap.className = 'search-file-replace';
    swap.textContent = '⇄';
    swap.title = 'Replace in this file';
    swap.addEventListener('click', (e) => {
      e.stopPropagation();
      void replaceIn([file], false);
    });
    head.append(twist, name, dir, swap, count);
    head.addEventListener('click', () => {
      if (collapsed) search.collapsed.delete(file.path);
      else search.collapsed.add(file.path);
      renderResults();
    });
    resultsEl.appendChild(head);
    if (collapsed) continue;

    for (const m of file.matches) {
      // Preview offsets count characters, not UTF-16 units.
      const chars = Array.from(m.preview);
      const row = document.createElement('div');
      row.className = 'search-match';
      row.title = `Line ${m.line}`;
      const hit = document.createElement('mark');
      hit.textContent = chars.slice(m.previewStart, m.previewEnd).join('');
      row.append(
        chars.slice(0, m.previewStart).join(''),
        hit,
        chars.slice(m.previewEnd).join(''),
      );
      row.addEventListener('click', () => {
        void openProjectFile(file.path, m);
      });
      resultsEl.appendChild(row);
    }
  }
}

// ── Sidebar shell ───────────────────────────────────────────────────────────

function iconButton(label: string, title: string, onClick: () => void, active = false): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  btn.title = title;
  if (active) btn.classList.add('active');
  btn.addEventListener('click', onClick);
  return btn;
}

function renderSidebar(): void {
  const state = getProjectState();
  const root = getProjectRoot();
  sidebarEl.classList.toggle('hidden', !state.sidebarVisible);
  handleEl.classList.toggle('hidden', !state.sidebarVisible);
  sidebarEl.style.width = `${state.sidebarWidth}px`;
  sidebarEl.replaceChildren();
  treeEl = null;
  resultsEl = null;
  rows.clear();
  if (!state.sidebarVisible) return;

  const header = document.createElement('div');
  header.className = 'project-header';
  const title = document.createElement('span');
  title.className = 'project-title';
  title.textContent = root
    ? isRemotePath(root)
      ? `${getProjectName()} — ${remoteHostLabel(root)}`
      : getProjectName()
    : 'No Folder';
  title.title = root ? (isRemotePath(root) ? `${pathOnHost(root)} on ${remoteHostLabel(root)}` : root) : '';
  header.appendChild(title);
  if (root) {
    header.append(
      iconButton('Files', 'Show the file tree', () => setView('files'), view === 'files'),
      iconButton('Search', 'Find and Replace in Files (⇧⌘F)', () => setView('search'), view === 'search'),
    );
    if (getBranch() !== null) {
      header.appendChild(iconButton('Git', 'Source Control (⌃⇧G)', () => setView('git'), view === 'git'));
    }
    if (codeViewAvailable()) header.appendChild(codeButton());
  }
  if (root && view === 'files') {
    header.appendChild(iconButton('+', 'New file in this folder', () => void createIn(root, false)));
  }
  header.appendChild(iconButton('×', 'Hide sidebar (⇧⌘B)', () => toggleSidebar()));
  sidebarEl.appendChild(header);

  bodyEl = document.createElement('div');
  bodyEl.className = 'project-body';
  sidebarEl.appendChild(bodyEl);

  if (!root) {
    const empty = document.createElement('div');
    empty.className = 'project-empty';
    empty.textContent = 'Open a folder to browse and search its files.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'project-open-btn';
    btn.textContent = 'Open Folder…';
    btn.addEventListener('click', () => void pickFolder());
    const remoteBtn = document.createElement('button');
    remoteBtn.type = 'button';
    remoteBtn.className = 'project-open-btn secondary';
    remoteBtn.textContent = 'Open Remote Folder…';
    remoteBtn.addEventListener('click', () => void showOpenRemoteDialog());
    empty.append(btn, remoteBtn);
    bodyEl.appendChild(empty);
    return;
  }

  if (view === 'files') {
    treeEl = document.createElement('div');
    treeEl.className = 'project-tree';
    // Right-click on the empty part: create at the top of the folder.
    treeEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showContextMenu(e.clientX, e.clientY, [
        { label: 'New File…', onClick: () => void createIn(root, false) },
        { label: 'New Folder…', onClick: () => void createIn(root, true) },
      ]);
    });
    bodyEl.appendChild(treeEl);
    renderTree();
    void refreshTree();
    return;
  }

  if (view === 'git') {
    renderGitPanel(bodyEl, root, () => void refreshTree());
    return;
  }

  if (view === 'code') {
    renderCodePanel(bodyEl);
    return;
  }

  const form = document.createElement('div');
  form.className = 'search-form';
  const input = document.createElement('input');
  input.type = 'text';
  input.id = 'project-search-input';
  input.placeholder = 'Find in files…';
  input.spellcheck = false;
  input.value = search.query;
  input.addEventListener('input', () => {
    search.query = input.value;
    search.notice = '';
    scheduleSearch();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void runSearch();
  });
  const option = (label: string, title: string, key: 'caseSensitive' | 'regex'): HTMLButtonElement => {
    const btn = iconButton(label, title, () => {
      search[key] = !search[key];
      btn.classList.toggle('active', search[key]);
      void runSearch();
    }, search[key]);
    return btn;
  };
  form.append(
    input,
    option('Aa', 'Match case', 'caseSensitive'),
    option('.*', 'Regular expression', 'regex'),
  );
  const replaceForm = document.createElement('div');
  replaceForm.className = 'search-form replace-form';
  const replaceInput = document.createElement('input');
  replaceInput.type = 'text';
  replaceInput.placeholder = 'Replace with…';
  replaceInput.spellcheck = false;
  replaceInput.value = search.replacement;
  replaceInput.addEventListener('input', () => {
    search.replacement = replaceInput.value;
  });
  const replaceAll = iconButton('Replace All', 'Replace every match in the files listed', () => {
    void replaceIn(search.results?.files ?? [], true);
  });
  replaceAll.classList.add('replace-all');
  replaceForm.append(replaceInput, replaceAll);
  resultsEl = document.createElement('div');
  resultsEl.className = 'search-results';
  bodyEl.append(form, replaceForm, resultsEl);
  renderResults();
}

function setView(next: View): void {
  view = next;
  renderSidebar();
  if (view === 'search') focusSearchInput();
}

function focusSearchInput(): void {
  const input = document.getElementById('project-search-input') as HTMLInputElement | null;
  input?.focus();
  input?.select();
}

export function toggleSidebar(): void {
  const state = getProjectState();
  state.sidebarVisible = !state.sidebarVisible;
  saveProjectState();
  renderSidebar();
}

/** Show the sidebar's Git view (if the open folder is a repository). */
export function showGitView(): void {
  if (getBranch() === null) {
    alert(getProjectRoot() ? 'The open folder is not a Git repository.' : 'Open a folder that is a Git repository first.');
    return;
  }
  const state = getProjectState();
  state.sidebarVisible = true;
  saveProjectState();
  view = 'git';
  renderSidebar();
}

/** Show the sidebar's Code view: problems, or the references just found. */
export function showCodeView(): void {
  const state = getProjectState();
  state.sidebarVisible = true;
  saveProjectState();
  view = 'code';
  renderSidebar();
}

function codeButton(): HTMLButtonElement {
  return iconButton('Code', 'Problems and references (⇧⌘M)', () => setView('code'), view === 'code');
}

/**
 * The Code button comes and goes with the language servers. Only the button:
 * something may be being typed in the rest of the sidebar.
 */
export function refreshCodeButton(): void {
  if (!sidebarEl) return;
  const buttons = [...sidebarEl.querySelectorAll<HTMLButtonElement>('.project-header button')];
  const button = buttons.find((b) => b.textContent === 'Code');
  if (!!button === codeViewAvailable()) return;
  if (!button) {
    buttons.filter((b) => b.textContent === 'Search' || b.textContent === 'Git').pop()?.after(codeButton());
  } else if (view === 'code') {
    view = 'files';
    renderSidebar();
  } else {
    button.remove();
  }
}

/** Show the sidebar's search view and put the cursor in its field. */
export function showFindInFiles(): void {
  const state = getProjectState();
  state.sidebarVisible = true;
  saveProjectState();
  view = 'search';
  renderSidebar();
  focusSearchInput();
}

export function closeFolder(): void {
  getProjectState().sidebarVisible = false;
  void setProjectRoot(null);
}

function initResize(): void {
  handleEl.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handleEl.setPointerCapture(e.pointerId);
    const state = getProjectState();
    const startX = e.clientX;
    const startWidth = state.sidebarWidth;
    const move = (ev: PointerEvent): void => {
      state.sidebarWidth = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth + ev.clientX - startX));
      sidebarEl.style.width = `${state.sidebarWidth}px`;
    };
    const up = (): void => {
      handleEl.removeEventListener('pointermove', move);
      handleEl.removeEventListener('pointerup', up);
      handleEl.removeEventListener('pointercancel', up);
      saveProjectState();
    };
    handleEl.addEventListener('pointermove', move);
    handleEl.addEventListener('pointerup', up);
    handleEl.addEventListener('pointercancel', up);
  });
}

export function initSidebar(): void {
  sidebarEl = document.getElementById('project-sidebar')!;
  handleEl = document.getElementById('project-resize-handle')!;
  initResize();

  onProjectChange(() => {
    listings.clear();
    readErrors.clear();
    search.results = null;
    search.error = '';
    searchSeq++;
    if (!getProjectRoot() || view === 'git' || view === 'code') view = 'files';
    renderSidebar();
  });
  onTabsChange(markActiveFile);
  let hadGit = getBranch() !== null;
  onGitChange(() => {
    const hasGit = getBranch() !== null;
    if (hasGit !== hadGit) {
      // The Git button comes or goes with the repository.
      hadGit = hasGit;
      if (!hasGit && view === 'git') view = 'files';
      renderSidebar();
      return;
    }
    if (!getProjectState().sidebarVisible) return;
    if (view === 'files') renderTree();
    else if (view === 'git') updateGitPanel();
  });

  const refresh = (): void => {
    if (getProjectState().sidebarVisible && view === 'files') void refreshTree();
  };
  let ticks = 0;
  setInterval(() => {
    // Each look at a remote folder is a command on the host: go easier.
    if (isRemotePath(getProjectRoot()) && ++ticks % REMOTE_REFRESH_EVERY !== 0) return;
    refresh();
  }, REFRESH_INTERVAL_MS);
  window.addEventListener('focus', refresh);

  renderSidebar();
}
