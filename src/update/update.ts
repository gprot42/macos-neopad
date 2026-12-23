import { invoke, isTauri } from '@tauri-apps/api/core';
import { forgetDiscarded, settleEncryptedTabs } from '../file/quit-check';
import { settingsStore } from '../settings/settings-store';
import { hideNotice, showNotice } from '../utils/notice';
import { log } from '../utils/logger';

/**
 * Updates: Check for Updates… and, if the user agreed to it, a look at GitHub
 * once a day. Downloading and checking the signature is done in Rust
 * (src-tauri/src/update.rs); nothing is installed without a click.
 */

interface UpdateInfo {
  version: string;
  notes: string;
  size: number;
}

const NOTICE = 'update';
const LAST_CHECK_KEY = 'neopad-update-checked';
const DAY_MS = 24 * 60 * 60 * 1000;
const POLL_MS = 60 * 60 * 1000;
/** Let the window settle before asking or checking. */
const START_DELAY_MS = 8000;

let busy = false;
/** Whether the notice showing is the question about daily checks. */
let asking = false;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function openPage(): void {
  invoke('update_open_page').catch((err) => alert(errorText(err)));
}

function failed(title: string, err: unknown): void {
  log.error('update:', errorText(err));
  showNotice({
    id: NOTICE,
    title,
    message: errorText(err),
    buttons: [{ label: 'Open Releases Page', onClick: openPage }],
    onDismiss: () => {},
  });
}

/** The release notes as a few plain lines. */
function summary(notes: string): string {
  const lines = notes
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => /^[-*] /.test(l))
    // Each entry starts with what it is, in bold; the rest is detail.
    .map((l) => `• ${(l.match(/\*\*(.+?)\*\*/)?.[1] ?? l.slice(2).slice(0, 80)).replace(/[:.]$/, '')}`);
  const shown = lines.slice(0, 6);
  if (lines.length > shown.length) shown.push(`and ${lines.length - shown.length} more`);
  return shown.join('\n');
}

async function download(): Promise<void> {
  if (busy) return;
  busy = true;
  showNotice({ id: NOTICE, title: 'Downloading the update…', message: 'You can keep working.' });
  try {
    offerRestart(await invoke<string>('update_download'));
  } catch (err) {
    failed('The update could not be downloaded', err);
  } finally {
    busy = false;
  }
}

function offerRestart(version: string): void {
  showNotice({
    id: NOTICE,
    title: `NeoPad ${version} is ready`,
    message: 'NeoPad will restart. Your tabs, unsaved text included, come back as they are.',
    buttons: [
      { label: 'Restart Now', primary: true, onClick: () => void install(version) },
      { label: 'Later', onClick: () => {} },
    ],
    onDismiss: () => {},
  });
}

async function install(version: string): Promise<void> {
  // The one kind of text that does not come back.
  if (!(await settleEncryptedTabs('Restart'))) {
    offerRestart(version);
    return;
  }
  showNotice({ id: NOTICE, title: 'Installing the update…' });
  try {
    await invoke('update_install');
  } catch (err) {
    forgetDiscarded();
    failed('The update could not be installed', err);
  }
}

function offer(info: UpdateInfo): void {
  showNotice({
    id: NOTICE,
    title: `NeoPad ${info.version} is available`,
    message: `You have ${__APP_VERSION__}.${summary(info.notes) ? `\n${summary(info.notes)}` : ''}`,
    buttons: [
      { label: 'Download', primary: true, onClick: () => void download() },
      { label: 'What’s New', onClick: () => { openPage(); offer(info); } },
      { label: 'Skip This Version', onClick: () => settingsStore.update({ skippedUpdate: info.version }) },
    ],
    onDismiss: () => {},
  });
}

/** NeoPad → Check for Updates…: always answers, even if there is nothing new. */
export async function checkForUpdates(): Promise<void> {
  if (busy) return;
  busy = true;
  asking = false;
  showNotice({ id: NOTICE, title: 'Checking for updates…' });
  try {
    const info = await invoke<UpdateInfo | null>('update_check');
    localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
    if (info) offer(info);
    else showNotice({ id: NOTICE, title: 'NeoPad is up to date', message: `Version ${__APP_VERSION__} is the newest.`, buttons: [{ label: 'OK', onClick: () => {} }] });
  } catch (err) {
    failed('Could not check for updates', err);
  } finally {
    busy = false;
  }
}

/** The daily look. Silent unless there is something new. */
async function checkQuietly(): Promise<void> {
  if (busy || settingsStore.get().updateCheck !== 'on') return;
  const last = Number(localStorage.getItem(LAST_CHECK_KEY)) || 0;
  if (Date.now() - last < DAY_MS && Date.now() >= last) return;
  busy = true;
  try {
    const info = await invoke<UpdateInfo | null>('update_check');
    localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
    if (info && info.version !== settingsStore.get().skippedUpdate) offer(info);
  } catch (err) {
    // Offline, most likely; the next hour is soon enough.
    log.info('update: check failed:', errorText(err));
  } finally {
    busy = false;
  }
}

function askOnce(): void {
  asking = true;
  showNotice({
    id: NOTICE,
    title: 'Check for updates automatically?',
    message: 'NeoPad can ask GitHub once a day whether there is a new version. Nothing about you or your files is sent, and nothing is installed without asking. You can change this in Settings.',
    buttons: [
      {
        label: 'Check Daily',
        primary: true,
        onClick: () => {
          asking = false;
          settingsStore.update({ updateCheck: 'on' });
          void checkQuietly();
        },
      },
      { label: 'Don’t Check', onClick: () => { asking = false; settingsStore.update({ updateCheck: 'off' }); } },
    ],
  });
}

export function initUpdates(): void {
  if (!isTauri()) return;
  setTimeout(() => {
    if (settingsStore.get().updateCheck === 'ask') askOnce();
    else void checkQuietly();
  }, START_DELAY_MS);
  setInterval(() => void checkQuietly(), POLL_MS);
  // Answering in Settings answers the notice too.
  settingsStore.onChange((s) => {
    if (!asking || s.updateCheck === 'ask') return;
    asking = false;
    hideNotice(NOTICE);
  });
}
