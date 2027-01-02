import { randomBytes } from 'node:crypto';
import * as net from 'node:net';
import type { z } from 'zod';
import {
  HaProtocolError,
  MWHA_PROTOCOL_SCHEMA_VERSION,
} from './ha-protocol.ts';
import {
  mwhaHeartbeatResponseSchema,
  mwhaVoteResponseSchema,
  type HeartbeatRequest,
  type VoteRequest,
  type VoterRpc,
} from './leader-lease.ts';
import { isLoopbackHost } from './tcp-transport.ts';
import {
  encodeHaFrame,
  HaFrameDecoder,
  invalid,
  positiveInt,
  type HaWireEnvelope,
  type HaWireKind,
} from './ha-wire.ts';

export interface HaEndpoint {
  readonly host: string;
  readonly port: number;
}

export type HaReply =
  | { readonly ok: true; readonly payload: unknown }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type HaHandler = (kind: HaWireKind, payload: unknown) => HaReply | Promise<HaReply>;

interface HaServerConnection {
  readonly socket: net.Socket;
  readonly decoder: HaFrameDecoder;
}

export class HaTcpServer {
  #server: net.Server | null = null;
  #address: HaEndpoint | null = null;
  readonly #connections = new Set<HaServerConnection>();
  readonly #handler: HaHandler;
  #closed = false;

  constructor(handler: HaHandler) {
    if (typeof handler !== 'function') throw invalid('HA TCP server handler must be a function');
    this.#handler = handler;
  }

  get address(): HaEndpoint | null {
    return this.#address === null ? null : { ...this.#address };
  }

  get activeConnectionCount(): number {
    return this.#connections.size;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  async listen(host: string, port = 0): Promise<HaEndpoint> {
    if (this.#closed) throw invalid('HA TCP server is closed and cannot listen again');
    if (this.#server !== null) {
      if (this.#address === null) throw invalid('HA TCP server listen state is inconsistent');
      return { ...this.#address };
    }
    if (!isLoopbackHost(host)) {
      throw invalid(`HA TCP server refuses non-loopback bind ${JSON.stringify(host)}`);
    }
    const server = net.createServer((socket) => this.#onConnection(socket));
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        server.removeListener('listening', onListening);
        reject(invalid(`HA TCP server failed to listen on ${host}:${String(port)}: ${String(error.message)}`, error));
      };
      const onListening = (): void => {
        if (settled) return;
        settled = true;
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try {
        server.listen({ host, port });
      } catch (error) {
        onError(error as Error);
      }
    });
    const address = server.address();
    if (address === null || typeof address !== 'object') {
      await this.close();
      throw invalid('HA TCP listener did not report an address');
    }
    this.#server = server;
    this.#address = { host, port: address.port };
    return { ...this.#address };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const connection of [...this.#connections]) {
      connection.socket.removeAllListeners();
      connection.socket.destroy();
      this.#connections.delete(connection);
    }
    const server = this.#server;
    this.#server = null;
    this.#address = null;
    if (server === null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      server.close(() => finish());
      const guard = setTimeout(finish, 2_000);
      guard.unref?.();
    });
  }

  #onConnection(socket: net.Socket): void {
    if (this.#closed) {
      socket.destroy();
      return;
    }
    const connection: HaServerConnection = { socket, decoder: new HaFrameDecoder() };
    this.#connections.add(connection);
    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => this.#onData(connection, chunk));
    socket.on('error', () => this.#drop(connection));
    socket.on('close', () => this.#drop(connection));
  }

  #drop(connection: HaServerConnection): void {
    if (!this.#connections.has(connection)) return;
    this.#connections.delete(connection);
    connection.socket.removeAllListeners();
    connection.socket.destroy();
  }

  #onData(connection: HaServerConnection, chunk: Buffer): void {
    if (!this.#connections.has(connection)) return;
    const outcome = connection.decoder.push(chunk);
    if (outcome.error !== null) {
      this.#drop(connection);
      return;
    }
    for (const frame of outcome.frames) {
      if ('ok' in frame) continue;
      void this.#handle(connection, frame.kind, frame.id, frame.payload);
    }
  }

  async #handle(connection: HaServerConnection, kind: HaWireKind, id: string, payload: unknown): Promise<void> {
    let reply: HaReply;
    try {
      reply = await this.#handler(kind, payload);
    } catch (error) {
      reply = {
        ok: false,
        code: error instanceof HaProtocolError ? error.code : 'HA_INPUT_INVALID',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    if (!this.#connections.has(connection) || connection.socket.destroyed || !connection.socket.writable) return;
    const frame: HaWireEnvelope = reply.ok
      ? { schema_version: MWHA_PROTOCOL_SCHEMA_VERSION, kind, id, ok: true, payload: reply.payload }
      : {
          schema_version: MWHA_PROTOCOL_SCHEMA_VERSION,
          kind,
          id,
          ok: false,
          error: { code: reply.code, message: reply.message },
        };
    try {
      connection.socket.write(encodeHaFrame(frame));
    } catch {
      this.#drop(connection);
    }
  }
}

interface HaPendingRequest {
  readonly resolve: (payload: unknown) => void;
  readonly reject: (error: HaProtocolError) => void;
  timer: NodeJS.Timeout | null;
}

export class HaTcpClient {
  readonly #resolveTarget: () => HaEndpoint | undefined;
  readonly #connectTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  #socket: net.Socket | null = null;
  #decoder: HaFrameDecoder | null = null;
  #lastTarget: HaEndpoint | null = null;
  readonly #pending = new Map<string, HaPendingRequest>();
  #sequence = 0;
  #connecting: Promise<void> | null = null;
  #closed = false;

  constructor(
    resolveTarget: () => HaEndpoint | undefined,
    options: { connectTimeoutMs?: number; requestTimeoutMs?: number } = {},
  ) {
    if (typeof resolveTarget !== 'function') throw invalid('HA TCP client target resolver must be a function');
    this.#resolveTarget = resolveTarget;
    this.#connectTimeoutMs = positiveInt(options.connectTimeoutMs, 1_500, 'connectTimeoutMs');
    this.#requestTimeoutMs = positiveInt(options.requestTimeoutMs, 2_000, 'requestTimeoutMs');
  }

  get activeConnectionCount(): number {
    return this.#socket !== null && !this.#socket.destroyed && !this.#closed ? 1 : 0;
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  request(kind: HaWireKind, payload: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(new HaProtocolError('QUORUM_NOT_REACHED', 'HA TCP client is closed'));
    }
    const target = this.#resolveTarget();
    if (target === undefined) {
      return Promise.reject(new HaProtocolError('QUORUM_NOT_REACHED', 'HA TCP target address is unavailable'));
    }
    const timeout = positiveInt(timeoutMs, this.#requestTimeoutMs, 'timeoutMs');
    return this.#ensureConnected(target).then(() => this.#send(kind, payload, timeout));
  }

  async reset(): Promise<void> {
    this.#failPending(new HaProtocolError('QUORUM_NOT_REACHED', 'HA TCP link was rebuilt'));
    await this.#teardownSocket();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#failPending(new HaProtocolError('QUORUM_NOT_REACHED', 'HA TCP client closed'));
    await this.#teardownSocket();
  }

  #send(kind: HaWireKind, payload: unknown, timeout: number): Promise<unknown> {
    const socket = this.#socket;
    if (socket === null || socket.destroyed) {
      return Promise.reject(new HaProtocolError('QUORUM_NOT_REACHED', 'HA TCP socket is not usable'));
    }
    this.#sequence += 1;
    const id = `ha-${this.#sequence.toString(36)}-${randomBytes(6).toString('hex')}`;
    const frame: HaWireEnvelope = { schema_version: MWHA_PROTOCOL_SCHEMA_VERSION, kind, id, payload };
    let encoded: Buffer;
    try {
      encoded = encodeHaFrame(frame);
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<unknown>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const pending: HaPendingRequest = { resolve, reject, timer: null };
      timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new HaProtocolError(
          'QUORUM_NOT_REACHED',
          `${kind} exceeded its ${String(timeout)}ms budget without a real TCP response`,
        ));
      }, timeout);
      pending.timer = timer;
      timer.unref?.();
      this.#pending.set(id, pending);
      try {
        socket.write(encoded);
      } catch (error) {
        if (timer !== null) clearTimeout(timer);
        this.#pending.delete(id);
        reject(new HaProtocolError('QUORUM_NOT_REACHED', `failed to write ${kind}: ${String(error)}`, { cause: error }));
      }
    });
  }

  #ensureConnected(target: HaEndpoint): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new HaProtocolError('QUORUM_NOT_REACHED', 'HA TCP client is closed'));
    }
    if (this.#socket !== null && !this.#socket.destroyed && this.#lastTarget === target) return Promise.resolve();
    if (this.#socket !== null || this.#connecting !== null) {
      void this.#teardownSocket();
    }
    if (this.#connecting !== null) return this.#connecting;
    this.#connecting = this.#connect(target)
      .catch((error: unknown) => {
        const wrapped = error instanceof HaProtocolError
          ? error
          : new HaProtocolError('QUORUM_NOT_REACHED', `HA TCP connect failed: ${String(error)}`, { cause: error });
        void this.#teardownSocket();
        throw wrapped;
      })
      .finally(() => {
        this.#connecting = null;
      });
    return this.#connecting;
  }

  #connect(target: HaEndpoint): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!isLoopbackHost(target.host)) {
        reject(new HaProtocolError('QUORUM_NOT_REACHED', `HA TCP client refuses non-loopback target ${JSON.stringify(target.host)}`));
        return;
      }
      const socket = net.connect({ host: target.host, port: target.port });
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new HaProtocolError('QUORUM_NOT_REACHED', `HA TCP connect exceeded its ${String(this.#connectTimeoutMs)}ms budget`));
      }, this.#connectTimeoutMs);
      timer.unref?.();
      const cleanup = (): void => {
        clearTimeout(timer);
        socket.removeListener('error', onError);
        socket.removeListener('close', onClose);
      };
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new HaProtocolError('QUORUM_NOT_REACHED', `HA TCP connect failed: ${String(error.message)}`, { cause: error }));
      };
      const onClose = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new HaProtocolError('QUORUM_NOT_REACHED', 'HA TCP socket closed before connect completed'));
      };
      socket.once('error', onError);
      socket.once('close', onClose);
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.#socket = socket;
        this.#lastTarget = target;
        this.#decoder = new HaFrameDecoder();
        socket.on('data', (chunk: Buffer) => this.#onData(chunk));
        socket.on('error', () => {
          this.#failPending(new HaProtocolError('QUORUM_NOT_REACHED', 'HA TCP socket error'));
          void this.#teardownSocket();
        });
        socket.on('close', () => {
          this.#failPending(new HaProtocolError('QUORUM_NOT_REACHED', 'HA TCP peer closed the connection'));
          void this.#teardownSocket();
        });
        resolve();
      });
    });
  }

  #onData(chunk: Buffer): void {
    const decoder = this.#decoder;
    if (decoder === null) return;
    const outcome = decoder.push(chunk);
    if (outcome.error !== null) {
      this.#failPending(outcome.error);
      void this.#teardownSocket();
      return;
    }
    for (const frame of outcome.frames) {
      if (!('ok' in frame)) continue;
      const pending = this.#pending.get(frame.id);
      if (pending === undefined) continue;
      this.#pending.delete(frame.id);
      if (pending.timer !== null) clearTimeout(pending.timer);
      if (frame.ok === true) pending.resolve(frame.payload);
      else pending.reject(new HaProtocolError(frame.error.code, frame.error.message));
    }
  }

  #failPending(error: HaProtocolError): void {
    for (const pending of this.#pending.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }

  async #teardownSocket(): Promise<void> {
    const socket = this.#socket;
    this.#socket = null;
    this.#decoder = null;
    this.#lastTarget = null;
    if (socket === null) return;
    socket.removeAllListeners();
    if (!socket.destroyed) socket.destroy();
  }
}

export class TcpHaVoterRpc implements VoterRpc {
  readonly #voterId: string;
  readonly #targetId: string;
  readonly #client: HaTcpClient;

  constructor(voterId: string, targetId: string, client: HaTcpClient) {
    this.#voterId = voterId;
    this.#targetId = targetId;
    this.#client = client;
  }

  get target_id(): string {
    return this.#targetId;
  }

  get voter_id(): string {
    return this.#voterId;
  }

  requestVote(request: VoteRequest): Promise<z.infer<typeof mwhaVoteResponseSchema>> {
    return this.#client.request('vote-request', request).then((payload) => mwhaVoteResponseSchema.parse(payload));
  }

  sendHeartbeat(request: HeartbeatRequest): Promise<z.infer<typeof mwhaHeartbeatResponseSchema>> {
    return this.#client.request('heartbeat-request', request).then((payload) => mwhaHeartbeatResponseSchema.parse(payload));
  }
}
