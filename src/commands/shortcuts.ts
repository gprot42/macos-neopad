import { invoke, isTauri } from '@tauri-apps/api/core';
import { settingsStore } from '../settings/settings-store';
import { log } from '../utils/logger';

/**
 * The menu commands and their keyboard shortcuts.
 *
 * A shortcut is written the way the menu takes it (`CmdOrCtrl+Shift+P`).
 * The defaults here mirror the menu built in `src-tauri/src/lib.rs`; what the
 * user changes (Settings → Keyboard Shortcuts) is kept in settings as
 * `shortcuts[id]` — a shortcut, or `''` for none — and pushed to the menu.
 */

export interface MenuCommand {
  /** The menu item's id, as `window.__menuAction` takes it. */
  id: string;
  title: string;
  /** Default shortcut, or '' for none. */
  shortcut: string;
  /** Not something the command palette can run (e.g. Quit). */
  menuOnly?: boolean;
}

export const MENU_COMMANDS: MenuCommand[] = [
  { id: 'new_tab', title: 'File: New Tab', shortcut: 'CmdOrCtrl+N' },
  { id: 'open_file', title: 'File: Open…', shortcut: 'CmdOrCtrl+O' },
  { id: 'open_url', title: 'File: Open URL…', shortcut: 'CmdOrCtrl+Shift+U' },
  { id: 'open_folder', title: 'File: Open Folder…', shortcut: 'CmdOrCtrl+Alt+O' },
  { id: 'open_remote', title: 'File: Open Remote Folder (SSH)…', shortcut: 'CmdOrCtrl+Alt+Shift+O' },
  { id: 'close_folder', title: 'File: Close Folder', shortcut: '' },
  { id: 'go_to_file', title: 'File: Go to File…', shortcut: 'CmdOrCtrl+T' },
  { id: 'reopen_closed', title: 'File: Reopen Closed Tab', shortcut: 'CmdOrCtrl+Shift+T' },
  { id: 'save', title: 'File: Save', shortcut: 'CmdOrCtrl+S' },
  { id: 'save_as', title: 'File: Save As…', shortcut: 'CmdOrCtrl+Shift+S' },
  { id: 'close_tab', title: 'File: Close Tab', shortcut: 'CmdOrCtrl+W' },
  { id: 'close_all', title: 'File: Close All', shortcut: 'CmdOrCtrl+Shift+W' },
  { id: 'print', title: 'File: Print…', shortcut: 'CmdOrCtrl+P' },
  { id: 'export_html', title: 'File: Export to HTML…', shortcut: 'CmdOrCtrl+Shift+E' },
  { id: 'export_pdf', title: 'File: Export to PDF…', shortcut: '' },
  { id: 'find', title: 'Edit: Find…', shortcut: 'CmdOrCtrl+F' },
  { id: 'replace', title: 'Edit: Replace…', shortcut: 'CmdOrCtrl+H' },
  { id: 'find_in_files', title: 'Edit: Find and Replace in Files…', shortcut: 'CmdOrCtrl+Shift+F' },
  { id: 'insert_table', title: 'Edit: Insert Table…', shortcut: 'CmdOrCtrl+Alt+T' },
  { id: 'command_palette', title: 'View: Command Palette…', shortcut: 'CmdOrCtrl+Shift+P' },
  { id: 'toggle_files', title: 'View: Toggle Files Sidebar', shortcut: 'CmdOrCtrl+Shift+B' },
  { id: 'toggle_preview', title: 'View: Toggle Preview', shortcut: 'CmdOrCtrl+Shift+V' },
  { id: 'toggle_hex', title: 'View: Toggle Hex View', shortcut: 'CmdOrCtrl+Shift+H' },
  { id: 'toggle_outline', title: 'View: Toggle Outline', shortcut: 'CmdOrCtrl+Shift+O' },
  { id: 'toggle_terminal', title: 'View: Toggle Terminal', shortcut: 'Ctrl+`' },
  { id: 'split_editor', title: 'View: Split Editor', shortcut: 'CmdOrCtrl+\\' },
  { id: 'stay_on_top', title: 'View: Stay on Top', shortcut: 'Cmd+Ctrl+T', menuOnly: true },
  { id: 'select_language', title: 'View: Language…', shortcut: '' },
  { id: 'wrap_70', title: 'View: Wrap at 70 Columns', shortcut: '' },
  { id: 'wrap_72', title: 'View: Wrap at 72 Columns', shortcut: '' },
  { id: 'wrap_80', title: 'View: Wrap at 80 Columns', shortcut: '' },
  { id: 'wrap_off', title: 'View: Word Wrap Off', shortcut: '' },
  { id: 'source_control', title: 'Git: Source Control', shortcut: 'Ctrl+Shift+G' },
  { id: 'show_changes', title: 'Git: Show Changes to This File', shortcut: 'CmdOrCtrl+Alt+D' },
  { id: 'file_history', title: 'Git: File History…', shortcut: '' },
  { id: 'repo_history', title: 'Git: Repository History…', shortcut: '' },
  { id: 'toggle_blame', title: 'Git: Toggle Line Authors', shortcut: '' },
  { id: 'go_to_definition', title: 'Code: Go to Definition', shortcut: 'F12' },
  { id: 'find_references', title: 'Code: Find References', shortcut: 'Shift+F12' },
  { id: 'go_back', title: 'Code: Go Back', shortcut: 'Ctrl+-' },
  { id: 'rename_symbol', title: 'Code: Rename Symbol…', shortcut: 'F2' },
  { id: 'show_problems', title: 'Code: Problems', shortcut: 'CmdOrCtrl+Shift+M' },
  { id: 'forward_port', title: 'Remote: Forward Port…', shortcut: '' },
  { id: 'settings', title: 'NeoPad: Settings…', shortcut: 'CmdOrCtrl+,' },
  { id: 'plugins', title: 'NeoPad: Plugins…', shortcut: 'CmdOrCtrl+Shift+X' },
  { id: 'check_updates', title: 'NeoPad: Check for Updates…', shortcut: '' },
  { id: 'quit', title: 'NeoPad: Quit', shortcut: 'CmdOrCtrl+Q', menuOnly: true },
];

/**
 * Shortcuts that belong to editing itself or to macOS; a command may not
 * take them. In canonical form (see `canonical`).
 */
const RESERVED: Record<string, string> = {
  'Cmd+C': 'Copy',
  'Cmd+V': 'Paste',
  'Cmd+X': 'Cut',
  'Cmd+A': 'Select All',
  'Cmd+Z': 'Undo',
  'Cmd+Shift+Z': 'Redo',
  'Cmd+M': 'Minimize',
  'Cmd+H': 'Hide NeoPad',
  'Cmd+Tab': 'the app switcher',
  'Cmd+Space': 'Spotlight',
};

const MOD_ORDER = ['Ctrl', 'Alt', 'Shift', 'Cmd'];
const MOD_GLYPH: Record<string, string> = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Cmd: '⌘' };
const KEY_GLYPH: Record<string, string> = {
  Enter: '↩',
  Space: 'Space',
  Tab: '⇥',
  Up: '↑',
  Down: '↓',
  Left: '←',
  Right: '→',
  Backspace: '⌫',
  Delete: '⌦',
};

/** One spelling per shortcut, so two can be compared: `Ctrl+Alt+Shift+Cmd+Key`. */
export function canonical(shortcut: string): string {
  if (!shortcut) return '';
  const parts = shortcut.split('+');
  // A trailing "+" is the plus key itself.
  const key = shortcut.endsWith('++') ? '+' : parts.pop()!;
  const mods = new Set<string>(
    parts.filter(Boolean).map((m) => {
      const lower = m.toLowerCase();
      if (lower === 'cmdorctrl' || lower === 'commandorcontrol' || lower === 'cmd' || lower === 'command' || lower === 'super') return 'Cmd';
      if (lower === 'ctrl' || lower === 'control') return 'Ctrl';
      if (lower === 'alt' || lower === 'option') return 'Alt';
      return 'Shift';
    }),
  );
  const ordered = MOD_ORDER.filter((m) => mods.has(m));
  return [...ordered, key.length === 1 ? key.toUpperCase() : key].join('+');
}

/** `⇧⌘P` for `CmdOrCtrl+Shift+P`. */
export function displayShortcut(shortcut: string): string {
  const canon = canonical(shortcut);
  if (!canon) return '';
  const parts = canon.endsWith('++') ? [...canon.slice(0, -2).split('+'), '+'] : canon.split('+');
  const key = parts.pop()!;
  return parts.map((m) => MOD_GLYPH[m]).join('') + (KEY_GLYPH[key] ?? key);
}

const CODE_KEYS: Record<string, string> = {
  Backquote: '`',
  Backslash: '\\',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Enter: 'Enter',
  Space: 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
};

/**
 * The shortcut a key press stands for, or a reason it cannot be one.
 * `null` while only modifier keys are down.
 */
export function shortcutFromEvent(e: KeyboardEvent): { shortcut: string } | { error: string } | null {
  if (['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Fn'].includes(e.key)) return null;
  let key: string | undefined;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (/^F([1-9]|1[0-9])$/.test(e.code)) key = e.code;
  else key = CODE_KEYS[e.code];
  if (!key) return { error: 'That key cannot be used in a shortcut.' };
  const isFunctionKey = /^F\d+$/.test(key);
  if (!e.metaKey && !e.ctrlKey && !isFunctionKey) {
    return { error: 'A shortcut needs ⌘ or ⌃ (or a function key).' };
  }
  const mods = [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Cmd'].filter(Boolean);
  return { shortcut: [...mods, key].join('+') };
}

/** The shortcut a command has now: the user's choice, else the default. */
export function currentShortcut(id: string): string {
  const custom = settingsStore.get().shortcuts[id];
  if (custom !== undefined) return custom;
  const fallback = canonical(MENU_COMMANDS.find((c) => c.id === id)?.shortcut ?? '');
  if (!fallback) return '';
  // A default that came with a newer version gives way to a shortcut the
  // user had already given to something else.
  const taken = Object.entries(settingsStore.get().shortcuts).some(
    ([other, shortcut]) => other !== id && canonical(shortcut) === fallback && MENU_COMMANDS.some((c) => c.id === other),
  );
  return taken ? '' : MENU_COMMANDS.find((c) => c.id === id)!.shortcut;
}

/**
 * Keys that programs in the terminal use themselves: function keys, and ⌃
 * with a key. The menu would take them first, so they are off while the
 * terminal has the keyboard, all but the one that closes the terminal.
 */
function belongsToTerminal(id: string, shortcut: string): boolean {
  if (id === 'toggle_terminal') return false;
  const parts = canonical(shortcut).split('+');
  const has = (mod: string): boolean => parts.slice(0, -1).includes(mod);
  if (has('Cmd')) return false;
  return /^F\d+$/.test(parts[parts.length - 1]) || (has('Ctrl') && !has('Shift'));
}

/** What already uses `shortcut`, other than command `id`; null if it is free. */
export function conflictFor(id: string, shortcut: string): string | null {
  const canon = canonical(shortcut);
  if (!canon) return null;
  if (RESERVED[canon]) return RESERVED[canon];
  const other = MENU_COMMANDS.find((c) => c.id !== id && canonical(currentShortcut(c.id)) === canon);
  return other ? other.title : null;
}

/** Set (or with `null`, reset to default) one command's shortcut. */
export function setShortcut(id: string, shortcut: string | null): void {
  const shortcuts = { ...settingsStore.get().shortcuts };
  const fallback = MENU_COMMANDS.find((c) => c.id === id)?.shortcut ?? '';
  if (shortcut === null || canonical(shortcut) === canonical(fallback)) delete shortcuts[id];
  else shortcuts[id] = shortcut;
  settingsStore.update({ shortcuts });
}

let applied = '';
/** What each menu item has now, to send only what differs. */
const inMenu = new Map<string, string>();
let terminalFocused = false;
let appliedResult: Promise<string[]> = Promise.resolve([]);

/**
 * Make the menu bar match the settings. Returns ids the menu refused.
 * Asking again for the same settings gives the same answer without another
 * round trip (a settings change and the dialog both ask).
 */
export function applyShortcuts(): Promise<string[]> {
  if (!isTauri()) return Promise.resolve([]);
  const all: Record<string, string> = {};
  for (const c of MENU_COMMANDS) {
    const shortcut = currentShortcut(c.id);
    all[c.id] = terminalFocused && belongsToTerminal(c.id, shortcut) ? '' : shortcut;
  }
  const key = JSON.stringify(all);
  if (key === applied) return appliedResult;
  applied = key;
  const shortcuts = Object.fromEntries(Object.entries(all).filter(([id, shortcut]) => inMenu.get(id) !== shortcut));
  for (const [id, shortcut] of Object.entries(shortcuts)) inMenu.set(id, shortcut);
  appliedResult = invoke<string[]>('set_menu_shortcuts', { shortcuts }).then(
    (failed) => {
      for (const id of failed) inMenu.delete(id);
      if (failed.length) log.warn('shortcuts: the menu refused', failed.join(', '));
      return failed;
    },
    (err) => {
      log.error('shortcuts: could not apply:', err instanceof Error ? err.message : String(err));
      return [];
    },
  );
  return appliedResult;
}

export function initShortcuts(): void {
  // Not always the defaults: the window may have been reloaded.
  inMenu.clear();
  void applyShortcuts();
  const watchFocus = (): void => {
    // Once the focus has settled on whatever is next.
    setTimeout(() => {
      const now = !!document.activeElement?.closest('#terminal-xterm');
      if (now === terminalFocused) return;
      terminalFocused = now;
      void applyShortcuts();
    }, 0);
  };
  document.addEventListener('focusin', watchFocus);
  document.addEventListener('focusout', watchFocus);
  settingsStore.onChange(() => void applyShortcuts());
}

// ── The Keyboard Shortcuts dialog ───────────────────────────────────────────

let dialogOpen = false;

export function showShortcutsDialog(): void {
  if (dialogOpen) return;
  dialogOpen = true;

  const overlay = document.createElement('div');
  overlay.id = 'remote-dialog-overlay';
  const box = document.createElement('div');
  box.className = 'remote-dialog-box shortcuts-box';
  const title = document.createElement('h3');
  title.textContent = 'Keyboard Shortcuts';
  const message = document.createElement('p');
  message.className = 'remote-dialog-message';
  message.textContent = 'Click a shortcut, then press the keys you want. Press ⌫ to remove it, Esc to leave it as it is.';
  const filter = document.createElement('input');
  filter.type = 'text';
  filter.placeholder = 'Filter commands…';
  filter.spellcheck = false;
  const error = document.createElement('p');
  error.className = 'remote-dialog-error';
  const list = document.createElement('div');
  list.className = 'shortcuts-list';
  const actions = document.createElement('div');
  actions.className = 'remote-dialog-actions';
  const resetAll = document.createElement('button');
  resetAll.type = 'button';
  resetAll.textContent = 'Reset All';
  const done = document.createElement('button');
  done.type = 'button';
  done.className = 'primary';
  done.textContent = 'Done';
  actions.append(resetAll, done);
  box.append(title, message, filter, error, list, actions);
  overlay.appendChild(box);

  /** The command whose shortcut is being recorded. */
  let recording: string | null = null;

  const render = (): void => {
    const q = filter.value.trim().toLowerCase();
    list.replaceChildren();
    for (const command of MENU_COMMANDS) {
      const now = currentShortcut(command.id);
      if (q && !command.title.toLowerCase().includes(q) && !displayShortcut(now).toLowerCase().includes(q)) continue;
      const changed = canonical(now) !== canonical(command.shortcut);
      const row = document.createElement('div');
      row.className = 'shortcut-row';
      const name = document.createElement('span');
      name.className = 'shortcut-name';
      name.textContent = command.title;
      const key = document.createElement('button');
      key.type = 'button';
      key.className = `shortcut-key${recording === command.id ? ' recording' : ''}${changed ? ' changed' : ''}`;
      key.textContent = recording === command.id ? 'Press keys…' : displayShortcut(now) || '—';
      key.title = 'Click, then press the new shortcut';
      key.addEventListener('click', () => {
        recording = recording === command.id ? null : command.id;
        error.textContent = '';
        render();
      });
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'shortcut-reset';
      reset.textContent = '↺';
      reset.title = `Back to the default${command.shortcut ? ` (${displayShortcut(command.shortcut)})` : ' (none)'}`;
      reset.style.visibility = changed ? 'visible' : 'hidden';
      reset.addEventListener('click', () => {
        const clash = conflictFor(command.id, command.shortcut);
        if (clash) {
          error.textContent = `${displayShortcut(command.shortcut)} is now used by ${clash}. Change that one first.`;
          return;
        }
        error.textContent = '';
        setShortcut(command.id, null);
        render();
      });
      row.append(name, key, reset);
      list.appendChild(row);
    }
  };

  const close = (): void => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    dialogOpen = false;
  };
  const onKey = (e: KeyboardEvent): void => {
    if (!recording) {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
      return;
    }
    // While recording, every key belongs to the dialog.
    e.preventDefault();
    e.stopPropagation();
    const id = recording;
    if (e.key === 'Escape') {
      recording = null;
      render();
      return;
    }
    if ((e.key === 'Backspace' || e.key === 'Delete') && !e.metaKey && !e.ctrlKey) {
      recording = null;
      error.textContent = '';
      setShortcut(id, '');
      render();
      return;
    }
    const got = shortcutFromEvent(e);
    if (!got) return;
    if ('error' in got) {
      error.textContent = got.error;
      return;
    }
    const clash = conflictFor(id, got.shortcut);
    if (clash) {
      error.textContent = `${displayShortcut(got.shortcut)} is already used by ${clash}.`;
      return;
    }
    recording = null;
    error.textContent = '';
    setShortcut(id, got.shortcut);
    render();
    void applyShortcuts().then((failed) => {
      if (failed.includes(id)) {
        error.textContent = `The menu could not take ${displayShortcut(got.shortcut)}; the default is back.`;
        setShortcut(id, null);
        render();
      }
    });
  };
  document.addEventListener('keydown', onKey, true);
  filter.addEventListener('input', render);
  done.addEventListener('click', close);
  resetAll.addEventListener('click', () => {
    if (!Object.keys(settingsStore.get().shortcuts).length) return;
    if (!confirm('Put every shortcut back to its default?')) return;
    recording = null;
    error.textContent = '';
    settingsStore.update({ shortcuts: {} });
    render();
  });
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay && !recording) close();
  });

  render();
  document.body.appendChild(overlay);
  setTimeout(() => filter.focus(), 0);
}
