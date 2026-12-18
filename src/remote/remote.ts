import { invoke } from '@tauri-apps/api/core';
import { openFileByPath } from '../file/file-ops';
import { setProjectRoot } from '../project/project';
import { showTerminal, terminalSession } from '../terminal/terminal-panel';
import { log } from '../utils/logger';
import { pathOnHost, remoteBase, remoteHostLabel } from './paths';

/**
 * Opening folders and files on other machines over SSH.
 *
 * NeoPad uses the Mac's own `ssh`, so hosts, keys and jump hosts come from
 * `~/.ssh/config` and the agent. A host that needs a password, a key
 * passphrase or a host-key confirmation is signed in to once in the terminal
 * panel; the file tree and editor then share that connection.
 */

const RECENT_KEY = 'neopad-remote-recent';
const MAX_RECENT = 8;
/** How long to wait for a sign-in in the terminal. */
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const LOGIN_POLL_MS = 1000;

interface Resolved {
  url: string;
  isDir: boolean;
}

interface ConnectResult {
  resolved: Resolved | null;
  needsLogin: boolean;
  error: string | null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ── What the user typed → ssh:// URL ────────────────────────────────────────

/**
 * Build an `ssh://` URL from a host field and a path field. The host field
 * also takes a whole address: `ssh://host/path`, `user@host:/path` (as scp
 * writes it) or `host:2222`. Returns null if there is no usable host.
 */
export function buildRemoteUrl(hostField: string, pathField: string): string | null {
  let host = hostField.trim();
  let path = pathField.trim();
  if (host.startsWith('ssh://')) {
    const rest = host.slice(6);
    const slash = rest.indexOf('/');
    if (slash !== -1) {
      if (!path) path = rest.slice(slash);
      host = rest.slice(0, slash);
    } else {
      host = rest;
    }
  } else {
    const colon = host.indexOf(':');
    // `host:path`, unless what follows the colon is a port number.
    if (colon !== -1 && !/^\d+$/.test(host.slice(colon + 1))) {
      if (!path) path = host.slice(colon + 1);
      host = host.slice(0, colon);
    }
  }
  if (!/^([A-Za-z0-9._+-]+@)?[A-Za-z0-9._-]+(:\d+)?$/.test(host) || /(^|@)-/.test(host)) return null;
  if (!path) return `ssh://${host}`;
  // Anything not absolute is taken from the home folder.
  if (path === '~') return `ssh://${host}/~`;
  if (path.startsWith('~/')) return `ssh://${host}/${path}`;
  if (!path.startsWith('/')) return `ssh://${host}/~/${path}`;
  return `ssh://${host}${path}`;
}

// ── Recent places ───────────────────────────────────────────────────────────

function loadRecent(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((u) => typeof u === 'string') : [];
  } catch {
    return [];
  }
}

function rememberRecent(url: string): void {
  const list = [url, ...loadRecent().filter((u) => u !== url)].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(list));
  } catch {
    // Storage full or unavailable
  }
}

// ── Connecting ──────────────────────────────────────────────────────────────

let notice: HTMLElement | null = null;

function showNotice(text: string, onCancel: () => void): void {
  hideNotice();
  notice = document.createElement('div');
  notice.className = 'remote-notice';
  const label = document.createElement('span');
  label.textContent = text;
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', onCancel);
  notice.append(label, cancel);
  document.body.appendChild(notice);
}

function hideNotice(): void {
  notice?.remove();
  notice = null;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let connecting = false;

/**
 * Connect to the host of `url` and find out what its path is. If the host
 * will not let NeoPad in without asking something, a shell on it is opened
 * in the terminal panel for the user to sign in, and this waits for that.
 * Resolves to null (after telling the user why) if it does not work out.
 */
export async function connectRemote(url: string): Promise<Resolved | null> {
  if (connecting) return null;
  connecting = true;
  try {
    let result = await invoke<ConnectResult>('remote_connect', { url });
    if (result.resolved) return result.resolved;
    if (!result.needsLogin) {
      alert(result.error ?? 'Could not open the remote folder.');
      return null;
    }

    const host = remoteBase(url)!;
    const label = remoteHostLabel(url);
    log.info('remote: sign-in needed for', label, '-', result.error);
    let cancelled = false;
    showNotice(`Sign in to ${label} in the terminal below. NeoPad carries on once you are connected.`, () => {
      cancelled = true;
    });
    await showTerminal({ remote: host });

    const deadline = Date.now() + LOGIN_TIMEOUT_MS;
    let connected = false;
    while (!cancelled && Date.now() < deadline) {
      await sleep(LOGIN_POLL_MS);
      // Looks at the local connection socket only; nothing is sent to the
      // host, so waiting does not rack up failed sign-ins there.
      connected = await invoke<boolean>('remote_is_connected', { url }).catch(() => false);
      if (connected) break;
      const session = terminalSession();
      if (!session.live || session.remote !== host) break; // ssh gave up, or the panel was closed
    }
    hideNotice();
    if (cancelled) return null;
    if (!connected) {
      alert(`Could not connect to ${label}.\n\n${result.error ?? ''}`.trim());
      return null;
    }
    result = await invoke<ConnectResult>('remote_connect', { url });
    if (result.resolved) return result.resolved;
    alert(result.error ?? 'Could not open the remote folder.');
    return null;
  } catch (err) {
    hideNotice();
    log.error('remote: connect failed:', errorText(err));
    alert(errorText(err));
    return null;
  } finally {
    connecting = false;
  }
}

/** Connect to `url`, then open it: a folder in the sidebar, a file in a tab. */
export async function openRemote(url: string): Promise<boolean> {
  const resolved = await connectRemote(url);
  if (!resolved) return false;
  rememberRecent(resolved.url);
  if (resolved.isDir) {
    if (!(await setProjectRoot(resolved.url))) {
      alert(`Could not open ${pathOnHost(resolved.url)} on ${remoteHostLabel(resolved.url)}.`);
      return false;
    }
  } else {
    await openFileByPath(resolved.url);
  }
  return true;
}

// ── The "Open Remote Folder" dialog ─────────────────────────────────────────

let dialogOpen = false;

/** Ask for a host and a folder (or file) on it, and open that. */
export async function showOpenRemoteDialog(): Promise<void> {
  if (dialogOpen) return;
  dialogOpen = true;

  const hosts = await invoke<string[]>('remote_hosts').catch(() => [] as string[]);
  const recent = loadRecent();

  const overlay = document.createElement('div');
  overlay.id = 'remote-dialog-overlay';
  const box = document.createElement('div');
  box.className = 'remote-dialog-box';

  const title = document.createElement('h3');
  title.textContent = 'Open Remote Folder';
  const message = document.createElement('p');
  message.className = 'remote-dialog-message';
  message.textContent =
    'Connects over SSH using your keys and ~/.ssh/config. If the host asks for a password, you type it in the terminal panel.';

  const hostInput = document.createElement('input');
  hostInput.type = 'text';
  hostInput.placeholder = 'Host — name from ~/.ssh/config, or user@host';
  hostInput.spellcheck = false;
  hostInput.autocapitalize = 'off';
  hostInput.setAttribute('autocorrect', 'off');
  hostInput.setAttribute('list', 'remote-dialog-hosts');
  const hostList = document.createElement('datalist');
  hostList.id = 'remote-dialog-hosts';
  const known = new Set<string>(hosts);
  for (const url of recent) known.add(remoteHostLabel(url));
  for (const name of known) {
    const option = document.createElement('option');
    option.value = name;
    hostList.appendChild(option);
  }

  const pathInput = document.createElement('input');
  pathInput.type = 'text';
  pathInput.placeholder = 'Folder or file — empty for the home folder';
  pathInput.spellcheck = false;
  pathInput.autocapitalize = 'off';
  pathInput.setAttribute('autocorrect', 'off');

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
  openBtn.textContent = 'Connect';
  actions.append(cancelBtn, openBtn);

  box.append(title, message, hostInput, hostList, pathInput, error);

  const close = (): void => {
    overlay.remove();
    document.removeEventListener('keydown', onKey, true);
    dialogOpen = false;
  };
  const submit = (url: string | null): void => {
    if (!url) {
      error.textContent = 'Enter a host name, for example myserver or me@example.com.';
      hostInput.focus();
      return;
    }
    close();
    void openRemote(url);
  };

  if (recent.length) {
    const heading = document.createElement('div');
    heading.className = 'remote-dialog-heading';
    heading.textContent = 'Recent';
    const list = document.createElement('div');
    list.className = 'remote-dialog-recent';
    for (const url of recent) {
      const item = document.createElement('button');
      item.type = 'button';
      const host = document.createElement('span');
      host.className = 'remote-recent-host';
      host.textContent = remoteHostLabel(url);
      const path = document.createElement('span');
      path.className = 'remote-recent-path';
      path.textContent = pathOnHost(url);
      item.append(host, path);
      item.title = url;
      item.addEventListener('click', () => submit(url));
      list.appendChild(item);
    }
    box.append(heading, list);
  }
  box.appendChild(actions);
  overlay.appendChild(box);

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && (e.target === hostInput || e.target === pathInput)) {
      e.preventDefault();
      submit(buildRemoteUrl(hostInput.value, pathInput.value));
    }
  };
  document.addEventListener('keydown', onKey, true);
  cancelBtn.addEventListener('click', close);
  openBtn.addEventListener('click', () => submit(buildRemoteUrl(hostInput.value, pathInput.value)));
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) close();
  });

  document.body.appendChild(overlay);
  requestAnimationFrame(() => hostInput.focus());
}
