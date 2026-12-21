import { invoke } from '@tauri-apps/api/core';
import { getTabs } from '../tabs/tab-store';
import { getProjectRoot, openProjectFile } from '../project/project';
import { pathOnHost } from '../remote/paths';
import { promptText } from '../utils/dialogs';
import { showRepositoryHistory } from './history';
import { getBranch, getChanges, getSyncState, refreshGit, type Change } from './git';

/**
 * The Git view of the sidebar: what has changed, staging, committing,
 * discarding, and switching branch. Every change to the repository here is
 * one explicit click, and discarding asks first.
 */

const STATUS_TITLE: Record<string, string> = {
  M: 'Modified',
  A: 'Added',
  D: 'Deleted',
  R: 'Renamed',
  U: 'Untracked',
  C: 'Merge conflict',
};
const NEW_BRANCH = '\u0000new';

let message = '';
let busy = false;
let listEl: HTMLElement | null = null;
let commitBtn: HTMLButtonElement | null = null;
let branchEl: HTMLSelectElement | null = null;
let errorEl: HTMLElement | null = null;
let branches: string[] = [];
let syncEl: HTMLElement | null = null;
let stashCount = 0;
/** The network action in progress, for its button's label. */
let syncing: string | null = null;
/** Called after an action so the file tree catches up too. */
let afterAction: () => void = () => {};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function run(action: () => Promise<unknown>): Promise<boolean> {
  if (busy) return false;
  busy = true;
  if (errorEl) errorEl.textContent = '';
  let ok = true;
  try {
    await action();
  } catch (err) {
    ok = false;
    if (errorEl) errorEl.textContent = errorText(err);
  }
  busy = false;
  await refreshGit();
  afterAction();
  return ok;
}

function unsavedTabs(root: string): number {
  return getTabs().filter((t) => t.isDirty && t.filePath?.startsWith(`${root}/`)).length;
}

async function commit(root: string): Promise<void> {
  const changes = getChanges();
  const staged = changes.filter((c) => c.staged).length;
  if (!message.trim()) {
    if (errorEl) errorEl.textContent = 'Enter a commit message.';
    return;
  }
  if (changes.length === 0) return;
  const all = staged === 0;
  if (all && !confirm(`Nothing is staged. Commit all ${changes.length} changed file${changes.length === 1 ? '' : 's'}?`)) {
    return;
  }
  const unsaved = unsavedTabs(root);
  if (
    unsaved &&
    !confirm(
      `${unsaved === 1 ? 'An open file has' : `${unsaved} open files have`} unsaved changes, which will not be in this commit. Commit anyway?`,
    )
  ) {
    return;
  }
  if (await run(() => invoke('git_commit', { root, message, all }))) {
    message = '';
    const box = document.getElementById('git-message') as HTMLTextAreaElement | null;
    if (box) box.value = '';
  }
}

async function discard(root: string, change: Change): Promise<void> {
  const name = change.path.replace(/\/$/, '').split('/').pop();
  if (change.status === 'U') {
    if (!confirm(`Delete "${name}"? It is not in Git, so this is the only copy.`)) return;
    await run(() => invoke('project_delete', { root, path: change.path.replace(/\/$/, '') }));
    return;
  }
  if (!confirm(`Discard the changes to "${name}"?\n\nIt goes back to the last commit. This cannot be undone.`)) return;
  await run(() => invoke('git_discard', { root, paths: [change.path] }));
}

async function loadBranches(root: string): Promise<void> {
  try {
    branches = await invoke<string[]>('git_branches', { root });
  } catch {
    branches = [];
  }
  renderBranches();
}

function renderBranches(): void {
  if (!branchEl) return;
  const current = getBranch() ?? '';
  const names = branches.includes(current) || !current ? branches : [current, ...branches];
  branchEl.replaceChildren();
  for (const name of names) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = `⎇ ${name}`;
    // "detached at …" and the like are shown but cannot be chosen.
    option.disabled = !branches.includes(name);
    branchEl.appendChild(option);
  }
  const add = document.createElement('option');
  add.value = NEW_BRANCH;
  add.textContent = 'New Branch…';
  branchEl.appendChild(add);
  branchEl.value = current;
}

async function switchBranch(root: string): Promise<void> {
  if (!branchEl) return;
  const choice = branchEl.value;
  let create = false;
  let branch = choice;
  if (choice === NEW_BRANCH) {
    const name = await promptText({
      title: 'New Branch',
      message: `Starts from ${getBranch() ?? 'the current commit'} and switches to it. Uncommitted changes come along.`,
      placeholder: 'Branch name',
      confirmLabel: 'Create',
      validate: (v) => (/[\s~^:?*[\\]|\.\.|^-/.test(v) ? 'That is not a usable branch name.' : null),
    });
    if (!name) {
      renderBranches();
      return;
    }
    branch = name;
    create = true;
  }
  await run(() => invoke('git_switch', { root, branch, create }));
  await loadBranches(root);
}

async function loadStashCount(root: string): Promise<void> {
  try {
    stashCount = await invoke<number>('git_stash_count', { root });
  } catch {
    stashCount = 0;
  }
  renderSync(root);
}

async function sync(root: string, action: 'fetch' | 'pull' | 'push'): Promise<void> {
  if (busy) return;
  if (action === 'pull') {
    const unsaved = unsavedTabs(root);
    if (unsaved && !confirm(`${unsaved === 1 ? 'An open file has' : `${unsaved} open files have`} unsaved changes. Pulling may change those files on disk. Pull anyway?`)) return;
  }
  syncing = action;
  renderSync(root);
  await run(() => invoke('git_sync', { root, action }));
  syncing = null;
  renderSync(root);
}

async function stash(root: string, pop: boolean): Promise<void> {
  if (!pop) {
    const unsaved = unsavedTabs(root);
    const note = unsaved ? `\n\nUnsaved changes in open tabs are not included; save first if you want them put aside too.` : '';
    if (!confirm(`Put all uncommitted changes aside (stash)?\n\nThe files go back to the last commit; "Restore Stash" brings the changes back.${note}`)) return;
  }
  await run(() => invoke('git_stash', { root, pop }));
  await loadStashCount(root);
}

/** The Pull / Push / Fetch and stash buttons. */
function renderSync(root: string): void {
  if (!syncEl) return;
  const { upstream, ahead, behind } = getSyncState();
  syncEl.replaceChildren();
  const button = (label: string, title: string, onClick: () => void, disabled = false): void => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.title = title;
    btn.disabled = disabled || syncing !== null;
    btn.addEventListener('click', onClick);
    syncEl!.appendChild(btn);
  };
  const where = upstream ?? 'the server';
  button(
    syncing === 'pull' ? 'Pulling…' : `↓ Pull${behind ? ` ${behind}` : ''}`,
    upstream ? `Bring in ${behind || 'any'} new commit${behind === 1 ? '' : 's'} from ${where}` : 'This branch has not been pushed yet, so there is nothing to pull',
    () => void sync(root, 'pull'),
    !upstream,
  );
  button(
    syncing === 'push' ? 'Pushing…' : `↑ Push${ahead ? ` ${ahead}` : ''}`,
    upstream ? `Send ${ahead || 'any'} commit${ahead === 1 ? '' : 's'} to ${where}` : 'Send this branch to the server for the first time',
    () => void sync(root, 'push'),
  );
  button(syncing === 'fetch' ? 'Fetching…' : 'Fetch', 'Check the server for new commits, without changing any files', () => void sync(root, 'fetch'));
  button('History', 'The commits so far, and what each changed', showRepositoryHistory);
  const changes = getChanges().length;
  if (changes) button('Stash', 'Put all uncommitted changes aside', () => void stash(root, false));
  if (stashCount) button(`Restore Stash${stashCount > 1 ? ` (${stashCount})` : ''}`, 'Bring back the changes most recently put aside', () => void stash(root, true));
}

function iconButton(label: string, title: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function renderList(root: string): void {
  if (!listEl) return;
  const changes = getChanges();
  const staged = changes.filter((c) => c.staged);
  const unstaged = changes.filter((c) => c.unstaged);
  if (commitBtn) {
    commitBtn.textContent = staged.length ? `Commit Staged (${staged.length})` : `Commit All (${changes.length})`;
    commitBtn.disabled = changes.length === 0;
  }
  renderBranches();
  renderSync(root);
  listEl.replaceChildren();

  if (changes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'project-empty';
    empty.textContent = 'No changes since the last commit.';
    listEl.appendChild(empty);
    return;
  }

  const section = (title: string, items: Change[], isStaged: boolean): void => {
    if (items.length === 0) return;
    const head = document.createElement('div');
    head.className = 'git-section';
    const label = document.createElement('span');
    label.textContent = `${title} (${items.length})`;
    head.appendChild(label);
    const paths = items.map((c) => c.path);
    head.appendChild(
      isStaged
        ? iconButton('−', 'Unstage all', () => void run(() => invoke('git_unstage', { root, paths })))
        : iconButton('+', 'Stage all', () => void run(() => invoke('git_stage', { root, paths }))),
    );
    listEl!.appendChild(head);

    for (const change of items) {
      const rel = pathOnHost(change.path).slice(pathOnHost(root).length + 1).replace(/\/$/, '');
      const slash = rel.lastIndexOf('/');
      const row = document.createElement('div');
      row.className = 'git-change';
      row.title = `${rel} — ${STATUS_TITLE[change.status] ?? ''}`;
      const name = document.createElement('span');
      name.className = 'git-change-name';
      name.textContent = rel.slice(slash + 1) + (change.path.endsWith('/') ? '/' : '');
      const dir = document.createElement('span');
      dir.className = 'git-change-dir';
      dir.textContent = slash === -1 ? '' : rel.slice(0, slash);
      const actions = document.createElement('span');
      actions.className = 'git-change-actions';
      if (isStaged) {
        actions.appendChild(
          iconButton('−', 'Unstage', () => void run(() => invoke('git_unstage', { root, paths: [change.path] }))),
        );
      } else {
        if (change.status === 'M' || change.status === 'D' || change.status === 'U') {
          actions.appendChild(
            iconButton('↩', change.status === 'U' ? 'Delete this untracked file' : 'Discard changes', () =>
              void discard(root, change),
            ),
          );
        }
        actions.appendChild(
          iconButton('+', 'Stage', () => void run(() => invoke('git_stage', { root, paths: [change.path] }))),
        );
      }
      const badge = document.createElement('span');
      badge.className = `git-change-status git-status-${change.status}`;
      badge.textContent = change.status;
      row.append(name, dir, actions, badge);
      if (change.status !== 'D' && !change.path.endsWith('/')) {
        row.addEventListener('click', () => void openProjectFile(change.path));
      }
      listEl!.appendChild(row);
    }
  };
  section('Staged Changes', staged, true);
  section('Changes', unstaged, false);
}

/** Bring the view up to date with the repository (keeps the typed message). */
export function updateGitPanel(): void {
  const root = getProjectRoot();
  if (root && listEl?.isConnected) renderList(root);
}

export function renderGitPanel(container: HTMLElement, root: string, onAction: () => void): void {
  afterAction = onAction;
  const top = document.createElement('div');
  top.className = 'git-top';
  branchEl = document.createElement('select');
  branchEl.className = 'git-branch';
  branchEl.title = 'Switch branch';
  branchEl.addEventListener('change', () => void switchBranch(root));
  const box = document.createElement('textarea');
  box.id = 'git-message';
  box.placeholder = 'Commit message (⌘↩ to commit)';
  box.rows = 3;
  box.spellcheck = true;
  box.value = message;
  box.addEventListener('input', () => {
    message = box.value;
  });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void commit(root);
    }
  });
  commitBtn = document.createElement('button');
  commitBtn.type = 'button';
  commitBtn.className = 'project-open-btn git-commit-btn';
  commitBtn.addEventListener('click', () => void commit(root));
  errorEl = document.createElement('div');
  errorEl.className = 'search-status error git-error';
  syncEl = document.createElement('div');
  syncEl.className = 'git-sync';
  top.append(branchEl, syncEl, box, commitBtn, errorEl);
  listEl = document.createElement('div');
  listEl.className = 'git-list';
  container.append(top, listEl);
  renderList(root);
  void loadBranches(root);
  void loadStashCount(root);
  void refreshGit();
}
