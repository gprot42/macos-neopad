import * as monaco from 'monaco-editor';
import { invoke } from '@tauri-apps/api/core';
import { settingsStore } from '../settings/settings-store';
import { displayOptions } from '../editor/editor-manager';
import { detectLanguage } from '../editor/languages';
import { getProjectRoot } from '../project/project';
import { parentDir } from '../remote/paths';

/**
 * Git history: the commits of the repository or of one file, and what each
 * of them changed. Read-only.
 */

export interface Commit {
  hash: string;
  author: string;
  /** Seconds since 1970. */
  time: number;
  refs: string;
  subject: string;
  path: string | null;
  oldPath: string | null;
  status: string | null;
}

interface CommitFile {
  path: string;
  oldPath: string | null;
  status: string;
}

interface CommitDetails {
  message: string;
  files: CommitFile[];
}

interface FileAt {
  exists: boolean;
  text: string | null;
}

const PAGE = 100;

let closeCurrent: (() => void) | null = null;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** "3 months ago", or the date once that says more. */
export function timeAgo(seconds: number, now = Date.now()): string {
  const s = Math.max(0, now / 1000 - seconds);
  const say = (n: number, unit: string): string => `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  if (s < 60) return 'just now';
  if (s < 3600) return say(Math.floor(s / 60), 'minute');
  if (s < 86400) return say(Math.floor(s / 3600), 'hour');
  if (s < 86400 * 30) return say(Math.floor(s / 86400), 'day');
  if (s < 86400 * 365) return say(Math.floor(s / (86400 * 30)), 'month');
  return say(Math.floor(s / (86400 * 365)), 'year');
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export interface HistoryOptions {
  /** A folder in the repository (local or `ssh://`). */
  root: string;
  /** Show this file's history rather than the whole repository's. */
  file?: string;
  /** Show just this one commit, at this file if it is among the changes. */
  commit?: Commit;
}

export function showHistory(options: HistoryOptions): void {
  closeCurrent?.();
  const { root, file } = options;

  const overlay = el('div', 'git-history');
  overlay.id = 'git-diff-overlay';
  const header = el('div', 'git-diff-header');
  const fileName = file?.split('/').pop();
  header.append(el('span', 'git-diff-title', options.commit ? 'Commit' : file ? `History of ${fileName}` : 'Repository history'));
  const closeBtn = el('button', '', 'Close');
  closeBtn.type = 'button';
  header.append(closeBtn);

  const body = el('div', 'history-body');
  const side = el('div', 'history-side');
  const list = el('div', 'history-commits');
  list.tabIndex = 0;
  const detail = el('div', 'history-detail');
  const main = el('div', 'history-main');
  const caption = el('div', 'history-caption');
  const diffEl = el('div', 'history-diff');
  const notice = el('div', 'history-notice hidden');
  main.append(caption, diffEl, notice);
  if (!options.commit) side.append(list);
  side.append(detail);
  body.append(side, main);
  overlay.append(header, body);
  document.body.appendChild(overlay);

  const settings = settingsStore.get();
  const diff = monaco.editor.createDiffEditor(diffEl, {
    ...displayOptions(settings),
    automaticLayout: true,
    readOnly: true,
    originalEditable: false,
    renderSideBySide: true,
    fontSize: settings.fontSize,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
  });

  let commits: Commit[] = [];
  let selected: Commit | null = null;
  let done = false;
  let loading = false;
  let closed = false;
  /** Bumped by every selection, so a slow answer to an old one is dropped. */
  let turn = 0;

  const say = (text: string | null): void => {
    notice.textContent = text ?? '';
    notice.classList.toggle('hidden', text === null);
    diffEl.classList.toggle('hidden', text !== null);
  };

  const setModels = (original: string, modified: string, language: string): void => {
    const old = diff.getModel();
    diff.setModel({
      original: monaco.editor.createModel(original, language),
      modified: monaco.editor.createModel(modified, language),
    });
    old?.original.dispose();
    old?.modified.dispose();
  };

  const jump = diff.onDidUpdateDiff(() => {
    const first = diff.getLineChanges()?.[0];
    if (first) diff.revealLineInCenter(Math.max(1, first.modifiedStartLineNumber));
  });

  const showFile = async (commit: Commit, f: CommitFile, mine: number): Promise<void> => {
    caption.textContent = f.oldPath && f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path;
    say('Loading…');
    const at = (parent: boolean, path: string): Promise<FileAt> =>
      invoke<FileAt>('git_file_at', { root, hash: commit.hash, parent, path });
    try {
      const [before, after] = await Promise.all([at(true, f.oldPath ?? f.path), at(false, f.path)]);
      if (closed || mine !== turn) return;
      if ((before.exists && before.text === null) || (after.exists && after.text === null)) {
        say('This file is not text, or is too large to show.');
        return;
      }
      if (!before.exists && !after.exists) {
        say('There is nothing to show for this file (a submodule, perhaps).');
        return;
      }
      setModels(before.text ?? '', after.text ?? '', detectLanguage(f.path));
      say(before.text === after.text ? 'The text did not change in this commit.' : null);
      if (before.text !== after.text) diff.layout();
    } catch (err) {
      if (!closed && mine === turn) say(errorText(err));
    }
  };

  const select = async (commit: Commit): Promise<void> => {
    selected = commit;
    const mine = ++turn;
    list.querySelectorAll<HTMLElement>('.history-commit').forEach((row) => {
      const on = row.dataset.hash === commit.hash;
      row.classList.toggle('selected', on);
      if (on) row.scrollIntoView({ block: 'nearest' });
    });
    caption.textContent = '';
    say('Loading…');
    let details: CommitDetails;
    try {
      details = await invoke<CommitDetails>('git_commit_details', { root, hash: commit.hash });
    } catch (err) {
      if (!closed && mine === turn) say(errorText(err));
      return;
    }
    if (closed || mine !== turn) return;

    detail.replaceChildren();
    detail.append(el('div', 'history-message', details.message));
    const by = el('div', 'history-by', `${commit.author} · ${new Date(commit.time * 1000).toLocaleString()} · `);
    const hash = el('button', 'history-hash', commit.hash.slice(0, 10));
    hash.type = 'button';
    hash.title = 'Copy the full commit id';
    hash.addEventListener('click', () => {
      void navigator.clipboard.writeText(commit.hash).then(() => {
        hash.textContent = 'Copied';
        setTimeout(() => { hash.textContent = commit.hash.slice(0, 10); }, 1200);
      });
    });
    by.append(hash);
    detail.append(by);
    const rows: HTMLElement[] = [];
    const pick = (f: CommitFile, row: HTMLElement): void => {
      rows.forEach((r) => r.classList.toggle('selected', r === row));
      void showFile(commit, f, ++turn);
    };
    for (const f of details.files) {
      const row = el('div', 'history-file');
      row.title = f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
      const slash = f.path.lastIndexOf('/');
      row.append(
        el('span', 'git-change-name', f.path.slice(slash + 1)),
        el('span', 'git-change-dir', slash === -1 ? '' : f.path.slice(0, slash)),
        el('span', `git-change-status git-status-${f.status}`, f.status),
      );
      row.addEventListener('click', () => pick(f, row));
      rows.push(row);
      detail.append(row);
    }
    // In a file's history, that file; it may have had another name then.
    const wanted = Math.max(0, details.files.findIndex((f) => f.path === commit.path));
    if (details.files.length) pick(details.files[wanted], rows[wanted]);
    else say('This commit changed no files.');
  };

  const renderCommits = (): void => {
    list.querySelector('.history-more')?.remove();
    for (const c of commits.slice(list.querySelectorAll('.history-commit').length)) {
      const row = el('div', 'history-commit');
      row.dataset.hash = c.hash;
      row.title = c.subject;
      const top = el('div', 'history-subject');
      for (const ref of c.refs.split(', ').filter(Boolean)) {
        top.append(el('span', 'history-ref', ref.replace('HEAD -> ', '').replace('tag: ', '')));
      }
      top.append(c.subject || '(no message)');
      row.append(top, el('div', 'history-meta', `${c.author} · ${timeAgo(c.time)}`));
      row.addEventListener('click', () => {
        list.focus();
        void select(c);
      });
      list.append(row);
    }
    if (commits.length === 0) list.replaceChildren(el('div', 'project-empty', file ? 'This file has no commits yet.' : 'No commits yet.'));
    else if (!done) {
      const more = el('button', 'history-more', loading ? 'Loading…' : 'Load More');
      more.type = 'button';
      more.disabled = loading;
      more.addEventListener('click', () => void load());
      list.append(more);
    }
  };

  const load = async (): Promise<void> => {
    if (loading || done) return;
    loading = true;
    if (commits.length) renderCommits();
    try {
      const page = await invoke<Commit[]>('git_log', { root, file: file ?? null, skip: commits.length, limit: PAGE });
      if (closed) return;
      commits = commits.concat(page);
      done = page.length < PAGE;
      loading = false;
      renderCommits();
      if (!selected && commits[0]) void select(commits[0]);
      else if (!commits[0]) say('');
    } catch (err) {
      loading = false;
      if (!closed) {
        if (commits.length) renderCommits();
        say(errorText(err));
      }
    }
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && document.activeElement === list && selected) {
      e.preventDefault();
      const next = commits[commits.findIndex((c) => c.hash === selected!.hash) + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) void select(next);
    }
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    closeCurrent = null;
    document.removeEventListener('keydown', onKey, true);
    jump.dispose();
    const models = diff.getModel();
    diff.dispose();
    models?.original.dispose();
    models?.modified.dispose();
    overlay.remove();
  };
  closeCurrent = close;
  document.addEventListener('keydown', onKey, true);
  closeBtn.addEventListener('click', close);

  if (options.commit) {
    void select(options.commit);
  } else {
    list.append(el('div', 'project-empty', 'Loading…'));
    void load().then(() => list.querySelector('.history-commit') && list.querySelector('.project-empty')?.remove());
    list.focus();
  }
}

/** Git → File History, for a saved file. */
export function showFileHistory(path: string | null): void {
  if (!path) {
    alert('This tab has not been saved to a file, so it has no history.');
    return;
  }
  showHistory({ root: parentDir(path), file: path });
}

/** Git → Repository History, of the open folder. */
export function showRepositoryHistory(): void {
  const root = getProjectRoot();
  if (!root) {
    alert('Open a folder that is a Git repository first.');
    return;
  }
  showHistory({ root });
}
