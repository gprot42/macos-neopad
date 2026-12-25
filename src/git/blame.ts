import * as monaco from 'monaco-editor';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getFocusedEditor, getFocusedTab } from '../editor/split-view';
import { isNeoFile } from '../crypto/crypto-manager';
import { lockManager } from '../crypto/lock-manager';
import { settingsStore } from '../settings/settings-store';
import { onTabsChange, type Tab } from '../tabs/tab-store';
import { parentDir } from '../remote/paths';
import { log } from '../utils/logger';
import { getHead, onGitChange } from './git';
import { showHistory, timeAgo, type Commit } from './history';

/**
 * Line authors: who last changed the line the cursor is on, shown in grey at
 * its end (View → Toggle Line Authors). Works on the text as it is now, so
 * lines typed since the last commit are left blank.
 */

const DELAY_MS = 600;
const MAX_LINES = 20000;

interface BlameCommit {
  hash: string;
  author: string;
  time: number;
  subject: string;
}

interface Blame {
  commits: BlameCommit[];
  lines: number[];
}

interface Known {
  version: number;
  head: string | null;
  path: string;
  /** How it is encoded. */
  saved: string;
  blame: Blame | null;
}

const known = new WeakMap<monaco.editor.ITextModel, Known>();
const pending = new WeakMap<monaco.editor.ITextModel, Promise<Blame | null>>();
let shown: { model: monaco.editor.ITextModel; ids: string[] } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function eligible(tab: Tab | null): tab is Tab & { filePath: string } {
  return !!tab?.filePath && !tab.hex && !isNeoFile(tab.filePath) && !lockManager.isLocked(tab.id) && tab.model.getLineCount() <= MAX_LINES;
}

/** Blame for the tab's text as it is now, from the last answer if still good. */
async function blameFor(tab: Tab & { filePath: string }): Promise<Blame | null> {
  const model = tab.model;
  const have = known.get(model);
  // Another encoding is another file, as far as Git is concerned.
  const saved = `${tab.encoding}${tab.bom ? ' with BOM' : ''}`;
  if (have && have.version === model.getVersionId() && have.head === getHead() && have.path === tab.filePath && have.saved === saved) return have.blame;
  const busy = pending.get(model);
  if (busy) {
    await busy.catch(() => null);
    return model.isDisposed() ? null : blameFor(tab);
  }
  const version = model.getVersionId();
  const head = getHead();
  const path = tab.filePath;
  const asked = invoke<Blame | null>('git_blame', { path, text: model.getValue(), encoding: tab.encoding, bom: tab.bom });
  pending.set(model, asked);
  try {
    const blame = await asked;
    known.set(model, { version, head, path, saved, blame });
    return blame;
  } finally {
    pending.delete(model);
  }
}

function clear(): void {
  // Forgotten first: taking it away can move the cursor, which leads back here.
  const old = shown;
  shown = null;
  if (old && !old.model.isDisposed()) old.model.deltaDecorations(old.ids, []);
}

function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~&]/g, '\\$&');
}

async function update(): Promise<void> {
  const tab = getFocusedTab();
  const editor = getFocusedEditor();
  if (!settingsStore.get().lineBlame || !eligible(tab) || !editor || editor.getModel() !== tab.model) {
    clear();
    return;
  }
  let blame: Blame | null;
  try {
    blame = await blameFor(tab);
  } catch (err) {
    log.info('blame:', err instanceof Error ? err.message : String(err));
    return;
  }
  // The cursor, tab or text may have moved on while git was looking.
  const line = editor.getPosition()?.lineNumber ?? 0;
  const model = tab.model;
  if (model.isDisposed() || editor.getModel() !== model || known.get(model)?.version !== model.getVersionId()) return;
  clear();
  const commit = blame?.commits[blame.lines[line - 1] ?? -1];
  if (!commit) return;
  const end = model.getLineMaxColumn(line);
  shown = {
    model,
    ids: model.deltaDecorations([], [
      {
        range: new monaco.Range(line, end, line, end),
        options: {
          showIfCollapsed: true,
          after: {
            content: `    ${commit.author}, ${timeAgo(commit.time)} · ${commit.subject.slice(0, 80)}`,
            inlineClassName: 'line-blame',
            cursorStops: monaco.editor.InjectedTextCursorStops.None,
          },
          hoverMessage: {
            value: `**${escapeMarkdown(commit.subject)}**\n\n${escapeMarkdown(commit.author)}, ${escapeMarkdown(new Date(commit.time * 1000).toLocaleString())} · \`${commit.hash.slice(0, 10)}\``,
          },
        },
      },
    ]),
  };
}

function schedule(delay = DELAY_MS): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void update(), delay);
}

/** Show the commit that last changed the line the cursor is on. */
export async function showLineCommit(): Promise<void> {
  const tab = getFocusedTab();
  const line = getFocusedEditor()?.getPosition()?.lineNumber ?? 1;
  if (!eligible(tab)) {
    alert('This tab is not a file with a Git history.');
    return;
  }
  try {
    const blame = await blameFor(tab);
    const commit = blame?.commits[blame.lines[line - 1] ?? -1];
    if (!commit) {
      alert(blame ? 'This line has not been committed yet.' : 'This file is not in Git yet.');
      return;
    }
    const full: Commit = { ...commit, refs: '', path: null, oldPath: null, status: null };
    // Which of the commit's files this is, under the name it had then.
    const history = await invoke<Commit[]>('git_log', { root: parentDir(tab.filePath), file: tab.filePath, skip: 0, limit: 500 }).catch(() => []);
    full.path = history.find((c) => c.hash === commit.hash)?.path ?? null;
    showHistory({ root: parentDir(tab.filePath), commit: full });
  } catch (err) {
    alert(err instanceof Error ? err.message : String(err));
  }
}

export function toggleBlame(): void {
  settingsStore.update({ lineBlame: !settingsStore.get().lineBlame });
}

export function initBlame(): void {
  if (!isTauri()) return;
  // Every editor, the split pane's included, whenever it appears.
  const watch = (ed: monaco.editor.ICodeEditor): void => {
    ed.onDidChangeCursorPosition((e) => {
      if (!settingsStore.get().lineBlame) return;
      // Off the old line at once; the new line's author follows shortly.
      if (shown && shown.model === ed.getModel() && shown.model.getDecorationRange(shown.ids[0])?.startLineNumber !== e.position.lineNumber) clear();
      schedule();
    });
    ed.onDidChangeModelContent(() => {
      if (!settingsStore.get().lineBlame) return;
      clear();
      schedule();
    });
  };
  monaco.editor.getEditors().forEach(watch);
  monaco.editor.onDidCreateEditor(watch);
  onTabsChange(() => settingsStore.get().lineBlame && schedule());
  onGitChange(() => settingsStore.get().lineBlame && schedule());
  let on = settingsStore.get().lineBlame;
  settingsStore.onChange((s) => {
    if (s.lineBlame === on) return;
    on = s.lineBlame;
    schedule(0);
  });
  if (on) schedule();
}
