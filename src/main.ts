import './styles/themes.css';
import './styles/main.css';
import './styles/markdown.css';
import './styles/plugins.css';
import './styles/project.css';
import { initEditor, updateEditorOptions, displayOptions, setEditorModel, getEditor, initTabLookup, setEditorIndentation } from './editor/editor-manager';
import { initHighlightToolbar, setHighlightToolbarTab } from './editor/highlight-toolbar';
import { restoreHighlights, clearDecorations } from './editor/text-highlight';
import { renderTabBar } from './tabs/tab-bar';
import { onTabsChange, addTab, getActiveTab, setTabLanguage, getTabs, markClean, type Tab } from './tabs/tab-store';
import { settingsStore } from './settings/settings-store';
import { openSettings } from './settings/settings-panel';
import { newFile, openFile, openFileByPath, saveFile, saveFileAs, closeTab, closeAllFiles, reopenLastClosed, readTabFromDisk, hasTextEncoding } from './file/file-ops';
import { encodingLabel } from './file/encoding';
import { toggleEncodingPicker } from './file/encoding-picker';
import { initDiskWatch } from './file/disk-watch';
import { initSplitView, toggleSplit, closeSplit, syncSplit, getFocusedTab, getFocusedEditor, isSideFocused } from './editor/split-view';
import { pickFolder, restoreProject } from './project/project';
import { initSidebar, toggleSidebar, showFindInFiles, showGitView, closeFolder } from './project/sidebar';
import { initQuickOpen, openQuickOpen } from './project/quick-open';
import { showOpenRemoteDialog } from './remote/remote';
import { showPortsDialog } from './remote/ports';
import { showOpenUrlDialog } from './file/open-url';
import { isRemotePath, remoteHostLabel } from './remote/paths';
import { initSync } from './settings/sync';
import { getBranch, getSyncState, initGit, onGitChange } from './git/git';
import { initGitGutter } from './git/gutter';
import { showChanges } from './git/diff-view';
import { showFileHistory, showRepositoryHistory } from './git/history';
import { initBlame, showLineCommit, toggleBlame } from './git/blame';
import { findReferences, goBack, goToDefinition, initLsp, lspStatus, renameSymbol, showLspMenu, showProblems } from './lsp/lsp';
import { problemCounts } from './lsp/results';
import { checkForUpdates, initUpdates } from './update/update';
import { getProjectRoot } from './project/project';
import { hexStatus, initHexView, syncHexView } from './hex/hex-view';
import { toggleHex } from './hex/hex-ops';
import { triggerFind, triggerReplace } from './search/search-bar';
import { getAvailableLanguages } from './editor/languages';
import { initPreview, togglePreview, showPreviewIfMarkdown, isPreviewVisible, getPreviewHTMLForExport } from './markdown/preview';
import { registerFormattingActions, renderFormattingToolbar, showToolbarIfMarkdown } from './markdown/formatting';
import { registerListActions } from './markdown/lists';
import { registerTableActions } from './markdown/tables';
import { initOutline, toggleOutline, showOutlineIfMarkdown, isOutlineVisible, getBreadcrumb } from './markdown/outline';
import { exportToHTML, exportToPDF } from './markdown/export';
import { getWordCount, getReadingTime } from './markdown/stats';
import { scheduleLint, clearLint } from './markdown/lint';
import { registerContentAssist, initImageDrop } from './markdown/content-assist';
import { registerPasteWithFormatting } from './editor/paste-formatting';
import { initTerminal, toggleTerminal } from './terminal/terminal-panel';
import { restoreSession, startSessionAutoSave, takePendingReopens, recoverFromQuitCopy } from './file/session-recovery';
import { initAutoSave } from './file/auto-save';
import { MENU_COMMANDS, currentShortcut, displayShortcut, initShortcuts, showShortcutsDialog } from './commands/shortcuts';
import { openCommandPalette, setCommandSource, type Command } from './commands/palette';
import { restoreWindowPosition, startWindowPositionTracking } from './file/window-state';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { log } from './utils/logger';
import { lockManager, startAutoLock, stopAutoLock, resetActivityTimer } from './crypto/lock-manager';
import { encryptText, decryptText } from './crypto/crypto-manager';
import { promptPassword, promptNewPassword } from './crypto/password-dialog';
import { applyChromeTheme, applyTheme } from './editor/apply-theme';
import { restorePluginThemeSnapshot } from './plugins/plugin-themes';
import { initPlugins } from './plugins/plugin-manager';
import { openPlugins } from './plugins/plugins-panel';

// Print current file
function printCurrentFile(): void {
  const tab = getActiveTab();
  if (!tab) return;
  if (tab.hex) {
    alert('Bytes cannot be printed. Show this tab as text first.');
    return;
  }

  let bodyContent: string;

  if (tab.language === 'markdown') {
    const rawHtml = getPreviewHTMLForExport();
    const bodyMatch = rawHtml.match(/<body>([\s\S]*)<\/body>/);
    bodyContent = bodyMatch ? bodyMatch[1] : rawHtml;
  } else {
    const content = tab.model.getValue()
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    bodyContent = `<pre>${content}</pre>`;
  }

  // Save state for restoration
  const savedBody = document.body.innerHTML;
  const savedTitle = document.title;
  const savedDataTheme = document.documentElement.getAttribute('data-theme');

  // 1. Disable ALL stylesheets — prevents CSS variables (--fg: grey) from cascading
  const sheets = Array.from(document.styleSheets);
  sheets.forEach(s => { try { s.disabled = true; } catch (_) { /* cross-origin */ } });

  // 2. Remove theme attribute
  document.documentElement.removeAttribute('data-theme');

  // 3. Set title to just the filename (macOS prints document.title as header)
  document.title = tab.filePath ? tab.filePath.split('/').pop()! : 'Document';

  // 4. Inject a clean print stylesheet with !important to override everything
  const printStyle = document.createElement('style');
  printStyle.id = 'neo-print-style';
  printStyle.textContent = `
    *, *::before, *::after { color: #000 !important; background: transparent !important; }
    html, body {
      background: #fff !important;
      color: #000 !important;
      font-family: -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif !important;
      font-size: 14px !important;
      line-height: 1.7 !important;
      height: auto !important;
      overflow: visible !important;
      margin: 0 !important;
      padding: 0 !important;
    }
    #print-content { padding: 20px; color: #000 !important; }
    #print-content pre {
      font-family: 'SF Mono', Menlo, Monaco, 'Courier New', monospace !important;
      font-size: 12px !important;
      line-height: 1.5 !important;
      white-space: pre-wrap !important;
      word-wrap: break-word !important;
      color: #000 !important;
    }
    #print-content code { background: #f5f5f5 !important; padding: 2px 4px !important; border-radius: 3px !important; }
    #print-content pre code { display: block !important; padding: 12px !important; }
    #print-content h1, #print-content h2, #print-content h3,
    #print-content h4, #print-content h5, #print-content h6 {
      color: #000 !important; margin-top: 1em !important; margin-bottom: 0.5em !important;
    }
    #print-content p { margin-bottom: 0.8em !important; }
    #print-content a { color: #000 !important; text-decoration: underline !important; }
    #print-content blockquote {
      border-left: 3px solid #999 !important; padding-left: 12px !important;
      color: #333 !important; margin: 0.8em 0 !important;
    }
    #print-content table { border-collapse: collapse !important; }
    #print-content th, #print-content td {
      border: 1px solid #999 !important; padding: 6px 12px !important; color: #000 !important;
    }
  `;
  document.head.appendChild(printStyle);

  // 5. Replace body with ONLY the print content
  document.body.innerHTML = `<div id="print-content">${bodyContent}</div>`;

  // 6. Restore ONLY after the print dialog closes (afterprint event).
  //    window.print() is async in WKWebView — restoring immediately would
  //    destroy the print content before the dialog captures it.
  const restore = () => {
    window.removeEventListener('afterprint', restore);
    printStyle.remove();
    document.body.innerHTML = savedBody;
    document.title = savedTitle;
    if (savedDataTheme) {
      document.documentElement.setAttribute('data-theme', savedDataTheme);
    }
    sheets.forEach(s => { try { s.disabled = false; } catch (_) { /* cross-origin */ } });
    // Reload to reinitialize Monaco (can't survive innerHTML replacement)
    setTimeout(() => window.location.reload(), 200);
  };
  window.addEventListener('afterprint', restore);

  // 7. Wait for WKWebView to fully render the clean content, then print
  requestAnimationFrame(() => {
    setTimeout(() => {
      window.print();
    }, 500);
  });
}

// Apply initial theme
const initialSettings = settingsStore.get();
// A plugin theme is re-created from its last snapshot until plugins finish loading.
restorePluginThemeSnapshot(initialSettings.theme);
applyChromeTheme(initialSettings.theme);

// Initialize Monaco editor
log.info('NeoPad starting up, version:', typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'unknown');
const editorContainer = document.getElementById('editor-container')!;
const editor = initEditor(editorContainer);
applyTheme(initialSettings.theme);

// Wire tab lookups so setEditorModel can save/restore per-tab view state
initTabLookup(
  () => getActiveTab(),
  (model) => getTabs().find((t) => t.model === model) ?? null,
);

// Bytes of a file in place of its text; before any tab is shown
initHexView(() => updateStatusBar(), () => void toggleHex());

// Init floating highlight toolbar
initHighlightToolbar(editor, () => getActiveTab());

// Init image drag-and-drop (works in any tab, inserts markdown data-URI)
initImageDrop();

// Initialize Markdown modules
initPreview();
initOutline();
registerFormattingActions();
registerListActions();
registerTableActions();
registerContentAssist();
registerPasteWithFormatting(editor);
renderFormattingToolbar();
void initTerminal();

// Restore previous session or create an initial tab
const restored = restoreSession();
if (!restored) {
  const initialTab = addTab();
  setEditorModel(initialTab.model);
}
editor.focus();
// Files whose text was left out of the safety copy: read them again.
for (const path of takePendingReopens()) void openFileByPath(path);

// Start auto-saving session state
startSessionAutoSave();

// Notice files changed on disk by other programs
initDiskWatch(readTabFromDisk);

// Folder sidebar, Go to File and Find in Files; re-open the last folder
initSidebar();
initQuickOpen();
void restoreProject();

// Load plugins (VS Code themes, grammars, snippets) in the background.
void initPlugins().then(() => initSync());
initGit();
initGitGutter();
initAutoSave();
initShortcuts();
void recoverFromQuitCopy();
initBlame();
editor.addAction({ id: 'neopad.line-commit', label: 'Show Commit for This Line (Git)', contextMenuGroupId: 'z_git', run: () => showLineCommit() });
initLsp(updateServerStatus, editor);
initUpdates();
onGitChange(() => updateStatusBar());

// Restore window position first (await so tracking doesn't race with restore),
// then start tracking movements/resizes.
(async () => {
  await restoreWindowPosition();
  await startWindowPositionTracking();
})();

// Re-render tabs on change
onTabsChange(() => {
  renderTabBar();
  updateMarkdownUI();
  updateStatusBar();
  setHighlightToolbarTab(getActiveTab());
});

// Initial render
renderTabBar();

// Settings change handler
settingsStore.onChange((settings) => {
  applyTheme(settings.theme);
  updateEditorOptions({
    ...displayOptions(settings),
    fontSize: settings.fontSize,
    wordWrap: settings.wordWrap as 'off' | 'on' | 'wordWrapColumn' | 'bounded',
    wordWrapColumn: settings.wordWrapColumn,
  });
  setEditorIndentation(settings.tabSize, settings.insertSpaces);
  applyAutoLockSettings(settings.autoLockEnabled, settings.autoLockTimeoutMins);
});

// Markdown UI visibility — show/hide toolbar, preview, outline on tab switch
function updateMarkdownUI(): void {
  showToolbarIfMarkdown();
  showPreviewIfMarkdown();
  showOutlineIfMarkdown();

  const tab = getActiveTab();
  if (tab?.language === 'markdown') {
    scheduleLint();
  } else {
    clearLint();
  }
}

// Lint on content change
editor.onDidChangeModelContent(() => {
  const tab = getActiveTab();
  if (tab?.language === 'markdown') {
    scheduleLint();
  }
});

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

// Status bar
function inOpenFolder(path: string | null): boolean {
  const root = getProjectRoot();
  return !!root && !!path && path.startsWith(`${root.replace(/\/$/, '')}/`);
}

/**
 * Servers report progress many times a second. Change the text in place: a
 * bar that is rebuilt under the mouse loses clicks.
 */
function updateServerStatus(): void {
  const tab = getFocusedTab();
  const lsp = tab && lspStatus(tab);
  const name = document.getElementById('status-lsp');
  const count = document.getElementById('status-problems');
  const { errors, warnings } = problemCounts();
  if (!lsp || !name || !!count !== errors + warnings > 0) {
    if (lsp || name) updateStatusBar();
    return;
  }
  name.textContent = lsp.text;
  name.title = lsp.title;
  if (count) count.textContent = `⊗ ${errors} ⚠ ${warnings}`;
}

function updateStatusBar(): void {
  const statusBar = document.getElementById('status-bar')!;
  // Follows whichever pane is being typed in when the editor is split.
  const tab = getFocusedTab();

  if (!tab) {
    statusBar.innerHTML = '<span class="status-item">No file open</span>';
    return;
  }

  const branch = getBranch() && inOpenFolder(tab.filePath);
  if (tab.hex) {
    const parts = [...hexStatus(), ...(isRemotePath(tab.filePath) ? [`SSH: ${remoteHostLabel(tab.filePath)}`] : []), ...(branch ? [`⎇ ${getBranch()}`] : [])];
    statusBar.innerHTML = `${parts.map((p) => `<span class="status-item">${escapeHtml(p)}</span>`).join('')}
      <div class="status-right"><span class="status-item status-preview-btn" id="status-hex" title="Go back to the text editor (⇧⌘H)">Hex</span></div>`;
    document.getElementById('status-hex')?.addEventListener('click', () => void toggleHex(tab));
    return;
  }

  const pos = (getFocusedEditor() ?? editor).getPosition();
  const line = pos?.lineNumber ?? 1;
  const col = pos?.column ?? 1;
  // Word count, preview and outline belong to the main pane.
  const isMd = tab.language === 'markdown' && !isSideFocused();

  let mdParts = '';
  if (isMd) {
    const words = getWordCount();
    const readTime = getReadingTime();
    const breadcrumb = getBreadcrumb();

    mdParts += `<span class="status-item status-words">${words} words, ${readTime}</span>`;
    if (breadcrumb) {
      mdParts += `<span class="status-item status-breadcrumb" title="${breadcrumb}">${breadcrumb}</span>`;
    }
    mdParts += `<span class="status-item status-preview-btn" id="status-preview-toggle">${isPreviewVisible() ? 'Hide Preview' : 'Show Preview'}</span>`;
    mdParts += `<span class="status-item status-preview-btn" id="status-outline-toggle">${isOutlineVisible() ? 'Hide Outline' : 'Show Outline'}</span>`;
  }

  const lsp = lspStatus(tab);
  const problems = problemCounts();
  statusBar.innerHTML = `
    <span class="status-item">Ln ${line}, Col ${col}</span>
    ${isRemotePath(tab.filePath)
      ? `<span class="status-item status-remote" title="This file is on another machine, opened over SSH">SSH: ${escapeHtml(remoteHostLabel(tab.filePath))}</span>`
      : ''}
    ${hasTextEncoding(tab)
      ? `<span class="status-item encoding-picker" id="encoding-picker">${encodingLabel(tab.encoding, tab.bom)}</span>`
      : ''}
    ${mdParts}
    ${branch
      ? `<span class="status-item status-branch" id="status-branch" title="Git branch of the open folder. Click to compare this file with the last commit (⌥⌘D)">⎇ ${escapeHtml(getBranch()!)}${getSyncState().ahead ? ` ↑${getSyncState().ahead}` : ''}${getSyncState().behind ? ` ↓${getSyncState().behind}` : ''}</span>`
      : ''}
    <div class="status-right">
      ${lsp ? `${problems.errors || problems.warnings ? `<span class="status-item status-problems" id="status-problems" title="Problems in this folder (⇧⌘M)">⊗ ${problems.errors} ⚠ ${problems.warnings}</span>` : ''}<span class="status-item status-lsp" id="status-lsp" title="${escapeHtml(lsp.title)}">${escapeHtml(lsp.text)}</span>` : ''}
      <span class="status-item language-picker" id="lang-picker">${tab.language}</span>
    </div>
  `;

  // Event listeners
  document.getElementById('lang-picker')?.addEventListener('click', () => {
    toggleLanguageDropdown();
  });

  document.getElementById('status-problems')?.addEventListener('click', () => showProblems());
  document.getElementById('status-lsp')?.addEventListener('click', (e) => {
    showLspMenu(tab, e.clientX, e.clientY - 8);
  });

  document.getElementById('encoding-picker')?.addEventListener('click', (e) => {
    toggleEncodingPicker(tab, e.currentTarget as HTMLElement);
  });

  document.getElementById('status-preview-toggle')?.addEventListener('click', () => {
    togglePreview();
    updateStatusBar();
  });

  document.getElementById('status-branch')?.addEventListener('click', () => {
    void showChanges(tab);
  });

  document.getElementById('status-outline-toggle')?.addEventListener('click', () => {
    toggleOutline();
    updateStatusBar();
  });
}

editor.onDidChangeCursorPosition(() => {
  updateStatusBar();
});

updateStatusBar();

// Split view; the status bar follows the focused pane
initSplitView(() => updateStatusBar());

// Language dropdown
let langDropdownVisible = false;

function toggleLanguageDropdown(): void {
  let dropdown = document.querySelector('.lang-dropdown');
  if (langDropdownVisible && dropdown) {
    dropdown.remove();
    langDropdownVisible = false;
    return;
  }

  const tab = getFocusedTab();
  if (!tab || tab.hex) return;

  dropdown = document.createElement('div');
  dropdown.className = 'lang-dropdown';

  for (const lang of getAvailableLanguages().sort((a, b) => a.localeCompare(b))) {
    const item = document.createElement('div');
    item.className = `lang-item${tab.language === lang ? ' active' : ''}`;
    item.textContent = lang;
    item.addEventListener('click', () => {
      setTabLanguage(tab.id, lang);
      dropdown!.remove();
      langDropdownVisible = false;
      updateMarkdownUI();
      updateStatusBar();
    });
    dropdown.appendChild(item);
  }

  document.body.appendChild(dropdown);
  langDropdownVisible = true;

  const closeDropdown = (e: MouseEvent) => {
    if (!dropdown!.contains(e.target as Node)) {
      dropdown!.remove();
      langDropdownVisible = false;
      document.removeEventListener('click', closeDropdown);
    }
  };
  setTimeout(() => document.addEventListener('click', closeDropdown), 0);
}

// Menu actions from Tauri native menu
function showAboutDialog(version: string) {
  const existing = document.getElementById('about-dialog');
  if (existing) { existing.remove(); return; }

  const overlay = document.createElement('div');
  overlay.id = 'about-dialog';
  overlay.innerHTML = `
    <div class="about-box">
      <div class="about-icon">✦</div>
      <h2>NeoPad</h2>
      <p class="about-version">Version ${version}</p>
      <p class="about-desc">A fast, tabbed text editor for macOS.<br>Built with Tauri, Monaco &amp; TypeScript.</p>
      <button class="about-close" onclick="document.getElementById('about-dialog').remove()">Close</button>
    </div>
  `;
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove();
  });
  document.body.appendChild(overlay);
}
(window as any).__menuAction = (action: string, arg?: string) => {
  switch (action) {
    case 'about':
      showAboutDialog(arg || '');
      break;
    case 'stay_on_top':
      // Rust has already applied it; just remember the choice.
      settingsStore.update({ stayOnTop: arg === 'true' });
      break;
    case 'new_file':
    case 'new_tab':
      newFile();
      break;
    case 'open_file':
      openFile();
      break;
    case 'open_folder':
      void pickFolder();
      break;
    case 'open_url':
      showOpenUrlDialog();
      break;
    case 'forward_port':
      void showPortsDialog();
      break;
    case 'open_remote':
      void showOpenRemoteDialog();
      break;
    case 'close_folder':
      closeFolder();
      break;
    case 'command_palette':
      openCommandPalette();
      break;
    case 'source_control':
      showGitView();
      break;
    case 'go_to_file':
      openQuickOpen();
      break;
    case 'find_in_files':
      showFindInFiles();
      break;
    case 'toggle_files':
      toggleSidebar();
      break;
    case 'reopen_closed':
      reopenLastClosed();
      break;
    case 'save':
      void saveFile(getFocusedTab() ?? undefined);
      break;
    case 'save_as':
      void saveFileAs(getFocusedTab() ?? undefined);
      break;
    case 'close_tab':
      // In the split pane, Close closes the pane rather than a tab.
      if (isSideFocused()) closeSplit();
      else closeTab();
      break;
    case 'show_changes':
      void showChanges(getFocusedTab());
      break;
    case 'file_history':
      showFileHistory(getFocusedTab()?.filePath ?? null);
      break;
    case 'repo_history':
      showRepositoryHistory();
      break;
    case 'toggle_blame':
      toggleBlame();
      break;
    case 'go_to_definition':
      goToDefinition();
      break;
    case 'find_references':
      void findReferences();
      break;
    case 'rename_symbol':
      void renameSymbol();
      break;
    case 'go_back':
      void goBack();
      break;
    case 'show_problems':
      showProblems();
      break;
    case 'check_updates':
      void checkForUpdates();
      break;
    case 'split_editor':
      toggleSplit();
      break;
    case 'close_all':
      closeAllFiles();
      break;
    case 'print':
      printCurrentFile();
      break;
    case 'settings':
      openSettings();
      break;
    case 'plugins':
      openPlugins();
      break;
    case 'find':
      triggerFind();
      break;
    case 'replace':
      triggerReplace();
      break;
    case 'toggle_preview':
      togglePreview();
      updateStatusBar();
      break;
    case 'toggle_hex':
      void toggleHex(getFocusedTab());
      break;
    case 'toggle_outline':
      toggleOutline();
      updateStatusBar();
      break;
    case 'toggle_terminal':
      void toggleTerminal();
      break;
    case 'select_language':
      toggleLanguageDropdown();
      break;
    case 'wrap_70':
      settingsStore.update({ wordWrapColumn: 70, wordWrap: 'wordWrapColumn' });
      break;
    case 'wrap_72':
      settingsStore.update({ wordWrapColumn: 72, wordWrap: 'wordWrapColumn' });
      break;
    case 'wrap_80':
      settingsStore.update({ wordWrapColumn: 80, wordWrap: 'wordWrapColumn' });
      break;
    case 'wrap_off':
      settingsStore.update({ wordWrap: 'off' });
      break;
    case 'insert_table':
      editor.getAction('md.insert-table')?.run();
      break;
    case 'export_html':
      exportToHTML();
      break;
    case 'export_pdf':
      exportToPDF();
      break;
  }
};

// The command palette: every menu command, plus a few that have no menu item.
setCommandSource((): Command[] => {
  const menu = (window as any).__menuAction as (action: string) => void;
  const autoSave = settingsStore.get().autoSave;
  const setAutoSave = (value: 'off' | 'afterDelay' | 'onFocusChange') => () => settingsStore.update({ autoSave: value });
  const themes: [string, string][] = [['Light', 'light'], ['Dark', 'dark'], ['Tokyo Night', 'tokyo-night'], ['Mariana', 'mariana']];
  return [
    ...MENU_COMMANDS.filter((c) => !c.menuOnly && c.id !== 'command_palette').map((c) => ({
      title: c.title,
      shortcut: displayShortcut(currentShortcut(c.id)),
      run: () => menu(c.id),
    })),
    { title: 'Git: Show Commit for This Line', run: () => void showLineCommit() },
    { title: 'NeoPad: Keyboard Shortcuts…', run: () => showShortcutsDialog() },
    { title: 'Settings: Auto Save Off', run: setAutoSave('off'), hidden: () => autoSave === 'off' },
    { title: 'Settings: Auto Save After I Stop Typing', run: setAutoSave('afterDelay'), hidden: () => autoSave === 'afterDelay' },
    { title: 'Settings: Auto Save When I Switch Tab or App', run: setAutoSave('onFocusChange'), hidden: () => autoSave === 'onFocusChange' },
    ...themes.map(([name, id]) => ({
      title: `Theme: ${name}`,
      run: () => settingsStore.update({ theme: id }),
      hidden: () => settingsStore.get().theme === id,
    })),
  ];
});

// Window title update
onTabsChange(() => {
  const tab = getActiveTab();
  const title = tab
    ? `${tab.title}${tab.isDirty ? ' - Modified' : ''} - NeoPad v${__APP_VERSION__}`
    : `NeoPad v${__APP_VERSION__}`;
  document.title = title;
});

// Listen for macOS file-open events (Open With, Send To, drag to dock)
// Rust always stores files as pending and emits this signal
listen('check-pending-files', () => {
  log.info('check-pending-files signal received, polling pending files...');
  pollPendingFiles();
});

// Track files we've already opened to avoid duplicates
const openedPendingFiles = new Set<string>();

// Fetch and open any pending files from the Rust side
async function pollPendingFiles() {
  try {
    const paths = await invoke<string[]>('get_pending_files');
    if (paths.length === 0) return;

    log.info('got pending files:', JSON.stringify(paths));

    // Check which files are already open (from session recovery or previous poll)
    const existingPaths = new Set(getTabs().map(t => t.filePath).filter(Boolean));

    for (const filePath of paths) {
      if (openedPendingFiles.has(filePath)) {
        log.info('skipping already-opened pending file:', filePath);
        continue;
      }
      if (existingPaths.has(filePath)) {
        log.info('skipping file already in a tab:', filePath);
        openedPendingFiles.add(filePath);
        continue;
      }
      openedPendingFiles.add(filePath);
      openFileByPath(filePath).catch((err) => {
        log.error('Failed to open pending file:', filePath, err instanceof Error ? err.message : String(err));
      });
    }
  } catch (err) {
    log.error('Failed to get pending files:', err instanceof Error ? err.message : String(err));
  }
}

// Poll pending files at startup, then retry to catch late-arriving files
log.info('polling pending files at startup...');
pollPendingFiles();
setTimeout(() => pollPendingFiles(), 1000);
setTimeout(() => pollPendingFiles(), 2500);
setTimeout(() => pollPendingFiles(), 5000);

// ---------------------------------------------------------------------------
// Lock overlay management
// ---------------------------------------------------------------------------

const lockOverlay = document.getElementById('lock-overlay')!;
const lockUnlockBtn = document.getElementById('lock-unlock-btn')!;

/** Show or hide the lock overlay based on the active tab's lock state. */
function syncLockOverlay(): void {
  const tab = getActiveTab();
  if (tab && lockManager.isLocked(tab.id)) {
    lockOverlay.classList.remove('hidden');
  } else {
    lockOverlay.classList.add('hidden');
  }
  // A locked tab's text is cleared, so it must not stay editable in the split.
  syncSplit();
  if (tab?.hex) syncHexView();
}

/** Lock all currently unlocked encrypted tabs (called by auto-lock timer). */
/** Locking and unlocking are not edits: a saved tab stays a saved one. */
function setTextQuietly(tab: Tab, text: string): void {
  const dirty = tab.isDirty;
  tab.model.setValue(text);
  if (!dirty) markClean(tab.id);
}

async function lockAllEncryptedTabs(): Promise<void> {
  const unlockedIds = lockManager.getUnlockedTabIds();
  if (unlockedIds.length === 0) return;

  log.info('auto-lock: locking', unlockedIds.length, 'encrypted tab(s)');

  for (const tabId of unlockedIds) {
    const password = lockManager.getPassword(tabId);
    if (!password) continue;

    const matchedTab = getTabs().find((t) => t.id === tabId);
    if (!matchedTab) continue;

    const plaintext = matchedTab.model.getValue();
    try {
      const snapshot = await encryptText(plaintext, password);
      lockManager.lockTab(tabId, snapshot);
      setTextQuietly(matchedTab, ''); // clear plaintext from memory
    } catch (err) {
      log.error('Failed to lock tab', tabId, err instanceof Error ? err.message : String(err));
    }
  }

  syncLockOverlay();
  log.info('auto-lock: all encrypted tabs locked');
}

/**
 * Lock a specific tab by id. If it already has a password (was previously
 * unlocked), reuse it. Otherwise prompt for a new password.
 */
async function lockTabById(tabId: string): Promise<void> {
  const tab = getTabs().find((t) => t.id === tabId);
  if (!tab) return;
  if (lockManager.isLocked(tab.id)) return; // already locked

  let password = lockManager.getPassword(tab.id);

  if (!password) {
    const pw = await promptNewPassword(`Set a password for "${tab.title}"`);
    if (!pw) return;
    password = pw;
  }

  const plaintext = tab.model.getValue();
  try {
    const snapshot = await encryptText(plaintext, password);
    lockManager.lockTab(tab.id, snapshot);
    setTextQuietly(tab, '');
    syncLockOverlay();
    log.info('Tab locked:', tab.id);
  } catch (err) {
    log.error('Failed to lock tab', tab.id, err instanceof Error ? err.message : String(err));
  }
}

/**
 * Unlock a specific tab by id (prompts for password).
 */
async function unlockTabById(tabId: string): Promise<void> {
  const tab = getTabs().find((t) => t.id === tabId);
  if (!tab || !lockManager.isLocked(tab.id)) return;

  const snapshot = lockManager.getSnapshot(tab.id);
  let errorMessage: string | undefined;
  while (true) {
    const password = await promptPassword(`Enter the password for "${tab.title}"`, { errorMessage });
    if (password === null) return;
    try {
      const content = snapshot
        ? await decryptText(snapshot, password)
        : tab.filePath
          ? await decryptText(await invoke<string>('read_file_text', { path: tab.filePath }), password)
          : '';
      lockManager.unlockTab(tab.id, password);
      setTextQuietly(tab, content);
      syncLockOverlay();
      log.info('Tab unlocked:', tab.id);
      break;
    } catch {
      errorMessage = 'Wrong password — please try again.';
    }
  }
}

// Expose lock/unlock to tab-bar context menu (avoids circular imports)
(window as any).__lockTabById = (id: string) => lockTabById(id);
(window as any).__unlockTabById = (id: string) => unlockTabById(id);
(window as any).__isTabLocked = (id: string) => lockManager.isLocked(id);

/** Lock the active locked tab by prompting for a password. */
async function unlockActiveTab(): Promise<void> {
  const tab = getActiveTab();
  if (!tab || !lockManager.isLocked(tab.id)) return;

  const snapshot = lockManager.getSnapshot(tab.id);

  // If no snapshot (e.g. restored from session — file needs re-reading), fall
  // back to reading the file from disk and decrypting it.
  if (!snapshot || snapshot === '') {
    // Re-open from file on disk
    if (!tab.filePath) {
      alert('Cannot unlock: file path is unknown.');
      return;
    }

    let errorMessage: string | undefined;
    while (true) {
      const password = await promptPassword(
        `Enter the password for "${tab.title}"`,
        { errorMessage },
      );
      if (password === null) return; // user cancelled

      try {
        const raw = await invoke<string>('read_file_text', { path: tab.filePath });
        const content = await decryptText(raw, password);
        lockManager.unlockTab(tab.id, password);
        setTextQuietly(tab, content);
        break;
      } catch {
        errorMessage = 'Wrong password — please try again.';
      }
    }
  } else {
    // Decrypt the in-memory snapshot
    let errorMessage: string | undefined;
    while (true) {
      const password = await promptPassword(
        `Enter the password for "${tab.title}"`,
        { errorMessage },
      );
      if (password === null) return;

      try {
        const content = await decryptText(snapshot, password);
        lockManager.unlockTab(tab.id, password);
        setTextQuietly(tab, content);
        break;
      } catch {
        errorMessage = 'Wrong password — please try again.';
      }
    }
  }

  syncLockOverlay();
  editor.focus();
}

// Unlock button click
lockUnlockBtn.addEventListener('click', () => unlockActiveTab());

// Sync overlay on tab change
onTabsChange(() => syncLockOverlay());

// Handle auto-lock trigger from the lock manager
lockManager.onLock(() => {
  lockAllEncryptedTabs().catch((err) =>
    log.error('lockAllEncryptedTabs error:', err instanceof Error ? err.message : String(err)),
  );
});

// Activity tracking — reset the inactivity timer on any user interaction
const activityEvents: (keyof WindowEventMap)[] = ['keydown', 'mousemove', 'mousedown', 'touchstart', 'wheel'];
activityEvents.forEach((event) => {
  window.addEventListener(event, () => resetActivityTimer(), { passive: true });
});

// Apply auto-lock settings from the store
function applyAutoLockSettings(enabled: boolean, timeoutMins: number): void {
  if (enabled) {
    startAutoLock(timeoutMins * 60 * 1000);
    log.info('auto-lock enabled, timeout:', timeoutMins, 'min');
  } else {
    stopAutoLock();
    log.info('auto-lock disabled');
  }
}

// Restore Stay on Top from the last session
if (settingsStore.get().stayOnTop) {
  invoke('set_stay_on_top', { on: true }).catch((err) =>
    log.error('set_stay_on_top failed:', err instanceof Error ? err.message : String(err)),
  );
}

// Apply initial auto-lock settings
const { autoLockEnabled, autoLockTimeoutMins } = settingsStore.get();
applyAutoLockSettings(autoLockEnabled, autoLockTimeoutMins);
