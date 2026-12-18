import { invoke } from '@tauri-apps/api/core';
import { addTab, setTabEncoding, setTabTitle } from '../tabs/tab-store';
import { setEditorModel, getEditor } from '../editor/editor-manager';
import { detectLanguage } from '../editor/languages';
import { log } from '../utils/logger';

/**
 * NeoPad → Open URL…: download a text file from a web address into a new
 * tab. The tab has no file behind it — it is a copy, named after the address,
 * and saving it asks where to put it.
 */

interface FetchedText {
  name: string;
  url: string;
  text: string;
  encoding: string;
  bom: boolean;
}

/** Download `url` and show it in a new tab. Throws with a message on failure. */
export async function openUrl(url: string): Promise<void> {
  const fetched = await invoke<FetchedText>('fetch_url', { url });
  log.info('open-url: fetched', fetched.url, fetched.text.length, 'chars as', fetched.encoding);
  const tab = addTab(null, fetched.text, detectLanguage(fetched.name));
  setTabTitle(tab.id, fetched.name);
  setTabEncoding(tab.id, fetched.encoding, fetched.bom);
  setEditorModel(tab.model);
  getEditor()?.focus();
}

let dialogOpen = false;

export function showOpenUrlDialog(): void {
  if (dialogOpen) return;
  dialogOpen = true;

  const overlay = document.createElement('div');
  overlay.id = 'remote-dialog-overlay';
  const box = document.createElement('div');
  box.className = 'remote-dialog-box';
  const title = document.createElement('h3');
  title.textContent = 'Open URL';
  const message = document.createElement('p');
  message.className = 'remote-dialog-message';
  message.textContent =
    'Opens a copy of a text file from the web in a new tab. A link to a file on GitHub or GitLab works as it is.';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'https://…';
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
  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'primary';
  openBtn.textContent = 'Open';
  actions.append(cancelBtn, openBtn);
  box.append(title, message, input, error, actions);
  overlay.appendChild(box);

  let busy = false;
  const close = (): void => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    dialogOpen = false;
  };
  const submit = async (): Promise<void> => {
    const url = input.value.trim();
    if (busy) return;
    if (!url) {
      input.focus();
      return;
    }
    busy = true;
    error.textContent = '';
    openBtn.textContent = 'Opening…';
    openBtn.disabled = true;
    try {
      await openUrl(url);
      close();
    } catch (err) {
      // Stay open so the address can be corrected.
      error.textContent = err instanceof Error ? err.message : String(err);
      openBtn.textContent = 'Open';
      openBtn.disabled = false;
      busy = false;
      input.focus();
    }
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && e.target === input) {
      e.preventDefault();
      void submit();
    }
  };
  document.addEventListener('keydown', onKey, true);
  cancelBtn.addEventListener('click', close);
  openBtn.addEventListener('click', () => void submit());
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });

  document.body.appendChild(overlay);
  requestAnimationFrame(() => input.focus());
}
