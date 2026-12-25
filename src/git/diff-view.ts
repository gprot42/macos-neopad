import * as monaco from 'monaco-editor';
import { settingsStore } from '../settings/settings-store';
import type { Tab } from '../tabs/tab-store';
import { headText } from './gutter';

/**
 * View → Show Changes (Git): the file as of its last commit beside the tab
 * as it is now. The right-hand side is the tab itself, so it can be edited
 * in place.
 */

let closeCurrent: (() => void) | null = null;

export function isDiffViewOpen(): boolean {
  return closeCurrent !== null;
}

export async function showChanges(tab: Tab | null): Promise<void> {
  if (closeCurrent) {
    closeCurrent();
    return;
  }
  if (!tab) return;
  if (!tab.filePath) {
    alert('This tab has not been saved to a file, so there is nothing to compare it with.');
    return;
  }
  if (tab.hex) {
    alert('Changes are compared as text. Show this tab as text first.');
    return;
  }
  let committed: string | null;
  try {
    committed = await headText(tab);
  } catch (err) {
    alert(`Could not read the last committed version: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (committed === null) {
    alert(`"${tab.title}" has no committed version to compare with. It is new, or not in a Git repository.`);
    return;
  }
  if (closeCurrent) return;

  const overlay = document.createElement('div');
  overlay.id = 'git-diff-overlay';
  const header = document.createElement('div');
  header.className = 'git-diff-header';
  const title = document.createElement('span');
  title.className = 'git-diff-title';
  title.textContent = `${tab.title} — last commit (left) and now (right)`;
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = 'Close';
  header.append(title, closeBtn);
  const body = document.createElement('div');
  body.className = 'git-diff-body';
  overlay.append(header, body);
  document.body.appendChild(overlay);

  const original = monaco.editor.createModel(committed, tab.language);
  const settings = settingsStore.get();
  const diff = monaco.editor.createDiffEditor(body, {
    automaticLayout: true,
    originalEditable: false,
    renderSideBySide: true,
    fontSize: settings.fontSize,
    fontFamily: "'SF Mono', 'Fira Code', 'JetBrains Mono', Menlo, Monaco, 'Courier New', monospace",
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
  });
  diff.setModel({ original, modified: tab.model });
  // Start at the first change rather than the top of the file.
  const jump = diff.onDidUpdateDiff(() => {
    jump.dispose();
    const first = diff.getLineChanges()?.[0];
    if (first) diff.revealLineInCenter(Math.max(1, first.modifiedStartLineNumber));
  });

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  const close = (): void => {
    closeCurrent = null;
    document.removeEventListener('keydown', onKey, true);
    jump.dispose();
    // The tab's own model must outlive the view.
    diff.setModel(null);
    diff.dispose();
    original.dispose();
    overlay.remove();
  };
  closeCurrent = close;
  document.addEventListener('keydown', onKey, true);
  closeBtn.addEventListener('click', close);
  diff.getModifiedEditor().focus();
}
