/* eslint-disable max-lines -- scoped snapshot publication and the native forward lifecycle share one module. */
import { type Forward } from '../../../modules/kilo-ssh/src';

import { trackSshForwardFailed, trackSshForwardStarted } from './analytics';
import { type SshForward } from './forwards';
import { nativeErrorCode, sshPackage } from './native';

type ForwardBaseStatus =
  | { readonly kind: 'stopped' }
  | { readonly kind: 'starting' }
  | { readonly kind: 'failed'; readonly code: string | null };

/** What a stored forward is doing right now. */
export type ForwardStatus =
  | ForwardBaseStatus
  | { readonly kind: 'listening'; readonly port: number };

/** What a stored forward is doing right now, including its native handle. */
type ForwardRecord =
  | ForwardBaseStatus
  | {
      readonly kind: 'listening';
      readonly port: number;
      readonly handle: Forward;
    };

type SessionForwards = {
  records: Map<string, ForwardRecord>;
  nativeSessionId: string | null;
  statuses: ReadonlyMap<string, ForwardStatus>;
  pendingErrorIds: Set<string>;
};

type StartContext = {
  readonly sessionId: string;
  readonly entry: SessionForwards;
  readonly nativeSessionId: string;
  readonly generation: number;
};

const EMPTY_STATUSES: ReadonlyMap<string, ForwardStatus> = new Map();

const sessions = new Map<string, SessionForwards>();
const listeners = new Set<() => void>();
const sessionListeners = new Map<string, Set<() => void>>();
let stateVersion = 0;
let aggregateSnapshot: ReadonlyMap<string, ReadonlyMap<string, ForwardStatus>> = new Map();
let aggregateVersion = -1;
let clearGeneration = 0;
const pendingStops = new Set<Promise<void>>();
type PendingAutoStart = {
  readonly invalidated: Set<string>;
};
const pendingAutoStarts = new Map<string, PendingAutoStart>();

let queuedSessions = new Set<string>();
let queuedGlobal = false;
let flushQueued = false;

export function subscribeForwards(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Subscribes to one session's status map without hearing other sessions. */
export function subscribeSessionForwards(sessionId: string, listener: () => void): () => void {
  let scoped = sessionListeners.get(sessionId);
  if (scoped === undefined) {
    scoped = new Set();
    sessionListeners.set(sessionId, scoped);
  }
  scoped.add(listener);
  return () => {
    const current = sessionListeners.get(sessionId);
    if (current === undefined) {
      return;
    }
    current.delete(listener);
    if (current.size === 0) {
      sessionListeners.delete(sessionId);
    }
  };
}

/** The current status map for one session; absent sessions share an empty map. */
export function sessionForwardsSnapshot(sessionId: string): ReadonlyMap<string, ForwardStatus> {
  return sessions.get(sessionId)?.statuses ?? EMPTY_STATUSES;
}

/** Every session's forwards, by session id and then forward id. */
export function forwardsSnapshot(): ReadonlyMap<string, ReadonlyMap<string, ForwardStatus>> {
  if (aggregateVersion !== stateVersion) {
    const next = new Map<string, ReadonlyMap<string, ForwardStatus>>();
    for (const [sessionId, entry] of sessions) {
      next.set(sessionId, entry.statuses);
    }
    aggregateSnapshot = next;
    aggregateVersion = stateVersion;
  }
  return aggregateSnapshot;
}

const STOPPED: ForwardRecord = { kind: 'stopped' };

function statusOf(record: ForwardRecord): ForwardStatus {
  if (record.kind === 'listening') {
    return { kind: 'listening', port: record.port };
  }
  return record;
}

function refreshSession(entry: SessionForwards): void {
  const statuses = new Map<string, ForwardStatus>();
  for (const [forwardId, record] of entry.records) {
    statuses.set(forwardId, statusOf(record));
  }
  entry.statuses = statuses;
  stateVersion += 1;
}

function notifySessionNow(sessionId: string): void {
  const scoped = sessionListeners.get(sessionId);
  if (scoped !== undefined) {
    for (const listener of new Set(scoped)) {
      listener();
    }
  }
}

function flushQueuedNotifications(): void {
  if (!flushQueued) {
    return;
  }
  flushQueued = false;
  const sessionIds = queuedSessions;
  const notifyGlobal = queuedGlobal;
  queuedSessions = new Set();
  queuedGlobal = false;
  for (const sessionId of sessionIds) {
    notifySessionNow(sessionId);
  }
  if (notifyGlobal) {
    for (const listener of new Set(listeners)) {
      listener();
    }
  }
}

function scheduleNotification(sessionId: string): void {
  queuedSessions.add(sessionId);
  queuedGlobal = true;
  if (!flushQueued) {
    flushQueued = true;
    queueMicrotask(flushQueuedNotifications);
  }
}

function notifyNow(sessionIds: readonly string[]): void {
  for (const sessionId of sessionIds) {
    queuedSessions.delete(sessionId);
    notifySessionNow(sessionId);
  }
  queuedGlobal = false;
  for (const listener of new Set(listeners)) {
    listener();
  }
}

function entryFor(sessionId: string): SessionForwards {
  const existing = sessions.get(sessionId);
  if (existing) {
    return existing;
  }
  const created: SessionForwards = {
    records: new Map(),
    nativeSessionId: null,
    statuses: EMPTY_STATUSES,
    pendingErrorIds: new Set(),
  };
  sessions.set(sessionId, created);
  return created;
}

function updateRecord(
  sessionId: string,
  forwardId: string,
  record: ForwardRecord
): SessionForwards {
  const entry = entryFor(sessionId);
  entry.records.set(forwardId, record);
  prunePendingErrors(entry);
  refreshSession(entry);
  return entry;
}

function prunePendingErrors(entry: SessionForwards): void {
  if (entry.pendingErrorIds.size === 0) {
    return;
  }
  for (const record of entry.records.values()) {
    if (record.kind === 'starting') {
      return;
    }
  }
  entry.pendingErrorIds.clear();
}

function setRecord(sessionId: string, forwardId: string, record: ForwardRecord): void {
  updateRecord(sessionId, forwardId, record);
  notifyNow([sessionId]);
}

function listeningHandles(entry: SessionForwards): Forward[] {
  const handles: Forward[] = [];
  for (const record of entry.records.values()) {
    if (record.kind === 'listening') {
      handles.push(record.handle);
    }
  }
  return handles;
}

async function completeStart(
  forward: SshForward,
  starting: ForwardRecord,
  context: StartContext
): Promise<void> {
  const { sessionId, entry, nativeSessionId, generation } = context;
  try {
    const ssh = await sshPackage();
    const config = {
      bindHost: forward.bindHost,
      bindPort: forward.bindPort,
      destHost: forward.destinationHost,
      destPort: forward.destinationPort,
    };
    const handle =
      forward.direction === 'local'
        ? await ssh.startLocalForward(nativeSessionId, config)
        : await ssh.startRemoteForward(nativeSessionId, config);
    if (
      generation !== clearGeneration ||
      sessions.get(sessionId) !== entry ||
      entry.records.get(forward.id) !== starting
    ) {
      entry.pendingErrorIds.delete(handle.forwardId);
      prunePendingErrors(entry);
      await stopQuietly(handle);
      return;
    }
    if (entry.pendingErrorIds.has(handle.forwardId)) {
      entry.pendingErrorIds.delete(handle.forwardId);
      updateRecord(sessionId, forward.id, { kind: 'failed', code: 'Forwarding' });
      scheduleNotification(sessionId);
      await stopQuietly(handle);
      return;
    }
    updateRecord(sessionId, forward.id, {
      kind: 'listening',
      port: handle.port,
      handle,
    });
    scheduleNotification(sessionId);
    trackSshForwardStarted(forward.direction);
  } catch (error) {
    if (
      generation !== clearGeneration ||
      sessions.get(sessionId) !== entry ||
      entry.records.get(forward.id) !== starting
    ) {
      return;
    }
    updateRecord(sessionId, forward.id, { kind: 'failed', code: nativeErrorCode(error) });
    scheduleNotification(sessionId);
    trackSshForwardFailed(forward.direction, nativeErrorCode(error));
  }
}

/**
 * Starts one stored forward on the session's connection. A forward already
 * starting or listening is left alone, so a double press cannot open a second
 * listener on the same port.
 */
export async function startForward(
  sessionId: string,
  nativeSessionId: string,
  forward: SshForward
): Promise<void> {
  const entry = entryFor(sessionId);
  entry.nativeSessionId = nativeSessionId;
  const current = entry.records.get(forward.id) ?? STOPPED;
  if (current.kind === 'starting' || current.kind === 'listening') {
    return;
  }
  const starting: ForwardRecord = { kind: 'starting' };
  const generation = clearGeneration;
  setRecord(sessionId, forward.id, starting);
  await completeStart(forward, starting, {
    sessionId,
    entry,
    nativeSessionId,
    generation,
  });
}

export async function stopForward(sessionId: string, forwardId: string): Promise<void> {
  const record = sessions.get(sessionId)?.records.get(forwardId);
  setRecord(sessionId, forwardId, STOPPED);
  if (record?.kind === 'listening') {
    await stopQuietly(record.handle);
  }
}

export async function stopForwardEverywhere(forwardId: string): Promise<void> {
  for (const pending of pendingAutoStarts.values()) {
    pending.invalidated.add(forwardId);
  }
  await Promise.all([...sessions.keys()].map(sessionId => stopForward(sessionId, forwardId)));
}

/**
 * Starts every forward the host marks as auto-start. A reconnect starts from a
 * clean slate: the previous listeners belonged to a connection that is gone.
 */
export async function autoStartForwards(
  sessionId: string,
  nativeSessionId: string,
  forwards: readonly SshForward[]
): Promise<void> {
  const generation = clearGeneration;
  const pending: PendingAutoStart = { invalidated: new Set() };
  pendingAutoStarts.set(sessionId, pending);
  try {
    await resetSessionForwards(sessionId);
    if (generation !== clearGeneration || pendingAutoStarts.get(sessionId) !== pending) {
      return;
    }
    const entry = entryFor(sessionId);
    entry.nativeSessionId = nativeSessionId;
    const candidates: { forward: SshForward; starting: ForwardRecord }[] = [];
    for (const forward of forwards) {
      if (forward.autoStart && !pending.invalidated.has(forward.id)) {
        const current = entry.records.get(forward.id) ?? STOPPED;
        if (current.kind !== 'starting' && current.kind !== 'listening') {
          const starting: ForwardRecord = { kind: 'starting' };
          entry.records.set(forward.id, starting);
          candidates.push({ forward, starting });
        }
      }
    }
    if (candidates.length > 0) {
      refreshSession(entry);
      notifyNow([sessionId]);
    }
    const context: StartContext = {
      sessionId,
      entry,
      nativeSessionId,
      generation,
    };
    await Promise.all(
      candidates.map(({ forward, starting }) => completeStart(forward, starting, context))
    );
  } finally {
    if (pendingAutoStarts.get(sessionId) === pending) {
      pendingAutoStarts.delete(sessionId);
    }
  }
}

/**
 * The package reported a forward failure on a native session. When the event
 * names the native forward, only that listener is marked failed and stopped,
 * including one that is still starting. Without an id, every listener of that
 * connection is marked failed: the session-level failure took them all down.
 */
export async function handleForwardError(
  nativeSessionId: string,
  nativeForwardId?: string
): Promise<void> {
  if (nativeForwardId?.length === 0) {
    return;
  }
  const found = [...sessions.entries()].find(
    ([, item]) => item.nativeSessionId === nativeSessionId
  );
  if (found === undefined) {
    return;
  }
  const [sessionId, entry] = found;
  if (nativeForwardId !== undefined) {
    let matched: { forwardId: string; handle: Forward } | undefined = undefined;
    for (const [forwardId, record] of entry.records) {
      if (record.kind === 'listening' && record.handle.forwardId === nativeForwardId) {
        matched = { forwardId, handle: record.handle };
        break;
      }
    }
    if (matched !== undefined) {
      entry.pendingErrorIds.delete(nativeForwardId);
      updateRecord(sessionId, matched.forwardId, { kind: 'failed', code: 'Forwarding' });
      notifyNow([sessionId]);
      await stopQuietly(matched.handle);
      return;
    }
    let hasStarting = false;
    for (const record of entry.records.values()) {
      if (record.kind === 'starting') {
        hasStarting = true;
        break;
      }
    }
    if (hasStarting) {
      entry.pendingErrorIds.add(nativeForwardId);
    } else {
      entry.pendingErrorIds.delete(nativeForwardId);
    }
    return;
  }
  entry.pendingErrorIds.clear();
  const handles: Forward[] = [];
  let changed = false;
  for (const [forwardId, record] of entry.records) {
    if (record.kind === 'listening' || record.kind === 'starting') {
      if (record.kind === 'listening') {
        handles.push(record.handle);
      }
      entry.records.set(forwardId, { kind: 'failed', code: 'Forwarding' });
      changed = true;
    }
  }
  if (changed) {
    refreshSession(entry);
    notifyNow([sessionId]);
  }
  await Promise.all(handles.map(handle => stopQuietly(handle)));
}

/** A listener that survived a JavaScript reload, already paired with its row. */
export type AdoptedForward = {
  readonly forwardId: string;
  readonly nativeForwardId: string;
  readonly port: number;
};

/**
 * Adopts listeners the native registry kept across a reload.
 *
 * Nothing here starts anything: the ports are already bound by the previous
 * runtime, and the only thing missing is the state the sheet renders. Stopping
 * one goes straight to the native id, because no wrapper object exists for a
 * listener this runtime did not open.
 */
export function adoptForwards(
  sessionId: string,
  nativeSessionId: string,
  forwards: readonly AdoptedForward[]
): void {
  const created = !sessions.has(sessionId);
  const entry = entryFor(sessionId);
  entry.nativeSessionId = nativeSessionId;
  let changed = false;
  for (const forward of forwards) {
    const previous = entry.records.get(forward.forwardId);
    const sameListener =
      previous?.kind === 'listening' && previous.handle.forwardId === forward.nativeForwardId;
    if (!sameListener) {
      if (previous?.kind === 'listening') {
        void stopQuietly(previous.handle);
      }
      entry.records.set(forward.forwardId, {
        kind: 'listening',
        port: forward.port,
        handle: {
          forwardId: forward.nativeForwardId,
          port: forward.port,
          stop: () => stopById(forward.nativeForwardId),
        },
      });
      changed = true;
    }
  }
  if (changed || created) {
    prunePendingErrors(entry);
    refreshSession(entry);
    notifyNow([sessionId]);
  }
}

async function stopById(nativeForwardId: string): Promise<void> {
  try {
    const ssh = await sshPackage();
    await ssh.stopForwardById(nativeForwardId);
  } catch {
    // The connection the listener ran on is already gone.
  }
}

/** Ends every listener of the session and forgets its state. */
export async function resetSessionForwards(sessionId: string): Promise<void> {
  const entry = sessions.get(sessionId);
  if (entry === undefined) {
    return;
  }
  sessions.delete(sessionId);
  stateVersion += 1;
  notifyNow([sessionId]);
  await Promise.all(listeningHandles(entry).map(handle => stopQuietly(handle)));
}

/**
 * Synchronously drops every session's forward state and stops all tracked
 * native listeners in the background. Safe to call at an account boundary:
 * never throws and never lets one failed stop skip the rest.
 */
export async function clearAllSessionForwards(): Promise<void> {
  clearGeneration += 1;
  pendingAutoStarts.clear();
  const handles: Forward[] = [];
  for (const entry of sessions.values()) {
    for (const handle of listeningHandles(entry)) {
      handles.push(handle);
    }
  }
  if (sessions.size > 0) {
    const sessionIds = [...sessions.keys()];
    sessions.clear();
    stateVersion += 1;
    notifyNow(sessionIds);
  }
  const inFlight = [...pendingStops];
  await Promise.all([...handles.map(handle => stopQuietly(handle)), ...inFlight]);
}

function stopQuietly(handle: Forward): Promise<void> {
  const stop = (async () => {
    try {
      await handle.stop();
    } catch {
      // The connection the listener ran on is already gone.
    }
  })();
  pendingStops.add(stop);
  void removePendingStop(stop);
  return stop;
}

async function removePendingStop(stop: Promise<void>): Promise<void> {
  try {
    await stop;
  } finally {
    pendingStops.delete(stop);
  }
}

/**
 * The destination ports a local forward would serve over HTTP. A forward to one
 * of them is reachable from the device's browser at its own bind port.
 */
const HTTP_PORTS: ReadonlySet<number> = new Set([80, 3000, 5000, 8000, 8001, 8080, 8081, 8888]);

/** Whether a listening local forward serves a page the in-app browser can open. */
export function isHttpForward(forward: Pick<SshForward, 'direction' | 'destinationPort'>): boolean {
  return forward.direction === 'local' && HTTP_PORTS.has(forward.destinationPort);
}

export function localForwardUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}
