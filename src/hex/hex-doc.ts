import { invoke } from '@tauri-apps/api/core';
import { isRemotePath } from '../remote/paths';

/**
 * A file shown as bytes. It is read in pages as they are looked at, so its
 * size does not matter; what the user changed is kept apart, byte by byte,
 * until it is saved. Bytes are only ever replaced: the length stays the same.
 */

const PAGE = 64 * 1024;
const MAX_PAGES = 256;
/** Pages asked for in one go, at most. */
const MAX_BATCH = 64;
const SEARCH_CHUNK = 4 * 1024 * 1024;
const RETRY_MS = 2000;
/** Saving over SSH sends the whole file; see MAX_FILE_BYTES in remote.rs. */
const MAX_REMOTE_SAVE = 32 * 1024 * 1024;

/** Which version of the file the bytes are from. */
export interface Version {
  mtimeMs: number;
  size: number;
}

/** What is kept of an unsaved document between launches. */
export interface SavedHex {
  version: Version;
  /** Changed bytes: offset and base64. */
  changes: [number, string][];
  textLanguage: string;
}

interface Step {
  offset: number;
  before: Uint8Array;
  after: Uint8Array;
}

function toBase64(bytes: number[]): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.slice(i, i + 8192));
  return btoa(s);
}

export async function statFile(path: string): Promise<Version> {
  const [stat] = await invoke<(Version | null)[]>('file_stats', { paths: [path] });
  if (!stat) throw new Error('No such file');
  if (stat.mtimeMs < 0) throw new Error('Its host cannot be reached');
  return stat;
}

export class HexDoc {
  /** The language the file has as text, for going back to that. */
  textLanguage: string;
  /** Whether the tab's text was loaded before its bytes were shown. */
  readonly hasText: boolean;
  /** Where the user is, kept while other tabs are shown. */
  view = { top: 0, caret: 0, anchor: 0, ascii: false };
  /** Why the last read failed, or ''. */
  error = '';
  saving = false;

  private pages = new Map<number, Uint8Array>();
  private loading = new Map<number, Promise<void>>();
  private changed = new Map<number, number>();
  private undoSteps: Step[] = [];
  private redoSteps: Step[] = [];
  /** Counts versions, so that bytes of an old one are not taken for new. */
  private epoch = 0;
  private failedAt = 0;
  private listeners = new Set<() => void>();

  /** The file; once a tab shows it, whatever file that tab has. */
  private path: () => string;
  private version: Version;

  constructor(path: string, version: Version, options: { textLanguage: string; hasText: boolean }) {
    this.path = () => path;
    this.version = version;
    this.textLanguage = options.textLanguage;
    this.hasText = options.hasText;
  }

  static restore(path: string, saved: SavedHex): HexDoc {
    const doc = new HexDoc(path, saved.version, { textLanguage: saved.textLanguage, hasText: false });
    for (const [offset, data] of saved.changes) {
      const bytes = atob(data);
      for (let i = 0; i < bytes.length; i++) doc.changed.set(offset + i, bytes.charCodeAt(i));
    }
    return doc;
  }

  /** The file may be renamed while it is open. */
  follow(path: () => string): void {
    this.path = path;
  }

  save(): SavedHex {
    return {
      version: this.version,
      changes: this.runs().map((r) => [r.offset, r.data]),
      textLanguage: this.textLanguage,
    };
  }

  get size(): number {
    return this.version.size;
  }

  get isDirty(): boolean {
    return this.changed.size > 0;
  }

  /** Why the bytes cannot be changed, or null. */
  get readOnly(): string | null {
    return isRemotePath(this.path()) && this.size > MAX_REMOTE_SAVE
      ? 'This file is too large to be saved over SSH, so its bytes can only be looked at.'
      : null;
  }

  /** Runs when bytes arrive or change. Returns how to stop that. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify(): void {
    this.listeners.forEach((fn) => fn());
  }

  // ── Reading ───────────────────────────────────────────────────────────────

  private async readFile(offset: number, len: number): Promise<Uint8Array> {
    const raw = await invoke<ArrayBuffer>('hex_read', { path: this.path(), offset, len, version: this.version });
    return new Uint8Array(raw);
  }

  /** The byte at an offset, or undefined while it is not loaded. */
  byteAt(offset: number): number | undefined {
    return this.changed.get(offset) ?? this.original(offset);
  }

  private original(offset: number): number | undefined {
    return this.pages.get(Math.floor(offset / PAGE))?.[offset % PAGE];
  }

  isChanged(offset: number): boolean {
    return this.changed.has(offset);
  }

  private missing(offset: number, len: number): number[] {
    const out: number[] = [];
    const end = Math.min(offset + len, this.size);
    for (let p = Math.floor(offset / PAGE); p * PAGE < end; p++) if (!this.pages.has(p)) out.push(p);
    return out;
  }

  /** Have the bytes of a range loaded. Rejects if they cannot be read. */
  async load(offset: number, len: number): Promise<void> {
    const missing = this.missing(offset, len);
    for (let i = 0; i < missing.length; ) {
      const first = missing[i];
      let n = 1;
      while (n < MAX_BATCH && missing[i + n] === first + n) n++;
      i += n;
      if (!this.loading.has(first)) {
        const epoch = this.epoch;
        const job = this.readFile(first * PAGE, n * PAGE)
          .then((bytes) => {
            if (epoch !== this.epoch) return;
            for (let k = 0; k < n; k++) this.pages.set(first + k, bytes.slice(k * PAGE, (k + 1) * PAGE));
            this.error = '';
          })
          .finally(() => {
            for (let k = 0; k < n; k++) if (this.loading.get(first + k) === job) this.loading.delete(first + k);
          });
        for (let k = 0; k < n; k++) this.loading.set(first + k, job);
      }
      await this.loading.get(first);
    }
    if (this.missing(offset, len).length) return this.load(offset, len);
  }

  /** Like `load`, for showing: says so when it is done, and tries again later if it fails. */
  want(offset: number, len: number): void {
    if (this.pages.size > MAX_PAGES) this.dropPages(offset, len);
    if (!this.missing(offset, len).length || Date.now() - this.failedAt < RETRY_MS) return;
    const epoch = this.epoch;
    this.load(offset, len).then(
      () => this.notify(),
      (err) => {
        if (epoch !== this.epoch) return;
        this.error = err instanceof Error ? err.message : String(err);
        this.failedAt = Date.now();
        setTimeout(() => this.notify(), RETRY_MS + 50);
        this.notify();
      },
    );
  }

  private dropPages(offset: number, len: number): void {
    const from = Math.floor(offset / PAGE) - 1;
    const to = Math.floor((offset + len) / PAGE) + 1;
    for (const p of this.pages.keys()) if (p < from || p > to) this.pages.delete(p);
  }

  /** A copy of a range as it is now, unsaved changes included. */
  async bytes(offset: number, len: number): Promise<Uint8Array> {
    const out = await this.readFile(offset, Math.min(len, this.size - offset));
    if (this.changed.size < out.length) {
      for (const [at, b] of this.changed) if (at >= offset && at < offset + out.length) out[at - offset] = b;
    } else {
      for (let i = 0; i < out.length; i++) out[i] = this.changed.get(offset + i) ?? out[i];
    }
    return out;
  }

  /**
   * The next place where `needle` is, from `from` on (or back from it), going
   * round at the end of the file. Null if there is none, or once `stop` says so.
   */
  async find(needle: Uint8Array, from: number, back: boolean, stop: () => boolean): Promise<number | null> {
    const last = this.size - needle.length;
    if (!needle.length || last < 0) return null;
    const matches = (hay: Uint8Array, i: number): boolean => {
      for (let k = 1; k < needle.length; k++) if (hay[i + k] !== needle[k]) return false;
      return true;
    };
    // [first, last] places to look at, in order.
    const search = async (lo: number, hi: number): Promise<number | null> => {
      while (lo <= hi) {
        if (stop()) return null;
        const n = Math.min(SEARCH_CHUNK, hi - lo + 1);
        const start = back ? hi - n + 1 : lo;
        const hay = await this.bytes(start, n + needle.length - 1);
        if (stop()) return null;
        let i = back ? hay.lastIndexOf(needle[0], n - 1) : hay.indexOf(needle[0]);
        while (i !== -1 && i < n) {
          if (matches(hay, i)) return start + i;
          i = back ? (i ? hay.lastIndexOf(needle[0], i - 1) : -1) : hay.indexOf(needle[0], i + 1);
        }
        if (back) hi = start - 1;
        else lo = start + n;
      }
      return null;
    };
    const at = Math.max(back ? -1 : 0, Math.min(from, back ? last : last + 1));
    return back
      ? ((await search(0, at)) ?? (await search(at + 1, last)))
      : ((await search(at, last)) ?? (await search(0, at - 1)));
  }

  // ── Changing ──────────────────────────────────────────────────────────────

  private put(offset: number, bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i++) {
      if (this.original(offset + i) === bytes[i]) this.changed.delete(offset + i);
      else this.changed.set(offset + i, bytes[i]);
    }
  }

  /** Replace bytes. The range must be loaded and within the file; false if not. */
  replace(offset: number, after: Uint8Array, join = false): boolean {
    if (this.readOnly || this.saving || !after.length || offset + after.length > this.size || this.missing(offset, after.length).length) return false;
    const before = new Uint8Array(after.length);
    for (let i = 0; i < after.length; i++) before[i] = this.byteAt(offset + i)!;
    const prev = this.undoSteps[this.undoSteps.length - 1];
    // The two digits of one byte are one step.
    if (join && prev?.offset === offset && prev.after.length === after.length) prev.after = after;
    else this.undoSteps.push({ offset, before, after });
    this.redoSteps = [];
    this.put(offset, after);
    this.notify();
    return true;
  }

  /** Undo or redo; resolves to where that was, null if there is nothing. */
  async step(redo: boolean): Promise<{ offset: number; length: number } | null> {
    const from = redo ? this.redoSteps : this.undoSteps;
    const step = from[from.length - 1];
    if (!step || this.saving) return null;
    await this.load(step.offset, step.after.length);
    if (this.saving || from[from.length - 1] !== step) return null;
    from.pop();
    (redo ? this.undoSteps : this.redoSteps).push(step);
    this.put(step.offset, redo ? step.after : step.before);
    this.notify();
    return { offset: step.offset, length: step.after.length };
  }

  /** Forget all unsaved changes. */
  discard(): void {
    this.changed.clear();
    this.undoSteps = [];
    this.redoSteps = [];
    this.notify();
  }

  /** Changed bytes that follow each other, together. */
  private runs(): { offset: number; data: string }[] {
    const out: { offset: number; data: string }[] = [];
    let start = 0;
    let bytes: number[] = [];
    for (const [offset, byte] of [...this.changed].sort((a, b) => a[0] - b[0])) {
      if (bytes.length && offset !== start + bytes.length) {
        out.push({ offset: start, data: toBase64(bytes) });
        bytes = [];
      }
      if (!bytes.length) start = offset;
      bytes.push(byte);
    }
    if (bytes.length) out.push({ offset: start, data: toBase64(bytes) });
    return out;
  }

  // ── The file ──────────────────────────────────────────────────────────────

  isFrom(version: Version): boolean {
    return this.version.size === version.size && Math.abs(this.version.mtimeMs - version.mtimeMs) < 0.01;
  }

  /** The file is another version now: read that, and keep the changes on top. */
  rebase(version: Version): void {
    if (this.isFrom(version)) return;
    this.version = { mtimeMs: version.mtimeMs, size: version.size };
    this.epoch++;
    this.pages.clear();
    this.loading.clear();
    this.failedAt = 0;
    this.error = '';
    // They say what was there before, which is no longer so.
    this.undoSteps = [];
    this.redoSteps = [];
    this.notify();
  }

  /** Write the changes to the file. The bytes cannot be changed meanwhile. */
  async write(): Promise<void> {
    if (this.saving) throw new Error('It is being saved already');
    this.saving = true;
    this.notify();
    try {
      this.version = await invoke<Version>('hex_save', { path: this.path(), changes: this.runs(), version: this.version });
      this.epoch++;
      this.loading.clear();
      for (const [offset, byte] of this.changed) {
        const page = this.pages.get(Math.floor(offset / PAGE));
        if (page) page[offset % PAGE] = byte;
      }
      this.changed.clear();
    } finally {
      this.saving = false;
      this.notify();
    }
  }

  async writeCopy(target: string): Promise<void> {
    await invoke('hex_save_copy', { path: this.path(), target, changes: this.runs(), version: this.version });
  }
}
