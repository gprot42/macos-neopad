import { getActiveTab, getTabs, markDirty, onTabsChange, type Tab } from '../tabs/tab-store';
import { settingsStore } from '../settings/settings-store';
import { isNeoFile } from '../crypto/crypto-manager';
import { lockManager } from '../crypto/lock-manager';
import { hasDiskConflict } from './disk-watch';
import { isDocxTab, saveFile } from './file-ops';
import { log } from '../utils/logger';

/**
 * Auto Save (Settings → Auto Save): saves a file's tab on its own, either a
 * moment after you stop typing or when you switch to another tab or app.
 *
 * Only tabs that already have a file are saved; a new, untitled tab is
 * never given a name behind your back (its text is still kept between
 * launches). Tabs showing bytes, encrypted files, Word documents and files that changed on disk
 * underneath your edits are left for you to save.
 */

const DELAY_MS = 1500;

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const watched = new WeakSet<object>();
/** Tabs whose last auto-save failed: not retried until saved by hand. */
const failed = new Set<string>();
const saving = new Set<string>();

function mode(): 'off' | 'afterDelay' | 'onFocusChange' {
  return settingsStore.get().autoSave;
}

function canSave(tab: Tab): boolean {
  return (
    !!tab.filePath &&
    tab.isDirty &&
    !failed.has(tab.id) &&
    !saving.has(tab.id) &&
    !tab.hex &&
    !isNeoFile(tab.filePath) &&
    !isDocxTab(tab.id) &&
    !lockManager.isLocked(tab.id) &&
    !hasDiskConflict(tab)
  );
}

async function save(tab: Tab): Promise<void> {
  if (!canSave(tab)) return;
  saving.add(tab.id);
  const version = tab.model.getAlternativeVersionId();
  let ok = false;
  try {
    ok = await saveFile(tab, true);
  } catch (err) {
    log.error('auto-save: failed:', err instanceof Error ? err.message : String(err));
  }
  saving.delete(tab.id);
  if (!ok) {
    failed.add(tab.id);
    return;
  }
  // Typed while the file was being written: that text is not in it yet.
  if (!tab.model.isDisposed() && tab.model.getAlternativeVersionId() !== version) {
    markDirty(tab.id);
    schedule(tab);
  }
}

function schedule(tab: Tab): void {
  if (mode() !== 'afterDelay') return;
  const old = timers.get(tab.id);
  if (old) clearTimeout(old);
  timers.set(
    tab.id,
    setTimeout(() => {
      timers.delete(tab.id);
      if (mode() === 'afterDelay') void save(tab);
    }, DELAY_MS),
  );
}

function saveAll(except?: Tab | null): void {
  for (const tab of getTabs()) {
    if (tab !== except) void save(tab);
  }
}

export function initAutoSave(): void {
  let lastActive = getActiveTab();
  onTabsChange(() => {
    const open = new Set<string>();
    for (const tab of getTabs()) {
      open.add(tab.id);
      // Saved by hand (or reloaded): auto-save may try again.
      if (!tab.isDirty) failed.delete(tab.id);
      if (!watched.has(tab.model)) {
        watched.add(tab.model);
        tab.model.onDidChangeContent(() => schedule(tab));
      }
    }
    for (const [id, timer] of timers) {
      if (!open.has(id)) {
        clearTimeout(timer);
        timers.delete(id);
      }
    }
    const active = getActiveTab();
    if (active !== lastActive) {
      const previous = lastActive;
      lastActive = active;
      if (mode() === 'onFocusChange' && previous && open.has(previous.id)) void save(previous);
    }
  });
  window.addEventListener('blur', () => {
    if (mode() === 'onFocusChange') saveAll();
  });
  settingsStore.onChange(() => {
    // Switched on with edits already waiting.
    if (mode() === 'afterDelay') getTabs().forEach((t) => t.isDirty && schedule(t));
  });
}
