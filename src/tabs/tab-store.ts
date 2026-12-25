import * as monaco from 'monaco-editor';
import { detectLanguage } from '../editor/languages';
import { applyIndentationToModel } from '../editor/editor-manager';
import type { HexDoc } from '../hex/hex-doc';

export interface Tab {
  id: string;
  title: string;
  filePath: string | null;
  /** 'hex' while the tab shows bytes. */
  language: string;
  isDirty: boolean;
  /** Encoding the file was read in and is saved back as (WHATWG name). */
  encoding: string;
  /** Whether the file has a byte-order mark. */
  bom: boolean;
  model: monaco.editor.ITextModel;
  viewState: monaco.editor.ICodeEditorViewState | null;
  highlights: import('../editor/text-highlight').HighlightEntry[];
  /**
   * Set while the tab shows the bytes of its file. The bytes are then what is
   * edited and saved; the model is out of date, or empty, and must not be used.
   */
  hex: HexDoc | null;
}

type TabListener = () => void;

let tabs: Tab[] = [];
let activeId: string | null = null;
let untitledCounter = 0;
const listeners: TabListener[] = [];

function notify(): void {
  listeners.forEach((fn) => fn());
}

export function onTabsChange(fn: TabListener): void {
  listeners.push(fn);
}

export function getTabs(): Tab[] {
  return tabs;
}

export function getActiveTab(): Tab | null {
  return tabs.find((t) => t.id === activeId) ?? null;
}

export function getActiveId(): string | null {
  return activeId;
}

export function addTab(
  filePath: string | null = null,
  content: string = '',
  language?: string,
  hex: HexDoc | null = null,
): Tab {
  const id = crypto.randomUUID();
  const lang = language ?? (filePath ? detectLanguage(filePath) : 'plaintext');
  const title = filePath ? filePath.split('/').pop()! : `Untitled-${++untitledCounter}`;
  const uri = monaco.Uri.parse(`file:///${id}`);
  const model = monaco.editor.createModel(content, lang, uri);
  applyIndentationToModel(model);

  const tab: Tab = { id, title, filePath, language: lang, isDirty: false, encoding: 'UTF-8', bom: false, model, viewState: null, highlights: [], hex };
  tabs.push(tab);
  activeId = id;

  model.onDidChangeContent(() => {
    if (!tab.isDirty) {
      tab.isDirty = true;
      notify();
    }
  });

  if (hex) followHex(tab, hex);
  notify();
  return tab;
}

/** A tab with changed bytes is an unsaved one; back to how they were, it is not. */
function followHex(tab: Tab, hex: HexDoc): void {
  hex.follow(() => tab.filePath!);
  tab.isDirty = hex.isDirty;
  const stop = hex.onChange(() => {
    if (tab.hex !== hex) stop();
    else if (tab.isDirty !== hex.isDirty) {
      tab.isDirty = hex.isDirty;
      notify();
    }
  });
}

/** Show a tab's bytes, or its text again with null. */
export function setTabHex(id: string, hex: HexDoc | null): void {
  const tab = tabs.find((t) => t.id === id);
  if (!tab) return;
  tab.language = hex ? 'hex' : (tab.hex?.textLanguage ?? tab.language);
  tab.hex = hex;
  if (hex) followHex(tab, hex);
  else monaco.editor.setModelLanguage(tab.model, tab.language);
  notify();
}

export function removeTab(id: string): void {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;

  const tab = tabs[idx];
  tab.model.dispose();
  tabs.splice(idx, 1);

  if (activeId === id) {
    if (tabs.length > 0) {
      const newIdx = Math.min(idx, tabs.length - 1);
      activeId = tabs[newIdx].id;
    } else {
      activeId = null;
    }
  }

  notify();
}

export function setActive(id: string): void {
  if (tabs.some((t) => t.id === id)) {
    activeId = id;
    notify();
  }
}

export function closeAll(): void {
  tabs.forEach((t) => t.model.dispose());
  tabs = [];
  activeId = null;
  untitledCounter = 0;
  notify();
}

export function markClean(id: string): void {
  const tab = tabs.find((t) => t.id === id);
  if (tab) {
    tab.isDirty = false;
    notify();
  }
}

export function markDirty(id: string): void {
  const tab = tabs.find((t) => t.id === id);
  if (tab && !tab.isDirty) {
    tab.isDirty = true;
    notify();
  }
}

export function updateTabInfo(
  id: string,
  filePath: string,
  language?: string,
): void {
  const tab = tabs.find((t) => t.id === id);
  if (tab) {
    tab.filePath = filePath;
    tab.title = filePath.split('/').pop()!;
    if (language && tab.hex) {
      if (language !== 'hex') tab.hex.textLanguage = language;
    } else if (language) {
      tab.language = language;
      monaco.editor.setModelLanguage(tab.model, language);
    }
    notify();
  }
}

/** Name a tab that has no file (a download, say). Saving it renames it again. */
export function setTabTitle(id: string, title: string): void {
  const tab = tabs.find((t) => t.id === id);
  if (tab && title) {
    tab.title = title;
    notify();
  }
}

export function setTabEncoding(id: string, encoding: string, bom: boolean): void {
  const tab = tabs.find((t) => t.id === id);
  if (tab) {
    tab.encoding = encoding;
    tab.bom = bom;
    notify();
  }
}

export function setTabLanguage(id: string, language: string): void {
  const tab = tabs.find((t) => t.id === id);
  if (tab && !tab.hex) {
    tab.language = language;
    monaco.editor.setModelLanguage(tab.model, language);
    notify();
  }
}

export function moveTab(id: string, direction: -1 | 1): void {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const newIdx = idx + direction;
  if (newIdx < 0 || newIdx >= tabs.length) return;
  const tmp = tabs[idx];
  tabs[idx] = tabs[newIdx];
  tabs[newIdx] = tmp;
  notify();
}

export function reorderTab(fromId: string, toId: string): void {
  const fromIdx = tabs.findIndex((t) => t.id === fromId);
  const toIdx = tabs.findIndex((t) => t.id === toId);
  if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;
  const [tab] = tabs.splice(fromIdx, 1);
  tabs.splice(toIdx, 0, tab);
  notify();
}

/**
 * Move a tab to a specific destination index (in the final array, after removal).
 */
export function moveTabToIndex(fromId: string, destIdx: number): void {
  const fromIdx = tabs.findIndex((t) => t.id === fromId);
  if (fromIdx === -1) return;
  const [tab] = tabs.splice(fromIdx, 1);
  const clamped = Math.max(0, Math.min(destIdx, tabs.length));
  if (clamped === fromIdx) {
    // No-op: put it back
    tabs.splice(fromIdx, 0, tab);
    return;
  }
  tabs.splice(clamped, 0, tab);
  notify();
}

export function getDirtyTabs(): Tab[] {
  return tabs.filter((t) => t.isDirty);
}
