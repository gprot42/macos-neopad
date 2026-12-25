import * as monaco from 'monaco-editor';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getActiveTab, getTabs, onTabsChange, type Tab } from '../tabs/tab-store';
import { isNeoFile } from '../crypto/crypto-manager';
import { lockManager } from '../crypto/lock-manager';
import { getSideTab } from '../editor/split-view';
import { log } from '../utils/logger';
import { diffLines } from './diff';
import { getHead, onGitChange } from './git';

/**
 * Change markers: a coloured bar beside each line that differs from the
 * file's last commit (green added, blue modified, red where lines were
 * deleted), updated as you type. Shown for the tabs on screen.
 */

const RECOMPUTE_DELAY_MS = 250;
/** Without an open folder nothing reports commits; re-read this often at most. */
const BASELINE_MAX_AGE_MS = 15000;
const MAX_LINES = 50000;

interface Tracked {
  path: string;
  /** What the baseline was read for: the repository's HEAD, if known. */
  head: string | null;
  loadedAt: number;
  /** The file's lines at the last commit; null = it has none (no markers). */
  baseline: string[] | null;
  loading: boolean;
  decorations: string[];
  listener: monaco.IDisposable;
  timer: ReturnType<typeof setTimeout> | null;
}

const tracked = new Map<string, Tracked>();

function eligible(tab: Tab): boolean {
  return !!tab.filePath && !tab.hex && !isNeoFile(tab.filePath) && !lockManager.isLocked(tab.id);
}

/** The committed text of a tab's file, or null. Used by the diff view too. */
export async function headText(tab: Tab): Promise<string | null> {
  if (!tab.filePath || !isTauri()) return null;
  return invoke<string | null>('git_head_file', { path: tab.filePath });
}

function decorate(tab: Tab, t: Tracked): void {
  const model = tab.model;
  if (model.isDisposed()) return;
  const next: monaco.editor.IModelDeltaDecoration[] = [];
  const lineCount = model.getLineCount();
  if (t.baseline && lineCount <= MAX_LINES && t.baseline.length <= MAX_LINES) {
    const bar = (line: number, endLine: number, cls: string): void => {
      next.push({
        range: new monaco.Range(line, 1, endLine, 1),
        options: { isWholeLine: true, linesDecorationsClassName: `git-gutter ${cls}` },
      });
    };
    for (const h of diffLines(t.baseline, model.getLinesContent())) {
      if (h.modCount === 0) {
        // Lines were removed here: mark the join.
        const line = Math.min(h.modStart + 1, lineCount);
        bar(line, line, h.modStart >= lineCount ? 'git-gutter-deleted-below' : 'git-gutter-deleted');
      } else {
        bar(h.modStart + 1, h.modStart + h.modCount, h.origCount === 0 ? 'git-gutter-added' : 'git-gutter-modified');
      }
    }
  }
  t.decorations = model.deltaDecorations(t.decorations, next);
}

async function loadBaseline(tab: Tab, t: Tracked): Promise<void> {
  if (t.loading) return;
  t.loading = true;
  const path = t.path;
  const head = getHead();
  try {
    const text = await headText(tab);
    if (tracked.get(tab.id) !== t || tab.filePath !== path) return;
    t.baseline = text === null ? null : text.split(/\r?\n/);
    t.head = head;
    t.loadedAt = Date.now();
    decorate(tab, t);
  } catch (err) {
    // Remote host unreachable: keep the markers there are.
    log.info('git: no committed version for', path, err instanceof Error ? err.message : String(err));
  } finally {
    t.loading = false;
  }
}

function untrack(id: string): void {
  const t = tracked.get(id);
  if (!t) return;
  t.listener.dispose();
  if (t.timer) clearTimeout(t.timer);
  const tab = getTabs().find((x) => x.id === id);
  if (tab && !tab.model.isDisposed()) tab.model.deltaDecorations(t.decorations, []);
  tracked.delete(id);
}

function track(tab: Tab): void {
  let t = tracked.get(tab.id);
  if (t && (t.path !== tab.filePath || !eligible(tab))) {
    untrack(tab.id);
    t = undefined;
  }
  if (!eligible(tab)) return;
  if (!t) {
    const fresh: Tracked = {
      path: tab.filePath!,
      head: null,
      loadedAt: 0,
      baseline: null,
      loading: false,
      decorations: [],
      timer: null,
      listener: tab.model.onDidChangeContent(() => {
        if (fresh.timer) clearTimeout(fresh.timer);
        fresh.timer = setTimeout(() => decorate(tab, fresh), RECOMPUTE_DELAY_MS);
      }),
    };
    tracked.set(tab.id, fresh);
    void loadBaseline(tab, fresh);
    return;
  }
  // The last commit may have moved since the baseline was read.
  const head = getHead();
  const stale = head !== null ? head !== t.head : Date.now() - t.loadedAt > BASELINE_MAX_AGE_MS;
  if (stale) void loadBaseline(tab, t);
}

function sync(): void {
  const open = new Set(getTabs().map((t) => t.id));
  for (const id of [...tracked.keys()]) {
    if (!open.has(id)) untrack(id);
  }
  const shown = [getActiveTab(), getSideTab()].filter((t): t is Tab => !!t);
  for (const tab of shown) track(tab);
}

export function initGitGutter(): void {
  if (!isTauri()) return;
  onTabsChange(sync);
  onGitChange(sync);
  window.addEventListener('focus', sync);
  sync();
}
