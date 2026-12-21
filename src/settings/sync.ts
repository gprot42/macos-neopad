import { invoke, isTauri } from '@tauri-apps/api/core';
import { settingsStore, type Settings } from './settings-store';
import {
  getPlugins,
  installFromOpenVsx,
  loadAll,
  onPluginsChange,
  selectTheme,
  uninstallPlugin,
} from '../plugins/plugin-manager';
import { log } from '../utils/logger';

/**
 * Settings sync between Macs.
 *
 * Preferences and the list of installed plugins are kept in one small file,
 * `NeoPad/settings.json`, inside a folder the user picks: iCloud Drive,
 * Google Drive, Dropbox, or anything else that is kept in step between their
 * machines. NeoPad never talks to a server itself; the drive's own app moves
 * the file.
 *
 * Whoever changed something last wins. Each Mac remembers the content it last
 * agreed on with the file, so it can tell "the file changed" (take it) from
 * "I changed" (write it).
 */

/** What is synced. Window placement, panel sizes and the like stay per-Mac. */
const SYNCED_KEYS = [
  'fontSize',
  'theme',
  'wordWrap',
  'wordWrapColumn',
  'tabSize',
  'insertSpaces',
  'autoSave',
  'fontFamily',
  'lineHeight',
  'lineNumbers',
  'minimap',
  'renderWhitespace',
  'indentGuides',
  'highlightCurrentLine',
  'trimTrailingWhitespace',
  'insertFinalNewline',
  'lineBlame',
  'codeIntelligence',
  'autoLockEnabled',
  'autoLockTimeoutMins',
  'terminalEnabled',
  'terminalFontSize',
  'disabledPlugins',
] as const satisfies readonly (keyof Settings)[];

const STATE_KEY = 'neopad-sync';
const POLL_INTERVAL_MS = 30_000;
const PUSH_DEBOUNCE_MS = 1500;
const FORMAT = 1;

interface SyncedPlugin {
  /** `publisher.name` */
  id: string;
  version: string;
}

/** The part of the file that is compared between Macs. */
interface Payload {
  settings: Partial<Settings>;
  plugins: SyncedPlugin[];
  /** Plugins uninstalled on some Mac, so the others uninstall them too. */
  removedPlugins: string[];
}

interface SyncFile extends Payload {
  format: number;
  updatedAt: number;
  device: string;
}

interface SyncState {
  folder: string | null;
  /** Shown in Settings for the chosen folder, e.g. "Google Drive (me@…)". */
  label: string | null;
  /** JSON of the file's payload when this Mac last read or wrote it. */
  agreed: string | null;
  /**
   * JSON of this Mac's own payload at that moment. Normally the same as
   * `agreed`; it differs when something in the file could not be applied
   * here (a plugin that would not install). Keeping both means such a
   * difference is not mistaken for a change made here and written back,
   * which would have two Macs overwriting each other for ever.
   */
  agreedLocal: string | null;
  /** When this Mac last changed something that is synced. */
  localChangedAt: number;
  removedPlugins: string[];
  /** Plugin ids seen installed at the last look, to notice uninstalls. */
  knownPlugins: string[];
  device: string;
}

export interface SyncLocation {
  label: string;
  path: string;
}

export interface SyncStatus {
  folder: string | null;
  label: string | null;
  lastSyncedAt: number | null;
  error: string | null;
}

function loadState(): SyncState {
  const defaults: SyncState = {
    folder: null,
    label: null,
    agreed: null,
    agreedLocal: null,
    localChangedAt: 0,
    removedPlugins: [],
    knownPlugins: [],
    device: Math.random().toString(36).slice(2, 10),
  };
  try {
    const raw = localStorage.getItem(STATE_KEY);
    return raw ? { ...defaults, ...JSON.parse(raw) } : defaults;
  } catch {
    return defaults;
  }
}

const state = loadState();
let lastSyncedAt: number | null = null;
let lastError: string | null = null;
let applying = false;
let running: Promise<void> = Promise.resolve();
let pushTimer: ReturnType<typeof setTimeout> | null = null;
/** Plugins that could not be installed here; not retried every poll. */
const failedInstalls = new Set<string>();
const listeners: (() => void)[] = [];

function saveState(): void {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(state));
  } catch {
    // Storage full or unavailable
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function getSyncStatus(): SyncStatus {
  return { folder: state.folder, label: state.label, lastSyncedAt, error: lastError };
}

export function onSyncChange(fn: () => void): void {
  listeners.push(fn);
}

function notify(): void {
  listeners.forEach((fn) => fn());
}

/** Cloud folders found on this Mac (iCloud Drive, Google Drive, …). */
export function findSyncLocations(): Promise<SyncLocation[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<SyncLocation[]>('sync_locations').catch(() => []);
}

// ── Payloads ────────────────────────────────────────────────────────────────

function sortedUnique(list: string[]): string[] {
  return [...new Set(list)].sort();
}

function localPayload(): Payload {
  const all = settingsStore.get();
  const settings: Partial<Settings> = {};
  for (const key of SYNCED_KEYS) {
    (settings as Record<string, unknown>)[key] = all[key];
  }
  settings.disabledPlugins = sortedUnique(all.disabledPlugins);
  return {
    settings,
    plugins: getPlugins()
      .map((p) => ({ id: p.id, version: p.version }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    removedPlugins: sortedUnique(state.removedPlugins),
  };
}

/** Take only what is known and well-formed out of a file someone else wrote. */
function readPayload(file: unknown): Payload | null {
  if (!file || typeof file !== 'object') return null;
  const f = file as Record<string, unknown>;
  if (typeof f.settings !== 'object' || f.settings === null) return null;
  const defaults = settingsStore.get() as unknown as Record<string, unknown>;
  const incoming = f.settings as Record<string, unknown>;
  const settings: Record<string, unknown> = {};
  for (const key of SYNCED_KEYS) {
    const value = incoming[key];
    if (value === undefined) continue;
    const same = Array.isArray(defaults[key])
      ? Array.isArray(value) && value.every((v) => typeof v === 'string')
      : typeof value === typeof defaults[key];
    if (same) settings[key] = value;
  }
  const idOk = (id: unknown): id is string => typeof id === 'string' && /^[a-z0-9][\w-]*\.[\w.-]+$/i.test(id);
  const plugins = (Array.isArray(f.plugins) ? f.plugins : [])
    .filter((p): p is SyncedPlugin => !!p && idOk(p.id) && typeof p.version === 'string' && /^[\w.+-]+$/.test(p.version))
    .map((p) => ({ id: p.id.toLowerCase(), version: p.version }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const removedPlugins = sortedUnique(
    (Array.isArray(f.removedPlugins) ? f.removedPlugins : []).filter(idOk).map((id) => id.toLowerCase()),
  );
  if (Array.isArray(settings.disabledPlugins)) {
    settings.disabledPlugins = sortedUnique(settings.disabledPlugins as string[]);
  }
  return { settings: settings as Partial<Settings>, plugins, removedPlugins };
}

// ── Applying what another Mac wrote ─────────────────────────────────────────

async function applyPayload(remote: Payload): Promise<void> {
  applying = true;
  try {
    const removed = new Set(remote.removedPlugins);
    for (const plugin of [...getPlugins()]) {
      if (removed.has(plugin.id)) {
        log.info('sync: uninstalling', plugin.id);
        await uninstallPlugin(plugin.id).catch((e) => log.warn('sync: cannot uninstall', plugin.id, errorText(e)));
      }
    }
    for (const wanted of remote.plugins) {
      if (removed.has(wanted.id) || failedInstalls.has(wanted.id)) continue;
      if (getPlugins().some((p) => p.id === wanted.id)) continue;
      const dot = wanted.id.indexOf('.');
      log.info('sync: installing', wanted.id, wanted.version);
      try {
        await installFromOpenVsx(wanted.id.slice(0, dot), wanted.id.slice(dot + 1), wanted.version);
      } catch (e) {
        // Installed from a file on the other Mac, or no network right now.
        failedInstalls.add(wanted.id);
        log.warn('sync: cannot install', wanted.id, errorText(e));
      }
    }
    state.removedPlugins = remote.removedPlugins;

    const { theme, ...rest } = remote.settings;
    const before = settingsStore.get().disabledPlugins.join('\n');
    settingsStore.update(rest);
    if (before !== settingsStore.get().disabledPlugins.join('\n')) await loadAll();
    // After the plugins, so a theme that comes from one can be found. If it
    // cannot (its plugin failed to install), the current theme stays.
    if (theme && theme !== settingsStore.get().theme) await selectTheme(theme);
  } finally {
    state.knownPlugins = getPlugins().map((p) => p.id);
    applying = false;
  }
}

// ── The sync step ───────────────────────────────────────────────────────────

/** Note plugins installed or uninstalled here since the last look. */
function trackPlugins(): boolean {
  const now = getPlugins().map((p) => p.id);
  // No plugins at all means the plugins folder could not be read, not that
  // everything was uninstalled; do not tell the other Macs to remove them.
  if (now.length === 0) return false;
  const before = new Set(state.knownPlugins);
  const current = new Set(now);
  const removed = new Set(state.removedPlugins);
  let changed = false;
  for (const id of before) {
    if (!current.has(id) && !removed.has(id)) {
      removed.add(id);
      changed = true;
    }
  }
  for (const id of current) {
    if (removed.delete(id)) changed = true;
  }
  state.removedPlugins = [...removed].sort();
  state.knownPlugins = now;
  return changed;
}

async function write(folder: string, payload: Payload): Promise<void> {
  const file: SyncFile = { format: FORMAT, updatedAt: Date.now(), device: state.device, ...payload };
  await invoke('sync_write', { folder, text: JSON.stringify(file, null, 2) });
  state.agreed = state.agreedLocal = JSON.stringify(payload);
  state.localChangedAt = 0;
}

async function syncOnce(): Promise<void> {
  const folder = state.folder;
  if (!folder) return;
  try {
    const text = await invoke<string | null>('sync_read', { folder });
    let file: SyncFile | null = null;
    let remote: Payload | null = null;
    if (text !== null) {
      try {
        file = JSON.parse(text) as SyncFile;
        remote = readPayload(file);
      } catch {
        // Half-written by the drive, or damaged: leave it for the next round
        // rather than overwrite what may be another Mac's settings.
        throw new Error('The synced settings file could not be read; it will be tried again.');
      }
      if (file && typeof file.format === 'number' && file.format > FORMAT) {
        throw new Error('The synced settings were written by a newer NeoPad. Update NeoPad on this Mac to sync.');
      }
    }
    if (state.folder !== folder) return;

    const local = localPayload();
    const localJson = JSON.stringify(local);
    const remoteJson = remote ? JSON.stringify(remote) : null;

    if (remote === null) {
      // Nothing there yet: this Mac starts the file.
      await write(folder, local);
    } else if (remoteJson === localJson) {
      state.agreed = state.agreedLocal = localJson;
      state.localChangedAt = 0;
    } else {
      const remoteChanged = remoteJson !== state.agreed;
      const localChanged = localJson !== state.agreedLocal;
      const remoteTime = typeof file?.updatedAt === 'number' ? file.updatedAt : 0;
      // A Mac joining a folder that already has settings takes them
      // (`agreed` is null, nothing was changed here since).
      if (remoteChanged && (!localChanged || state.agreed === null || remoteTime >= state.localChangedAt)) {
        log.info('sync: taking settings from', file?.device ?? 'another Mac');
        await applyPayload(remote);
        if (state.folder !== folder) return;
        state.agreed = remoteJson;
        state.agreedLocal = JSON.stringify(localPayload());
        state.localChangedAt = 0;
      } else if (localChanged) {
        await write(folder, local);
      }
    }
    lastSyncedAt = Date.now();
    lastError = null;
  } catch (err) {
    lastError = errorText(err);
    log.warn('sync:', lastError);
  }
  saveState();
  notify();
}

/** Run a sync now. Calls are queued, never run concurrently. */
export function syncNow(): Promise<void> {
  running = running.then(syncOnce, syncOnce);
  return running;
}

function localChange(): void {
  if (applying || !state.folder) return;
  if (JSON.stringify(localPayload()) === state.agreedLocal) return;
  state.localChangedAt = Date.now();
  saveState();
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => void syncNow(), PUSH_DEBOUNCE_MS);
}

/** Choose the folder to sync through, or `null` to stop syncing. */
export async function setSyncFolder(folder: string | null, label: string | null = null): Promise<void> {
  state.folder = folder;
  state.label = folder ? label : null;
  // A different folder is a different conversation: start from scratch.
  state.agreed = state.agreedLocal = null;
  state.localChangedAt = 0;
  state.removedPlugins = [];
  state.knownPlugins = getPlugins().map((p) => p.id);
  lastSyncedAt = null;
  lastError = null;
  saveState();
  notify();
  if (folder) await syncNow();
}

/** Start syncing. Call once, after the plugins have loaded. */
export function initSync(): void {
  if (!isTauri()) return;
  if (state.knownPlugins.length === 0) state.knownPlugins = getPlugins().map((p) => p.id);

  settingsStore.onChange(() => localChange());
  onPluginsChange(() => {
    if (applying || !state.folder) return;
    if (trackPlugins()) saveState();
    localChange();
  });

  setInterval(() => void syncNow(), POLL_INTERVAL_MS);
  window.addEventListener('focus', () => void syncNow());
  void syncNow();
}
