/**
 * Small in-app dialogs and menus: a one-line text prompt (the webview has no
 * `window.prompt`) and a context menu.
 */

export interface PromptOptions {
  title: string;
  message?: string;
  value?: string;
  placeholder?: string;
  confirmLabel?: string;
  /** Select only the part of `value` before its extension, as Finder does. */
  selectStem?: boolean;
  /** Return a message to refuse a value and keep the dialog open. */
  validate?: (value: string) => string | null;
}

/** Ask for one line of text. Resolves to null if cancelled. */
export function promptText(options: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.id = 'remote-dialog-overlay';
    const box = document.createElement('div');
    box.className = 'remote-dialog-box';
    const title = document.createElement('h3');
    title.textContent = options.title;
    box.appendChild(title);
    if (options.message) {
      const message = document.createElement('p');
      message.className = 'remote-dialog-message';
      message.textContent = options.message;
      box.appendChild(message);
    }
    const input = document.createElement('input');
    input.type = 'text';
    input.value = options.value ?? '';
    input.placeholder = options.placeholder ?? '';
    input.spellcheck = false;
    input.autocapitalize = 'off';
    input.setAttribute('autocorrect', 'off');
    const error = document.createElement('p');
    error.className = 'remote-dialog-error';
    const actions = document.createElement('div');
    actions.className = 'remote-dialog-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = 'Cancel';
    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'primary';
    okBtn.textContent = options.confirmLabel ?? 'OK';
    actions.append(cancelBtn, okBtn);
    box.append(input, error, actions);
    overlay.appendChild(box);

    const finish = (value: string | null): void => {
      overlay.remove();
      document.removeEventListener('keydown', onKey, true);
      resolve(value);
    };
    const submit = (): void => {
      const value = input.value.trim();
      const problem = value ? options.validate?.(value) ?? null : 'Enter a name.';
      if (problem) {
        error.textContent = problem;
        input.focus();
        return;
      }
      finish(value);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        submit();
      }
    };
    document.addEventListener('keydown', onKey, true);
    cancelBtn.addEventListener('click', () => finish(null));
    okBtn.addEventListener('click', submit);
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) finish(null);
    });

    document.body.appendChild(overlay);
    // Not requestAnimationFrame: that does not run while the window is hidden.
    setTimeout(() => {
      input.focus();
      const dot = input.value.lastIndexOf('.');
      if (options.selectStem && dot > 0) input.setSelectionRange(0, dot);
      else input.select();
    }, 0);
  });
}

export interface MenuItem {
  label: string;
  onClick: () => void;
  danger?: boolean;
}

/** Show a context menu at a point. `null` entries are separators. */
export function showContextMenu(x: number, y: number, items: (MenuItem | null)[]): void {
  document.getElementById('tab-context-menu')?.remove();
  const menu = document.createElement('div');
  menu.id = 'tab-context-menu';
  menu.className = 'tab-context-menu';
  for (const entry of items) {
    if (!entry) {
      const sep = document.createElement('div');
      sep.className = 'tab-context-separator';
      menu.appendChild(sep);
      continue;
    }
    const item = document.createElement('div');
    item.className = 'tab-context-item' + (entry.danger ? ' danger' : '');
    item.textContent = entry.label;
    item.addEventListener('click', () => {
      menu.remove();
      entry.onClick();
    });
    menu.appendChild(item);
  }
  document.body.appendChild(menu);
  // Keep it on screen.
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;

  const dismiss = (ev: Event): void => {
    if (ev instanceof KeyboardEvent ? ev.key === 'Escape' : !menu.contains(ev.target as Node)) {
      menu.remove();
      window.removeEventListener('mousedown', dismiss, true);
      window.removeEventListener('keydown', dismiss, true);
    }
  };
  window.addEventListener('mousedown', dismiss, true);
  window.addEventListener('keydown', dismiss, true);
}
