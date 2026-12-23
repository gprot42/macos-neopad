import { getProjectRoot, openProjectFile } from '../project/project';

/**
 * The Code view of the sidebar: the problems language servers report across
 * the folder, or the places a symbol is used.
 */

export interface ResultRow {
  line: number;
  startColumn: number;
  endColumn: number;
  text: string;
  /** For problems. */
  severity?: 'error' | 'warning' | 'info';
  /** Characters of `text` to pick out. */
  mark?: [number, number];
}

export interface ResultFile {
  path: string;
  rows: ResultRow[];
}

interface References {
  title: string;
  files: ResultFile[];
}

let references: References | null = null;
let mode: 'problems' | 'references' = 'problems';
let container: HTMLElement | null = null;
const collapsed = new Set<string>();
/** Set by lsp.ts: what the servers report now. */
let problems: () => ResultFile[] = () => [];
let beforeJump: () => void = () => {};
const MAX_ROWS = 2000;

export function setProblemSource(source: () => ResultFile[], onJump: () => void): void {
  problems = source;
  beforeJump = onJump;
}

export function setReferences(next: References | null): void {
  references = next;
  mode = next ? 'references' : 'problems';
  collapsed.clear();
}

export function showProblemsMode(): void {
  mode = 'problems';
}

export function problemCounts(): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const f of problems()) {
    for (const r of f.rows) {
      if (r.severity === 'error') errors++;
      else if (r.severity === 'warning') warnings++;
    }
  }
  return { errors, warnings };
}

/** A row that is replaced between press and release never gets its click. */
let pressed = false;
let waiting = false;

export function updateCodePanel(): void {
  if (!container?.isConnected || mode !== 'problems') return;
  if (pressed) waiting = true;
  else render();
}

function onPress(): void {
  pressed = true;
  const release = (): void => {
    window.removeEventListener('pointerup', release, true);
    window.removeEventListener('pointercancel', release, true);
    window.removeEventListener('blur', release);
    // The click comes after the release.
    setTimeout(() => {
      pressed = false;
      if (waiting) {
        waiting = false;
        updateCodePanel();
      }
    }, 50);
  };
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  window.addEventListener('blur', release);
}

function plural(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? '' : 's'}`;
}

function render(): void {
  if (!container) return;
  const scroll = container.querySelector('.search-results')?.scrollTop ?? 0;
  container.replaceChildren();

  const tabs = document.createElement('div');
  tabs.className = 'code-tabs';
  const tab = (label: string, value: typeof mode): void => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = label;
    btn.classList.toggle('active', mode === value);
    btn.addEventListener('click', () => {
      mode = value;
      render();
    });
    tabs.append(btn);
  };
  tab('Problems', 'problems');
  if (references) tab('References', 'references');
  container.append(tabs);

  const list = document.createElement('div');
  list.className = 'search-results';
  container.append(list);
  const files = mode === 'references' ? references?.files ?? [] : problems();
  const count = files.reduce((n, f) => n + f.rows.length, 0);
  const status = document.createElement('div');
  status.className = 'search-status';
  status.textContent =
    mode === 'references'
      ? `${references!.title}: ${plural(count, 'place')} in ${plural(files.length, 'file')}`
      : count
        ? `${plural(count, 'problem')} in ${plural(files.length, 'file')}`
        : 'No problems reported.';
  list.append(status);

  const root = getProjectRoot();
  let left = MAX_ROWS;
  for (const file of files) {
    if (left <= 0) {
      const more = document.createElement('div');
      more.className = 'search-status';
      more.textContent = 'The rest are not shown.';
      list.append(more);
      break;
    }
    const rel = root && file.path.startsWith(`${root}/`) ? file.path.slice(root.length + 1) : file.path;
    const slash = rel.lastIndexOf('/');
    const isCollapsed = collapsed.has(file.path);
    const head = document.createElement('div');
    head.className = 'search-file';
    head.title = file.path;
    const part = (cls: string, text: string): HTMLElement => {
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = text;
      return span;
    };
    head.append(
      part('tree-twist', isCollapsed ? '▸' : '▾'),
      part('search-file-name', rel.slice(slash + 1)),
      part('search-file-dir', slash === -1 ? '' : rel.slice(0, slash)),
      part('search-file-count', String(file.rows.length)),
    );
    head.addEventListener('click', () => {
      if (isCollapsed) collapsed.delete(file.path);
      else collapsed.add(file.path);
      render();
    });
    list.append(head);
    if (isCollapsed) continue;
    for (const r of file.rows.slice(0, left)) {
      const row = document.createElement('div');
      row.className = 'search-match';
      row.title = `Line ${r.line}: ${r.text}`;
      if (r.severity) row.append(part(`problem-${r.severity}`, r.severity === 'error' ? '⊗ ' : r.severity === 'warning' ? '⚠ ' : 'ⓘ '));
      if (r.mark) {
        const hit = document.createElement('mark');
        hit.textContent = r.text.slice(...r.mark);
        row.append(r.text.slice(0, r.mark[0]), hit, r.text.slice(r.mark[1]));
      } else {
        row.append(r.text.split('\n')[0]);
      }
      row.addEventListener('click', () => {
        beforeJump();
        void openProjectFile(file.path, r);
      });
      list.append(row);
    }
    left -= file.rows.length;
  }
  list.scrollTop = scroll;
}

export function renderCodePanel(el: HTMLElement): void {
  if (container !== el) el.addEventListener('pointerdown', onPress);
  container = el;
  render();
}
