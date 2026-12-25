import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import jsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker';
import cssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker';
import tsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker';
import { registerThemes, resolveMonacoTheme } from './themes';
import { settingsStore, type Settings } from '../settings/settings-store';
import type { Tab } from '../tabs/tab-store';
import { restoreHighlights, clearDecorations } from './text-highlight';

// Injected at init time to avoid a circular dep between editor-manager <-> tab-store
let getActiveTabFn: (() => Tab | null) | null = null;
let getTabByModelFn: ((model: monaco.editor.ITextModel) => Tab | null) | null = null;

export function initTabLookup(
  getActive: () => Tab | null,
  getByModel: (model: monaco.editor.ITextModel) => Tab | null,
): void {
  getActiveTabFn = getActive;
  getTabByModelFn = getByModel;
}

// Configure Monaco workers
self.MonacoEnvironment = {
  getWorker(_: unknown, label: string) {
    if (label === 'json') return new jsonWorker();
    if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker();
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker();
    if (label === 'typescript' || label === 'javascript') return new tsWorker();
    return new editorWorker();
  },
};

let editor: monaco.editor.IStandaloneCodeEditor | null = null;
/** Every editor on screen: the main one, plus the split pane's once opened. */
const editors: monaco.editor.IStandaloneCodeEditor[] = [];

export function initEditor(container: HTMLElement): monaco.editor.IStandaloneCodeEditor {
  registerThemes();
  editor = createEditor(container);
  return editor;
}

/** Create the split pane's editor, set up the same way as the main one. */
export function createSecondaryEditor(container: HTMLElement): monaco.editor.IStandaloneCodeEditor {
  return createEditor(container);
}

export const DEFAULT_FONT_FAMILY = "'SF Mono', 'Fira Code', 'JetBrains Mono', Menlo, Monaco, 'Courier New', monospace";

/** A font name as CSS takes it: quoted if it needs it, never anything else. */
function cssFontList(family: string): string {
  const names = family
    .split(',')
    .map((n) => n.trim().replace(/^['"]|['"]$/g, '').replace(/[^\w .\-]/g, ''))
    .filter(Boolean)
    .map((n) => (/^[a-z-]+$/.test(n) ? n : `'${n}'`));
  // The default list stays behind the choice, in case it is not installed.
  return names.length ? `${names.join(', ')}, ${DEFAULT_FONT_FAMILY}` : DEFAULT_FONT_FAMILY;
}

/** The editor options that come from Settings → Editor. */
export function displayOptions(settings: Settings): monaco.editor.IEditorOptions {
  const guides = settings.indentGuides;
  return {
    fontFamily: cssFontList(settings.fontFamily),
    // Monaco reads a small number as a multiple of the font size, 0 as "default".
    lineHeight: settings.lineHeight >= 1 && settings.lineHeight <= 3 ? settings.lineHeight : 0,
    lineNumbers: settings.lineNumbers ? 'on' : 'off',
    minimap: { enabled: settings.minimap },
    renderWhitespace: settings.renderWhitespace,
    guides: { indentation: guides, highlightActiveIndentation: guides },
    renderLineHighlight: settings.highlightCurrentLine ? 'line' : 'none',
  };
}

function createEditor(container: HTMLElement): monaco.editor.IStandaloneCodeEditor {
  const settings = settingsStore.get();
  const monacoTheme = resolveMonacoTheme(settings.theme);

  const editor = monaco.editor.create(container, {
    value: '',
    language: 'plaintext',
    theme: monacoTheme,
    fontSize: settings.fontSize,
    ...displayOptions(settings),
    wordWrap: settings.wordWrap as 'off' | 'on' | 'wordWrapColumn' | 'bounded',
    wordWrapColumn: settings.wordWrapColumn,
    scrollBeyondLastLine: false,
    automaticLayout: true,
    tabSize: settings.tabSize,
    insertSpaces: settings.insertSpaces,
    detectIndentation: false,
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    padding: { top: 8 },
    bracketPairColorization: { enabled: true },
    // Disable the "occurrence highlight" boxes that appear when a word is selected
    occurrencesHighlight: 'off',
    selectionHighlight: false,
    // Disable Monaco's Unicode highlight feature — it draws yellow boxes around
    // non-breaking spaces, zero-width chars, ambiguous chars, non-ASCII letters,
    // etc.  In markdown text these appear constantly (after bold markers etc).
    unicodeHighlight: {
      ambiguousCharacters: false,
      invisibleCharacters: false,
      nonBasicASCII: false,
      includeComments: false,
      includeStrings: false,
    },
    renderControlCharacters: false,
  });

  // ── Kill Monaco word/occurrence highlight boxes ────────────────────────────
  // Monaco 0.55 injects CSS like `.vs-dark.monaco-editor .wordHighlight { … }`
  // (two-class selector = specificity 30) AFTER page load, so a static .css
  // file can never win.  In addition, Monaco 0.55 uses CSS custom properties
  // (--vscode-editor-wordHighlight*) as the source of colour for these rules.
  //
  // Three-layer defence:
  //   1. `occurrencesHighlight: 'off'` / `selectionHighlight: false` in create()
  //   2. Runtime <style> injected after editor.create() that:
  //      a) zeroes the CSS variables Monaco reads for highlight colours
  //      b) targets the decoration classes with high-specificity selectors AND
  //         !important to beat Monaco's injected styles regardless of order
  //   3. WordHighlighter contribution disabled via its internal API
  if (!document.getElementById('neo-kill-highlights')) {
    const s = document.createElement('style');
    s.id = 'neo-kill-highlights';
    s.textContent = `
      /* 2a: Zero out the CSS custom-property values Monaco 0.55 uses */
      .monaco-editor {
        --vscode-editor-wordHighlightBackground: transparent !important;
        --vscode-editor-wordHighlightBorder: transparent !important;
        --vscode-editor-wordHighlightStrongBackground: transparent !important;
        --vscode-editor-wordHighlightStrongBorder: transparent !important;
        --vscode-editor-wordHighlightTextBackground: transparent !important;
        --vscode-editor-wordHighlightTextBorder: transparent !important;
        --vscode-editor-selectionHighlightBackground: transparent !important;
        --vscode-editor-selectionHighlightBorder: transparent !important;
      }
      /* 2b: Also target the decoration CSS classes directly.
             Use three selectors to match Monaco's own two-class specificity. */
      .vs .monaco-editor .wordHighlight,
      .vs-dark .monaco-editor .wordHighlight,
      .hc-black .monaco-editor .wordHighlight,
      .vs .monaco-editor .wordHighlightStrong,
      .vs-dark .monaco-editor .wordHighlightStrong,
      .hc-black .monaco-editor .wordHighlightStrong,
      .vs .monaco-editor .wordHighlightText,
      .vs-dark .monaco-editor .wordHighlightText,
      .hc-black .monaco-editor .wordHighlightText,
      .vs .monaco-editor .wordHighlightBorder,
      .vs-dark .monaco-editor .wordHighlightBorder,
      .hc-black .monaco-editor .wordHighlightBorder,
      .vs .monaco-editor .wordHighlightStrongBorder,
      .vs-dark .monaco-editor .wordHighlightStrongBorder,
      .hc-black .monaco-editor .wordHighlightStrongBorder,
      .vs .monaco-editor .wordHighlightTextBorder,
      .vs-dark .monaco-editor .wordHighlightTextBorder,
      .hc-black .monaco-editor .wordHighlightTextBorder,
      .vs .monaco-editor .selectionHighlight,
      .vs-dark .monaco-editor .selectionHighlight,
      .hc-black .monaco-editor .selectionHighlight,
      .vs .monaco-editor .selectionHighlightBorder,
      .vs-dark .monaco-editor .selectionHighlightBorder,
      .hc-black .monaco-editor .selectionHighlightBorder {
        background: transparent !important;
        background-color: transparent !important;
        border: none !important;
        outline: none !important;
        box-shadow: none !important;
      }
    `;
    document.head.appendChild(s);
  }

  // 3: Disable the WordHighlighter contribution directly so it never fires
  //    (safe: stop() clears pending timers & decorations; the contribution
  //     checks occurrencesHighlight option on each cursor move so with the
  //     option set to 'off' it will not re-arm itself)
  try {
    const wh = editor.getContribution('editor.contrib.wordHighlighter');
    if (wh) (wh as unknown as { stop(): void }).stop();
  } catch { /* ignore if contribution doesn't exist in this build */ }

  // Cmd+Up -> go to top, Cmd+Down -> go to bottom. Actions rather than
  // addCommand: with two editors, addCommand keybindings fire on whichever
  // editor registered last instead of the focused one.
  editor.addAction({
    id: 'neopad.go-to-top',
    label: 'Go to Top',
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.UpArrow],
    run: (ed) => {
      ed.setPosition({ lineNumber: 1, column: 1 });
      ed.revealLine(1);
    },
  });
  editor.addAction({
    id: 'neopad.go-to-bottom',
    label: 'Go to Bottom',
    keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.DownArrow],
    run: (ed) => {
      const model = ed.getModel();
      if (!model) return;
      const lastLine = model.getLineCount();
      const lastCol = model.getLineMaxColumn(lastLine);
      ed.setPosition({ lineNumber: lastLine, column: lastCol });
      ed.revealLine(lastLine);
    },
  });

  guardAgainstStrayDomScroll(editor);

  editors.push(editor);
  return editor;
}

// ── Stray DOM-scroll guard ───────────────────────────────────────────────────
// The "text shifted left, gutter gone, can't scroll back" bug. Monaco scrolls
// by repositioning .lines-content, so no box around the editor should ever
// carry a DOM scroll offset of its own. But while wrapping is active Monaco
// sizes its hidden input textarea to the wrap width (e.g. 80 cols ≈ 674px,
// pinned at contentLeft) so screen readers see the same line breaks. In a window
// narrower than that, the textarea overhangs .overflow-guard and gives it a
// real horizontal scroll range, which WebKit uses to "reveal" the textarea's
// caret while typing — dragging gutter and text off the left edge. Monaco only
// undoes scrollTop on these nodes, and editor.getScrollLeft() reads 0
// throughout, so resetting Monaco's own scroll position never helped.
//
// main.css makes these boxes unscrollable (overflow: clip); this undoes any
// offset that still lands on one of them, or on an ancestor of the editor.
//
// Monaco's structural boxes are matched by selector at event time rather than
// captured once: Monaco rebuilds its whole DOM subtree on every setModel(),
// i.e. on every tab switch. The list is deliberately narrow — hovers and other
// widgets inside the editor scroll their content with real DOM offsets and
// must be left alone.
const MONACO_STRUCTURAL_BOXES =
  '.overflow-guard, .overflow-guard > .editor-scrollable, .overflow-guard > .editor-scrollable > .lines-content';

function guardAgainstStrayDomScroll(ed: monaco.editor.IStandaloneCodeEditor): void {
  const container = ed.getContainerDomNode();

  // Monaco already translates a stray scrollTop on its own boxes into an
  // editor scroll, so there only the horizontal axis is ours to undo. The
  // container and everything above it (… <html>) are not scrollers at all.
  const reset = (el: Element, bothAxes: boolean) => {
    if (el.scrollLeft !== 0) el.scrollLeft = 0;
    if (bothAxes && el.scrollTop !== 0) el.scrollTop = 0;
  };
  const resetWindow = () => {
    if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0);
  };

  // Scroll events don't bubble, so listen in the capture phase.
  document.addEventListener('scroll', (e) => {
    // Printing swaps out the whole <body>; leave that page alone.
    if (!container.isConnected) return;
    const target = e.target;
    if (target === document) {
      resetWindow();
    } else if (target instanceof Element) {
      if (target.contains(container)) reset(target, true);
      else if (container.contains(target) && target.matches(MONACO_STRUCTURAL_BOXES)) reset(target, false);
    }
  }, true);

  // Also heal on the moments the offset tends to appear, in case it was
  // applied without a scroll event reaching us.
  const sweep = () => {
    container.querySelectorAll(MONACO_STRUCTURAL_BOXES).forEach((el) => reset(el, false));
    for (let el: Element | null = container; el; el = el.parentElement) reset(el, true);
    resetWindow();
  };
  ed.onDidFocusEditorText(sweep);
  ed.onDidLayoutChange(sweep);
}

export function getEditor(): monaco.editor.IStandaloneCodeEditor | null {
  return editor;
}

export function updateEditorOptions(options: monaco.editor.IEditorOptions): void {
  const all = {
    ...options,
    occurrencesHighlight: 'off',
    selectionHighlight: false,
    unicodeHighlight: {
      ambiguousCharacters: false,
      invisibleCharacters: false,
      nonBasicASCII: false,
      includeComments: false,
      includeStrings: false,
    },
    renderControlCharacters: false,
  } satisfies monaco.editor.IEditorOptions;
  editors.forEach((ed) => ed.updateOptions(all));
}

/** Apply indentation (tab size + spaces/tabs) to all open models. */
export function setEditorIndentation(tabSize: number, insertSpaces: boolean): void {
  for (const model of monaco.editor.getModels()) {
    model.updateOptions({ tabSize, insertSpaces });
  }
}

/** Apply the current indentation settings to a single model. */
export function applyIndentationToModel(model: monaco.editor.ITextModel): void {
  const s = settingsStore.get();
  model.updateOptions({ tabSize: s.tabSize, insertSpaces: s.insertSpaces });
}

export function setEditorTheme(theme: string): void {
  monaco.editor.setTheme(resolveMonacoTheme(theme));
}

let presentHex: (tab: Tab | null) => void = () => {};

/** `present` shows the bytes of a tab that has them, or hides that view. */
export function setHexPresenter(present: (tab: Tab | null) => void): void {
  presentHex = present;
}

export function setEditorModel(model: monaco.editor.ITextModel | null): void {
  if (!editor) return;

  // Identify outgoing tab by current model (not activeId which may already be updated)
  const currentModel = editor.getModel();
  if (currentModel && getTabByModelFn) {
    const outgoing = getTabByModelFn(currentModel);
    if (outgoing) {
      outgoing.viewState = editor.saveViewState();
      clearDecorations(editor, outgoing.id);
    }
  }

  // A tab that shows bytes has no text to edit: with no model, nothing can.
  const shown = model && getTabByModelFn ? getTabByModelFn(model) : null;
  if (shown?.hex) model = null;
  editor.setModel(model);
  presentHex(shown);

  // Restore view state and highlights for the incoming tab
  if (model) {
    const incoming = getTabByModelFn ? getTabByModelFn(model) : null;
    if (incoming?.viewState) {
      editor.restoreViewState(incoming.viewState);
    } else {
      editor.setPosition({ lineNumber: 1, column: 1 });
      editor.revealLine(1);
    }
    if (incoming) restoreHighlights(editor, incoming);
    editor.focus();
  }
}
