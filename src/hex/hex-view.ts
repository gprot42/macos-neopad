import { getActiveTab, onTabsChange, type Tab } from '../tabs/tab-store';
import { displayOptions, setHexPresenter } from '../editor/editor-manager';
import { settingsStore } from '../settings/settings-store';
import { lockManager } from '../crypto/lock-manager';
import { promptText } from '../utils/dialogs';
import type { HexDoc } from './hex-doc';

/**
 * The pane that shows a tab as bytes, in place of the text editor. Only the
 * rows on screen exist. The keyboard goes to a hidden text field, so that
 * copy and paste work from the menu as well.
 */

const COLUMNS = 16;
/** Past some height a page cannot be scrolled: larger files scroll in proportion. */
const MAX_SCROLL = 8_000_000;
const MAX_COPY = 4 * 1024 * 1024;
const MAX_PASTE = 1024 * 1024;

let pane: HTMLElement;
let rowsEl: HTMLElement;
let scroller: HTMLElement;
let scrollInner: HTMLElement;
let sink: HTMLTextAreaElement;
let findInput: HTMLInputElement;
let findKind: HTMLSelectElement;
let messageEl: HTMLElement;
let onStatus: () => void = () => {};

let doc: HexDoc | null = null;
let stopListening: (() => void) | null = null;
let rowHeight = 20;
/** The first digit of a byte has been typed; the next one completes it. */
let half = false;
/** Where the scroll bar was put by us, to tell that from the user moving it. */
let placed = 0;
let drawnTop = 0;
let searchId = 0;
let lastFound = { text: '', at: -1 };
let drawPending = false;

const hex = (n: number, digits = 2): string => n.toString(16).toUpperCase().padStart(digits, '0');
const printable = (b: number): boolean => b >= 0x20 && b < 0x7f;
const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', ' ': '&nbsp;' };

export function isHexShown(): boolean {
  return doc !== null;
}

/** Copy is only offered while something is selected in the field. */
function readySink(): void {
  sink.value = ' ';
  sink.select();
}

export function focusHex(): void {
  if (doc) sink.focus({ preventScroll: true });
}

function rowCount(): number {
  return Math.max(1, Math.ceil(doc!.size / COLUMNS));
}

function visibleRows(): number {
  return Math.max(1, Math.floor(rowsEl.clientHeight / rowHeight));
}

function selection(): { start: number; length: number } {
  const { caret, anchor } = doc!.view;
  return { start: Math.min(caret, anchor), length: doc!.size ? Math.abs(caret - anchor) + 1 : 0 };
}

function say(text: string): void {
  messageEl.textContent = text;
}

// ── Drawing ─────────────────────────────────────────────────────────────────

function draw(): void {
  if (drawPending) return;
  drawPending = true;
  // Not requestAnimationFrame: that does not run while the window is hidden.
  queueMicrotask(() => {
    drawPending = false;
    if (doc) drawNow(doc);
  });
}

/**
 * Follow the scroll bar if the user has moved it since the last drawing. Also
 * asked while drawing: bytes that arrive in between must not put it back.
 */
function followScroller(): boolean {
  if (Math.abs(scroller.scrollTop - placed) <= 1) return false;
  placed = scroller.scrollTop;
  const range = Math.max(1, scroller.scrollHeight - scroller.clientHeight);
  doc!.view.top = Math.round((placed / range) * Math.max(0, rowCount() - visibleRows()));
  return true;
}

function drawNow(d: HexDoc): void {
  if (d.view.top === drawnTop) followScroller();
  const rows = rowCount();
  const shown = visibleRows();
  const maxTop = Math.max(0, rows - shown);
  d.view.top = Math.max(0, Math.min(d.view.top, maxTop));
  const first = d.view.top * COLUMNS;
  // One more than fits, cut off at the bottom.
  const count = Math.min(rows - d.view.top, shown + 1);
  d.want(first, count * COLUMNS);

  const { start, length } = selection();
  const digits = Math.max(8, d.size.toString(16).length);
  let html = '';
  for (let r = 0; r < count; r++) {
    const base = first + r * COLUMNS;
    let left = '';
    let right = '';
    for (let i = base; i < base + COLUMNS; i++) {
      const gap = i - base === COLUMNS / 2 ? ' gap' : '';
      if (i >= d.size) {
        left += `<span class="hex-byte${gap}">&nbsp;&nbsp;</span>`;
        continue;
      }
      const b = d.byteAt(i);
      const on = i >= start && i < start + length;
      const state = `${d.isChanged(i) ? ' changed' : ''}${on ? ' selected' : ''}${i === d.view.caret ? ' caret' : ''}${b === 0 ? ' zero' : ''}`;
      const ch = b === undefined ? '·' : printable(b) ? String.fromCharCode(b) : '.';
      left += `<span class="hex-byte${gap}${state}" data-at="${i}">${b === undefined ? '··' : hex(b)}</span>`;
      right += `<span class="hex-char${b !== undefined && !printable(b) ? ' other' : ''}${state}" data-at="${i}" data-char="1">${ESCAPES[ch] ?? ch}</span>`;
    }
    html += `<div class="hex-row"><span class="hex-offset">${hex(base, digits)}</span><span class="hex-bytes">${left}</span><span class="hex-chars">${right}</span></div>`;
  }
  rowsEl.innerHTML = html;
  pane.classList.toggle('in-chars', d.view.ascii);

  const height = Math.min(rows * rowHeight, MAX_SCROLL);
  scrollInner.style.height = `${height}px`;
  const range = scroller.scrollHeight - scroller.clientHeight;
  const want = maxTop ? Math.round((d.view.top / maxTop) * range) : 0;
  if (Math.abs(scroller.scrollTop - want) > 1) scroller.scrollTop = want;
  placed = scroller.scrollTop;
  drawnTop = d.view.top;
  if (d.error) say(`Could not read the file: ${d.error}`);
  else if (messageEl.textContent?.startsWith('Could not read')) say('');
  onStatus();
}

function reveal(offset: number, center = false): void {
  const row = Math.floor(offset / COLUMNS);
  const shown = visibleRows();
  const view = doc!.view;
  if (row < view.top || row >= view.top + shown) {
    view.top = center ? row - Math.floor(shown / 2) : row < view.top ? row : row - shown + 1;
  }
}

function moveTo(offset: number, extend = false, center = false): void {
  const d = doc!;
  half = false;
  d.view.caret = Math.max(0, Math.min(offset, d.size - 1));
  if (!extend) d.view.anchor = d.view.caret;
  reveal(d.view.caret, center);
  draw();
}

function select(start: number, length: number): void {
  moveTo(start + length - 1, false, true);
  doc!.view.anchor = start;
  reveal(start, true);
}

// ── Changing ────────────────────────────────────────────────────────────────

function change(offset: number, bytes: Uint8Array, join = false): boolean {
  const d = doc!;
  if (d.replace(offset, bytes, join)) {
    say('');
    return true;
  }
  if (d.readOnly) say(d.readOnly);
  else if (d.saving) say('Wait until the file is saved.');
  return false;
}

function typeChar(ch: string): void {
  const d = doc!;
  if (!d.size) {
    say('The file is empty. Show it as text to write something in it.');
    return;
  }
  const at = selection().start;
  if (d.view.ascii) {
    const code = ch.charCodeAt(0);
    if (ch.length !== 1 || !printable(code)) {
      say('Only plain letters, digits and signs can be typed here. Paste other text instead.');
    } else if (change(at, Uint8Array.of(code))) moveTo(at + 1);
    return;
  }
  const digit = parseInt(ch, 16);
  if (!/^[0-9a-f]$/i.test(ch)) return;
  const old = d.byteAt(at);
  if (old === undefined) return;
  if (half) {
    if (change(at, Uint8Array.of((old & 0xf0) | digit), true)) moveTo(at + 1);
  } else if (change(at, Uint8Array.of((digit << 4) | (old & 0x0f)))) {
    moveTo(at);
    half = true;
  }
}

/** `48 65`, `0x48, 0x65` or `4865` as bytes; null if it is something else. */
export function parseHex(text: string): Uint8Array | null {
  const digits = text.replace(/0x|\\x/gi, ' ').replace(/[\s,;:]+/g, ' ').trim();
  const parts = digits.split(' ');
  // Single digits are fine by themselves (`0x0 0xF`), not inside a longer run.
  const whole = parts.map((p) => (p.length === 1 ? `0${p}` : p)).join('');
  if (!whole || !/^([0-9a-f]{2})+$/i.test(whole) || parts.some((p) => p.length > 1 && p.length % 2)) return null;
  return Uint8Array.from(whole.match(/../g)!, (b) => parseInt(b, 16));
}

async function paste(text: string): Promise<void> {
  const d = doc!;
  if (!text) return;
  const bytes = d.view.ascii ? new TextEncoder().encode(text) : parseHex(text);
  if (!bytes) {
    say('That is not hex. To paste text, click in the column on the right first.');
    return;
  }
  const at = selection().start;
  if (at + bytes.length > d.size) {
    say(`That is ${bytes.length.toLocaleString()} bytes, and only ${(d.size - at).toLocaleString()} are left from here. The file cannot get longer.`);
    return;
  }
  if (bytes.length > MAX_PASTE) {
    say('That is too much to paste at once.');
    return;
  }
  try {
    await d.load(at, bytes.length);
  } catch (err) {
    say(`Could not read the file: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (doc !== d) return;
  if (change(at, bytes)) moveTo(at + bytes.length);
}

function copy(e: ClipboardEvent): void {
  const d = doc!;
  const { start, length } = selection();
  if (!length) return;
  e.preventDefault();
  if (length > MAX_COPY) {
    say('That is too much to copy at once.');
    return;
  }
  const asText = d.view.ascii;
  const format = (bytes: Uint8Array): string => {
    const out: string[] = [];
    for (const b of bytes) out.push(asText ? (printable(b) || b === 9 || b === 10 || b === 13 ? String.fromCharCode(b) : '.') : hex(b));
    return out.join(asText ? '' : ' ');
  };
  const loaded = new Uint8Array(length);
  let i = 0;
  for (; i < length; i++) {
    const b = d.byteAt(start + i);
    if (b === undefined) break;
    loaded[i] = b;
  }
  if (i === length) {
    e.clipboardData?.setData('text/plain', format(loaded));
    return;
  }
  d.bytes(start, length)
    .then((bytes) => navigator.clipboard.writeText(format(bytes)))
    .catch((err) => say(`Could not copy: ${err instanceof Error ? err.message : String(err)}`));
}

async function undo(redo: boolean): Promise<void> {
  const d = doc!;
  try {
    const where = await d.step(redo);
    if (where && doc === d) moveTo(where.offset, false, true);
  } catch (err) {
    say(`Could not read the file: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ── Finding ─────────────────────────────────────────────────────────────────

export function showHexFind(): void {
  findInput.focus();
  findInput.select();
}

async function find(back: boolean): Promise<void> {
  const d = doc!;
  const text = findInput.value;
  if (!text) return;
  const needle = findKind.value === 'hex' ? parseHex(text) : new TextEncoder().encode(text);
  if (!needle) {
    say('Type bytes as hex, for example 48 65 6C.');
    return;
  }
  const id = ++searchId;
  const { start } = selection();
  const slow = setTimeout(() => id === searchId && say('Searching…'), 300);
  try {
    const at = await d.find(needle, back ? start - 1 : start + (lastFound.text === text && lastFound.at === start ? 1 : 0), back, () => id !== searchId || doc !== d);
    if (id !== searchId || doc !== d) return;
    say(at === null ? 'Not found' : '');
    if (at !== null) {
      lastFound = { text, at };
      select(at, needle.length);
    }
  } catch (err) {
    if (id === searchId) say(`Could not search: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    clearTimeout(slow);
  }
}

/** `0x1F`, `1Fh` or `31`; null if it is not a number. */
function parseOffset(text: string): number | null {
  const t = text.trim().replace(/[\s,_]/g, '');
  if (/^\d+$/.test(t)) return Number(t);
  const m = /^(?:0x([0-9a-f]+)|([0-9a-f]+)h)$/i.exec(t);
  return m ? parseInt(m[1] ?? m[2], 16) : null;
}

export async function goToOffset(): Promise<void> {
  const d = doc;
  if (!d || !d.size) return;
  const answer = await promptText({
    title: 'Go to Offset',
    message: `A number like 512, or hex like 0x200. The last byte is at 0x${hex(d.size - 1, 1)}.`,
    confirmLabel: 'Go',
    validate: (value) => {
      const n = parseOffset(value);
      if (n === null) return 'Type a number like 512 or 0x200.';
      return n < d.size ? null : 'That is past the end of the file.';
    },
  });
  if (answer !== null && doc === d) moveTo(parseOffset(answer)!, false, true);
  focusHex();
}

// ── Input ───────────────────────────────────────────────────────────────────

function onKey(e: KeyboardEvent): void {
  const d = doc;
  if (!d || e.isComposing) return;
  const { caret } = d.view;
  const page = visibleRows() * COLUMNS;
  const rowStart = caret - (caret % COLUMNS);
  const done = (): void => {
    e.preventDefault();
    e.stopPropagation();
  };
  if (e.metaKey && !e.ctrlKey && !e.altKey) {
    const key = e.key.toLowerCase();
    if (key === 'z') void undo(e.shiftKey);
    else if (key === 'a') {
      moveTo(0);
      d.view.anchor = Math.max(0, d.size - 1);
    } else if (key === 'g' && findInput.value) void find(e.shiftKey);
    else if (key === 'arrowup') moveTo(0, e.shiftKey);
    else if (key === 'arrowdown') moveTo(d.size - 1, e.shiftKey);
    else if (key === 'arrowleft') moveTo(rowStart, e.shiftKey);
    else if (key === 'arrowright') moveTo(rowStart + COLUMNS - 1, e.shiftKey);
    else return;
    done();
    return;
  }
  if (e.ctrlKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'g' && !e.shiftKey) {
    done();
    void goToOffset();
    return;
  }
  if (e.metaKey || e.ctrlKey) return;
  // Up and down keep the column; at either end they stay where they are.
  const vertical = (by: number): number => {
    const to = caret + by;
    if (to < 0) return caret % COLUMNS;
    return to < d.size ? to : by > COLUMNS || Math.floor(caret / COLUMNS) < rowCount() - 1 ? d.size - 1 : caret;
  };
  switch (e.key) {
    case 'ArrowLeft':
    case 'Backspace':
      moveTo(caret - 1, e.shiftKey && e.key !== 'Backspace');
      break;
    case 'ArrowRight':
      moveTo(caret + 1, e.shiftKey);
      break;
    case 'ArrowUp':
      moveTo(vertical(-COLUMNS), e.shiftKey);
      break;
    case 'ArrowDown':
      moveTo(vertical(COLUMNS), e.shiftKey);
      break;
    case 'PageUp':
      moveTo(vertical(-page), e.shiftKey);
      break;
    case 'PageDown':
      moveTo(vertical(page), e.shiftKey);
      break;
    case 'Home':
      moveTo(rowStart, e.shiftKey);
      break;
    case 'End':
      moveTo(rowStart + COLUMNS - 1, e.shiftKey);
      break;
    case 'Tab':
      d.view.ascii = !d.view.ascii;
      half = false;
      draw();
      break;
    case 'Escape':
      moveTo(caret);
      break;
    default:
      if (e.key.length !== 1) return;
      typeChar(e.key);
  }
  done();
}

function onMouseDown(e: MouseEvent): void {
  if (e.button !== 0 || !doc) return;
  e.preventDefault();
  focusHex();
  const cell = (e.target as HTMLElement).closest<HTMLElement>('[data-at]');
  if (!cell) return;
  const d = doc;
  d.view.ascii = !!cell.dataset.char;
  say('');
  moveTo(Number(cell.dataset.at), e.shiftKey);
  const move = (ev: MouseEvent): void => {
    if (doc !== d) return;
    const box = rowsEl.getBoundingClientRect();
    if (ev.clientY < box.top || ev.clientY > box.bottom) {
      moveTo(d.view.caret + (ev.clientY < box.top ? -COLUMNS : COLUMNS), true);
      return;
    }
    const over = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('#hex-view [data-at]');
    if (over && Number(over.dataset.at) !== d.view.caret) moveTo(Number(over.dataset.at), true);
  };
  const up = (): void => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
  };
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
}

// ── The pane ────────────────────────────────────────────────────────────────

/** What the status bar says about the byte the user is at. */
export function hexStatus(): string[] {
  if (!doc) return [];
  const { start, length } = selection();
  const out: string[] = [];
  if (!doc.size) return ['Empty file'];
  out.push(`Offset 0x${hex(start, 1)} (${start.toLocaleString()})`);
  if (length > 1) out.push(`${length.toLocaleString()} bytes selected`);
  else {
    const b = doc.byteAt(start);
    if (b !== undefined) out.push(`0x${hex(b)} = ${b} = ${b.toString(2).padStart(8, '0')}`);
  }
  out.push(`${doc.size.toLocaleString()} bytes`);
  if (doc.saving) out.push('Saving…');
  else if (doc.readOnly) out.push('Read only');
  return out;
}

function applyFont(): void {
  const settings = settingsStore.get();
  rowHeight = Math.round(settings.fontSize * 1.6);
  pane.style.setProperty('--hex-font', displayOptions(settings).fontFamily ?? 'monospace');
  pane.style.setProperty('--hex-size', `${settings.fontSize}px`);
  pane.style.setProperty('--hex-row', `${rowHeight}px`);
  draw();
}

/** Show a tab's bytes, or with null go back to the text editor. */
function present(tab: Tab | null): void {
  const next = tab?.hex && !lockManager.isLocked(tab.id) ? tab.hex : null;
  if (next === doc) {
    if (next) focusHex();
    return;
  }
  stopListening?.();
  stopListening = null;
  searchId++;
  half = false;
  doc = next;
  say('');
  // Hidden, so that nothing can give the keyboard to the empty text editor.
  document.getElementById('editor-container')!.classList.toggle('hidden', !!tab?.hex);
  pane.classList.toggle('hidden', !next);
  if (!next) {
    rowsEl.replaceChildren();
    sink.blur();
    return;
  }
  if (next.readOnly) say(next.readOnly);
  stopListening = next.onChange(draw);
  // The scroll bar is still where the last tab had it.
  drawnTop = -1;
  draw();
  focusHex();
}

/** After a tab was locked or unlocked, which changes what may be shown. */
export function syncHexView(): void {
  present(getActiveTab());
}

/** `status` runs when what `hexStatus` says may have changed; `toText` for the button. */
export function initHexView(status: () => void, toText: () => void): void {
  onStatus = status;
  pane = document.getElementById('hex-view')!;
  const button = (label: string, title: string, onClick: () => void): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener('click', onClick);
    return btn;
  };

  const bar = document.createElement('div');
  bar.className = 'hex-bar';
  findKind = document.createElement('select');
  findKind.title = 'What to find';
  for (const [value, label] of [['text', 'Text'], ['hex', 'Hex']]) findKind.add(new Option(label, value));
  findInput = document.createElement('input');
  findInput.type = 'text';
  findInput.placeholder = 'Find…';
  findInput.spellcheck = false;
  findInput.autocapitalize = 'off';
  findInput.setAttribute('autocorrect', 'off');
  findKind.addEventListener('change', () => {
    findInput.placeholder = findKind.value === 'hex' ? 'Find bytes, like 48 65…' : 'Find…';
    showHexFind();
  });
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || (e.metaKey && e.key.toLowerCase() === 'g')) void find(e.shiftKey);
    else if (e.key === 'Escape') {
      searchId++;
      say('');
      focusHex();
    } else return;
    e.preventDefault();
  });
  messageEl = document.createElement('span');
  messageEl.className = 'hex-message';
  messageEl.setAttribute('role', 'status');
  bar.append(
    findKind,
    findInput,
    button('↑', 'Find previous (⇧↩)', () => void find(true)),
    button('↓', 'Find next (↩)', () => void find(false)),
    messageEl,
    button('Go to Offset…', 'Go to a place in the file (⌃G)', () => void goToOffset()),
    button('Show as Text', 'Go back to the text editor (⇧⌘H)', toText),
  );

  const body = document.createElement('div');
  body.className = 'hex-body';
  rowsEl = document.createElement('div');
  rowsEl.className = 'hex-rows';
  scroller = document.createElement('div');
  scroller.className = 'hex-scroll';
  scrollInner = document.createElement('div');
  scroller.appendChild(scrollInner);
  sink = document.createElement('textarea');
  sink.className = 'hex-sink';
  sink.setAttribute('aria-label', 'Bytes of the file');
  sink.setAttribute('autocorrect', 'off');
  sink.autocapitalize = 'off';
  sink.spellcheck = false;
  body.append(sink, rowsEl, scroller);
  pane.append(bar, body);

  rowsEl.addEventListener('mousedown', onMouseDown);
  let turned = 0;
  body.addEventListener(
    'wheel',
    (e) => {
      if (!doc || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      turned += e.deltaMode === 1 ? e.deltaY * rowHeight : e.deltaY;
      const rows = Math.trunc(turned / rowHeight);
      if (!rows) return;
      turned -= rows * rowHeight;
      doc.view.top += rows;
      draw();
    },
    { passive: false },
  );
  scroller.addEventListener('scroll', () => {
    if (doc && followScroller()) draw();
  });

  sink.addEventListener('keydown', onKey);
  // Whatever still gets typed into it (dictation, a dead key) means nothing.
  sink.addEventListener('input', readySink);
  sink.addEventListener('focus', () => {
    pane.classList.add('focused');
    readySink();
  });
  sink.addEventListener('blur', () => pane.classList.remove('focused'));
  for (const type of ['beforecopy', 'beforecut']) sink.addEventListener(type, (e) => e.preventDefault());
  sink.addEventListener('copy', copy);
  sink.addEventListener('cut', copy);
  sink.addEventListener('paste', (e) => {
    e.preventDefault();
    void paste(e.clipboardData?.getData('text/plain') ?? '');
  });

  new ResizeObserver(() => draw()).observe(rowsEl);
  settingsStore.onChange(applyFont);
  applyFont();
  setHexPresenter(present);
  onTabsChange(() => {
    if (!getActiveTab()) present(null);
  });
}
