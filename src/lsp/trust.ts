/**
 * Folders in which language servers may run. A server can run a project's own
 * code (rust-analyzer runs build scripts), so each folder is asked about once.
 */

const KEY = 'neopad-lsp-folders';
const listeners: (() => void)[] = [];

type Choice = 'yes' | 'no';

function load(): Record<string, Choice> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, Choice>;
  } catch {
    return {};
  }
}

export function folderChoice(root: string): Choice | null {
  const choices = load();
  return Object.prototype.hasOwnProperty.call(choices, root) ? choices[root] : null;
}

export function setFolderChoice(root: string, choice: Choice): void {
  localStorage.setItem(KEY, JSON.stringify({ ...load(), [root]: choice }));
  listeners.forEach((fn) => fn());
}

export function forgetFolderChoices(): void {
  localStorage.removeItem(KEY);
  listeners.forEach((fn) => fn());
}

export function onFolderChoice(fn: () => void): void {
  listeners.push(fn);
}
