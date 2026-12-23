import { Channel, invoke } from '@tauri-apps/api/core';
import type * as monaco from 'monaco-editor';
import { log } from '../utils/logger';
import type { FileChange } from './glob';

/**
 * One connection to a language server: JSON-RPC over the process that
 * src-tauri/src/lsp.rs runs. Knows nothing about the editor.
 */

export interface LspPosition { line: number; character: number }
export interface LspRange { start: LspPosition; end: LspPosition }
export interface LspTextEdit { range: LspRange; newText: string }

type LspEvent = { kind: 'message'; text: string } | { kind: 'files'; changes: FileChange[] } | { kind: 'exit'; detail: string };

interface RpcMessage {
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export class LspError extends Error {
  readonly code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

/** The document or the server's view of it changed while it was answering. */
const CONTENT_MODIFIED = -32801;
const CANCELLED = -32800;
const SERVER_CANCELLED = -32802;
const METHOD_NOT_FOUND = -32601;

export interface ClientHandlers {
  onNotification: (method: string, params: any) => void;
  /** Answer a request from the server; `undefined` if it is not one we know. */
  onRequest: (method: string, params: any) => unknown;
  /** Files in the folder changed on disk. */
  onFiles: (changes: FileChange[]) => void;
  onExit: (detail: string) => void;
}

export class LspClient {
  private id: number | null = null;
  private nextId = 1;
  private waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  /** Sends go one after another: the server must see edits in order. */
  private queue: Promise<unknown> = Promise.resolve();
  private gone = false;

  private handlers: ClientHandlers;

  private constructor(handlers: ClientHandlers) {
    this.handlers = handlers;
  }

  static async start(family: string, root: string, handlers: ClientHandlers): Promise<LspClient> {
    const client = new LspClient(handlers);
    const channel = new Channel<LspEvent>();
    channel.onmessage = (event) => {
      if (event.kind === 'message') client.receive(event.text);
      else if (event.kind === 'files') !client.gone && handlers.onFiles(event.changes);
      else client.exited(event.detail);
    };
    client.id = await invoke<number>('lsp_start', { family, root, onEvent: channel });
    return client;
  }

  private exited(detail: string): void {
    if (this.gone) return;
    this.gone = true;
    this.failAll('The language server stopped');
    this.handlers.onExit(detail);
  }

  private failAll(message: string): void {
    for (const w of this.waiting.values()) w.reject(new LspError(message, CANCELLED));
    this.waiting.clear();
  }

  private send(message: RpcMessage): void {
    if (this.gone) return;
    const text = JSON.stringify({ jsonrpc: '2.0', ...message });
    this.queue = this.queue
      .then(() => invoke('lsp_send', { id: this.id, text }))
      .catch((err) => log.info('lsp: not sent:', String(err)));
  }

  private receive(text: string): void {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(text) as RpcMessage;
    } catch {
      return;
    }
    if (msg.method !== undefined) {
      if (msg.id === undefined || msg.id === null) {
        if (!this.gone) this.handlers.onNotification(msg.method, msg.params);
        return;
      }
      const { id, method } = msg;
      Promise.resolve()
        .then(() => this.handlers.onRequest(method, msg.params))
        .then(
          (result) =>
            result === undefined
              ? this.send({ id, error: { code: METHOD_NOT_FOUND, message: `Not supported: ${method}` } })
              : this.send({ id, result }),
          (err) => this.send({ id, error: { code: -32603, message: String(err) } }),
        );
      return;
    }
    const waiter = this.waiting.get(msg.id as number);
    if (!waiter) return;
    this.waiting.delete(msg.id as number);
    if (msg.error) waiter.reject(new LspError(msg.error.message, msg.error.code));
    else waiter.resolve(msg.result ?? null);
  }

  notify(method: string, params: unknown): void {
    this.send({ method, params });
  }

  private once<T>(method: string, params: unknown, token?: monaco.CancellationToken): Promise<T> {
    if (this.gone) return Promise.reject(new LspError('The language server is not running', CANCELLED));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.send({ id, method, params });
      token?.onCancellationRequested(() => {
        if (!this.waiting.delete(id)) return;
        this.notify('$/cancelRequest', { id });
        reject(new LspError('Cancelled', CANCELLED));
      });
    });
  }

  /** Ask the server something, trying again if the text changed under it. */
  async request<T>(method: string, params: unknown, token?: monaco.CancellationToken): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once<T>(method, params, token);
      } catch (err) {
        const code = err instanceof LspError ? err.code : 0;
        if ((code !== CONTENT_MODIFIED && code !== SERVER_CANCELLED) || attempt >= 3 || token?.isCancellationRequested) throw err;
        await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
      }
    }
  }

  /** Like `request`, for answers the editor can do without. */
  async ask<T>(method: string, params: unknown, token?: monaco.CancellationToken): Promise<T | null> {
    try {
      return await this.request<T>(method, params, token);
    } catch (err) {
      if (!(err instanceof LspError) || err.code !== CANCELLED) log.info(`lsp: ${method}:`, String(err));
      return null;
    }
  }

  async stop(): Promise<void> {
    if (this.gone) return;
    const goodbye = this.once('shutdown', null).catch(() => null);
    await Promise.race([goodbye, new Promise((r) => setTimeout(r, 1000))]);
    this.notify('exit', null);
    this.gone = true;
    this.failAll('The language server is stopping');
    await this.queue;
    await invoke('lsp_stop', { id: this.id }).catch(() => {});
  }
}
