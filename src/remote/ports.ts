import { invoke } from '@tauri-apps/api/core';
import { getActiveTab } from '../tabs/tab-store';
import { getProjectRoot } from '../project/project';
import { terminalSession } from '../terminal/terminal-panel';
import { log } from '../utils/logger';
import { remoteBase, remoteHostLabel } from './paths';

/**
 * Port forwarding: make a port on a remote host (a dev server started in the
 * remote terminal, say) reachable on this Mac as `localhost:<port>`.
 *
 * Forwards ride on the SSH connection NeoPad already has to the host, so
 * they exist only while that connection does: with the remote folder or
 * terminal open, and for ten minutes after the last use otherwise.
 */

interface Forward {
  /** `ssh://host[:port]` */
  host: string;
  localPort: number;
  remotePort: number;
}

let forwards: Forward[] = [];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The host a forward would go to: the terminal's, the open folder's, or the front file's. */
function currentHost(): string | null {
  const session = terminalSession();
  return (
    (session.live ? session.remote : null) ??
    remoteBase(getProjectRoot()) ??
    remoteBase(getActiveTab()?.filePath)
  );
}

let dialogOpen = false;

export async function showPortsDialog(): Promise<void> {
  if (dialogOpen) return;
  const host = currentHost();
  if (!host) {
    alert('Port forwarding needs a remote host. Open a remote folder first (NeoPad → Open Remote Folder (SSH)…).');
    return;
  }
  dialogOpen = true;
  const label = remoteHostLabel(host);

  // Forwards go when the connection does; do not list ones that are gone.
  const connected = await invoke<boolean>('remote_is_connected', { url: host }).catch(() => false);
  if (!connected) forwards = forwards.filter((f) => f.host !== host);

  const overlay = document.createElement('div');
  overlay.id = 'remote-dialog-overlay';
  const box = document.createElement('div');
  box.className = 'remote-dialog-box';
  const title = document.createElement('h3');
  title.textContent = `Forward a Port from ${label}`;
  const message = document.createElement('p');
  message.className = 'remote-dialog-message';
  message.textContent = `Makes a port on ${label} reachable on this Mac as localhost — for a web server you started there, for example.`;

  const row = document.createElement('div');
  row.className = 'remote-port-row';
  const input = document.createElement('input');
  input.type = 'text';
  input.inputMode = 'numeric';
  input.placeholder = `Port on ${label}, e.g. 3000`;
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'primary';
  addBtn.textContent = 'Forward';
  row.append(input, addBtn);

  const error = document.createElement('p');
  error.className = 'remote-dialog-error';
  if (!connected) error.textContent = `Not connected to ${label}. Open the remote folder or terminal first.`;

  const list = document.createElement('div');
  list.className = 'remote-port-list';
  const actions = document.createElement('div');
  actions.className = 'remote-dialog-actions';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.textContent = 'Done';
  actions.appendChild(closeBtn);
  box.append(title, message, row, error, list, actions);
  overlay.appendChild(box);

  const renderList = (): void => {
    list.replaceChildren();
    for (const f of forwards.filter((x) => x.host === host)) {
      const item = document.createElement('div');
      item.className = 'remote-port-item';
      const text = document.createElement('span');
      text.className = 'remote-port-text';
      text.textContent = `localhost:${f.localPort}  →  ${label}:${f.remotePort}`;
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.textContent = 'Open in Browser';
      openBtn.addEventListener('click', () => {
        invoke('open_localhost', { port: f.localPort }).catch((e) => (error.textContent = errorText(e)));
      });
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.textContent = 'Stop';
      stopBtn.addEventListener('click', async () => {
        try {
          await invoke('remote_unforward', { url: host, localPort: f.localPort, remotePort: f.remotePort });
        } catch (e) {
          // Already gone with its connection, most likely; drop it either way.
          log.warn('ports: cancel failed:', errorText(e));
        }
        forwards = forwards.filter((x) => x !== f);
        renderList();
      });
      item.append(text, openBtn, stopBtn);
      list.appendChild(item);
    }
  };

  let busy = false;
  const add = async (): Promise<void> => {
    if (busy) return;
    const remotePort = Number(input.value.trim());
    if (!/^\d+$/.test(input.value.trim()) || remotePort < 1 || remotePort > 65535) {
      error.textContent = 'Enter a port number from 1 to 65535.';
      input.focus();
      return;
    }
    const existing = forwards.find((f) => f.host === host && f.remotePort === remotePort);
    if (existing) {
      error.textContent = `Port ${remotePort} is already forwarded, to localhost:${existing.localPort}.`;
      return;
    }
    busy = true;
    error.textContent = '';
    try {
      const localPort = await invoke<number>('remote_forward', { url: host, remotePort });
      forwards.push({ host, localPort, remotePort });
      input.value = '';
      renderList();
    } catch (e) {
      error.textContent = errorText(e);
    }
    busy = false;
    input.focus();
  };

  const close = (): void => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    dialogOpen = false;
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && e.target === input) {
      e.preventDefault();
      void add();
    }
  };
  document.addEventListener('keydown', onKey, true);
  addBtn.addEventListener('click', () => void add());
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });

  renderList();
  document.body.appendChild(overlay);
  requestAnimationFrame(() => input.focus());
}
