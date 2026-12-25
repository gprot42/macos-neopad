import { isNeoFile } from '../crypto/crypto-manager';
import { lockManager } from '../crypto/lock-manager';
import { getTabs, setActive, type Tab } from '../tabs/tab-store';
import { setEditorModel } from '../editor/editor-manager';
import { choose } from '../utils/dialogs';
import { saveFile } from './file-ops';

/**
 * Unsaved text in encrypted files and locked tabs is never kept between
 * launches, as other text is: that would store it unencrypted. So it is the
 * one thing to ask about before NeoPad quits or restarts.
 */

/** Tabs whose edits the user agreed to lose, as they were at that moment. */
const discarded = new Map<string, number>();

export function unsavedEncryptedTabs(): Tab[] {
  return getTabs().filter(
    (t) => t.isDirty && !t.hex && ((!!t.filePath && isNeoFile(t.filePath)) || lockManager.isLocked(t.id)) && discarded.get(t.id) !== t.model.getAlternativeVersionId(),
  );
}

/** Nothing came of it after all: ask again next time. */
export function forgetDiscarded(): void {
  discarded.clear();
}

/**
 * Have unsaved encrypted files saved, or the user's word that their changes
 * can go. False if NeoPad should stay open. `verb`: "Quit" or "Restart".
 */
export async function settleEncryptedTabs(verb: string): Promise<boolean> {
  const tabs = unsavedEncryptedTabs();
  if (!tabs.length) return true;
  const one = tabs.length === 1;
  const answer = await choose({
    title: one ? `Save changes to “${tabs[0].title}”?` : `Save changes to ${tabs.length} encrypted or locked tabs?`,
    message:
      `${one ? '' : `${tabs.map((t) => t.title).join(', ')}\n\n`}` +
      'NeoPad does not keep the unsaved text of encrypted files and locked tabs, because that would store it unencrypted. Without saving, these changes are lost.',
    buttons: [
      { label: 'Cancel', value: 'cancel' },
      { label: `${verb} Without Saving`, value: 'discard', danger: true },
      { label: 'Save', value: 'save', primary: true },
    ],
  });
  if (answer === 'discard') {
    for (const t of tabs) discarded.set(t.id, t.model.getAlternativeVersionId());
    return true;
  }
  if (answer !== 'save') return false;
  for (const tab of tabs) {
    // So that a password prompt has its file behind it.
    setActive(tab.id);
    setEditorModel(tab.model);
    if (lockManager.isLocked(tab.id)) {
      await (window as unknown as { __unlockTabById?: (id: string) => Promise<void> }).__unlockTabById?.(tab.id);
      if (lockManager.isLocked(tab.id)) return false;
    }
    if (!(await saveFile(tab))) return false;
  }
  // Typed while saving?
  return !unsavedEncryptedTabs().length || settleEncryptedTabs(verb);
}
