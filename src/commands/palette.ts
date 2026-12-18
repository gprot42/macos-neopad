/**
 * The command palette (⇧⌘P): every command in one list, filtered as you type.
 */

export interface Command {
  title: string;
  /** Shown at the right, e.g. `⇧⌘F`. */
  shortcut?: string;
  run: () => void;
  /** Leave out of the list for now (e.g. needs an open folder). */
  hidden?: () => boolean;
}

const MAX_SHOWN = 60;
let overlay: HTMLElement | null = null;
let source: () => Command[] = () => [];
/** Titles of commands run from the palette, most recent first. */
const recent: string[] = [];

export function setCommandSource(fn: () => Command[]): void {
  source = fn;
}

/** How well `title` matches `query` (both lower-case), or null if it does not. */
export function scoreCommand(query: string, title: string): number | null {
  if (!query) return 0;
  const at = title.indexOf(query);
  if (at !== -1) return 1000 - at * 2 - title.length * 0.1 + (at === 0 || ' :'.includes(title[at - 1]) ? 50 : 0);
  // Otherwise the letters in order, better at the start of words.
  let total = 100;
  let from = 0;
  let last = -2;
  for (const ch of query) {
    if (ch === ' ') continue;
    const i = title.indexOf(ch, from);
    if (i === -1) return null;
    if (i === last + 1) total += 5;
    if (i === 0 || ' :(-'.includes(title[i - 1])) total += 10;
    last = i;
    from = i + 1;
  }
  return total - title.length * 0.1;
}

function close(): void {
  overlay?.remove();
  overlay = null;
}

export function openCommandPalette(): void {
  if (overlay) {
    close();
    return;
  }
  // Go to File shares the look, and the screen.
  document.getElementById('quick-open-overlay')?.remove();
  const commands = source().filter((c) => !c.hidden?.());

  const mine = document.createElement('div');
  overlay = mine;
  mine.id = 'quick-open-overlay';
  mine.classList.add('command-palette');
  const box = document.createElement('div');
  box.className = 'quick-open-box';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Type a command…';
  input.spellcheck = false;
  const list = document.createElement('div');
  list.className = 'quick-open-list';
  box.append(input, list);
  mine.appendChild(box);
  mine.addEventListener('mousedown', (e) => {
    if (e.target === mine) close();
  });
  document.body.appendChild(mine);

  let shown: Command[] = [];
  let selected = 0;

  const matches = (): Command[] => {
    const q = input.value.trim().toLowerCase();
    if (!q) {
      // Recently used first, then the rest in their own order.
      const rank = (c: Command): number => {
        const i = recent.indexOf(c.title);
        return i === -1 ? recent.length : i;
      };
      return [...commands].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_SHOWN);
    }
    const scored: { c: Command; s: number }[] = [];
    for (const c of commands) {
      const s = scoreCommand(q, c.title.toLowerCase());
      if (s !== null) scored.push({ c, s });
    }
    scored.sort((a, b) => b.s - a.s || a.c.title.localeCompare(b.c.title));
    return scored.slice(0, MAX_SHOWN).map((m) => m.c);
  };

  const choose = (i: number): void => {
    const command = shown[i];
    if (!command) return;
    close();
    const at = recent.indexOf(command.title);
    if (at !== -1) recent.splice(at, 1);
    recent.unshift(command.title);
    recent.length = Math.min(recent.length, 8);
    // After the palette has gone, so a command that opens a dialog or
    // focuses the editor is not fighting it.
    setTimeout(() => command.run(), 0);
  };

  const render = (): void => {
    shown = matches();
    selected = Math.min(selected, Math.max(0, shown.length - 1));
    list.replaceChildren();
    if (shown.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'quick-open-empty';
      empty.textContent = 'No matching commands';
      list.appendChild(empty);
      return;
    }
    shown.forEach((command, i) => {
      const item = document.createElement('div');
      item.className = `quick-open-item${i === selected ? ' selected' : ''}`;
      const name = document.createElement('span');
      name.className = 'quick-open-name';
      name.textContent = command.title;
      const key = document.createElement('span');
      key.className = 'quick-open-key';
      key.textContent = command.shortcut ?? '';
      item.append(name, key);
      item.addEventListener('mousedown', (e) => {
        e.preventDefault();
        choose(i);
      });
      list.appendChild(item);
    });
    list.children[selected]?.scrollIntoView({ block: 'nearest' });
  };

  input.addEventListener('input', () => {
    selected = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      close();
    } else if (e.key === 'Enter') {
      choose(selected);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (shown.length === 0) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      selected = (selected + step + shown.length) % shown.length;
      render();
    }
  });
  render();
  input.focus();
}
