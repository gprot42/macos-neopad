import { open, save } from '@tauri-apps/plugin-dialog';
import { readFile, readTextFile, writeFile } from '@tauri-apps/plugin-fs';
import { readText, writeText, type DecodedText, type EncodingChoice } from './encoding';
import { invoke } from '@tauri-apps/api/core';
import mammoth from 'mammoth';
import { log } from '../utils/logger';
import * as docx from 'docx';
import { jsPDF } from 'jspdf';
import {
  addTab,
  getActiveTab,
  markClean,
  updateTabInfo,
  setTabEncoding,
  setActive,
  closeAll,
  removeTab,
  getTabs,
  type Tab,
} from '../tabs/tab-store';
import { setEditorModel, getEditor } from '../editor/editor-manager';
import { detectLanguage } from '../editor/languages';
import { pushRecentlyClosed, popRecentlyClosed } from './recently-closed';
import { encryptText, decryptText, isEncryptedPayload, isNeoFile } from '../crypto/crypto-manager';
import { promptPassword, promptNewPassword } from '../crypto/password-dialog';
import { lockManager } from '../crypto/lock-manager';
import { trackSave, confirmOverwrite } from './disk-watch';
import { choose } from '../utils/dialogs';
import { openAsHex, saveHex, saveHexAs } from '../hex/hex-ops';
import { isRemotePath } from '../remote/paths';
import { settingsStore } from '../settings/settings-store';
import type * as monaco from 'monaco-editor';

// Track which tabs are .docx files so we know to save back as docx
const docxTabs = new Set<string>();

// ---------------------------------------------------------------------------
// .neo encrypted file helpers
// ---------------------------------------------------------------------------

/**
 * Open a .neo file: read raw JSON, prompt for password, decrypt.
 * Returns the plaintext content and the validated password, or throws on
 * cancel / wrong password.
 */
async function openNeoFile(
  filePath: string,
  readFn: () => Promise<string>,
): Promise<{ content: string; password: string }> {
  const raw = await readFn();

  if (!isEncryptedPayload(raw)) {
    // The file has a .neo extension but is not actually encrypted
    // (could be a plain-text .neo created by another tool — open as-is).
    return { content: raw, password: '' };
  }

  let errorMessage: string | undefined;
  while (true) {
    const password = await promptPassword(
      `Enter the password for "${filePath.split('/').pop()}"`,
      { errorMessage },
    );
    if (password === null) throw new Error('Cancelled');

    try {
      const content = await decryptText(raw, password);
      return { content, password };
    } catch {
      errorMessage = 'Wrong password — please try again.';
    }
  }
}

/**
 * Show the "Save encrypted" password dialog (new password + confirm), then
 * encrypt the given content and write it to disk.
 * Returns the chosen password so it can be stored in the lock manager.
 */
async function saveNeoFile(filePath: string, content: string, existingPassword?: string): Promise<string> {
  let password: string;

  if (existingPassword) {
    // Re-use the existing password (Cmd+S on an already-open .neo tab).
    password = existingPassword;
  } else {
    // First save — ask the user to set a password.
    const chosen = await promptNewPassword();
    if (!chosen) throw new Error('Cancelled');
    password = chosen;
  }

  const encrypted = await encryptText(content, password);
  await writeText(filePath, encrypted, 'UTF-8', false);
  return password;
}

export function isDocxFile(path: string): boolean {
  return path.toLowerCase().endsWith('.docx');
}

export function isDocFile(path: string): boolean {
  return path.toLowerCase().endsWith('.doc');
}

export function isDocxTab(tabId: string): boolean {
  return docxTabs.has(tabId);
}

export function markDocxTab(tabId: string, isDocx: boolean): void {
  if (isDocx) {
    docxTabs.add(tabId);
  } else {
    docxTabs.delete(tabId);
  }
}

/** Convert .docx binary to Markdown for editing */
async function readDocxAsMarkdown(filePath: string): Promise<string> {
  log.info('readDocxAsMarkdown:', filePath);
  const bytes = await readFile(filePath);
  log.info('readDocxAsMarkdown: read', bytes.length, 'bytes');
  const result = await mammoth.convertToHtml({ arrayBuffer: bytes.buffer });
  log.info('readDocxAsMarkdown: mammoth HTML length:', result.value.length, 'messages:', result.messages.length);
  if (result.messages.length > 0) {
    log.warn('readDocxAsMarkdown mammoth messages:', JSON.stringify(result.messages));
  }
  if (!result.value || result.value.trim().length === 0) {
    log.warn('readDocxAsMarkdown: mammoth returned EMPTY HTML');
  }
  // Extract embedded images to disk, then convert to Markdown
  const cleanHtml = await extractEmbeddedImages(result.value, filePath);
  log.info('readDocxAsMarkdown: after image extraction, HTML length:', cleanHtml.length);
  const md = htmlToMarkdownLike(cleanHtml);
  log.info('readDocxAsMarkdown: final markdown length:', md.length);
  return md;
}

/** Convert .doc (legacy) to Markdown - mammoth can handle this too */
async function readDocAsMarkdown(filePath: string): Promise<string> {
  log.info('readDocAsMarkdown:', filePath);
  // mammoth supports both .docx and .doc
  const bytes = await readFile(filePath);
  log.info('readDocAsMarkdown: read', bytes.length, 'bytes');
  const result = await mammoth.convertToHtml({ arrayBuffer: bytes.buffer });
  log.info('readDocAsMarkdown: mammoth HTML length:', result.value.length);
  if (result.messages.length > 0) {
    log.warn('readDocAsMarkdown mammoth messages:', JSON.stringify(result.messages));
  }
  const cleanHtml = await extractEmbeddedImages(result.value, filePath);
  const md = htmlToMarkdownLike(cleanHtml);
  log.info('readDocAsMarkdown: final markdown length:', md.length);
  return md;
}

/** Keep embedded base64 images as data URIs so they render in preview.
 *  Optionally also save to disk if the path is writable. */
async function extractEmbeddedImages(html: string, _docPath: string | null): Promise<string> {
  // Keep data URI images as-is — they render directly in the Markdown preview
  // No need to save to disk (which fails on read-only/network volumes)
  return html;
}

/** Simple HTML to Markdown-like conversion for editing */
function htmlToMarkdownLike(html: string): string {
  let md = html;
  
  // Remove HTML comments
  md = md.replace(/<!--[\s\S]*?-->/g, '');
  
  // Convert headers
  md = md.replace(/<h1[^>]*>(.*?)<\/h1>/gi, '# $1\n\n');
  md = md.replace(/<h2[^>]*>(.*?)<\/h2>/gi, '## $1\n\n');
  md = md.replace(/<h3[^>]*>(.*?)<\/h3>/gi, '### $1\n\n');
  md = md.replace(/<h4[^>]*>(.*?)<\/h4>/gi, '#### $1\n\n');
  md = md.replace(/<h5[^>]*>(.*?)<\/h5>/gi, '##### $1\n\n');
  md = md.replace(/<h6[^>]*>(.*?)<\/h6>/gi, '###### $1\n\n');
  
  // Convert bold/strong
  md = md.replace(/<(strong|b)[^>]*>(.*?)<\/(strong|b)>/gi, '**$2**');
  
  // Convert italic/em
  md = md.replace(/<(em|i)[^>]*>(.*?)<\/(em|i)>/gi, '*$2*');
  
  // Convert strikethrough
  md = md.replace(/<s[^>]*>(.*?)<\/s>/gi, '~~$1~~');
  md = md.replace(/<del[^>]*>(.*?)<\/del>/gi, '~~$1~~');
  
  // Convert code
  md = md.replace(/<code[^>]*>(.*?)<\/code>/gi, '`$1`');
  md = md.replace(/<pre[^>]*>(.*?)<\/pre>/gis, '\n```\n$1\n```\n');
  
  // Convert links
  md = md.replace(/<a[^>]+href="([^"]*)"[^>]*>(.*?)<\/a>/gi, '[$2]($1)');
  
  // Convert images
  md = md.replace(/<img[^>]+src="([^"]*)"[^>]*alt="([^"]*)"[^>]*\/?>/gi, '![$2]($1)');
  md = md.replace(/<img[^>]+alt="([^"]*)"[^>]*src="([^"]*)"[^>]*\/?>/gi, '![$1]($2)');
  md = md.replace(/<img[^>]+src="([^"]*)"[^>]*\/?>/gi, '![]($1)');
  
  // Convert unordered lists
  md = md.replace(/<ul[^>]*>([\s\S]*?)<\/ul>/gi, (match, content) => {
    return content.replace(/<li[^>]*>(.*?)<\/li>/gi, '- $1\n') + '\n';
  });
  
  // Convert ordered lists
  let olCounter = 1;
  md = md.replace(/<ol[^>]*>([\s\S]*?)<\/ol>/gi, (match, content) => {
    olCounter = 1;
    return content.replace(/<li[^>]*>(.*?)<\/li>/gi, () => {
      const item = arguments[1];
      return `${olCounter++}. ${item}\n`;
    }) + '\n';
  });
  
  // Convert blockquotes
  md = md.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (match, content) => {
    return content.split('\n').map((line: string) => '> ' + line).join('\n') + '\n\n';
  });
  
  // Convert horizontal rules
  md = md.replace(/<hr[^>]*\/?>/gi, '\n---\n\n');
  
  // Convert line breaks
  md = md.replace(/<br[^>]*\/?>/gi, '\n');
  
  // Convert paragraphs
  md = md.replace(/<p[^>]*>(.*?)<\/p>/gi, '$1\n\n');
  
  // Remove remaining HTML tags
  md = md.replace(/<[^>]+>/g, '');
  
  // Decode HTML entities
  md = md.replace(/&nbsp;/g, ' ');
  md = md.replace(/&amp;/g, '&');
  md = md.replace(/&lt;/g, '<');
  md = md.replace(/&gt;/g, '>');
  md = md.replace(/&quot;/g, '"');
  md = md.replace(/&#39;/g, "'");
  md = md.replace(/&mdash;/g, '—');
  md = md.replace(/&ndash;/g, '–');
  md = md.replace(/&hellip;/g, '...');
  
  // Clean up excessive whitespace
  md = md.replace(/\n{3,}/g, '\n\n');
  md = md.trim();
  
  return md;
}

/** Save content as a PDF file */
async function saveContentAsPdf(filePath: string, content: string): Promise<void> {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const margin = 20;
  const maxWidth = pageWidth - margin * 2;
  const lineHeight = 6;
  let y = margin;

  // Strip markdown syntax for cleaner PDF output
  const lines = content.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();

    // Headings
    const h1 = trimmed.match(/^#\s+(.+)$/);
    const h2 = trimmed.match(/^##\s+(.+)$/);
    const h3 = trimmed.match(/^###\s+(.+)$/);

    if (h1) {
      doc.setFontSize(20);
      doc.setFont('helvetica', 'bold');
    } else if (h2) {
      doc.setFontSize(16);
      doc.setFont('helvetica', 'bold');
    } else if (h3) {
      doc.setFontSize(13);
      doc.setFont('helvetica', 'bold');
    } else {
      doc.setFontSize(11);
      doc.setFont('helvetica', 'normal');
    }

    const text = h1?.[1] ?? h2?.[1] ?? h3?.[1] ?? trimmed;

    // Strip inline markdown: **bold**, *italic*, `code`, [link](url)
    const cleaned = text
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/\*(.+?)\*/g, '$1')
      .replace(/`(.+?)`/g, '$1')
      .replace(/\[(.+?)\]\(.+?\)/g, '$1')
      .replace(/~~(.+?)~~/g, '$1');

    if (cleaned === '' && !trimmed.startsWith('---')) {
      y += lineHeight * 0.5;
      if (y > pageHeight - margin) { doc.addPage(); y = margin; }
      continue;
    }

    // Horizontal rule
    if (/^---+$/.test(trimmed)) {
      doc.setDrawColor(180);
      doc.line(margin, y, pageWidth - margin, y);
      y += lineHeight;
      if (y > pageHeight - margin) { doc.addPage(); y = margin; }
      continue;
    }

    // Word-wrap text
    const wrapped = doc.splitTextToSize(cleaned, maxWidth);
    for (const wline of wrapped) {
      if (y > pageHeight - margin) {
        doc.addPage();
        y = margin;
      }
      doc.text(wline, margin, y);
      y += lineHeight;
    }

    // Extra space after headings
    if (h1 || h2 || h3) {
      y += lineHeight * 0.3;
    }
  }

  const pdfBytes = doc.output('arraybuffer');
  await writeFile(filePath, new Uint8Array(pdfBytes));
}

/** Save Markdown content as .docx file */
async function saveMarkdownAsDocx(filePath: string, markdown: string): Promise<void> {
  // Simple Markdown to docx conversion
  // Parse basic markdown structure
  const lines = markdown.split('\n');
  const children: docx.Paragraph[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      children.push(new docx.Paragraph({ spacing: { after: 200 } }));
      continue;
    }

    // Headers
    const h1Match = trimmed.match(/^#\s+(.+)$/);
    const h2Match = trimmed.match(/^##\s+(.+)$/);
    const h3Match = trimmed.match(/^###\s+(.+)$/);
    const h4Match = trimmed.match(/^####\s+(.+)$/);

    if (h1Match) {
      children.push(new docx.Paragraph({
        text: h1Match[1],
        heading: docx.HeadingLevel.HEADING_1,
        spacing: { after: 200 },
      }));
    } else if (h2Match) {
      children.push(new docx.Paragraph({
        text: h2Match[1],
        heading: docx.HeadingLevel.HEADING_2,
        spacing: { after: 200 },
      }));
    } else if (h3Match) {
      children.push(new docx.Paragraph({
        text: h3Match[1],
        heading: docx.HeadingLevel.HEADING_3,
        spacing: { after: 200 },
      }));
    } else if (h4Match) {
      children.push(new docx.Paragraph({
        text: h4Match[1],
        heading: docx.HeadingLevel.HEADING_4,
        spacing: { after: 200 },
      }));
    } else if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
      // Bullet list
      children.push(new docx.Paragraph({
        text: trimmed.slice(2),
        bullet: { level: 0 },
        spacing: { after: 100 },
      }));
    } else if (/^\d+\.\s/.test(trimmed)) {
      // Numbered list
      const text = trimmed.replace(/^\d+\.\s/, '');
      children.push(new docx.Paragraph({
        text,
        numbering: { reference: 'my-numbering', level: 0 },
        spacing: { after: 100 },
      }));
    } else {
      // Regular paragraph with basic inline formatting
      const parts = parseInlineFormatting(trimmed);
      children.push(new docx.Paragraph({
        children: parts,
        spacing: { after: 200 },
      }));
    }
  }

  const doc = new docx.Document({
    numbering: {
      config: [
        {
          reference: 'my-numbering',
          levels: [
            {
              level: 0,
              format: docx.LevelFormat.DECIMAL,
              text: '%1.',
              alignment: docx.AlignmentType.START,
              style: {
                paragraph: { indent: { left: 720, hanging: 360 } },
              },
            },
          ],
        },
      ],
    },
    sections: [{
      properties: {},
      children,
    }],
  });

  log.info('saveMarkdownAsDocx: generating docx for:', filePath, 'markdown length:', markdown.length);
  try {
    const base64 = await docx.Packer.toBase64String(doc);
    log.info('saveMarkdownAsDocx: base64 length:', base64.length);
    const binary = atob(base64);
    const uint8Array = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      uint8Array[i] = binary.charCodeAt(i);
    }
    // Sanity check: .docx files start with PK\x03\x04 (ZIP magic)
    log.info('saveMarkdownAsDocx: first 4 bytes:', uint8Array[0], uint8Array[1], uint8Array[2], uint8Array[3]);
    if (isRemotePath(filePath)) {
      await invoke('write_file_bytes', { path: filePath, data: base64 });
    } else {
      await writeFile(filePath, uint8Array);
    }
    log.info('saveMarkdownAsDocx: wrote', uint8Array.length, 'bytes');
  } catch (err) {
    log.error('saveMarkdownAsDocx FAILED:', err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/** Parse inline markdown formatting (bold, italic, code, links) */
function parseInlineFormatting(text: string): docx.TextRun[] {
  const runs: docx.TextRun[] = [];
  let remaining = text;

  // Pattern for bold, italic, code, links
  const patterns = [
    { regex: /\*\*([^*]+)\*\*/, type: 'bold' },
    { regex: /__([^_]+)__/, type: 'bold' },
    { regex: /\*([^*]+)\*/, type: 'italic' },
    { regex: /_([^_]+)_/, type: 'italic' },
    { regex: /`([^`]+)`/, type: 'code' },
    { regex: /\[([^\]]+)\]\(([^)]+)\)/, type: 'link' },
  ];

  while (remaining.length > 0) {
    let earliestMatch: { index: number; match: RegExpMatchArray; type: string } | null = null;

    for (const { regex, type } of patterns) {
      const match = remaining.match(regex);
      if (match && match.index !== undefined) {
        if (!earliestMatch || match.index < earliestMatch.index) {
          earliestMatch = { index: match.index, match, type };
        }
      }
    }

    if (earliestMatch) {
      // Add text before the match
      if (earliestMatch.index > 0) {
        runs.push(new docx.TextRun(remaining.slice(0, earliestMatch.index)));
      }

      // Add the formatted text
      const { match, type } = earliestMatch;
      if (type === 'bold') {
        runs.push(new docx.TextRun({ text: match[1], bold: true }));
      } else if (type === 'italic') {
        runs.push(new docx.TextRun({ text: match[1], italics: true }));
      } else if (type === 'code') {
        runs.push(new docx.TextRun({ text: match[1], font: 'Courier New' }));
      } else if (type === 'link') {
        runs.push(new docx.TextRun({ text: match[1], underline: { type: docx.UnderlineType.SINGLE } }));
      }

      remaining = remaining.slice(earliestMatch.index + match[0].length);
    } else {
      // No more formatting, add rest as plain text
      runs.push(new docx.TextRun(remaining));
      break;
    }
  }

  return runs.length > 0 ? runs : [new docx.TextRun(text)];
}

/**
 * Read a tab's file as the editor would show it: .docx/.doc converted to
 * Markdown, .neo decrypted with the tab's password, anything else as text.
 * Used to reload a tab whose file changed on disk; reads through Rust so it
 * also works for files opened from outside the FS scope.
 */
export async function readTabFromDisk(tab: Tab): Promise<string> {
  const filePath = tab.filePath;
  if (!filePath) throw new Error('Tab has no file');

  if (isNeoFile(filePath)) {
    const raw = await invoke<string>('read_file_text', { path: filePath });
    if (!isEncryptedPayload(raw)) return raw;
    const password = lockManager.getPassword(tab.id);
    if (!password) throw new Error('No password for encrypted file');
    return decryptText(raw, password);
  }

  if (isDocxTab(tab.id) || isDocxFile(filePath) || isDocFile(filePath)) {
    const b64 = await invoke<string>('read_file_bytes', { path: filePath });
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const result = await mammoth.convertToHtml({ arrayBuffer: bytes.buffer });
    return htmlToMarkdownLike(await extractEmbeddedImages(result.value, filePath));
  }

  return (await readText(filePath, tab.encoding)).text;
}

export async function newFile(): Promise<void> {
  const tab = addTab();
  setEditorModel(tab.model);
  getEditor()?.focus();
}

/**
 * If `filePath` is already open in a tab, switch to that tab. A second tab
 * would hold its own copy of the text, and saving one would overwrite edits
 * made in the other.
 */
function focusIfOpen(filePath: string): boolean {
  const existing = getTabs().find((t) => t.filePath === filePath);
  if (!existing) return false;
  setActive(existing.id);
  setEditorModel(existing.model);
  return true;
}

/** Read a file as text. One that is not text is opened as bytes: null. */
async function readTextOrShowHex(filePath: string): Promise<DecodedText | null> {
  try {
    return await readText(filePath);
  } catch (err) {
    // As src-tauri/src/encoding.rs puts it.
    if (!String(err).includes('looks like a binary file')) throw err;
    log.info('not text, showing bytes:', filePath);
    await openAsHex(filePath);
    return null;
  }
}

/** Open a file directly by path (used by macOS file association / Send To).
 *  Uses Rust-side file reading to bypass FS scope restrictions. */
export async function openFileByPath(filePath: string): Promise<void> {
  log.info('openFileByPath called:', filePath);
  if (focusIfOpen(filePath)) return;
  try {
    let content: string;
    let lang = detectLanguage(filePath);
    log.info('detected language:', lang, 'isDocx:', isDocxFile(filePath), 'isDoc:', isDocFile(filePath), 'isNeo:', isNeoFile(filePath));

    if (isNeoFile(filePath)) {
      // Read via Rust command (bypasses FS scope) then decrypt
      const raw = await invoke<string>('read_file_text', { path: filePath });
      const { content: decrypted, password } = await openNeoFile(filePath, async () => raw);
      content = decrypted;
      lang = 'plaintext';
      const tab = addTab(filePath, content, lang);
      if (password) lockManager.registerEncryptedTab(tab.id, password);
      setEditorModel(tab.model);
      markClean(tab.id);
      log.info('openFileByPath(.neo) complete for:', filePath);
    } else if (isDocxFile(filePath) || isDocFile(filePath)) {
      // Read binary via Rust command as base64 (bypasses FS scope)
      log.info('invoking read_file_bytes for:', filePath);
      let b64: string;
      try {
        b64 = await invoke<string>('read_file_bytes', { path: filePath });
        log.info('read_file_bytes returned', b64.length, 'base64 chars');
      } catch (readErr) {
        log.error('read_file_bytes FAILED:', readErr);
        throw readErr;
      }

      const binary = atob(b64);
      const uint8 = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        uint8[i] = binary.charCodeAt(i);
      }
      log.info('decoded to', uint8.length, 'bytes, running mammoth...');
      let result;
      try {
        result = await mammoth.convertToHtml({ arrayBuffer: uint8.buffer });
        log.info('mammoth OK, HTML length:', result.value.length, 'messages:', result.messages.length);
        if (result.messages.length > 0) {
          log.warn('mammoth messages:', JSON.stringify(result.messages));
        }
      } catch (mammothErr) {
        log.error('mammoth FAILED:', mammothErr);
        throw mammothErr;
      }
      const cleanedHtml = await extractEmbeddedImages(result.value, filePath);
      content = htmlToMarkdownLike(cleanedHtml);
      log.info('converted to markdown, length:', content.length);
      lang = 'markdown';

      const tab = addTab(filePath, content, lang);
      log.info('tab created:', tab.id, 'title:', tab.title);
      markDocxTab(tab.id, true);
      // Auto-open preview so embedded images render
      const { togglePreview, isPreviewVisible } = await import('../markdown/preview');
      if (!isPreviewVisible()) togglePreview();
      setEditorModel(tab.model);
      markClean(tab.id);
      log.info('openFileByPath complete for:', filePath);
    } else {
      // Read text via Rust command (bypasses FS scope), detecting the encoding
      const decoded = await readTextOrShowHex(filePath);
      if (!decoded) return;
      content = decoded.text;
      log.info('read_text_file returned', content.length, 'chars as', decoded.encoding, decoded.lossy ? '(lossy)' : '');

      const tab = addTab(filePath, content, lang);
      setTabEncoding(tab.id, decoded.encoding, decoded.bom);
      log.info('tab created:', tab.id, 'title:', tab.title);
      setEditorModel(tab.model);
      markClean(tab.id);
      log.info('openFileByPath complete for:', filePath);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg !== 'Cancelled') {
      log.error('openFileByPath FAILED for:', filePath, msg);
      console.error('[NeoPad] Failed to open file:', filePath, err);
      alert(`Could not open "${filePath.split('/').pop()}": ${msg}`);
    }
  }

  getEditor()?.focus();
}

export async function openFile(): Promise<void> {
  const result = await open({
    multiple: true,
    filters: [
      { name: 'All Files', extensions: ['*'] },
      { name: 'Encrypted Neo File', extensions: ['neo'] },
      { name: 'Text Files', extensions: ['txt', 'md', 'json', 'yaml', 'yml', 'toml', 'xml', 'html', 'css', 'js', 'ts', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'h', 'hpp', 'cs', 'php', 'rb', 'swift', 'sql', 'sh'] },
      { name: 'Word Documents', extensions: ['docx', 'doc'] },
    ],
  });

  if (!result) return;

  const paths = Array.isArray(result) ? result : [result];

  for (const filePath of paths) {
    if (typeof filePath !== 'string') continue;
    if (focusIfOpen(filePath)) continue;
    try {
      let content: string;
      let encoding: { encoding: string; bom: boolean } | null = null;
      let lang = detectLanguage(filePath);
      log.info('openFile dialog: opening', filePath, 'lang:', lang);

      if (isNeoFile(filePath)) {
        const { content: decrypted, password } = await openNeoFile(
          filePath,
          () => readTextFile(filePath),
        );
        content = decrypted;
        lang = 'plaintext';
        const tab = addTab(filePath, content, lang);
        if (password) lockManager.registerEncryptedTab(tab.id, password);
        setEditorModel(tab.model);
        markClean(tab.id);
        continue;
      } else if (isDocxFile(filePath)) {
        content = await readDocxAsMarkdown(filePath);
        lang = 'markdown'; // Force markdown mode for editing
      } else if (isDocFile(filePath)) {
        content = await readDocAsMarkdown(filePath);
        lang = 'markdown';
      } else {
        const decoded = await readTextOrShowHex(filePath);
        if (!decoded) continue;
        content = decoded.text;
        encoding = decoded;
      }

      log.info('openFile dialog: content length:', content.length, 'for', filePath);
      const tab = addTab(filePath, content, lang);
      if (encoding) setTabEncoding(tab.id, encoding.encoding, encoding.bom);
      if (isDocxFile(filePath)) {
        markDocxTab(tab.id, true);
        // Auto-open preview so embedded images render
        const { togglePreview, isPreviewVisible } = await import('../markdown/preview');
        if (!isPreviewVisible()) togglePreview();
      }
      setEditorModel(tab.model);
      markClean(tab.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== 'Cancelled') {
        log.error('openFile dialog FAILED for:', filePath, msg);
        console.error('Failed to open file:', err);
        alert(`Could not open "${filePath.split('/').pop()}": ${msg}`);
      }
    }
  }

  getEditor()?.focus();
}

/** Save a tab (the active one by default). Resolves to whether it was saved. */
/**
 * Settings → "on save" tidying: trailing whitespace and the final line
 * break. Done as an ordinary edit, so it can be undone. An automatic save
 * leaves the text alone: tidying the line being typed on would fight the
 * person typing it.
 */
function tidyForSave(tab: Tab, automatic: boolean): void {
  const { trimTrailingWhitespace, insertFinalNewline } = settingsStore.get();
  if (automatic || (!trimTrailingWhitespace && !insertFinalNewline)) return;
  const model = tab.model;
  const edits: { range: monaco.IRange; text: string }[] = [];
  const lines = model.getLineCount();
  // Two trailing spaces are a line break in Markdown: leave those files' line ends alone.
  if (trimTrailingWhitespace && tab.language !== 'markdown') {
    for (let n = 1; n <= lines; n++) {
      const text = model.getLineContent(n);
      const keep = text.replace(/[ \t]+$/, '').length;
      if (keep < text.length) {
        edits.push({ range: { startLineNumber: n, startColumn: keep + 1, endLineNumber: n, endColumn: text.length + 1 }, text: '' });
      }
    }
  }
  if (insertFinalNewline && model.getLineContent(lines) !== '') {
    const end = model.getLineMaxColumn(lines);
    edits.push({ range: { startLineNumber: lines, startColumn: end, endLineNumber: lines, endColumn: end }, text: model.getEOL() });
  }
  if (edits.length) model.pushEditOperations(null, edits, () => null);
}

export async function saveFile(target?: Tab, automatic = false): Promise<boolean> {
  const tab = target ?? getActiveTab();
  if (!tab) return false;

  if (lockManager.isLocked(tab.id)) {
    // The editor is empty while a tab is locked: saving would empty the file.
    alert(`"${tab.title}" is locked. Unlock it before saving.`);
    return false;
  }
  if (tab.filePath) {
    const filePath = tab.filePath;
    if (!(await confirmOverwrite(tab))) return false;
    if (tab.hex) return saveHex(tab);
    try {
      await trackSave(tab, async () => {
        if (isNeoFile(filePath)) {
          const existingPassword = lockManager.getPassword(tab.id);
          const password = await saveNeoFile(filePath, tab.model.getValue(), existingPassword ?? undefined);
          // Register/refresh the password in the lock manager
          if (lockManager.isEncryptedTab(tab.id)) {
            lockManager.updatePassword(tab.id, password);
          } else {
            lockManager.registerEncryptedTab(tab.id, password);
          }
          markClean(tab.id);
        } else if (isDocxTab(tab.id) || isDocxFile(filePath)) {
          await saveMarkdownAsDocx(filePath, tab.model.getValue());
          markClean(tab.id);
        } else {
          tidyForSave(tab, automatic);
          await writeText(filePath, tab.model.getValue(), tab.encoding, tab.bom);
          markClean(tab.id);
        }
      });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg !== 'Cancelled') {
        console.error('Failed to save file:', err);
        alert(`Could not save "${tab.title}": ${msg}`);
      }
      return false;
    }
  }
  return saveFileAs(tab);
}

/** Show a format picker dialog and return the chosen format, or null if cancelled */
function showFormatPicker(): Promise<{ name: string; ext: string } | null> {
  return new Promise((resolve) => {
    const formats = [
      { name: 'Encrypted Neo File', ext: 'neo' },
      { name: 'CSV', ext: 'csv' },
      { name: 'HTML', ext: 'html' },
      { name: 'JSON', ext: 'json' },
      { name: 'Markdown', ext: 'md' },
      { name: 'PDF', ext: 'pdf' },
      { name: 'Text File', ext: 'txt' },
      { name: 'Word Document', ext: 'docx' },
      { name: 'YAML', ext: 'yaml' },
    ];

    const overlay = document.createElement('div');
    overlay.id = 'format-picker-overlay';
    overlay.innerHTML = `
      <div class="format-picker-box">
        <h3>Save As — Choose Format</h3>
        <div class="format-picker-list">
          ${formats.map(f => `
            <button class="format-picker-btn" data-ext="${f.ext}">
              <span class="format-ext">.${f.ext}</span>
              <span class="format-name">${f.name}</span>
            </button>
          `).join('')}
        </div>
        <button class="format-picker-cancel">Cancel</button>
      </div>
    `;

    overlay.querySelector('.format-picker-cancel')!.addEventListener('click', () => {
      overlay.remove();
      resolve(null);
    });
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) { overlay.remove(); resolve(null); }
    });
    overlay.querySelectorAll('.format-picker-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const ext = (btn as HTMLElement).dataset.ext!;
        const fmt = formats.find(f => f.ext === ext)!;
        overlay.remove();
        resolve(fmt);
      });
    });

    document.body.appendChild(overlay);
  });
}

export async function saveFileAs(target?: Tab): Promise<boolean> {
  const tab = target ?? getActiveTab();
  if (!tab) return false;

  if (tab.hex) return saveHexAs(tab);

  const format = await showFormatPicker();
  if (!format) return false;

  // PDF: generate and save a PDF file
  if (format.ext === 'pdf') {
    const baseName = (tab.title || 'Untitled').replace(/\.[^.]+$/, '');
    const defaultName = `${baseName}.pdf`;
    const filePath = await save({
      defaultPath: defaultName,
      filters: [
        { name: 'PDF', extensions: ['pdf'] },
      ],
    });
    if (!filePath) return false;
    try {
      await trackSave(tab, async () => {
        await saveContentAsPdf(filePath, tab.model.getValue());
        log.info('Saved PDF:', filePath);
        updateTabInfo(tab.id, filePath, tab.language);
        markClean(tab.id);
      });
      return true;
    } catch (err) {
      log.error('Failed to save PDF:', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  // Suggest a filename based on current tab title
  const baseName = (tab.title || 'Untitled').replace(/\.[^.]+$/, '');
  const defaultName = `${baseName}.${format.ext}`;

  const filePath = await save({
    defaultPath: defaultName,
    filters: [
      { name: format.name, extensions: [format.ext] },
      { name: 'All Files', extensions: ['*'] },
    ],
  });

  if (!filePath) return false;

  try {
    await trackSave(tab, async () => {
      if (isNeoFile(filePath) || format.ext === 'neo') {
        // Encrypted save — prompt for a new password
        const password = await saveNeoFile(filePath, tab.model.getValue());
        lockManager.registerEncryptedTab(tab.id, password);
        updateTabInfo(tab.id, filePath, 'plaintext');
        markClean(tab.id);
      } else if (isDocxFile(filePath) || format.ext === 'docx') {
        await saveMarkdownAsDocx(filePath, tab.model.getValue());
        markDocxTab(tab.id, true);
        const lang = 'markdown';
        updateTabInfo(tab.id, filePath, lang);
        markClean(tab.id);
      } else {
        tidyForSave(tab, false);
        await writeText(filePath, tab.model.getValue(), tab.encoding, tab.bom);
        markDocxTab(tab.id, false);
        const lang = detectLanguage(filePath);
        updateTabInfo(tab.id, filePath, lang);
        markClean(tab.id);
      }
    });
    log.info('saveFileAs complete, title updated:', filePath);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg !== 'Cancelled') {
      log.error('Failed to save file:', msg);
      alert(`Could not save "${tab.title}": ${msg}`);
    }
  }
  return false;
}

/** Whether a tab's file is plain text, i.e. its encoding can be chosen. */
export function hasTextEncoding(tab: Tab): boolean {
  if (isDocxTab(tab.id)) return false;
  const path = tab.filePath;
  return !path || !(isNeoFile(path) || isDocxFile(path) || isDocFile(path) || path.toLowerCase().endsWith('.pdf'));
}

/** Read a tab's file again, decoding it as `encoding`. Drops unsaved edits. */
export async function reopenWithEncoding(tab: Tab, encoding: string): Promise<void> {
  if (!tab.filePath) return;
  try {
    const decoded = await readText(tab.filePath, encoding);
    tab.model.setValue(decoded.text);
    setTabEncoding(tab.id, decoded.encoding, decoded.bom);
    markClean(tab.id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error('reopenWithEncoding FAILED for:', tab.filePath, msg);
    alert(`Could not reopen "${tab.title}": ${msg}`);
  }
}

/**
 * Change the encoding a tab is saved in. A tab that has a file is saved
 * straight away; if that fails (the text has characters the encoding cannot
 * represent) the tab keeps its old encoding.
 */
export async function saveWithEncoding(tab: Tab, choice: EncodingChoice): Promise<void> {
  const { encoding, bom } = tab;
  setTabEncoding(tab.id, choice.encoding, choice.bom);
  if (tab.filePath && !(await saveFile(tab))) {
    setTabEncoding(tab.id, encoding, bom);
  }
}

/** One question at a time: ⌘W pressed twice must not ask twice. */
let closing = false;

/**
 * Before tabs close: have their changes saved, or the user's word that they
 * can go. False if they should stay open, also when saving did not work.
 */
async function settleChanges(tabs: Tab[]): Promise<boolean> {
  const dirty = tabs.filter((t) => t.isDirty);
  if (!dirty.length) return true;
  if (closing) return false;
  closing = true;
  try {
    const answer = await choose({
      title: dirty.length === 1 ? `Save changes to “${dirty[0].title}” before closing?` : `Save changes to ${dirty.length} files before closing?`,
      message: 'If you don’t save, the changes are lost.',
      buttons: [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Don’t Save', value: 'discard', danger: true },
        { label: 'Save', value: 'save', primary: true },
      ],
    });
    if (answer === 'discard') return true;
    if (answer !== 'save') return false;
    for (const tab of dirty) {
      if (!getTabs().includes(tab)) continue;
      if (dirty.length > 1) {
        // So that a question about a file has that file behind it.
        setActive(tab.id);
        setEditorModel(tab.model);
      }
      if (!(await saveFile(tab))) return false;
    }
    return true;
  } finally {
    closing = false;
  }
}

/** Close a tab (the active one by default), asking about unsaved changes. */
export async function closeTab(target?: Tab): Promise<void> {
  const tab = target ?? getActiveTab();
  if (!tab || !(await settleChanges([tab])) || !getTabs().includes(tab)) return;

  if (tab.filePath) pushRecentlyClosed(tab.filePath);
  docxTabs.delete(tab.id);
  lockManager.removeTab(tab.id);
  removeTab(tab.id);
  setEditorModel(getActiveTab()?.model ?? null);
}

export async function closeAllFiles(): Promise<void> {
  if (!(await settleChanges(getTabs()))) return;
  // Remember every file-backed tab so the user can reopen them
  for (const t of getTabs()) {
    if (t.filePath) pushRecentlyClosed(t.filePath);
    lockManager.removeTab(t.id);
  }
  docxTabs.clear();
  closeAll();
  setEditorModel(null);
}

/**
 * Reopen the most recently closed file-backed tab. If that file is already open,
 * pop the next one. No-op when nothing is available.
 */
export async function reopenLastClosed(): Promise<void> {
  while (true) {
    const path = popRecentlyClosed();
    if (!path) {
      log.info('reopenLastClosed: no recently closed files');
      return;
    }
    const alreadyOpen = getTabs().some((t) => t.filePath === path);
    if (alreadyOpen) continue;
    log.info('reopenLastClosed: reopening', path);
    await openFileByPath(path);
    return;
  }
}
