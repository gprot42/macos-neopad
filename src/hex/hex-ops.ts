import { save } from '@tauri-apps/plugin-dialog';
import { addTab, getActiveTab, getTabs, markClean, moveTabToIndex, removeTab, setActive, setTabEncoding, setTabHex, updateTabInfo, type Tab } from '../tabs/tab-store';
import { setEditorModel } from '../editor/editor-manager';
import { detectLanguage } from '../editor/languages';
import { isNeoFile } from '../crypto/crypto-manager';
import { lockManager } from '../crypto/lock-manager';
import { choose } from '../utils/dialogs';
import { applyDiskText, trackSave } from '../file/disk-watch';
import { readText } from '../file/encoding';
import { isDocFile, isDocxFile, isDocxTab, markDocxTab, openFileByPath, readTabFromDisk, saveFile } from '../file/file-ops';
import { log } from '../utils/logger';
import { HexDoc, statFile } from './hex-doc';

/**
 * Showing a tab as bytes and back. A file has one tab, which shows it either
 * way, so that there are never two sets of unsaved changes to it: they are
 * settled before the tab changes over.
 */

/** Text longer than this is not opened without asking. */
const LARGE_TEXT = 100 * 1024 * 1024;

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function show(tab: Tab): void {
  setActive(tab.id);
  setEditorModel(tab.model);
}

/** Open a file as bytes, or show the tab it is open in that way. */
export async function openAsHex(path: string): Promise<void> {
  const open = getTabs().find((t) => t.filePath === path);
  if (open) {
    show(open);
    if (!open.hex) await showAsHex(open);
    return;
  }
  try {
    const doc = new HexDoc(path, await statFile(path), { textLanguage: detectLanguage(path), hasText: false });
    show(addTab(path, '', 'hex', doc));
    log.info('hex: opened', path, doc.size, 'bytes');
  } catch (err) {
    log.error('hex: could not open', path, reason(err));
    alert(`Could not open "${path.split('/').pop()}": ${reason(err)}`);
  }
}

async function showAsHex(tab: Tab): Promise<void> {
  if (!tab.filePath) {
    alert('Save this tab to a file first. The hex view shows the bytes of a file.');
    return;
  }
  if (lockManager.isLocked(tab.id)) {
    alert(`"${tab.title}" is locked. Unlock it first.`);
    return;
  }
  if (tab.isDirty) {
    const answer = await choose({
      title: `Save “${tab.title}” first?`,
      message: 'The hex view shows the bytes of the file, which does not have your latest changes yet.',
      buttons: [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Save and Show', value: 'save', primary: true },
      ],
    });
    if (answer !== 'save' || !(await saveFile(tab)) || tab.isDirty) return;
  }
  try {
    const doc = new HexDoc(tab.filePath, await statFile(tab.filePath), { textLanguage: tab.language, hasText: true });
    // Typed, closed or locked meanwhile.
    if (tab.hex || tab.isDirty || !getTabs().includes(tab) || lockManager.isLocked(tab.id)) return;
    setTabHex(tab.id, doc);
    if (getActiveTab() === tab) setEditorModel(tab.model);
  } catch (err) {
    alert(`Could not show the bytes of "${tab.title}": ${reason(err)}`);
  }
}

async function showAsText(tab: Tab): Promise<void> {
  const doc = tab.hex!;
  const path = tab.filePath!;
  if (doc.isDirty) {
    const answer = await choose({
      title: `Save changes to “${tab.title}” first?`,
      message: 'If you don’t save, the bytes you changed are lost.',
      buttons: [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Don’t Save', value: 'discard', danger: true },
        { label: 'Save', value: 'save', primary: true },
      ],
    });
    if (answer === 'save') {
      if (!(await saveFile(tab)) || doc.isDirty) return;
    } else if (answer !== 'discard') return;
  }
  if (doc.size > LARGE_TEXT) {
    const answer = await choose({
      title: 'Show this large file as text?',
      message: `It is ${Math.round(doc.size / 1024 / 1024).toLocaleString()} MB. NeoPad may become slow or stop responding.`,
      buttons: [
        { label: 'Cancel', value: 'cancel', primary: true },
        { label: 'Show as Text', value: 'show', danger: true },
      ],
    });
    if (answer !== 'show') return;
  }

  const plain = !isNeoFile(path) && !isDocxTab(tab.id) && !isDocxFile(path) && !isDocFile(path);
  if (!plain && !doc.hasText) {
    // Needs a password or converting: opening it does all that.
    const at = getTabs().indexOf(tab);
    removeTab(tab.id);
    await openFileByPath(path);
    let opened = getTabs().find((t) => t.filePath === path);
    if (!opened) {
      await openAsHex(path);
      opened = getTabs().find((t) => t.filePath === path);
    }
    if (opened && at !== -1) moveTabToIndex(opened.id, at);
    return;
  }
  try {
    let text: string;
    let decoded: { encoding: string; bom: boolean } | null = null;
    if (plain) {
      // In the encoding it had, if its bytes still make sense in that.
      let read = doc.hasText ? await readText(path, tab.encoding) : null;
      if (!read || read.lossy) read = await readText(path);
      decoded = read;
      text = read.text;
    } else {
      text = await readTabFromDisk(tab);
    }
    if (tab.hex !== doc || !getTabs().includes(tab)) return;
    if (doc.hasText) {
      if (text !== tab.model.getValue()) applyDiskText(tab, text);
    } else {
      tab.model.setValue(text);
    }
    if (decoded) setTabEncoding(tab.id, decoded.encoding, decoded.bom);
    setTabHex(tab.id, null);
    markClean(tab.id);
    if (getActiveTab() === tab) setEditorModel(tab.model);
  } catch (err) {
    alert(`Could not show "${tab.title}" as text: ${reason(err)}`);
  }
}

let busy = false;

/** View → Toggle Hex View. */
export async function toggleHex(tab: Tab | null = getActiveTab()): Promise<void> {
  if (!tab || busy) return;
  busy = true;
  try {
    show(tab);
    await (tab.hex ? showAsText(tab) : showAsHex(tab));
  } finally {
    busy = false;
  }
}

/** Save changed bytes; called by `saveFile` once the tab may be saved. */
export async function saveHex(tab: Tab): Promise<boolean> {
  const doc = tab.hex!;
  if (!doc.isDirty) return true;
  try {
    // Confirmed by now, if the file changed underneath.
    doc.rebase(await statFile(tab.filePath!));
    await trackSave(tab, () => doc.write());
    return true;
  } catch (err) {
    log.error('hex: could not save', tab.filePath, reason(err));
    alert(`Could not save "${tab.title}": ${reason(err)}`);
    return false;
  }
}

/** Save the bytes as another file, which the tab then shows. */
export async function saveHexAs(tab: Tab): Promise<boolean> {
  const doc = tab.hex!;
  const target = await save({ defaultPath: tab.title });
  if (!target) return false;
  if (target === tab.filePath) return saveFile(tab);
  const other = getTabs().find((t) => t.filePath === target);
  if (other) {
    alert(`"${other.title}" is open in another tab. Close that first, or choose another name.`);
    return false;
  }
  try {
    await trackSave(tab, async () => {
      await doc.writeCopy(target);
      const version = await statFile(target);
      // The text the tab had, and its password, are those of the other file.
      const copy = new HexDoc(target, version, {
        textLanguage: detectLanguage(target),
        hasText: false,
      });
      copy.view = { ...doc.view };
      markDocxTab(tab.id, false);
      lockManager.removeTab(tab.id);
      updateTabInfo(tab.id, target);
      setTabHex(tab.id, copy);
      markClean(tab.id);
    });
    if (getActiveTab() === tab) setEditorModel(tab.model);
    return true;
  } catch (err) {
    log.error('hex: could not save as', target, reason(err));
    alert(`Could not save "${target.split('/').pop()}": ${reason(err)}`);
    return false;
  }
}
