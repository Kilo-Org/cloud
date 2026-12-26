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
      /** Native listener id when adopted from a previous runtime; null for handles started here. */
      readonly adoptedNativeForwardId: string | null;
    };

type SessionForwards = {
  records: Map<string, ForwardRecord>;
  nativeSessionId: string | null;
};

const sessions = new Map<string, SessionForwards>();
const listeners = new Set<() => void>();
let snapshot: ReadonlyMap<string, ReadonlyMap<string, ForwardStatus>> = new Map();
let clearGeneration = 0;
const pendingStops = new Set<Promise<void>>();

export function subscribeForwards(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Every session's forwards, by session id and then forward id. */
export function forwardsSnapshot(): ReadonlyMap<string, ReadonlyMap<string, ForwardStatus>> {
  return snapshot;
}

const STOPPED: ForwardRecord = { kind: 'stopped' };

function statusOf(record: ForwardRecord): ForwardStatus {
  if (record.kind === 'listening') {
    return { kind: 'listening', port: record.port };
  }
  return record;
}

function publish(): void {
  const next = new Map<string, ReadonlyMap<string, ForwardStatus>>();
  for (const [sessionId, entry] of sessions) {
    const statuses = new Map<string, ForwardStatus>();
    for (const [forwardId, record] of entry.records) {
      statuses.set(forwardId, statusOf(record));
    }
    next.set(sessionId, statuses);
  }
  snapshot = next;
  for (const listener of listeners) {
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
  };
  sessions.set(sessionId, created);
  return created;
}

function setRecord(sessionId: string, forwardId: string, record: ForwardRecord): void {
  entryFor(sessionId).records.set(forwardId, record);
  publish();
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
      await stopQuietly(handle);
      return;
    }
    setRecord(sessionId, forward.id, {
      kind: 'listening',
      port: handle.port,
      handle,
      adoptedNativeForwardId: null,
    });
    trackSshForwardStarted(forward.direction);
  } catch (error) {
    if (
      generation !== clearGeneration ||
      sessions.get(sessionId) !== entry ||
      entry.records.get(forward.id) !== starting
    ) {
      return;
    }
    setRecord(sessionId, forward.id, { kind: 'failed', code: nativeErrorCode(error) });
    trackSshForwardFailed(forward.direction, nativeErrorCode(error));
  }
}

export async function stopForward(sessionId: string, forwardId: string): Promise<void> {
  const record = sessions.get(sessionId)?.records.get(forwardId);
  setRecord(sessionId, forwardId, STOPPED);
  if (record?.kind === 'listening') {
    await stopQuietly(record.handle);
  }
}

export async function stopForwardEverywhere(forwardId: string): Promise<void> {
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
  await resetSessionForwards(sessionId);
  if (generation !== clearGeneration) {
    return;
  }
  entryFor(sessionId).nativeSessionId = nativeSessionId;
  await Promise.all(
    forwards
      .filter(forward => forward.autoStart)
      .map(forward => startForward(sessionId, nativeSessionId, forward))
  );
}

/**
 * The package reported a forward failure on a native session. The event names
 * no forward, so every listener of that connection is marked failed: the
 * session-level failure is what took them down.
 */
export async function handleForwardError(nativeSessionId: string): Promise<void> {
  const entry = [...sessions.values()].find(item => item.nativeSessionId === nativeSessionId);
  if (entry === undefined) {
    return;
  }
  const handles: Forward[] = [];
  for (const [forwardId, record] of entry.records) {
    if (record.kind === 'listening' || record.kind === 'starting') {
      if (record.kind === 'listening') {
        handles.push(record.handle);
      }
      entry.records.set(forwardId, { kind: 'failed', code: 'Forwarding' });
    }
  }
  publish();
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
  const entry = entryFor(sessionId);
  entry.nativeSessionId = nativeSessionId;
  for (const forward of forwards) {
    const previous = entry.records.get(forward.forwardId);
    const sameAdopted =
      previous?.kind === 'listening' && previous.adoptedNativeForwardId === forward.nativeForwardId;
    if (!sameAdopted) {
      if (previous?.kind === 'listening') {
        void stopQuietly(previous.handle);
      }
      entry.records.set(forward.forwardId, {
        kind: 'listening',
        port: forward.port,
        handle: {
          port: forward.port,
          stop: () => stopById(forward.nativeForwardId),
        },
        adoptedNativeForwardId: forward.nativeForwardId,
      });
    }
  }
  publish();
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
  publish();
  await Promise.all(listeningHandles(entry).map(handle => stopQuietly(handle)));
}

/**
 * Synchronously drops every session's forward state and stops all tracked
 * native listeners in the background. Safe to call at an account boundary:
 * never throws and never lets one failed stop skip the rest.
 */
export async function clearAllSessionForwards(): Promise<void> {
  clearGeneration += 1;
  const handles: Forward[] = [];
  for (const entry of sessions.values()) {
    for (const handle of listeningHandles(entry)) {
      handles.push(handle);
    }
  }
  if (sessions.size > 0) {
    sessions.clear();
    publish();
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
