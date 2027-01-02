import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync, writeSync, type Stats } from 'node:fs';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileLock } from '../core/lock.ts';
import { assertSafeExistingDirectory } from '../connect/paths.ts';
import { canonicalJson } from '../core/canonical.ts';
import { readRegularFile } from './local-journal.ts';

export interface ShadowStoreOptions { directory: string; scope: string; key: Uint8Array; now?: () => number }

export type ShadowEntry = {
  kind: 'quality' | 'brief';
  id: string;
  at_ms: number;
  evidence_digest: string;
  decision_digest: string;
  metric: 'test' | 'coverage' | 'mixed' | 'pm' | 'file' | 'memory' | 'other';
  outcome: 'success' | 'failure' | 'unknown';
  recommendation: 'champion' | 'adaptive' | 'preflight';
  score: number | null;
};

type RecordAuth = { entry: ShadowEntry; previous: string; auth: string };
type Segment = { index: number; previous: string; records: RecordAuth[]; first: string; last: string; mac: string };
type StateBody = {
  version: 1;
  scope: string;
  stopped: boolean;
  last_now: number;
  last_entry_at: number | null;
  count: number;
  chain_head: string;
  segments: Segment[];
};
type State = StateBody & { head: string };

const STORE_FILE = '.shadow-store.json';
const MARKER_FILE = '.shadow-store.created.json';
const LOCK_FILE = '.shadow-store.lock';
const MAX_ENTRIES = 4096;
const SEGMENT_RECORDS = 64;
const MAX_SEGMENT_BYTES = 64 * 1024;
const MAX_STORE_BYTES = 8 * 1024 * 1024;
const DIGEST = /^[a-f0-9]{64}$/u;
const ENTRY_KEYS = ['kind', 'id', 'at_ms', 'evidence_digest', 'decision_digest', 'metric', 'outcome', 'recommendation', 'score'] as const;

function exactObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new Error(`${label} must be a plain object`);
  const ownKeys = Reflect.ownKeys(value);
  if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== 'string' || !keys.includes(key))) {
    throw new Error(`${label} has missing or unknown fields`);
  }
  return value as Record<string, unknown>;
}

function validateEntry(value: unknown): ShadowEntry {
  const row = exactObject(value, ENTRY_KEYS, 'shadow entry');
  for (const key of ENTRY_KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(row, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) throw new Error(`shadow entry field ${key} must be an enumerable data property`);
  }
  const kind = row.kind;
  const metric = row.metric;
  if (kind !== 'quality' && kind !== 'brief') throw new Error('shadow entry kind is invalid');
  if (typeof row.id !== 'string' || !DIGEST.test(row.id)) throw new Error('shadow entry id must be 64 lowercase hexadecimal characters');
  if (typeof row.evidence_digest !== 'string' || !DIGEST.test(row.evidence_digest)
    || typeof row.decision_digest !== 'string' || !DIGEST.test(row.decision_digest)) {
    throw new Error('shadow entry digests must be 64 lowercase hexadecimal characters');
  }
  if (!Number.isSafeInteger(row.at_ms) || (row.at_ms as number) < 0) throw new Error('shadow entry at_ms must be a non-negative safe integer');
  if (kind === 'quality' && metric !== 'test' && metric !== 'coverage') {
    throw new Error('quality entries require a test or coverage metric');
  }
  if (kind === 'brief' && metric !== 'mixed' && metric !== 'pm' && metric !== 'file' && metric !== 'memory' && metric !== 'other') {
    throw new Error('brief entries require a mixed, pm, file, memory, or other metric');
  }
  if (row.outcome !== 'success' && row.outcome !== 'failure' && row.outcome !== 'unknown') throw new Error('shadow entry outcome is invalid');
  if (row.recommendation !== 'champion' && row.recommendation !== 'adaptive' && row.recommendation !== 'preflight') {
    throw new Error('shadow entry recommendation is invalid');
  }
  if (row.score !== null && (typeof row.score !== 'number' || !Number.isFinite(row.score) || row.score < 0 || row.score > 1)) {
    throw new Error('shadow entry score must be null or a finite number from 0 to 1');
  }
  return {
    kind,
    id: row.id,
    at_ms: row.at_ms as number,
    evidence_digest: row.evidence_digest,
    decision_digest: row.decision_digest,
    metric: metric as ShadowEntry['metric'],
    outcome: row.outcome,
    recommendation: row.recommendation,
    score: row.score as number | null,
  };
}

function requireHex(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !DIGEST.test(value)) throw new Error(`${label} is invalid`);
}

function sameMac(left: string, right: string): boolean {
  if (!DIGEST.test(left) || !DIGEST.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

function hmac(key: Buffer, value: unknown): string {
  return createHmac('sha256', key).update(canonicalJson(value), 'utf8').digest('hex');
}

function genesis(key: Buffer, scope: string): string {
  return hmac(key, { domain: 'ano.shadow-store.genesis.v1', scope });
}

function recordAuth(key: Buffer, scope: string, previous: string, entry: ShadowEntry): string {
  return hmac(key, { domain: 'ano.shadow-store.record.v1', scope, previous, entry });
}

function segmentMac(key: Buffer, scope: string, segment: Omit<Segment, 'mac'>): string {
  return hmac(key, { domain: 'ano.shadow-store.segment.v1', scope, ...segment });
}

function stateHead(key: Buffer, body: StateBody): string {
  return hmac(key, { domain: 'ano.shadow-store.header.v1', ...body });
}

function markerHead(key: Buffer, scope: string): string {
  return hmac(key, { domain: 'ano.shadow-store.created.v1', scope });
}

function makeState(key: Buffer, body: StateBody): State {
  return { ...body, head: stateHead(key, body) };
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && String(error.code) === 'ENOENT';
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino && left.size === right.size;
}

function assertPrivateDirectory(directory: string): Stats {
  if (!isAbsolute(directory)) throw new Error('shadow store directory must be an absolute path');
  const absolute = resolve(directory);
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const fromProject = relative(projectRoot, absolute);
  if (fromProject === '' || (fromProject !== '..' && !fromProject.startsWith(`..${sep}`) && !isAbsolute(fromProject))) {
    throw new Error('shadow store directory must be outside the project tree');
  }
  assertSafeExistingDirectory(absolute);
  const stats = lstatSync(absolute);
  if (stats.isSymbolicLink() || !stats.isDirectory()) throw new Error('shadow store root must be a physical directory');
  if (process.platform !== 'win32' && (stats.mode & 0o077) !== 0) throw new Error('shadow store directory must be private to its owner');
  return stats;
}

function checkNow(now: () => number): number {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('shadow store clock returned an invalid timestamp');
  return value;
}

function parseState(text: string, key: Buffer, expectedScope: string): State {
  let parsed: unknown;
  try { parsed = JSON.parse(text) as unknown; } catch { throw new Error('shadow store state is not valid JSON'); }
  const top = exactObject(parsed, ['version', 'scope', 'stopped', 'last_now', 'last_entry_at', 'count', 'chain_head', 'segments', 'head'], 'shadow store state');
  if (top.version !== 1 || top.scope !== expectedScope || typeof top.stopped !== 'boolean') throw new Error('shadow store version or scope mismatch');
  if (!Number.isSafeInteger(top.last_now) || (top.last_now as number) < 0) throw new Error('shadow store clock state is invalid');
  if (top.last_entry_at !== null && (!Number.isSafeInteger(top.last_entry_at) || (top.last_entry_at as number) < 0)) {
    throw new Error('shadow store entry clock state is invalid');
  }
  if (!Number.isSafeInteger(top.count) || (top.count as number) < 0 || (top.count as number) > MAX_ENTRIES) throw new Error('shadow store entry count is invalid');
  requireHex(top.chain_head, 'shadow store chain head');
  requireHex(top.head, 'shadow store head');
  if (!Array.isArray(top.segments) || top.segments.length > Math.ceil(MAX_ENTRIES / SEGMENT_RECORDS)) {
    throw new Error('shadow store segment list is invalid');
  }

  const segments: Segment[] = [];
  const ids = new Set<string>();
  let chainHead = genesis(key, expectedScope);
  let count = 0;
  let lastAt: number | null = null;
  for (let index = 0; index < top.segments.length; index += 1) {
    const rawSegment = top.segments[index];
    const segmentRow = exactObject(rawSegment, ['index', 'previous', 'records', 'first', 'last', 'mac'], 'shadow store segment');
    if (segmentRow.index !== index || !Array.isArray(segmentRow.records) || segmentRow.records.length < 1
      || segmentRow.records.length > SEGMENT_RECORDS) throw new Error('shadow store segment bounds are invalid');
    if (index < top.segments.length - 1 && segmentRow.records.length !== SEGMENT_RECORDS) {
      throw new Error('shadow store segment sequence is incomplete');
    }
    requireHex(segmentRow.previous, 'shadow store segment predecessor');
    requireHex(segmentRow.first, 'shadow store segment first head');
    requireHex(segmentRow.last, 'shadow store segment last head');
    requireHex(segmentRow.mac, 'shadow store segment authentication');
    if (segmentRow.previous !== chainHead) throw new Error('shadow store segment chain mismatch');

    const records: RecordAuth[] = [];
    const segmentStart = chainHead;
    let first: string | undefined;
    for (const rawRecord of segmentRow.records) {
      const recordRow = exactObject(rawRecord, ['entry', 'previous', 'auth'], 'shadow store record');
      const entry = validateEntry(recordRow.entry);
      requireHex(recordRow.previous, 'shadow store record predecessor');
      requireHex(recordRow.auth, 'shadow store record authentication');
      if (recordRow.previous !== chainHead) throw new Error('shadow store record chain mismatch');
      if (!sameMac(recordAuth(key, expectedScope, chainHead, entry), recordRow.auth)) throw new Error('shadow store record authentication failed');
      if (ids.has(entry.id)) throw new Error('shadow store contains a duplicate entry id');
      if (lastAt !== null && entry.at_ms < lastAt) throw new Error('shadow store entry time moved backwards');
      ids.add(entry.id);
      lastAt = entry.at_ms;
      chainHead = recordRow.auth;
      first ??= chainHead;
      records.push({ entry, previous: recordRow.previous, auth: recordRow.auth });
      count += 1;
      if (count > MAX_ENTRIES) throw new Error('shadow store entry limit exceeded');
    }
    const segmentBody = {
      index,
      previous: segmentStart,
      records,
      first: first!,
      last: chainHead,
    };
    if (segmentRow.first !== segmentBody.first || segmentRow.last !== segmentBody.last
      || !sameMac(segmentMac(key, expectedScope, segmentBody), segmentRow.mac)) throw new Error('shadow store segment authentication failed');
    if (Buffer.byteLength(canonicalJson({ ...segmentBody, mac: segmentRow.mac }), 'utf8') > MAX_SEGMENT_BYTES) {
      throw new Error('shadow store segment exceeds its size limit');
    }
    segments.push({ ...segmentBody, mac: segmentRow.mac });
  }

  const body: StateBody = {
    version: 1,
    scope: expectedScope,
    stopped: top.stopped,
    last_now: top.last_now as number,
    last_entry_at: top.last_entry_at as number | null,
    count: top.count as number,
    chain_head: top.chain_head,
    segments,
  };
  if (count !== body.count || chainHead !== body.chain_head || lastAt !== body.last_entry_at) {
    throw new Error('shadow store header does not match its history');
  }
  if (body.count === 0 && (body.last_entry_at !== null || body.chain_head !== genesis(key, expectedScope))) {
    throw new Error('shadow store empty history is invalid');
  }
  if (body.last_entry_at !== null && body.last_now < body.last_entry_at) throw new Error('shadow store clock state precedes its latest entry');
  if (!sameMac(stateHead(key, body), top.head)) throw new Error('shadow store header authentication failed');
  const state: State = { ...body, head: top.head };
  if (`${canonicalJson(state)}\n` !== text) throw new Error('shadow store encoding is not canonical');
  return state;
}

function initialState(key: Buffer, scope: string, now: number): State {
  return makeState(key, {
    version: 1,
    scope,
    stopped: false,
    last_now: now,
    last_entry_at: null,
    count: 0,
    chain_head: genesis(key, scope),
    segments: [],
  });
}

function createSegment(key: Buffer, scope: string, index: number, previous: string, records: RecordAuth[]): Segment {
  const body: Omit<Segment, 'mac'> = {
    index,
    previous,
    records,
    first: records[0]!.auth,
    last: records[records.length - 1]!.auth,
  };
  if (Buffer.byteLength(canonicalJson(body), 'utf8') > MAX_SEGMENT_BYTES) throw new Error('shadow store segment exceeds its size limit');
  return { ...body, mac: segmentMac(key, scope, body) };
}

function sameEntry(left: ShadowEntry, right: ShadowEntry): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

export class ShadowStore {
  readonly #directory: string;
  readonly #scope: string;
  readonly #key: Buffer;
  readonly #now: () => number;
  readonly #rootDev: number;
  readonly #rootIno: number;
  readonly #statePath: string;
  readonly #markerPath: string;
  readonly #lockPath: string;
  #lastObservedNow: number | undefined;

  private constructor(options: ShadowStoreOptions, key: Buffer, rootStats: Stats) {
    this.#directory = resolve(options.directory);
    this.#scope = options.scope;
    this.#key = key;
    this.#now = options.now ?? Date.now;
    this.#rootDev = rootStats.dev;
    this.#rootIno = rootStats.ino;
    this.#statePath = resolve(this.#directory, STORE_FILE);
    this.#markerPath = resolve(this.#directory, MARKER_FILE);
    this.#lockPath = resolve(this.#directory, LOCK_FILE);
  }

  static async create(options: ShadowStoreOptions): Promise<ShadowStore> {
    const { key, rootStats } = ShadowStore.#validateOptions(options);
    const store = new ShadowStore(options, key, rootStats);
    store.#assertBeforeLock();
    await withFileLock(store.#lockPath, async () => {
      store.#assertRoot();
      store.#assertLayout(true);
      if (lstatSync(store.#statePath, { throwIfNoEntry: false }) || lstatSync(store.#markerPath, { throwIfNoEntry: false })) {
        throw new Error('shadow store already exists; refusing to recreate it');
      }
      store.#writeMarker();
      const initial = initialState(store.#key, store.#scope, checkNow(store.#now));
      store.#write(initial);
    });
    return store;
  }

  static async open(options: ShadowStoreOptions): Promise<ShadowStore> {
    const { key, rootStats } = ShadowStore.#validateOptions(options);
    const store = new ShadowStore(options, key, rootStats);
    store.#assertBeforeLock();
    await withFileLock(store.#lockPath, async () => {
      store.#assertRoot();
      store.#assertLayout(false);
      const state = store.#read();
      store.#assertClock(state);
    });
    return store;
  }

  async snapshot(): Promise<{ head: string; stopped: boolean; entries: readonly ShadowEntry[] }> {
    this.#assertBeforeLock();
    return withFileLock(this.#lockPath, async () => {
      this.#assertRoot();
      this.#assertLayout(false);
      const state = this.#read();
      this.#assertClock(state);
      const entries = Object.freeze(state.segments.flatMap(segment => segment.records.map(record => Object.freeze({ ...record.entry }))));
      return { head: state.head, stopped: state.stopped, entries };
    });
  }

  async record(entryInput: ShadowEntry, expectedHead: string): Promise<string> {
    const entry = validateEntry(entryInput);
    requireHex(expectedHead, 'expected shadow store head');
    this.#assertBeforeLock();
    return withFileLock(this.#lockPath, async () => {
      this.#assertRoot();
      this.#assertLayout(false);
      const state = this.#read();
      const now = this.#assertClock(state);
      if (state.stopped) throw new Error('shadow store is stopped');
      const prior = state.segments.flatMap(segment => segment.records).find(record => record.entry.id === entry.id);
      if (prior) {
        if (!sameEntry(prior.entry, entry)) throw new Error('shadow store entry id already exists with different content');
        return state.head;
      }
      if (expectedHead !== state.head) throw new Error('shadow store CAS head mismatch');
      if (state.count >= MAX_ENTRIES) throw new Error('shadow store entry limit reached');
      if (entry.at_ms > now) throw new Error('shadow store entry timestamp is in the future');
      if (state.last_entry_at !== null && entry.at_ms < state.last_entry_at) throw new Error('shadow store entry time moved backwards');

      const previous = state.chain_head;
      const record: RecordAuth = { entry, previous, auth: recordAuth(this.#key, this.#scope, previous, entry) };
      const segments = [...state.segments];
      const lastSegment = segments.at(-1);
      if (lastSegment && lastSegment.records.length < SEGMENT_RECORDS) {
        segments[segments.length - 1] = createSegment(this.#key, this.#scope, lastSegment.index, lastSegment.previous, [...lastSegment.records, record]);
      } else {
        segments.push(createSegment(this.#key, this.#scope, segments.length, previous, [record]));
      }
      const next = makeState(this.#key, {
        version: 1,
        scope: this.#scope,
        stopped: false,
        last_now: now,
        last_entry_at: entry.at_ms,
        count: state.count + 1,
        chain_head: record.auth,
        segments,
      });
      this.#write(next);
      return next.head;
    });
  }

  async stop(expectedHead: string): Promise<string> {
    requireHex(expectedHead, 'expected shadow store head');
    this.#assertBeforeLock();
    return withFileLock(this.#lockPath, async () => {
      this.#assertRoot();
      this.#assertLayout(false);
      const state = this.#read();
      const now = this.#assertClock(state);
      if (state.stopped) throw new Error('shadow store is already stopped');
      if (expectedHead !== state.head) throw new Error('shadow store CAS head mismatch');
      const next = makeState(this.#key, {
        version: 1,
        scope: this.#scope,
        stopped: true,
        last_now: now,
        last_entry_at: state.last_entry_at,
        count: state.count,
        chain_head: state.chain_head,
        segments: state.segments,
      });
      this.#write(next);
      return next.head;
    });
  }

  static #validateOptions(options: ShadowStoreOptions): { key: Buffer; rootStats: Stats } {
    if (!options || typeof options !== 'object') throw new Error('shadow store options are required');
    if (typeof options.directory !== 'string' || options.directory.length === 0) throw new Error('shadow store directory is required');
    if (typeof options.scope !== 'string' || !DIGEST.test(options.scope)) throw new Error('shadow store scope must be 64 lowercase hexadecimal characters');
    if (!(options.key instanceof Uint8Array) || options.key.byteLength !== 32) throw new Error('shadow store key must be 32 random bytes supplied by the host');
    if (options.now !== undefined && typeof options.now !== 'function') throw new Error('shadow store clock must be a function');
    const rootStats = assertPrivateDirectory(options.directory);
    return { key: Buffer.from(options.key), rootStats };
  }

  #assertBeforeLock(): void {
    this.#assertRoot();
    const state = lstatSync(this.#statePath, { throwIfNoEntry: false });
    if (state && (!state.isFile() || state.nlink !== 1 || state.size > MAX_STORE_BYTES)) {
      throw new Error('shadow store state is not a bounded private regular file');
    }
    const marker = lstatSync(this.#markerPath, { throwIfNoEntry: false });
    if (marker && (!marker.isFile() || marker.nlink !== 1 || marker.size > 1024)) {
      throw new Error('shadow store creation marker is not a bounded private regular file');
    }
    const lock = lstatSync(this.#lockPath, { throwIfNoEntry: false });
    if (lock && (!lock.isFile() || lock.nlink !== 1)) throw new Error('shadow store lock is not a private regular file');
  }

  #assertRoot(): void {
    const current = assertPrivateDirectory(this.#directory);
    if (current.dev !== this.#rootDev || current.ino !== this.#rootIno) throw new Error('shadow store root identity changed');
  }

  #assertLayout(allowMissingState: boolean): void {
    this.#assertRoot();
    const entries = readdirSync(this.#directory);
    let hasAbandonedTemp = false;
    for (const name of entries) {
      if (name === STORE_FILE || name === MARKER_FILE || name === LOCK_FILE) continue;
      const abandonedTemp = new RegExp(`^\\.shadow-store\\.json\\.[0-9a-f-]{36}\\.tmp$`, 'u').test(name);
      const reclaimedLock = new RegExp(`^\\.shadow-store\\.lock\\.[0-9a-f-]{36}\\.reclaimed$`, 'u').test(name);
      if (!abandonedTemp && !reclaimedLock) throw new Error('shadow store contains an unexpected file; refusing recovery');
      if (abandonedTemp) hasAbandonedTemp = true;
      const abandonedPath = resolve(this.#directory, name);
      const abandonedStat = lstatSync(abandonedPath);
      if (!abandonedStat.isFile() || abandonedStat.nlink !== 1 || abandonedStat.size > MAX_STORE_BYTES) {
        throw new Error('shadow store recovery artifact is not a bounded private regular file');
      }
    }
    if (hasAbandonedTemp) throw new Error('shadow store has an uncommitted temporary state; refusing recovery');
    const markerStat = lstatSync(this.#markerPath, { throwIfNoEntry: false });
    if (!allowMissingState && !markerStat) throw new Error('shadow store creation marker is missing; refusing recovery');
    if (markerStat && (!markerStat.isFile() || markerStat.nlink !== 1 || markerStat.size > 1024)) {
      throw new Error('shadow store creation marker is not a bounded private regular file');
    }
    const lockStat = lstatSync(this.#lockPath, { throwIfNoEntry: false });
    if (lockStat && (!lockStat.isFile() || lockStat.nlink !== 1)) throw new Error('shadow store lock is not a private regular file');
    const stateStat = lstatSync(this.#statePath, { throwIfNoEntry: false });
    if (!allowMissingState && !stateStat) throw new Error('shadow store state is missing; refusing to recreate it');
    if (stateStat && (!stateStat.isFile() || stateStat.nlink !== 1 || stateStat.size > MAX_STORE_BYTES)) {
      throw new Error('shadow store state is not a bounded private regular file');
    }
  }

  #assertMarker(): void {
    const bytes = readRegularFile(this.#markerPath, 1024, () => this.#assertRoot());
    if (!bytes) throw new Error('shadow store creation marker is missing; refusing recovery');
    let marker: unknown;
    try { marker = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown; }
    catch { throw new Error('shadow store creation marker is invalid'); }
    const row = exactObject(marker, ['version', 'scope', 'auth'], 'shadow store creation marker');
    requireHex(row.auth, 'shadow store creation authentication');
    if (row.version !== 1 || row.scope !== this.#scope || !sameMac(markerHead(this.#key, this.#scope), row.auth)) {
      throw new Error('shadow store creation marker authentication failed');
    }
    if (`${canonicalJson({ version: 1, scope: this.#scope, auth: row.auth })}\n` !== new TextDecoder().decode(bytes)) {
      throw new Error('shadow store creation marker encoding is not canonical');
    }
  }

  #writeMarker(): void {
    this.#assertRoot();
    const contents = Buffer.from(`${canonicalJson({ version: 1, scope: this.#scope, auth: markerHead(this.#key, this.#scope) })}\n`, 'utf8');
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    const descriptor = openSync(this.#markerPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
    try {
      let offset = 0;
      while (offset < contents.length) {
        const written = writeSync(descriptor, contents, offset, contents.length - offset, offset);
        if (written <= 0) throw new Error('shadow store marker write made no progress');
        offset += written;
      }
      fsyncSync(descriptor);
      const opened = fstatSync(descriptor);
      const path = lstatSync(this.#markerPath);
      if (!sameFile(opened, path) || path.nlink !== 1 || path.size !== contents.length) throw new Error('shadow store marker changed during creation');
    } finally {
      closeSync(descriptor);
    }
    this.#assertRoot();
    if (process.platform !== 'win32') {
      const directoryFd = openSync(this.#directory, constants.O_RDONLY);
      try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
    }
  }

  #read(): State {
    this.#assertLayout(false);
    this.#assertMarker();
    const bytes = readRegularFile(this.#statePath, MAX_STORE_BYTES, () => this.#assertRoot());
    if (!bytes) throw new Error('shadow store state is missing; refusing to recreate it');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw new Error('shadow store state is not valid UTF-8'); }
    return parseState(text, this.#key, this.#scope);
  }

  #assertClock(state: State): number {
    const now = checkNow(this.#now);
    if (now < state.last_now || (this.#lastObservedNow !== undefined && now < this.#lastObservedNow)) {
      throw new Error('shadow store clock moved backwards; refusing operation');
    }
    this.#lastObservedNow = now;
    return now;
  }

  #write(state: State): void {
    this.#assertRoot();
    const text = `${canonicalJson(state)}\n`;
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length > MAX_STORE_BYTES) throw new Error('shadow store exceeds its size limit');
    const before = lstatSync(this.#statePath, { throwIfNoEntry: false });
    if (before && (!before.isFile() || before.nlink !== 1 || before.size > MAX_STORE_BYTES)) {
      throw new Error('shadow store state changed to an unsafe file');
    }
    const temporary = `${this.#statePath}.${randomUUID()}.tmp`;
    const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
    let descriptor: number | undefined;
    let cleanupError: unknown;
    try {
      this.#assertRoot();
      descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
      let offset = 0;
      while (offset < bytes.length) {
        const written = writeSync(descriptor, bytes, offset, bytes.length - offset, offset);
        if (written <= 0) throw new Error('shadow store atomic write made no progress');
        offset += written;
      }
      fsyncSync(descriptor);
      const temporaryStat = fstatSync(descriptor);
      const pathStat = lstatSync(temporary);
      if (!sameFile(temporaryStat, pathStat) || temporaryStat.nlink !== 1 || temporaryStat.size !== bytes.length) {
        throw new Error('shadow store temporary file changed during write');
      }
      closeSync(descriptor);
      descriptor = undefined;
      this.#assertRoot();
      const current = lstatSync(this.#statePath, { throwIfNoEntry: false });
      if (before === undefined ? current !== undefined : current === undefined || !sameFile(before, current)) {
        throw new Error('shadow store state changed before atomic commit');
      }
      renameSync(temporary, this.#statePath);
      const committed = lstatSync(this.#statePath);
      if (!sameFile(temporaryStat, committed) || committed.nlink !== 1 || committed.size !== bytes.length) {
        throw new Error('shadow store atomic commit identity mismatch');
      }
      if (process.platform !== 'win32') {
        const directoryFd = openSync(this.#directory, constants.O_RDONLY);
        try { fsyncSync(directoryFd); } finally { closeSync(directoryFd); }
      }
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
      try { unlinkSync(temporary); } catch (error) { if (!isMissing(error)) cleanupError = error; }
    }
    if (cleanupError !== undefined) throw cleanupError;
  }
}
