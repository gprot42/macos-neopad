import { getTabs, getActiveId, addTab, setActive, onTabsChange } from '../tabs/tab-store';
import { setEditorModel, getEditor } from '../editor/editor-manager';
import { isNeoFile } from '../crypto/crypto-manager';
import { lockManager } from '../crypto/lock-manager';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { closeAll } from '../tabs/tab-store';
import { log } from '../utils/logger';
import { HexDoc, type SavedHex } from '../hex/hex-doc';
import { settleEncryptedTabs, unsavedEncryptedTabs } from './quit-check';

const STORAGE_KEY = 'neopad-session';
const SAVE_INTERVAL_MS = 1000;
/** When the session was last stored here; outlives `clearSession`. */
const STAMP_KEY = 'neopad-session-stamp';

interface SavedTab {
  id: string;
  title: string;
  filePath: string | null;
  language: string;
  content: string;
  isDirty: boolean;
  encoding?: string;
  bom?: boolean;
  /** True when the tab belongs to an encrypted .neo file */
  isEncrypted?: boolean;
  /** Content left out to save room: nothing unsaved, so reopen the file. */
  fromDisk?: boolean;
  /** The tab shows bytes: which file version, and those not saved yet. */
  hex?: SavedHex;
}

interface SavedSession {
  tabs: SavedTab[];
  activeIdx: number;
  timestamp: number;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
const watchedModels = new WeakSet<import('monaco-editor').editor.ITextModel>();
const watchedBytes = new WeakSet<HexDoc>();

/**
 * `slim` leaves out the text of tabs with nothing unsaved (it is in their
 * files), for when everything together does not fit in the storage.
 */
function serializeSession(slim = false): SavedSession {
  const tabs = getTabs();
  const activeId = getActiveId();
  const activeIdx = tabs.findIndex((t) => t.id === activeId);

  return {
    tabs: tabs.map((t) => {
      if (t.hex) {
        // `fromDisk` is for versions before the hex view: they open the file.
        return { id: t.id, title: t.title, filePath: t.filePath, language: 'hex', content: '', isDirty: t.isDirty, fromDisk: true, hex: t.hex.save() };
      }
      const encrypted = t.filePath ? isNeoFile(t.filePath) : false;
      // A locked tab's editor is empty; its file is what there is to show.
      const locked = lockManager.isLocked(t.id);
      if (!encrypted && t.filePath && (locked || (slim && !t.isDirty))) {
        return { id: t.id, title: t.title, filePath: t.filePath, language: t.language, content: '', isDirty: false, fromDisk: true };
      }
      return {
        id: t.id,
        title: t.title,
        filePath: t.filePath,
        language: t.language,
        // Never persist plaintext content of encrypted files
        content: encrypted ? '' : t.model.getValue(),
        isDirty: encrypted ? false : t.isDirty,
        encoding: t.encoding,
        bom: t.bom,
        isEncrypted: encrypted || undefined,
      };
    }),
    activeIdx: Math.max(0, activeIdx),
    timestamp: Date.now(),
  };
}

let warnedFull = false;
/** What was stored last, to leave the storage alone while nothing changes. */
let stored: { content: string; full: string } | null = null;

/** Store the session; returns it in full (whatever fitted in the storage). */
function saveSession(): string {
  const session = serializeSession();
  // Its log grows by everything written until NeoPad quits: writing the same
  // again every few seconds came to gigabytes. What is returned then has the
  // time it was stored, so that the quit copy does not count as newer.
  const content = JSON.stringify({ ...session, timestamp: 0 });
  if (stored?.content === content) return stored.full;
  const full = JSON.stringify(session);
  try {
    localStorage.setItem(STAMP_KEY, String(session.timestamp));
  } catch {
    // Without the stamp the quit copy merely looks newer than it is.
  }
  stored = storeSession(full) ? { content, full } : null;
  return full;
}

/** False if nothing could be stored. */
function storeSession(full: string): boolean {
  try {
    localStorage.setItem(STORAGE_KEY, full);
    return true;
  } catch {
    // Too much open text for the storage: fall through.
  }
  try {
    // Unsaved text is what must not be lost; saved files can be read again.
    localStorage.setItem(STORAGE_KEY, JSON.stringify(serializeSession(true)));
    return true;
  } catch (err) {
    log.error('session: could not save:', err instanceof Error ? err.message : String(err));
    if (!warnedFull) {
      warnedFull = true;
      alert(
        'NeoPad cannot keep a safety copy of your unsaved changes: there is too much unsaved text open.\n\nSave your files so nothing is lost if NeoPad quits.',
      );
    }
    return false;
  }
}

let pendingReopens: string[] = [];

/** Files of the last session whose text was not kept: open them again. */
export function takePendingReopens(): string[] {
  const paths = pendingReopens;
  pendingReopens = [];
  return paths;
}

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSession, SAVE_INTERVAL_MS);
}

export function clearSession(): void {
  stored = null;
  localStorage.removeItem(STORAGE_KEY);
}

/**
 * Restore session from localStorage.
 * Returns true if tabs were restored.
 */
export function restoreSession(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return false;
    return restoreFrom(JSON.parse(raw));
  } catch {
    return false;
  }
}

/**
 * Quitting hands the open tabs to the app, which writes them to a file
 * before it exits (the storage used above may not reach the disk in that
 * last moment). If that file is newer than what the storage remembers, the
 * storage missed the end of the last session: use the file instead.
 */
export async function recoverFromQuitCopy(): Promise<void> {
  if (!isTauri()) return;
  try {
    const raw = await invoke<string | null>('recovery_read');
    if (!raw) return;
    const session: SavedSession = JSON.parse(raw);
    const stamp = Number(localStorage.getItem(STAMP_KEY) ?? 0);
    if (!session.tabs?.length || !(session.timestamp > stamp)) return;
    log.warn('session: storage missed the last quit (', stamp, '<', session.timestamp, '); restoring from the quit copy');
    closeAll();
    if (!restoreFrom(session)) {
      const fresh = addTab();
      setActive(fresh.id);
      setEditorModel(fresh.model);
    }
    saveSession();
  } catch (err) {
    log.error('session: could not read the quit copy:', err instanceof Error ? err.message : String(err));
  }
}

function restoreFrom(session: SavedSession): boolean {
  try {
    if (!session.tabs || session.tabs.length === 0) return false;

    let restoredCount = 0;
    for (const saved of session.tabs) {
      // Only restore tabs that had content or a file path
      if (!saved.content && !saved.filePath) continue;
      if (saved.hex && saved.filePath) {
        addTab(saved.filePath, '', 'hex', HexDoc.restore(saved.filePath, saved.hex));
        restoredCount++;
        continue;
      }
      if (saved.fromDisk && saved.filePath) {
        pendingReopens.push(saved.filePath);
        continue;
      }

      const tab = addTab(saved.filePath, saved.content, saved.language);
      if (saved.encoding) {
        tab.encoding = saved.encoding;
        tab.bom = saved.bom ?? false;
      }
      // Unsaved content is always dirty
      if (saved.isDirty || (!saved.filePath && saved.content)) {
        tab.isDirty = true;
      }
      // Mark encrypted tabs as locked — the lock overlay will prompt for the
      // password when the user activates the tab.
      if (saved.isEncrypted && saved.filePath) {
        // Register with an empty password — the tab is locked from the start
        lockManager.registerEncryptedTab(tab.id, '');
        lockManager.lockTab(tab.id, '');
      }
      restoredCount++;
    }

    if (restoredCount === 0) return false;

    // Activate the previously focused tab — but never auto-open a locked tab,
    // so the user isn't greeted by the "File Locked" overlay on startup.
    const tabs = getTabs();
    let idx = Math.min(session.activeIdx, tabs.length - 1);
    if (idx >= 0 && tabs[idx] && lockManager.isLocked(tabs[idx].id)) {
      idx = tabs.findIndex((t) => !lockManager.isLocked(t.id));
    }
    if (idx >= 0 && tabs[idx]) {
      setActive(tabs[idx].id);
      setEditorModel(tabs[idx].model);
    } else {
      // All restored tabs are locked — open a fresh tab so the lock screen
      // doesn't appear automatically at startup.
      const fresh = addTab();
      setActive(fresh.id);
      setEditorModel(fresh.model);
    }

    log.info(
      'session-restore: restored',
      restoredCount,
      'tabs; activeIdx',
      session.activeIdx,
      '-> chosen',
      idx,
      idx >= 0 && tabs[idx] ? `(locked=${lockManager.isLocked(tabs[idx].id)})` : '(fresh tab)',
    );

    return true;
  } catch {
    return false;
  }
}

/**
 * Start auto-saving session state on every change.
 */
export function startSessionAutoSave(): void {
  const watchAllTabs = () => {
    for (const tab of getTabs()) {
      if (tab.hex && !watchedBytes.has(tab.hex)) {
        watchedBytes.add(tab.hex);
        tab.hex.onChange(() => scheduleSave());
      }
      if (watchedModels.has(tab.model)) continue;
      watchedModels.add(tab.model);
      tab.model.onDidChangeContent(() => scheduleSave());
    }
  };

  watchAllTabs();

  onTabsChange(() => {
    watchAllTabs();
    scheduleSave();
  });

  // Also save on content edits (debounced)
  getEditor()?.onDidChangeModelContent(() => scheduleSave());

  // Periodic safety net
  setInterval(saveSession, 10000);

  // Save immediately before page unload
  window.addEventListener('beforeunload', () => {
    saveSession();
  });

  // Quit (menu, ⌘Q, closing the window): the app asks for the tabs as they
  // are this instant and exits once it has them.
  const handOver = (): void => {
    let session: string | null = null;
    try {
      if (saveTimer) clearTimeout(saveTimer);
      session = saveSession();
    } catch (err) {
      log.error('session: could not save at quit:', err instanceof Error ? err.message : String(err));
    }
    void invoke('quit_now', { session });
  };
  let asking = false;
  (window as unknown as { __beforeQuit: () => void }).__beforeQuit = () => {
    if (!asking && !unsavedEncryptedTabs().length) {
      handOver();
      return;
    }
    // Unless told to wait, the app is gone in a moment.
    void invoke('quit_hold');
    if (asking) return;
    asking = true;
    settleEncryptedTabs('Quit')
      .then((quit) => quit && handOver())
      .catch((err) => log.error('quit: could not settle encrypted files:', err instanceof Error ? err.message : String(err)))
      .finally(() => {
        asking = false;
      });
  };
}
