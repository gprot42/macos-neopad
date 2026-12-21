/**
 * A small notice in the corner of the window with a few buttons, for things
 * that should not interrupt: an update, a question about the open folder.
 * One per `id`; showing it again replaces it.
 */

export interface NoticeButton {
  label: string;
  onClick: () => void;
  primary?: boolean;
}

export interface NoticeOptions {
  id: string;
  title: string;
  message?: string;
  buttons?: NoticeButton[];
  /** Called when the × is used; omit it for a notice that cannot be dismissed. */
  onDismiss?: () => void;
}

function stack(): HTMLElement {
  let el = document.getElementById('notice-stack');
  if (!el) {
    el = document.createElement('div');
    el.id = 'notice-stack';
    document.body.appendChild(el);
  }
  return el;
}

function find(id: string): HTMLElement | null {
  return stack().querySelector<HTMLElement>(`[data-notice="${CSS.escape(id)}"]`);
}

export function hideNotice(id: string): void {
  find(id)?.remove();
}

export function showNotice(options: NoticeOptions): void {
  const box = document.createElement('div');
  box.className = 'notice';
  box.dataset.notice = options.id;
  box.setAttribute('role', 'status');
  const title = document.createElement('div');
  title.className = 'notice-title';
  title.textContent = options.title;
  box.appendChild(title);
  if (options.message) {
    const message = document.createElement('div');
    message.className = 'notice-message';
    message.textContent = options.message;
    box.appendChild(message);
  }
  if (options.onDismiss) {
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'notice-close';
    close.textContent = '×';
    close.title = 'Dismiss';
    close.addEventListener('click', () => {
      box.remove();
      options.onDismiss!();
    });
    box.appendChild(close);
  }
  if (options.buttons?.length) {
    const row = document.createElement('div');
    row.className = 'notice-buttons';
    for (const b of options.buttons) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = b.label;
      if (b.primary) btn.className = 'primary';
      btn.addEventListener('click', () => {
        box.remove();
        b.onClick();
      });
      row.appendChild(btn);
    }
    box.appendChild(row);
  }
  const old = find(options.id);
  if (old) old.replaceWith(box);
  else stack().appendChild(box);
}
