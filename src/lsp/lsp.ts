import * as monaco from 'monaco-editor';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { applyIndentationToModel, getEditor, setEditorModel } from '../editor/editor-manager';
import { detectLanguage } from '../editor/languages';
import { getFocusedEditor, getFocusedTab } from '../editor/split-view';
import { readText } from '../file/encoding';
import { openFileByPath } from '../file/file-ops';
import { getProjectName, getProjectRoot, onProjectChange } from '../project/project';
import { showCodeView, refreshCodeButton } from '../project/sidebar';
import { isRemotePath } from '../remote/paths';
import { settingsStore } from '../settings/settings-store';
import { getActiveTab, getTabs, onTabsChange, setActive, type Tab } from '../tabs/tab-store';
import { promptText, showContextMenu, type MenuItem } from '../utils/dialogs';
import { hideNotice, showNotice } from '../utils/notice';
import { log } from '../utils/logger';
import { LspClient, type LspPosition, type LspRange, type LspTextEdit } from './client';
import { applyFileEdits, filesIn, pathOf, toRange, uriOf } from './edits';
import { fileMatcher, type FileChange, type FileWatcher } from './glob';
import { setProblemSource, setReferences, showProblemsMode, updateCodePanel, type ResultFile, type ResultRow } from './results';
import { folderChoice, onFolderChoice, setFolderChoice } from './trust';

/**
 * Code intelligence from language servers: Go to Definition, Find References,
 * Rename Symbol, hovers, completion and problems, for files in a local open
 * folder. One server per language family, started the first time one of its
 * files is open and the user has agreed to it for the folder.
 */

interface Family {
  id: string;
  languages: Record<string, string>;
  /** Shown when nothing suitable is installed. */
  install: string;
}

/** `languages` maps NeoPad's language ids to the protocol's. */
const FAMILIES: Family[] = [
  { id: 'rust', languages: { rust: 'rust' }, install: 'rust-analyzer (brew install rust-analyzer)' },
  { id: 'python', languages: { python: 'python' }, install: 'pyright (brew install pyright)' },
  { id: 'go', languages: { go: 'go' }, install: 'gopls (brew install gopls)' },
  { id: 'c', languages: { c: 'c', cpp: 'cpp' }, install: 'clangd, which comes with Apple’s command line tools (xcode-select --install)' },
  { id: 'swift', languages: { swift: 'swift' }, install: 'sourcekit-lsp, which comes with Xcode' },
];

interface Location { uri: string; range: LspRange }
interface LocationLink { targetUri: string; targetSelectionRange: LspRange; targetRange: LspRange; originSelectionRange?: LspRange }

interface Diagnostic {
  range: LspRange;
  severity?: 1 | 2 | 3 | 4;
  code?: number | string;
  source?: string;
  message: string;
  tags?: monaco.MarkerTag[];
}

interface Doc {
  uri: string;
  path: string;
  languageId: string;
  model: monaco.editor.ITextModel;
  version: number;
  listener: monaco.IDisposable;
}

interface Session {
  family: Family;
  root: string;
  name: string;
  state: 'starting' | 'ready' | 'stopped';
  client: LspClient | null;
  caps: any;
  /** Open documents, by tab id. */
  docs: Map<string, Doc>;
  /** Files outside the folder the server has pointed to (library sources). */
  external: Set<string>;
  problems: Map<string, Diagnostic[]>;
  progress: Map<string | number, { title: string; message?: string; percentage?: number }>;
  disposables: monaco.IDisposable[];
  /** Which changes on disk the server wants to hear of, by registration. */
  watching: Map<string, (change: FileChange) => boolean>;
  detail: string;
}

const TRUST_NOTICE = 'lsp-trust';
const sessions = new Map<string, Session>();
/** Installed server by family id; null = none. Asked once per run and folder. */
const installed = new Map<string, string | null>();
const looking = new Set<string>();
let onStatus: () => void = () => {};
let ready: Promise<unknown> = Promise.resolve();

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function familyOf(language: string): Family | null {
  return FAMILIES.find((f) => Object.prototype.hasOwnProperty.call(f.languages, language)) ?? null;
}

function localRoot(): string | null {
  const root = getProjectRoot();
  return root && !isRemotePath(root) ? root : null;
}

function inside(root: string, path: string): boolean {
  return path.startsWith(root.endsWith('/') ? root : `${root}/`);
}

/** The session that serves a tab, if there is one. */
function sessionFor(tab: Tab | null): Session | null {
  if (!tab?.filePath) return null;
  const family = familyOf(tab.language);
  const session = family && sessions.get(family.id);
  if (!session || !(inside(session.root, tab.filePath) || session.external.has(tab.filePath))) return null;
  return session;
}

function docFor(model: monaco.editor.ITextModel): { session: Session; client: LspClient; doc: Doc } | null {
  const tab = getTabs().find((t) => t.model === model) ?? null;
  const session = sessionFor(tab);
  const doc = session?.docs.get(tab!.id);
  return session?.state === 'ready' && session.client && doc ? { session, client: session.client, doc } : null;
}

const toLsp = (p: monaco.IPosition): LspPosition => ({ line: p.lineNumber - 1, character: p.column - 1 });
const at = (doc: Doc, p: monaco.IPosition): object => ({ textDocument: { uri: doc.uri }, position: toLsp(p) });

// ── Documents ───────────────────────────────────────────────────────────────

function openDoc(session: Session, tab: Tab): void {
  const client = session.client!;
  const path = tab.filePath!;
  const model = tab.model;
  const sync = session.caps.textDocumentSync;
  const incremental = (typeof sync === 'object' ? sync?.change : sync) === 2;
  const doc: Doc = {
    uri: uriOf(path),
    path,
    languageId: session.family.languages[tab.language],
    model,
    version: 1,
    listener: model.onDidChangeContent((e) => {
      doc.version++;
      client.notify('textDocument/didChange', {
        textDocument: { uri: doc.uri, version: doc.version },
        contentChanges:
          incremental && !e.isFlush && !e.isEolChange
            ? // Each is in terms of the old text; from the end backwards,
              // none of them moves the next.
              [...e.changes]
                .sort((a, b) => b.rangeOffset - a.rangeOffset)
                .map((c) => ({
                  range: {
                    start: { line: c.range.startLineNumber - 1, character: c.range.startColumn - 1 },
                    end: { line: c.range.endLineNumber - 1, character: c.range.endColumn - 1 },
                  },
                  text: c.text,
                }))
            : [{ text: model.getValue() }],
      });
    }),
  };
  session.docs.set(tab.id, doc);
  client.notify('textDocument/didOpen', {
    textDocument: { uri: doc.uri, languageId: doc.languageId, version: 1, text: model.getValue() },
  });
  applyMarkers(session, path);
}

function closeDoc(session: Session, id: string): void {
  const doc = session.docs.get(id);
  if (!doc) return;
  doc.listener.dispose();
  session.docs.delete(id);
  session.client?.notify('textDocument/didClose', { textDocument: { uri: doc.uri } });
  if (!doc.model.isDisposed()) monaco.editor.setModelMarkers(doc.model, `lsp-${session.family.id}`, []);
}

let dirty = new Set<string>();

function syncDocs(): void {
  const tabs = getTabs();
  const nowDirty = new Set(tabs.filter((t) => t.isDirty).map((t) => t.id));
  for (const session of sessions.values()) {
    if (session.state !== 'ready') continue;
    for (const [id, doc] of [...session.docs]) {
      const tab = tabs.find((t) => t.id === id) ?? null;
      const same = tab && sessionFor(tab) === session && tab.filePath === doc.path && session.family.languages[tab.language] === doc.languageId;
      if (!same) closeDoc(session, id);
      else if (dirty.has(id) && !nowDirty.has(id)) {
        session.client!.notify('textDocument/didSave', { textDocument: { uri: doc.uri }, text: tab.model.getValue() });
      }
    }
    for (const tab of tabs) {
      if (sessionFor(tab) === session && !session.docs.has(tab.id)) openDoc(session, tab);
    }
  }
  dirty = nowDirty;
}

// ── Problems ────────────────────────────────────────────────────────────────

const SEVERITY = { 1: monaco.MarkerSeverity.Error, 2: monaco.MarkerSeverity.Warning, 3: monaco.MarkerSeverity.Info, 4: monaco.MarkerSeverity.Hint };

function applyMarkers(session: Session, path: string): void {
  for (const doc of session.docs.values()) {
    if (doc.path !== path || doc.model.isDisposed()) continue;
    monaco.editor.setModelMarkers(
      doc.model,
      `lsp-${session.family.id}`,
      (session.problems.get(path) ?? []).map((d) => ({
        ...toRange(d.range),
        severity: SEVERITY[d.severity ?? 1],
        message: d.message,
        source: d.source,
        code: d.code === undefined ? undefined : String(d.code),
        tags: d.tags,
      })),
    );
  }
}

function problemFiles(): ResultFile[] {
  const files: ResultFile[] = [];
  for (const session of sessions.values()) {
    for (const [path, list] of session.problems) {
      const rows: ResultRow[] = list
        .filter((d) => (d.severity ?? 1) <= 3)
        .sort((a, b) => a.range.start.line - b.range.start.line)
        .map((d) => {
          const r = toRange(d.range);
          return {
            line: r.startLineNumber,
            startColumn: r.startColumn,
            endColumn: r.endLineNumber === r.startLineNumber ? r.endColumn : r.startColumn,
            text: d.message,
            severity: d.severity === 2 ? 'warning' : d.severity === 3 ? 'info' : 'error',
          };
        });
      if (rows.length) files.push({ path, rows });
    }
  }
  const worst = (f: ResultFile): number => (f.rows.some((r) => r.severity === 'error') ? 0 : 1);
  return files.sort((a, b) => worst(a) - worst(b) || a.path.localeCompare(b.path));
}

let statusTimer: ReturnType<typeof setTimeout> | null = null;
let listChanged = false;
/** Servers can report progress hundreds of times a second. */
function changed(problems = true): void {
  listChanged ||= problems;
  if (statusTimer) return;
  statusTimer = setTimeout(() => {
    statusTimer = null;
    if (listChanged) updateCodePanel();
    listChanged = false;
    onStatus();
  }, 200);
}

// ── Editor features ─────────────────────────────────────────────────────────

/**
 * Models made for files that are not open, so a definition can be previewed;
 * last used last. More are kept than one answer can hold, so that dropping
 * old ones never takes any from the answer just given.
 */
const previews: monaco.editor.ITextModel[] = [];
const MAX_PREVIEWS = 40;
const MAX_DEFINITIONS = 20;

function dropOldPreviews(): void {
  while (previews.length > MAX_PREVIEWS) previews.shift()!.dispose();
}

async function modelFor(path: string): Promise<monaco.editor.ITextModel | null> {
  const tab = getTabs().find((t) => t.filePath === path && !t.hex);
  if (tab) return tab.model;
  const uri = monaco.Uri.file(path);
  let text: string;
  try {
    text = (await readText(path)).text;
  } catch {
    return null;
  }
  const existing = monaco.editor.getModel(uri);
  if (existing) {
    if (existing.getValue() !== text) existing.setValue(text);
    const i = previews.indexOf(existing);
    if (i !== -1) previews.push(...previews.splice(i, 1));
    return existing;
  }
  const model = monaco.editor.createModel(text, detectLanguage(path), uri);
  applyIndentationToModel(model);
  previews.push(model);
  return model;
}

type MarkupLike = string | { language?: string; kind?: string; value: string };

function markdown(value: MarkupLike | MarkupLike[] | undefined | null): monaco.IMarkdownString[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : [value])
    .map((v) => {
      if (typeof v === 'string') return v;
      if (v.language) return `\`\`\`${v.language}\n${v.value}\n\`\`\``;
      return v.kind === 'plaintext' ? v.value.replace(/[\\`*_{}[\]()#+\-!|<>~]/g, '\\$&') : v.value;
    })
    .filter((v) => v.trim())
    .map((v) => ({ value: v }));
}

const K = monaco.languages.CompletionItemKind;
/** The protocol's completion kinds 1…25, in order. */
const KINDS = [
  K.Text, K.Method, K.Function, K.Constructor, K.Field, K.Variable, K.Class, K.Interface, K.Module, K.Property, K.Unit, K.Value, K.Enum,
  K.Keyword, K.Snippet, K.Color, K.File, K.Reference, K.Folder, K.EnumMember, K.Constant, K.Struct, K.Event, K.Operator, K.TypeParameter,
];

interface LspCompletionItem {
  label: string;
  labelDetails?: { detail?: string; description?: string };
  kind?: number;
  tags?: number[];
  deprecated?: boolean;
  detail?: string;
  documentation?: MarkupLike;
  preselect?: boolean;
  sortText?: string;
  filterText?: string;
  insertText?: string;
  insertTextFormat?: 1 | 2;
  textEdit?: { newText: string; range?: LspRange; insert?: LspRange; replace?: LspRange };
  additionalTextEdits?: LspTextEdit[];
}

type Suggestion = monaco.languages.CompletionItem & { lsp?: { item: LspCompletionItem; client: LspClient } };

const textEdits = (edits?: LspTextEdit[]): monaco.languages.TextEdit[] | undefined =>
  edits?.map((e) => ({ range: toRange(e.range), text: e.newText }));

function suggestion(item: LspCompletionItem, fallback: monaco.IRange, client: LspClient): Suggestion {
  const te = item.textEdit;
  return {
    label: item.labelDetails ? { label: item.label, ...item.labelDetails } : item.label,
    kind: KINDS[(item.kind ?? 1) - 1] ?? K.Text,
    tags: item.deprecated || item.tags?.includes(1) ? [monaco.languages.CompletionItemTag.Deprecated] : undefined,
    detail: item.detail,
    documentation: markdown(item.documentation)[0],
    preselect: item.preselect,
    sortText: item.sortText,
    filterText: item.filterText,
    insertText: te?.newText ?? item.insertText ?? item.label,
    insertTextRules: item.insertTextFormat === 2 ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
    range: te?.range ? toRange(te.range) : te?.insert && te.replace ? { insert: toRange(te.insert), replace: toRange(te.replace) } : fallback,
    additionalTextEdits: textEdits(item.additionalTextEdits),
    lsp: { item, client },
  };
}

function registerProviders(session: Session): void {
  const caps = session.caps;
  const languages = Object.keys(session.family.languages);
  const add = (d: monaco.IDisposable): void => void session.disposables.push(d);

  if (caps.definitionProvider) {
    add(monaco.languages.registerDefinitionProvider(languages, {
      provideDefinition: async (model, position, token) => {
        const d = docFor(model);
        if (!d) return null;
        const got = await d.client.ask<Location | (Location | LocationLink)[]>('textDocument/definition', at(d.doc, position), token);
        if (!got || token.isCancellationRequested) return null;
        const out: monaco.languages.LocationLink[] = [];
        for (const loc of (Array.isArray(got) ? got : [got]).slice(0, MAX_DEFINITIONS)) {
          const link = 'targetUri' in loc;
          const path = pathOf(link ? loc.targetUri : loc.uri);
          if (!path) continue;
          if (!inside(d.session.root, path)) d.session.external.add(path);
          const target = await modelFor(path);
          if (!target) continue;
          out.push({
            uri: target.uri,
            range: toRange(link ? loc.targetRange : loc.range),
            targetSelectionRange: toRange(link ? loc.targetSelectionRange : loc.range),
            originSelectionRange: link && loc.originSelectionRange ? toRange(loc.originSelectionRange) : undefined,
          });
        }
        dropOldPreviews();
        return out;
      },
    }));
  }

  if (caps.hoverProvider) {
    add(monaco.languages.registerHoverProvider(languages, {
      provideHover: async (model, position, token) => {
        const d = docFor(model);
        const got = d && (await d.client.ask<{ contents: MarkupLike | MarkupLike[]; range?: LspRange }>('textDocument/hover', at(d.doc, position), token));
        const contents = markdown(got?.contents);
        return contents.length ? { contents, range: got!.range && toRange(got!.range) } : null;
      },
    }));
  }

  if (caps.completionProvider) {
    add(monaco.languages.registerCompletionItemProvider(languages, {
      triggerCharacters: caps.completionProvider.triggerCharacters,
      provideCompletionItems: async (model, position, context, token) => {
        const d = docFor(model);
        if (!d) return null;
        const got = await d.client.ask<LspCompletionItem[] | { isIncomplete: boolean; items: LspCompletionItem[] }>(
          'textDocument/completion',
          { ...at(d.doc, position), context: { triggerKind: context.triggerKind + 1, triggerCharacter: context.triggerCharacter } },
          token,
        );
        if (!got) return null;
        const word = model.getWordUntilPosition(position);
        const fallback = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
        const items = Array.isArray(got) ? got : got.items;
        return {
          suggestions: items.map((i) => suggestion(i, fallback, d.client)),
          incomplete: !Array.isArray(got) && got.isIncomplete,
        };
      },
      resolveCompletionItem: async (item: Suggestion, token) => {
        if (!caps.completionProvider.resolveProvider || !item.lsp) return item;
        const more = await item.lsp.client.ask<LspCompletionItem>('completionItem/resolve', item.lsp.item, token);
        if (!more) return item;
        return {
          ...item,
          detail: more.detail ?? item.detail,
          documentation: markdown(more.documentation)[0] ?? item.documentation,
          additionalTextEdits: textEdits(more.additionalTextEdits) ?? item.additionalTextEdits,
        };
      },
    }));
  }

  if (caps.signatureHelpProvider) {
    add(monaco.languages.registerSignatureHelpProvider(languages, {
      signatureHelpTriggerCharacters: caps.signatureHelpProvider.triggerCharacters,
      signatureHelpRetriggerCharacters: caps.signatureHelpProvider.retriggerCharacters,
      provideSignatureHelp: async (model, position, token) => {
        const d = docFor(model);
        const got = d && (await d.client.ask<any>('textDocument/signatureHelp', at(d.doc, position), token));
        if (!got?.signatures?.length) return null;
        return {
          value: {
            activeSignature: got.activeSignature ?? 0,
            activeParameter: got.activeParameter ?? 0,
            signatures: got.signatures.map((s: any) => ({
              label: s.label,
              documentation: markdown(s.documentation)[0],
              activeParameter: s.activeParameter,
              parameters: (s.parameters ?? []).map((p: any) => ({ label: p.label, documentation: markdown(p.documentation)[0] })),
            })),
          },
          dispose: () => {},
        };
      },
    }));
  }
}

// ── Sessions ────────────────────────────────────────────────────────────────

const CAPABILITIES = {
  workspace: { workspaceFolders: true, configuration: true, applyEdit: false, workspaceEdit: { documentChanges: true }, didChangeWatchedFiles: { dynamicRegistration: true, relativePatternSupport: true } },
  window: { workDoneProgress: true },
  general: { positionEncodings: ['utf-16'] },
  textDocument: {
    synchronization: { didSave: true },
    definition: { linkSupport: true },
    references: {},
    hover: { contentFormat: ['markdown', 'plaintext'] },
    rename: { prepareSupport: true },
    publishDiagnostics: { tagSupport: { valueSet: [1, 2] } },
    signatureHelp: {
      signatureInformation: { documentationFormat: ['markdown', 'plaintext'], parameterInformation: { labelOffsetSupport: true }, activeParameterSupport: true },
    },
    completion: {
      contextSupport: true,
      completionItem: {
        snippetSupport: true,
        documentationFormat: ['markdown', 'plaintext'],
        deprecatedSupport: true,
        preselectSupport: true,
        tagSupport: { valueSet: [1] },
        insertReplaceSupport: true,
        labelDetailsSupport: true,
        resolveSupport: { properties: ['documentation', 'detail', 'additionalTextEdits'] },
      },
      completionItemKind: { valueSet: Array.from({ length: 25 }, (_, i) => i + 1) },
    },
  },
};

/** What a server is told when it asks for its settings. */
function configuration(section: string | undefined): unknown {
  // Problems for the whole folder rather than only the open files.
  if (section === 'python.analysis' || section === 'basedpyright.analysis') return { diagnosticMode: 'workspace' };
  if (section === 'python' || section === 'basedpyright') return { analysis: { diagnosticMode: 'workspace' } };
  return null;
}

async function startSession(family: Family, root: string, name: string): Promise<void> {
  const session: Session = {
    family, root, name, state: 'starting', client: null, caps: {}, docs: new Map(), external: new Set(),
    problems: new Map(), progress: new Map(), disposables: [], watching: new Map(), detail: '',
  };
  sessions.set(family.id, session);
  changed();
  const current = (): boolean => sessions.get(family.id) === session;
  try {
    const client = await LspClient.start(family.id, root, {
      onNotification: (method, params) => {
        if (method === 'textDocument/publishDiagnostics') {
          const path = pathOf(params.uri);
          if (!path) return;
          if (params.diagnostics.length) session.problems.set(path, params.diagnostics);
          else session.problems.delete(path);
          applyMarkers(session, path);
          changed();
        } else if (method === '$/progress') {
          const v = params.value;
          if (v?.kind === 'begin') session.progress.set(params.token, { title: v.title, message: v.message, percentage: v.percentage });
          else if (v?.kind === 'report') Object.assign(session.progress.get(params.token) ?? {}, v);
          else if (v?.kind === 'end') session.progress.delete(params.token);
          changed(false);
        } else if (method === 'window/showMessage' && params.type === 1) {
          log.warn(`${name}:`, params.message);
        }
      },
      onRequest: (method, params) => {
        if (method === 'workspace/configuration') return params.items.map((i: { section?: string }) => configuration(i.section));
        if (method === 'workspace/workspaceFolders') return [{ uri: uriOf(root), name: root.split('/').pop() }];
        if (method === 'client/registerCapability') {
          for (const r of params.registrations as { id: string; method: string; registerOptions?: { watchers?: FileWatcher[] } }[]) {
            if (r.method === 'workspace/didChangeWatchedFiles') session.watching.set(r.id, fileMatcher(root, r.registerOptions?.watchers ?? [], pathOf));
          }
          return null;
        }
        if (method === 'client/unregisterCapability') {
          // (The protocol spells it that way.)
          for (const r of (params.unregisterations ?? []) as { id: string }[]) session.watching.delete(r.id);
          return null;
        }
        if (method === 'window/workDoneProgress/create' || method === 'window/showMessageRequest' || method.endsWith('/refresh')) return null;
        return undefined;
      },
      onFiles: (changes) => {
        if (!current() || session.state !== 'ready') return;
        const wanted = changes.filter((c) => [...session.watching.values()].some((wants) => wants(c)));
        if (wanted.length) client.notify('workspace/didChangeWatchedFiles', { changes: wanted.map((c) => ({ uri: uriOf(c.path), type: c.type })) });
      },
      onExit: (detail) => {
        log.warn(`${name} stopped:`, detail);
        if (!current()) return;
        teardown(session);
        session.state = 'stopped';
        session.detail = detail;
        changed();
      },
    });
    session.client = client;
    if (!current()) {
      void client.stop();
      return;
    }
    const got = await client.request<{ capabilities: any }>('initialize', {
      processId: await invoke<number>('app_pid'),
      clientInfo: { name: 'NeoPad', version: __APP_VERSION__ },
      rootUri: uriOf(root),
      workspaceFolders: [{ uri: uriOf(root), name: root.split('/').pop() }],
      capabilities: CAPABILITIES,
    });
    if (!current()) return;
    session.caps = got.capabilities;
    client.notify('initialized', {});
    session.state = 'ready';
    registerProviders(session);
    syncDocs();
  } catch (err) {
    if (current()) {
      session.state = 'stopped';
      session.detail ||= errorText(err);
      log.warn(`${name} did not start:`, session.detail);
      void session.client?.stop();
    }
  }
  refreshCodeButton();
  updateContext();
  changed();
}

/** Drop everything the editor has from a session. */
function teardown(session: Session): void {
  session.disposables.forEach((d) => d.dispose());
  session.disposables = [];
  for (const id of [...session.docs.keys()]) closeDoc(session, id);
  session.problems.clear();
  session.progress.clear();
}

function stopSession(session: Session): void {
  sessions.delete(session.family.id);
  teardown(session);
  void session.client?.stop();
  changed();
}

function stopAll(): void {
  [...sessions.values()].forEach(stopSession);
  setReferences(null);
  refreshCodeButton();
  updateContext();
}

/** Start what the open tabs need, or ask about the folder first. */
async function ensure(): Promise<void> {
  await ready;
  const root = localRoot();
  if (!root || !settingsStore.get().codeIntelligence) {
    if (sessions.size) stopAll();
    hideNotice(TRUST_NOTICE);
    return;
  }
  for (const s of [...sessions.values()]) if (s.root !== root) stopSession(s);
  syncDocs();

  const wanted = new Set(getTabs().filter((t) => t.filePath && inside(root, t.filePath)).map((t) => familyOf(t.language)));
  for (const family of wanted) {
    if (!family || sessions.has(family.id) || looking.has(family.id)) continue;
    if (!installed.has(family.id)) {
      looking.add(family.id);
      try {
        installed.set(family.id, await invoke<string | null>('lsp_find', { family: family.id }));
      } catch (err) {
        log.warn('lsp: cannot look for servers:', errorText(err));
        installed.set(family.id, null);
      } finally {
        looking.delete(family.id);
      }
      changed();
      // Another folder, or turned off, while looking: start over with that.
      if (localRoot() !== root || !settingsStore.get().codeIntelligence) return ensure();
    }
    const name = installed.get(family.id);
    if (!name || sessions.has(family.id)) continue;
    const choice = folderChoice(root);
    if (choice === 'yes') void startSession(family, root, name);
    else if (choice === null && familyOf(getActiveTab()?.language ?? '') === family) askAbout(root, name);
  }
}

let asked: string | null = null;
function askAbout(root: string, name: string): void {
  if (asked === root) return;
  asked = root;
  showNotice({
    id: TRUST_NOTICE,
    title: `Turn on code intelligence for “${getProjectName()}”?`,
    message: `Go to Definition, Find References and problems, using the ${name} installed on this Mac. It can run the project’s own code (build scripts, for example), so only turn it on for projects you trust.`,
    buttons: [
      { label: 'Turn On', primary: true, onClick: () => setFolderChoice(root, 'yes') },
      { label: 'Not for This Folder', onClick: () => setFolderChoice(root, 'no') },
    ],
    onDismiss: () => {},
  });
}

// ── Commands ────────────────────────────────────────────────────────────────

interface Place { tabId: string; path: string | null; position: monaco.IPosition }
const trail: Place[] = [];

function currentPlace(): Place | null {
  const tab = getFocusedTab();
  const position = getFocusedEditor()?.getPosition();
  return tab && position ? { tabId: tab.id, path: tab.filePath, position } : null;
}

/** Remember where the cursor is before going somewhere else. */
export function rememberPlace(): void {
  const here = currentPlace();
  if (!here) return;
  const last = trail[trail.length - 1];
  if (last && last.tabId === here.tabId && last.position.lineNumber === here.position.lineNumber) trail.pop();
  trail.push(here);
  if (trail.length > 50) trail.shift();
}

export async function goBack(): Promise<void> {
  const place = trail.pop();
  if (!place) return;
  const tab = getTabs().find((t) => t.id === place.tabId) ?? getTabs().find((t) => place.path && t.filePath === place.path);
  if (tab) {
    if (getActiveTab() !== tab || getEditor()?.getModel() !== tab.model) {
      setActive(tab.id);
      setEditorModel(tab.model);
    }
  } else if (place.path) {
    await openFileByPath(place.path);
  } else {
    return goBack();
  }
  const editor = getEditor();
  editor?.setPosition(place.position);
  editor?.revealPositionInCenterIfOutsideViewport(place.position);
  editor?.focus();
}

/** Why there is no code intelligence here, in words that help. */
function explain(): void {
  const tab = getFocusedTab();
  const family = tab && familyOf(tab.language);
  const root = localRoot();
  if (!family) {
    alert('This works in Rust, Python, Go, C, C++ and Swift files.');
  } else if (!settingsStore.get().codeIntelligence) {
    alert('Code intelligence is turned off in Settings.');
  } else if (isRemotePath(tab!.filePath)) {
    alert('Language servers do not work on remote folders yet.');
  } else if (!root || !tab!.filePath || !inside(root, tab!.filePath)) {
    alert('This works for files in the open folder. Open the project’s folder first (⌥⌘O).');
  } else if (installed.get(family.id) === null) {
    alert(`No language server for this language is installed. NeoPad can use ${family.install}. Restart NeoPad after installing it.`);
  } else if (sessions.get(family.id)?.state === 'stopped') {
    alert(`${sessions.get(family.id)!.name} is not running. Click its name in the status bar to restart it.`);
  } else if (sessions.get(family.id)?.state === 'starting') {
    alert(`${sessions.get(family.id)!.name} is still starting. Try again in a moment.`);
  } else if (folderChoice(root) !== 'yes') {
    asked = null;
    askAbout(root, installed.get(family.id) ?? 'language server');
  }
}

/** Languages Monaco itself can navigate, within one file. */
const BUILT_IN = new Set(['javascript', 'typescript', 'css', 'scss', 'less']);

/** Run one of Monaco's navigation commands, if the file has anything behind it. */
function navigate(command: string): boolean {
  const editor = getFocusedEditor();
  const model = editor?.getModel();
  if (!editor || !model || !(docFor(model) || BUILT_IN.has(model.getLanguageId()))) return false;
  // It acts on the focused editor. (Not an editor action, so getAction does not know it.)
  editor.focus();
  editor.trigger('neopad', command, null);
  return true;
}

export function goToDefinition(): void {
  if (!navigate('editor.action.revealDefinition')) explain();
}

export async function findReferences(): Promise<void> {
  const editor = getFocusedEditor();
  const model = editor?.getModel();
  const position = editor?.getPosition();
  const d = model && docFor(model);
  if (!d || !position) {
    // Within one file, Monaco knows JavaScript and TypeScript by itself.
    if (!navigate('editor.action.goToReferences')) explain();
    return;
  }
  const word = model.getWordAtPosition(position)?.word;
  if (!word) return;
  try {
    const got = (await d.client.request<Location[] | null>('textDocument/references', { ...at(d.doc, position), context: { includeDeclaration: true } })) ?? [];
    const byPath = new Map<string, LspRange[]>();
    for (const loc of got) {
      const path = pathOf(loc.uri);
      if (!path) continue;
      if (!inside(d.session.root, path)) d.session.external.add(path);
      byPath.set(path, (byPath.get(path) ?? []).concat(loc.range));
    }
    const files = await Promise.all(
      [...byPath].slice(0, 500).map(async ([path, ranges]): Promise<ResultFile> => {
        const open = getTabs().find((t) => t.filePath === path && !t.hex);
        const text = open ? open.model.getValue() : await readText(path).then((r) => r.text, () => '');
        const lines = text.split(/\r\n|\n|\r/);
        const rows = ranges
          .sort((a, b) => a.start.line - b.start.line || a.start.character - b.start.character)
          .map((r): ResultRow => {
            const line = lines[r.start.line] ?? '';
            const indent = line.length - line.trimStart().length;
            const end = r.end.line === r.start.line ? r.end.character : r.start.character;
            const shown = line.slice(indent, indent + 300);
            return {
              line: r.start.line + 1,
              startColumn: r.start.character + 1,
              endColumn: end + 1,
              text: shown || `Line ${r.start.line + 1}`,
              mark: shown && r.start.character >= indent && end - indent <= shown.length ? [r.start.character - indent, end - indent] : undefined,
            };
          });
        return { path, rows };
      }),
    );
    // The folder's own files before libraries.
    const own = (f: ResultFile): number => (inside(d.session.root, f.path) ? 0 : 1);
    files.sort((a, b) => own(a) - own(b) || a.path.localeCompare(b.path));
    if (!files.length) {
      alert(`No uses of “${word}” were found.${d.session.progress.size ? ` ${d.session.name} is still reading the project, so try again shortly.` : ''}`);
      return;
    }
    setReferences({ title: word, files });
    showCodeView();
  } catch (err) {
    alert(`Could not find references: ${errorText(err)}`);
  }
}

export async function renameSymbol(): Promise<void> {
  const editor = getFocusedEditor();
  const model = editor?.getModel();
  const position = editor?.getPosition();
  const d = model && docFor(model);
  if (!d || !position) {
    explain();
    return;
  }
  const { client, doc, session } = d;
  if (!session.caps.renameProvider) {
    alert(`${session.name} cannot rename symbols.`);
    return;
  }
  try {
    let old = model.getWordAtPosition(position)?.word ?? '';
    if (session.caps.renameProvider.prepareProvider) {
      const got = await client.request<(LspRange & { range?: LspRange; placeholder?: string }) | null>('textDocument/prepareRename', at(doc, position));
      if (!got) {
        alert('This cannot be renamed.');
        return;
      }
      const range = got.range ?? (got.start ? (got as LspRange) : null);
      if (got.placeholder) old = got.placeholder;
      else if (range) old = model.getValueInRange(toRange(range));
    }
    if (!old) return;
    const name = await promptText({ title: 'Rename Symbol', message: 'Changes every use of it in the project.', value: old, confirmLabel: 'Rename' });
    if (!name || name === old) return;
    const version = model.getVersionId();
    const edit = await client.request<Parameters<typeof filesIn>[0] | null>('textDocument/rename', { ...at(doc, position), newName: name });
    const files = edit ? filesIn(edit) : [];
    if (!files.length) {
      alert('There was nothing to rename.');
      return;
    }
    const outside = files.find((f) => !inside(session.root, f.path));
    if (outside) throw new Error(`It would also change a file outside this folder (${outside.path}).`);
    const closed = files.filter((f) => !getTabs().some((t) => t.filePath === f.path && !t.hex)).length;
    const places = files.reduce((n, f) => n + f.edits.length, 0);
    if (
      files.length > 1 &&
      !confirm(
        `Rename “${old}” to “${name}” in ${places} places in ${files.length} files?` +
          (closed ? `\n\n${closed === 1 ? 'One of them is' : `${closed} of them are`} not open and will be changed on disk, which Undo does not reach.` : ''),
      )
    ) {
      return;
    }
    if (model.isDisposed() || model.getVersionId() !== version) throw new Error('The file was edited meanwhile. Nothing was changed.');
    const written = await applyFileEdits(files, old);
    if (written.length) client.notify('workspace/didChangeWatchedFiles', { changes: written.map((p) => ({ uri: uriOf(p), type: 2 })) });
  } catch (err) {
    alert(`Could not rename: ${errorText(err)}`);
  }
}

export function showProblems(): void {
  if (!sessions.size) {
    explain();
    if (!sessions.size) return;
  }
  showProblemsMode();
  showCodeView();
}

/** Whether the sidebar has anything to show in its Code view. */
export function codeViewAvailable(): boolean {
  return sessions.size > 0;
}

// ── Status bar ──────────────────────────────────────────────────────────────

/** What the status bar says for this tab, or null for nothing. */
export function lspStatus(tab: Tab): { text: string; title: string } | null {
  const session = sessionFor(tab);
  if (session) {
    if (session.state === 'starting') return { text: `${session.name}: starting…`, title: '' };
    if (session.state === 'stopped') return { text: `${session.name} stopped`, title: session.detail.slice(-600) || 'It exited' };
    const p = [...session.progress.values()].pop();
    if (p) return { text: `${session.name}: ${p.title.toLowerCase()}${p.percentage !== undefined ? ` ${Math.round(p.percentage)}%` : '…'}`, title: p.message ?? '' };
    return { text: session.name, title: 'Code intelligence is on' };
  }
  const root = localRoot();
  const family = familyOf(tab.language);
  if (root && family && installed.get(family.id) && settingsStore.get().codeIntelligence && tab.filePath && inside(root, tab.filePath) && folderChoice(root) !== 'yes') {
    return { text: 'Code intelligence off', title: 'Click to turn it on for this folder' };
  }
  return null;
}

export function showLspMenu(tab: Tab, x: number, y: number): void {
  const session = sessionFor(tab);
  const root = localRoot();
  if (!root) return;
  const items: (MenuItem | null)[] = [];
  if (session) {
    items.push(
      { label: 'Show Problems', onClick: showProblems },
      {
        label: `Restart ${session.name}`,
        onClick: () => {
          stopSession(session);
          void ensure();
        },
      },
      null,
      { label: 'Turn Off for This Folder', onClick: () => setFolderChoice(root, 'no') },
    );
  } else {
    items.push({ label: 'Turn On for This Folder', onClick: () => setFolderChoice(root, 'yes') });
  }
  showContextMenu(x, y, items);
}

// ── Setup ───────────────────────────────────────────────────────────────────

const contextKeys: [monaco.editor.ICodeEditor, monaco.editor.IContextKey<boolean>][] = [];
function updateContext(): void {
  for (const [ed, key] of contextKeys) {
    const model = ed.getModel();
    key.set(!!model && !!docFor(model));
  }
}

function prepareEditor(ed: monaco.editor.ICodeEditor): void {
  // Diff and peek editors show other models; only real editors get commands.
  if (!('addAction' in ed) || !('createContextKey' in ed)) return;
  const editor = ed as monaco.editor.IStandaloneCodeEditor;
  contextKeys.push([editor, editor.createContextKey('neopadLsp', false)]);
  editor.onDidChangeModel(updateContext);
  editor.addAction({ id: 'neopad.find-references', label: 'Find References', precondition: 'neopadLsp', contextMenuGroupId: 'navigation', contextMenuOrder: 1.5, run: () => findReferences() });
  editor.addAction({ id: 'neopad.rename-symbol', label: 'Rename Symbol…', precondition: 'neopadLsp', contextMenuGroupId: '1_modification', contextMenuOrder: 1, run: () => renameSymbol() });
  // On a definition itself, Monaco would look for references its own way.
  editor.updateOptions({ gotoLocation: { alternativeDefinitionCommand: '' } });
}

/** `editors` are the panes files are edited in; more may be added later. */
export function initLsp(statusChanged: () => void, editor: monaco.editor.IStandaloneCodeEditor): void {
  if (!isTauri()) return;
  onStatus = statusChanged;
  // Any left over from before the window reloaded.
  ready = invoke('lsp_stop_all').catch(() => {});
  setProblemSource(problemFiles, rememberPlace);
  prepareEditor(editor);

  // These keys belong to the Code menu, where they can be changed.
  monaco.editor.addKeybindingRules([
    { keybinding: monaco.KeyCode.F12, command: '-editor.action.revealDefinition' },
    { keybinding: monaco.KeyMod.CtrlCmd | monaco.KeyCode.F12, command: '-editor.action.revealDefinition' },
    { keybinding: monaco.KeyMod.Shift | monaco.KeyCode.F12, command: '-editor.action.goToReferences' },
    { keybinding: monaco.KeyCode.F2, command: '-editor.action.rename' },
  ]);

  // Every jump to a definition comes through here, wherever it leads.
  monaco.editor.registerEditorOpener({
    openCodeEditor: async (source, resource, target) => {
      rememberPlace();
      if (source.getModel()?.uri.toString() === resource.toString()) return false;
      const tab = getTabs().find((t) => t.model.uri.toString() === resource.toString());
      const path = tab ? tab.filePath : resource.scheme === 'file' ? resource.path : null;
      if (tab) {
        setActive(tab.id);
        setEditorModel(tab.model);
      } else if (path) {
        await openFileByPath(path);
        if (getActiveTab()?.filePath !== path) return true; // it has said why
      } else {
        return false;
      }
      const main = getEditor();
      if (main && target) {
        const range = 'startLineNumber' in target
          ? new monaco.Range(target.startLineNumber, target.startColumn, target.startLineNumber, target.startColumn)
          : new monaco.Range(target.lineNumber, target.column, target.lineNumber, target.column);
        main.setSelection(range);
        main.revealRangeInCenter(range);
      }
      main?.focus();
      return true;
    },
  });

  onTabsChange(() => {
    void ensure().then(updateContext);
  });
  onProjectChange(() => {
    asked = null;
    hideNotice(TRUST_NOTICE);
    void ensure();
  });
  onFolderChoice(() => {
    asked = null;
    const root = localRoot();
    if (root && folderChoice(root) !== 'yes') stopAll();
    changed();
    void ensure();
  });
  let on = settingsStore.get().codeIntelligence;
  settingsStore.onChange((s) => {
    if (s.codeIntelligence === on) return;
    on = s.codeIntelligence;
    changed();
    void ensure();
  });
  void ensure();
}

/** For the split pane's editor, once it exists. */
export function initLspEditor(editor: monaco.editor.IStandaloneCodeEditor): void {
  if (isTauri()) prepareEditor(editor);
}
