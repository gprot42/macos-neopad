import { settingsStore, type Settings } from './settings-store';
import { disableTerminalFeature } from '../terminal/terminal-panel';
import { getPluginThemes, selectTheme } from '../plugins/plugin-manager';
import { openPlugins } from '../plugins/plugins-panel';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { showShortcutsDialog } from '../commands/shortcuts';
import { forgetFolderChoices } from '../lsp/trust';

function escapeAttr(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}
import { findSyncLocations, getSyncStatus, onSyncChange, setSyncFolder, syncNow } from './sync';

let isOpen = false;

export function openSettings(): void {
  if (isOpen) return;
  isOpen = true;

  const overlay = document.getElementById('settings-overlay')!;
  overlay.classList.remove('hidden');
  overlay.innerHTML = '';

  const settings = settingsStore.get();

  const panel = document.createElement('div');
  panel.className = 'settings-panel';

  panel.innerHTML = `
    <h2>Settings</h2>

    <div class="settings-section">
      <label>Theme</label>
      <div class="settings-row">
        <select id="setting-theme">
          <option value="light" ${settings.theme === 'light' ? 'selected' : ''}>Light</option>
          <option value="dark" ${settings.theme === 'dark' ? 'selected' : ''}>Dark</option>
          <option value="tokyo-night" ${settings.theme === 'tokyo-night' ? 'selected' : ''}>Tokyo Night</option>
          <option value="mariana" ${settings.theme === 'mariana' ? 'selected' : ''}>Mariana</option>
        </select>
        <button type="button" class="settings-link-btn" id="setting-manage-plugins">Plugins…</button>
      </div>
    </div>

    <div class="settings-section">
      <label>Font Size</label>
      <input type="number" id="setting-font-size" min="8" max="48" value="${settings.fontSize}" />
    </div>

    <div class="settings-section">
      <label>Font</label>
      <div class="settings-row">
        <input type="text" id="setting-font-family" list="setting-font-list" placeholder="Default (SF Mono)" value="${escapeAttr(settings.fontFamily)}" spellcheck="false" />
        <datalist id="setting-font-list">
          <option value="SF Mono"></option>
          <option value="Menlo"></option>
          <option value="Monaco"></option>
          <option value="JetBrains Mono"></option>
          <option value="Fira Code"></option>
          <option value="Courier New"></option>
          <option value="Helvetica Neue"></option>
        </datalist>
      </div>
      <p class="settings-hint">Any font installed on this Mac. Leave empty for the default.</p>
    </div>

    <div class="settings-section">
      <label>Line Height</label>
      <select id="setting-line-height">
        ${[[0, 'Default'], [1.2, 'Compact (1.2)'], [1.4, 'Normal (1.4)'], [1.6, 'Relaxed (1.6)'], [1.8, 'Loose (1.8)'], [2, 'Double (2.0)']]
          .map(([v, name]) => `<option value="${v}" ${settings.lineHeight === v ? 'selected' : ''}>${name}</option>`)
          .join('')}
      </select>
    </div>

    <div class="settings-section">
      <label>Editor</label>
      ${[
        ['setting-line-numbers', settings.lineNumbers, 'Line numbers'],
        ['setting-highlight-line', settings.highlightCurrentLine, 'Highlight the current line'],
        ['setting-indent-guides', settings.indentGuides, 'Indent guides'],
        ['setting-whitespace', settings.renderWhitespace === 'all', 'Show spaces and tabs'],
        ['setting-minimap', settings.minimap, 'Minimap'],
        ['setting-line-blame', settings.lineBlame, 'Show who last changed the current line (Git)'],
      ]
        .map(
          ([id, on, text]) => `<label class="settings-check"><input type="checkbox" id="${id}" ${on ? 'checked' : ''} style="width: auto; margin: 0;" /> ${text}</label>`,
        )
        .join('')}
    </div>

    <div class="settings-section">
      <label>When Saving</label>
      <label class="settings-check"><input type="checkbox" id="setting-trim-whitespace" ${settings.trimTrailingWhitespace ? 'checked' : ''} style="width: auto; margin: 0;" /> Remove spaces at the ends of lines</label>
      <label class="settings-check"><input type="checkbox" id="setting-final-newline" ${settings.insertFinalNewline ? 'checked' : ''} style="width: auto; margin: 0;" /> End the file with a line break</label>
      <p class="settings-hint">Not applied by Auto Save, and line ends are left alone in Markdown, where two spaces mean a line break.</p>
    </div>

    <div class="settings-section">
      <label>Keyboard Shortcuts</label>
      <button type="button" class="settings-link-btn" id="setting-shortcuts">Change Keyboard Shortcuts…</button>
    </div>

    <div class="settings-section">
      <label>Word Wrap Column</label>
      <div class="wrap-options">
        <button class="wrap-btn ${settings.wordWrapColumn === 70 ? 'active' : ''}" data-col="70">70</button>
        <button class="wrap-btn ${settings.wordWrapColumn === 72 ? 'active' : ''}" data-col="72">72</button>
        <button class="wrap-btn ${settings.wordWrapColumn === 80 ? 'active' : ''}" data-col="80">80</button>
        <button class="wrap-btn ${![70, 72, 80].includes(settings.wordWrapColumn) ? 'active' : ''}" data-col="custom">Custom</button>
        <input type="number" class="custom-wrap-input" id="setting-custom-wrap" min="20" max="200" value="${settings.wordWrapColumn}" style="display: ${![70, 72, 80].includes(settings.wordWrapColumn) ? 'block' : 'none'}" />
      </div>
    </div>

    <div class="settings-section">
      <label>Indentation</label>
      <div class="wrap-options">
        <button class="wrap-btn indent-btn ${settings.tabSize === 2 ? 'active' : ''}" data-tab="2">2</button>
        <button class="wrap-btn indent-btn ${settings.tabSize === 4 ? 'active' : ''}" data-tab="4">4</button>
        <button class="wrap-btn indent-btn ${settings.tabSize === 8 ? 'active' : ''}" data-tab="8">8</button>
      </div>
      <label style="display: flex; align-items: center; gap: 8px; cursor: pointer; margin-top: 8px;">
        <input type="checkbox" id="setting-insert-spaces" ${settings.insertSpaces ? 'checked' : ''} style="width: auto; margin: 0;" />
        Insert spaces instead of tabs
      </label>
    </div>

    <div class="settings-section">
      <label>Auto Save</label>
      <select id="setting-auto-save">
        <option value="off" ${settings.autoSave === 'off' ? 'selected' : ''}>Off</option>
        <option value="afterDelay" ${settings.autoSave === 'afterDelay' ? 'selected' : ''}>After I stop typing</option>
        <option value="onFocusChange" ${settings.autoSave === 'onFocusChange' ? 'selected' : ''}>When I switch tab or app</option>
      </select>
      <p class="settings-hint">Saves files that already have a name. Unsaved text in any tab is kept between launches either way.</p>
    </div>

    <div class="settings-section">
      <label style="display: flex; align-items: center; gap: 8px; cursor: pointer;">
        <input type="checkbox" id="setting-restore-window" ${settings.restoreWindowPosition ? 'checked' : ''} style="width: auto; margin: 0;" />
        Restore window position and size on startup
      </label>
    </div>

    <div class="settings-section">
      <label style="display: flex; align-items: center; gap: 8px; cursor: pointer;">
        <input type="checkbox" id="setting-terminal-enabled" ${settings.terminalEnabled ? 'checked' : ''} style="width: auto; margin: 0;" />
        Enable integrated terminal (View → Toggle Terminal, Ctrl+\`)
      </label>
    </div>

    <div class="settings-section">
      <label>Code Intelligence</label>
      <label class="settings-check"><input type="checkbox" id="setting-code-intelligence" ${settings.codeIntelligence ? 'checked' : ''} style="width: auto; margin: 0;" /> Use installed language servers</label>
      <p class="settings-hint">Go to Definition, Find References, Rename Symbol and problems for Rust, Python, Go, C, C++ and Swift. NeoPad asks before starting one in a folder.</p>
      <button type="button" class="settings-link-btn" id="setting-forget-folders">Ask Again for All Folders</button>
    </div>

    <div class="settings-section">
      <label>Updates</label>
      <label class="settings-check"><input type="checkbox" id="setting-update-check" ${settings.updateCheck === 'on' ? 'checked' : ''} style="width: auto; margin: 0;" /> Look for a new version once a day</label>
    </div>

    <div class="settings-section settings-section-divider">
      <label class="settings-label-heading">Sync Between Macs</label>
    </div>

    <div class="settings-section">
      <label>Keep settings and plugins in step through</label>
      <div class="settings-row">
        <select id="setting-sync-folder"></select>
        <button type="button" class="settings-link-btn" id="setting-sync-now">Sync Now</button>
      </div>
      <p class="settings-hint" id="setting-sync-status"></p>
    </div>

    <div class="settings-section settings-section-divider">
      <label class="settings-label-heading">Encryption &amp; Security</label>
    </div>

    <div class="settings-section">
      <label style="display: flex; align-items: center; gap: 8px; cursor: pointer;">
        <input type="checkbox" id="setting-autolock-enabled" ${settings.autoLockEnabled ? 'checked' : ''} style="width: auto; margin: 0;" />
        Auto-lock encrypted files after inactivity
      </label>
    </div>

    <div class="settings-section" id="autolock-timeout-section" style="${settings.autoLockEnabled ? '' : 'opacity: 0.4; pointer-events: none;'}">
      <label>Lock timeout (minutes)</label>
      <div class="wrap-options">
        <button class="wrap-btn ${settings.autoLockTimeoutMins === 15 ? 'active' : ''}" data-mins="15">15</button>
        <button class="wrap-btn ${settings.autoLockTimeoutMins === 30 ? 'active' : ''}" data-mins="30">30</button>
        <button class="wrap-btn ${settings.autoLockTimeoutMins === 60 ? 'active' : ''}" data-mins="60">60</button>
        <button class="wrap-btn ${![15, 30, 60].includes(settings.autoLockTimeoutMins) ? 'active' : ''}" data-mins="custom">Custom</button>
        <input type="number" class="custom-wrap-input" id="setting-custom-timeout" min="1" max="1440" value="${settings.autoLockTimeoutMins}" style="display: ${![15, 30, 60].includes(settings.autoLockTimeoutMins) ? 'block' : 'none'}" />
      </div>
    </div>
  `;

  overlay.appendChild(panel);

  // Theme — plugin themes are appended as DOM nodes, since their names come from plugins.
  const themeSelect = panel.querySelector<HTMLSelectElement>('#setting-theme')!;
  const pluginThemes = getPluginThemes();
  if (pluginThemes.length) {
    const group = document.createElement('optgroup');
    group.label = 'From plugins';
    for (const t of pluginThemes) {
      const option = document.createElement('option');
      option.value = t.id;
      option.textContent = t.label;
      option.title = t.pluginName;
      option.selected = t.id === settings.theme;
      group.append(option);
    }
    themeSelect.append(group);
  }
  themeSelect.addEventListener('change', () => {
    const value = themeSelect.value as Settings['theme'];
    void selectTheme(value).then((ok) => {
      if (!ok) themeSelect.value = settingsStore.get().theme;
    });
  });
  panel.querySelector('#setting-manage-plugins')!.addEventListener('click', () => {
    closeSettings();
    openPlugins();
  });

  // Font size
  panel.querySelector('#setting-font-size')!.addEventListener('input', (e) => {
    const value = parseInt((e.target as HTMLInputElement).value, 10);
    if (value >= 8 && value <= 48) {
      settingsStore.update({ fontSize: value });
    }
  });

  // Wrap column buttons
  const wrapBtns = panel.querySelectorAll('.wrap-btn[data-col]');
  const customInput = panel.querySelector('#setting-custom-wrap') as HTMLInputElement;

  wrapBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      wrapBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const col = btn.getAttribute('data-col')!;
      if (col === 'custom') {
        customInput.style.display = 'block';
        customInput.focus();
      } else {
        customInput.style.display = 'none';
        settingsStore.update({ wordWrapColumn: parseInt(col, 10), wordWrap: 'wordWrapColumn' });
      }
    });
  });

  customInput.addEventListener('input', () => {
    const val = parseInt(customInput.value, 10);
    if (val >= 20 && val <= 200) {
      settingsStore.update({ wordWrapColumn: val, wordWrap: 'wordWrapColumn' });
    }
  });

  // Indentation (tab size)
  const indentBtns = panel.querySelectorAll('.indent-btn[data-tab]');
  indentBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      indentBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      settingsStore.update({ tabSize: parseInt(btn.getAttribute('data-tab')!, 10) });
    });
  });

  const fontInput = panel.querySelector<HTMLInputElement>('#setting-font-family')!;
  fontInput.addEventListener('change', () => settingsStore.update({ fontFamily: fontInput.value.trim() }));
  panel.querySelector('#setting-line-height')!.addEventListener('change', (e) => {
    settingsStore.update({ lineHeight: Number((e.target as HTMLSelectElement).value) || 0 });
  });
  const check = (id: string, apply: (on: boolean) => Partial<Settings>): void => {
    panel.querySelector(`#${id}`)!.addEventListener('change', (e) => {
      settingsStore.update(apply((e.target as HTMLInputElement).checked));
    });
  };
  check('setting-line-numbers', (on) => ({ lineNumbers: on }));
  check('setting-highlight-line', (on) => ({ highlightCurrentLine: on }));
  check('setting-indent-guides', (on) => ({ indentGuides: on }));
  check('setting-whitespace', (on) => ({ renderWhitespace: on ? 'all' : 'selection' }));
  check('setting-minimap', (on) => ({ minimap: on }));
  check('setting-trim-whitespace', (on) => ({ trimTrailingWhitespace: on }));
  check('setting-final-newline', (on) => ({ insertFinalNewline: on }));
  check('setting-line-blame', (on) => ({ lineBlame: on }));
  check('setting-code-intelligence', (on) => ({ codeIntelligence: on }));
  check('setting-update-check', (on) => ({ updateCheck: on ? 'on' : 'off' }));
  panel.querySelector('#setting-forget-folders')!.addEventListener('click', (e) => {
    forgetFolderChoices();
    (e.target as HTMLButtonElement).textContent = 'Done';
  });
  panel.querySelector('#setting-shortcuts')!.addEventListener('click', () => showShortcutsDialog());

  panel.querySelector('#setting-auto-save')!.addEventListener('change', (e) => {
    settingsStore.update({ autoSave: (e.target as HTMLSelectElement).value as 'off' | 'afterDelay' | 'onFocusChange' });
  });

  panel.querySelector('#setting-insert-spaces')!.addEventListener('change', (e) => {
    settingsStore.update({ insertSpaces: (e.target as HTMLInputElement).checked });
  });

  // Restore window position
  panel.querySelector('#setting-restore-window')!.addEventListener('change', (e) => {
    settingsStore.update({ restoreWindowPosition: (e.target as HTMLInputElement).checked });
  });

  // Integrated terminal enable/disable
  panel.querySelector('#setting-terminal-enabled')!.addEventListener('change', (e) => {
    const enabled = (e.target as HTMLInputElement).checked;
    settingsStore.update({ terminalEnabled: enabled });
    if (!enabled) void disableTerminalFeature();
  });

  // Sync folder
  setupSync(panel);

  // Auto-lock enabled toggle
  const autoLockCheckbox = panel.querySelector<HTMLInputElement>('#setting-autolock-enabled')!;
  const timeoutSection = panel.querySelector<HTMLElement>('#autolock-timeout-section')!;

  autoLockCheckbox.addEventListener('change', () => {
    const enabled = autoLockCheckbox.checked;
    settingsStore.update({ autoLockEnabled: enabled });
    timeoutSection.style.opacity = enabled ? '1' : '0.4';
    timeoutSection.style.pointerEvents = enabled ? '' : 'none';
  });

  // Auto-lock timeout buttons
  const timeoutBtns = panel.querySelectorAll('.wrap-btn[data-mins]');
  const customTimeout = panel.querySelector<HTMLInputElement>('#setting-custom-timeout')!;

  timeoutBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      timeoutBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const mins = btn.getAttribute('data-mins')!;
      if (mins === 'custom') {
        customTimeout.style.display = 'block';
        customTimeout.focus();
      } else {
        customTimeout.style.display = 'none';
        settingsStore.update({ autoLockTimeoutMins: parseInt(mins, 10) });
      }
    });
  });

  customTimeout.addEventListener('input', () => {
    const val = parseInt(customTimeout.value, 10);
    if (val >= 1 && val <= 1440) {
      settingsStore.update({ autoLockTimeoutMins: val });
    }
  });

  // Close on overlay click
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) {
      closeSettings();
    }
  });

  // Close on Escape
  const escHandler = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      closeSettings();
      document.removeEventListener('keydown', escHandler);
    }
  };
  document.addEventListener('keydown', escHandler);
}

let syncStatusRenderer: (() => void) | null = null;
onSyncChange(() => {
  if (isOpen) syncStatusRenderer?.();
});

function timeAgo(ms: number): string {
  const secs = Math.round((Date.now() - ms) / 1000);
  if (secs < 10) return 'just now';
  if (secs < 90) return `${secs} seconds ago`;
  return `${Math.round(secs / 60)} minutes ago`;
}

/** The "Sync Between Macs" section: where to sync, and how it is going. */
function setupSync(panel: HTMLElement): void {
  const select = panel.querySelector<HTMLSelectElement>('#setting-sync-folder')!;
  const statusEl = panel.querySelector<HTMLElement>('#setting-sync-status')!;
  const nowBtn = panel.querySelector<HTMLButtonElement>('#setting-sync-now')!;
  const CHOOSE = '\u0000choose';

  const option = (value: string, text: string): HTMLOptionElement => {
    const el = document.createElement('option');
    el.value = value;
    el.textContent = text;
    return el;
  };

  const renderStatus = (): void => {
    const status = getSyncStatus();
    nowBtn.style.display = status.folder ? '' : 'none';
    statusEl.classList.toggle('error', !!status.error);
    if (!status.folder) {
      statusEl.textContent =
        'Off. Pick a folder that is shared between your Macs; NeoPad keeps one small file, NeoPad/settings.json, in it.';
    } else if (status.error) {
      statusEl.textContent = status.error;
    } else {
      statusEl.textContent = `${status.folder}/NeoPad/settings.json${
        status.lastSyncedAt ? ` — synced ${timeAgo(status.lastSyncedAt)}` : ''
      }`;
    }
  };

  const renderOptions = async (): Promise<void> => {
    const locations = await findSyncLocations();
    const status = getSyncStatus();
    select.replaceChildren(option('', 'Off'));
    for (const loc of locations) select.appendChild(option(loc.path, loc.label));
    if (status.folder && !locations.some((l) => l.path === status.folder)) {
      select.appendChild(option(status.folder, status.label ?? status.folder));
    }
    select.appendChild(option(CHOOSE, 'Choose Folder…'));
    select.value = status.folder ?? '';
    renderStatus();
  };

  select.addEventListener('change', async () => {
    let folder: string | null = select.value || null;
    let label = select.selectedOptions[0]?.textContent ?? null;
    if (folder === CHOOSE) {
      const picked = await openDialog({ directory: true, multiple: false, title: 'Folder to sync NeoPad settings through' });
      if (typeof picked !== 'string') {
        select.value = getSyncStatus().folder ?? '';
        return;
      }
      folder = picked;
      label = picked.split('/').filter(Boolean).pop() ?? picked;
    }
    statusEl.textContent = folder ? 'Syncing…' : '';
    await setSyncFolder(folder, label);
    await renderOptions();
  });
  nowBtn.addEventListener('click', () => {
    statusEl.textContent = 'Syncing…';
    void syncNow();
  });

  // Follow syncs that happen while the panel is open.
  syncStatusRenderer = renderStatus;
  void renderOptions();
}

export function closeSettings(): void {
  isOpen = false;
  const overlay = document.getElementById('settings-overlay')!;
  overlay.classList.add('hidden');
  overlay.innerHTML = '';
}

export function isSettingsOpen(): boolean {
  return isOpen;
}
