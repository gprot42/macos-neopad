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
import { trackSave } from '../file/disk-watch';
import { isDocxTab } from '../file/file-ops';
import { isNeoFile } from '../crypto/crypto-manager';
import { detectLanguage } from '../editor/languages';
import { dirStatus, fileStatus, onGitChange, refreshGit } from '../git/git';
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

type View = 'files' | 'search';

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
      row.addEventListener('click', () => {
        if (entry.isDir) void toggleDir(entry.path);
        else void openProjectFile(entry.path);
      });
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

function entryMenu(root: string, entry: DirEntry): (MenuItem | null)[] {
  const dir = entry.isDir ? entry.path : parentDir(entry.path);
  const items: (MenuItem | null)[] = [
    { label: 'New File…', onClick: () => void createIn(dir, false) },
    { label: 'New Folder…', onClick: () => void createIn(dir, true) },
    null,
    { label: 'Rename…', onClick: () => void renameEntry(entry) },
    { label: 'Copy Path', onClick: () => void navigator.clipboard.writeText(pathOnHost(entry.path)) },
  ];
  if (!isRemotePath(entry.path)) {
    items.push({
      label: 'Reveal in Finder',
      onClick: () => void invoke('project_reveal', { path: entry.path }).catch((e) => alert(errorText(e))),
    });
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

function scheduleSearch(): void {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void runSearch(), SEARCH_DEBOUNCE_MS);
}

function renderResults(): void {
  if (!resultsEl) return;
  resultsEl.replaceChildren();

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
    head.append(twist, name, dir, count);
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
      iconButton('Search', 'Find in Files (⇧⌘F)', () => setView('search'), view === 'search'),
    );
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
  resultsEl = document.createElement('div');
  resultsEl.className = 'search-results';
  bodyEl.append(form, resultsEl);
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
    if (!getProjectRoot()) view = 'files';
    renderSidebar();
  });
  onTabsChange(markActiveFile);
  onGitChange(() => {
    if (getProjectState().sidebarVisible && view === 'files') renderTree();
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
