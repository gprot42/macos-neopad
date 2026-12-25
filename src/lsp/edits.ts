import * as monaco from 'monaco-editor';
import { readText, writeText } from '../file/encoding';
import { getTabs } from '../tabs/tab-store';
import type { LspRange, LspTextEdit } from './client';

/** Applying a language server's changes to several files (Rename Symbol). */

interface WorkspaceEdit {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: ({ textDocument: { uri: string }; edits: LspTextEdit[] } | { kind: string })[];
}

export interface FileEdits {
  path: string;
  edits: LspTextEdit[];
}

export function pathOf(uri: string): string | null {
  const parsed = monaco.Uri.parse(uri);
  return parsed.scheme === 'file' ? parsed.path : null;
}

export function uriOf(path: string): string {
  return monaco.Uri.file(path).toString();
}

export function toRange(r: LspRange): monaco.IRange {
  return {
    startLineNumber: r.start.line + 1,
    startColumn: r.start.character + 1,
    endLineNumber: r.end.line + 1,
    endColumn: r.end.character + 1,
  };
}

/** The edits by file. Throws if there is something in it we cannot do. */
export function filesIn(edit: WorkspaceEdit): FileEdits[] {
  const byPath = new Map<string, LspTextEdit[]>();
  const add = (uri: string, edits: LspTextEdit[]): void => {
    const path = pathOf(uri);
    if (!path) throw new Error('It would change something that is not a file.');
    byPath.set(path, (byPath.get(path) ?? []).concat(edits));
  };
  if (edit.documentChanges) {
    for (const change of edit.documentChanges) {
      if (!('textDocument' in change)) throw new Error('It would also have to move or create files, which NeoPad does not do here.');
      add(change.textDocument.uri, change.edits);
    }
  } else {
    for (const [uri, edits] of Object.entries(edit.changes ?? {})) add(uri, edits);
  }
  return [...byPath].filter(([, edits]) => edits.length).map(([path, edits]) => ({ path, edits }));
}

/** Where each line starts; line ends as the protocol has them. */
function lineStarts(text: string): number[] {
  const starts = [0];
  const re = /\r\n|\n|\r/g;
  while (re.exec(text)) starts.push(re.lastIndex);
  return starts;
}

const words = (text: string): string[] => text.match(/[\p{L}\p{N}_$]+/gu) ?? [];

/**
 * Whether `text` can be what a rename of `name` replaces. Usually that is the
 * name itself; for one with parts, like Swift's `load(from:)`, each part is
 * replaced on its own.
 */
function belongsTo(name: string, text: string): boolean {
  if (text.includes(name)) return true;
  const parts = words(name);
  const compound = /[(:]/.test(name);
  const found = words(text);
  return found.length ? found.every((w) => parts.includes(w)) : compound;
}

/**
 * `text` with the edits made, line endings left alone. What is replaced must
 * belong to `oldName`, if given: a file that changed behind the server's
 * back is refused rather than garbled.
 */
export function applyTextEdits(text: string, edits: LspTextEdit[], oldName?: string): string {
  const starts = lineStarts(text);
  const offset = (p: { line: number; character: number }): number => {
    if (p.line >= starts.length) return text.length;
    const end = p.line + 1 < starts.length ? starts[p.line + 1] : text.length;
    return Math.min(starts[p.line] + p.character, end);
  };
  const spans = edits
    .map((e, i) => ({ start: offset(e.range.start), end: offset(e.range.end), newText: e.newText, i }))
    // From the end backwards; inserts at one place keep their order.
    .sort((a, b) => b.start - a.start || b.end - a.end || b.i - a.i);
  let limit = Infinity;
  for (const s of spans) {
    if (s.end > limit || s.start > s.end) throw new Error('The changes overlap.');
    limit = s.start;
    const old = text.slice(s.start, s.end);
    if (oldName && old && !belongsTo(oldName, old)) throw new Error('The file has changed since the server read it.');
  }
  for (const s of spans) text = text.slice(0, s.start) + s.newText + text.slice(s.end);
  return text;
}

/**
 * Make the edits: in open tabs as an undoable change left unsaved, in other
 * files on disk. Everything is worked out before anything is written.
 * Returns the files written to disk.
 */
export async function applyFileEdits(files: FileEdits[], oldName?: string): Promise<string[]> {
  const versions = new Map(getTabs().map((t) => [t.id, t.model.getVersionId()]));
  const writes: { path: string; text: string; encoding: string; bom: boolean }[] = [];
  const inTabs: { file: FileEdits; id: string }[] = [];
  for (const file of files) {
    const tab = getTabs().find((t) => t.filePath === file.path);
    const name = file.path.split('/').pop();
    try {
      if (tab?.hex?.isDirty) throw new Error('It has unsaved changes in the hex view.');
      if (tab && !tab.hex) {
        applyTextEdits(tab.model.getValue(), file.edits, oldName);
        inTabs.push({ file, id: tab.id });
      } else {
        const { text, encoding, bom, lossy } = await readText(file.path);
        if (lossy) throw new Error('Its encoding could not be read reliably.');
        writes.push({ path: file.path, text: applyTextEdits(text, file.edits, oldName), encoding, bom });
      }
    } catch (err) {
      throw new Error(`${name}: ${err instanceof Error ? err.message : String(err)} Nothing was changed.`);
    }
  }
  for (const { id } of inTabs) {
    const tab = getTabs().find((t) => t.id === id);
    if (!tab || tab.model.getVersionId() !== versions.get(id)) throw new Error('A file was edited meanwhile. Nothing was changed.');
  }
  for (const { file, id } of inTabs) {
    const model = getTabs().find((t) => t.id === id)!.model;
    model.pushStackElement();
    model.pushEditOperations([], file.edits.map((e) => ({ range: toRange(e.range), text: e.newText })), () => null);
    model.pushStackElement();
  }
  const written: string[] = [];
  const failed: string[] = [];
  for (const w of writes) {
    try {
      await writeText(w.path, w.text, w.encoding, w.bom);
      written.push(w.path);
    } catch (err) {
      failed.push(`${w.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failed.length) alert(`These files could not be written, so the old name is still in them:\n\n${failed.join('\n')}`);
  return written;
}
