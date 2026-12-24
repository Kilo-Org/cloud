import { type Forward } from '../../../modules/kilo-ssh/src';

import { trackSshForwardFailed, trackSshForwardStarted } from './analytics';
import { type SshForward } from './forwards';
import { nativeErrorCode, sshPackage } from './native';

/** What a stored forward is doing right now. */
export type ForwardStatus =
  | { readonly kind: 'stopped' }
  | { readonly kind: 'starting' }
  | { readonly kind: 'listening'; readonly port: number }
  | { readonly kind: 'failed'; readonly code: string | null };

type SessionForwards = {
  statuses: Map<string, ForwardStatus>;
  handles: Map<string, Forward>;
  nativeSessionId: string | null;
};

const sessions = new Map<string, SessionForwards>();
const pendingStops = new Map<string, Map<string, Promise<void>>>();
const listeners = new Set<() => void>();
let snapshot: ReadonlyMap<string, ReadonlyMap<string, ForwardStatus>> = new Map();
let clearGeneration = 0;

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

const STOPPED: ForwardStatus = { kind: 'stopped' };

function publish(): void {
  const next = new Map<string, ReadonlyMap<string, ForwardStatus>>();
  for (const [sessionId, entry] of sessions) {
    next.set(sessionId, new Map(entry.statuses));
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
    statuses: new Map(),
    handles: new Map(),
    nativeSessionId: null,
  };
  sessions.set(sessionId, created);
  return created;
}

function setStatus(sessionId: string, forwardId: string, status: ForwardStatus): void {
  entryFor(sessionId).statuses.set(forwardId, status);
  publish();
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
  const current = entry.statuses.get(forward.id) ?? STOPPED;
  if (current.kind === 'starting' || current.kind === 'listening') {
    return;
  }
  const starting: ForwardStatus = { kind: 'starting' };
  const generation = clearGeneration;
  setStatus(sessionId, forward.id, starting);
  const pending = pendingStops.get(sessionId)?.get(forward.id);
  if (pending) {
    await pending;
  }
  if (
    generation !== clearGeneration ||
    sessions.get(sessionId) !== entry ||
    entry.statuses.get(forward.id) !== starting
  ) {
    return;
  }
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
      entry.statuses.get(forward.id) !== starting
    ) {
      await trackStop(sessionId, forward.id, handle);
      return;
    }
    entry.handles.set(forward.id, handle);
    setStatus(sessionId, forward.id, { kind: 'listening', port: handle.port });
    trackSshForwardStarted(forward.direction);
  } catch (error) {
    if (
      generation !== clearGeneration ||
      sessions.get(sessionId) !== entry ||
      entry.statuses.get(forward.id) !== starting
    ) {
      return;
    }
    setStatus(sessionId, forward.id, { kind: 'failed', code: nativeErrorCode(error) });
    trackSshForwardFailed(forward.direction, nativeErrorCode(error));
  }
}

export async function stopForward(sessionId: string, forwardId: string): Promise<void> {
  const entry = sessions.get(sessionId);
  const handle = entry?.handles.get(forwardId);
  entry?.handles.delete(forwardId);
  setStatus(sessionId, forwardId, STOPPED);
  const stops: Promise<void>[] = [];
  if (handle) {
    stops.push(trackStop(sessionId, forwardId, handle));
  }
  const pending = pendingStops.get(sessionId)?.get(forwardId);
  if (pending) {
    stops.push(pending);
  }
  await Promise.all(stops);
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
 * no forward, so every listener of that connection is marked failed and its
 * native handle is stopped: a non-fatal per-connection error leaves the
 * listener active until we close it.
 */
export async function handleForwardError(nativeSessionId: string): Promise<void> {
  const stops: Promise<void>[] = [];
  let found = false;
  for (const [sessionId, entry] of sessions) {
    if (entry.nativeSessionId === nativeSessionId) {
      found = true;
      collectForwardErrorStops(sessionId, entry, stops);
    }
  }
  if (!found) {
    return;
  }
  publish();
  await Promise.all(stops);
}

function collectForwardErrorStops(
  sessionId: string,
  entry: SessionForwards,
  stops: Promise<void>[]
): void {
  for (const [forwardId, status] of entry.statuses) {
    if (status.kind === 'listening' || status.kind === 'starting') {
      entry.statuses.set(forwardId, { kind: 'failed', code: 'Forwarding' });
      const handle = entry.handles.get(forwardId);
      if (handle !== undefined) {
        entry.handles.delete(forwardId);
        stops.push(trackStop(sessionId, forwardId, handle));
      }
    }
  }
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
    entry.handles.set(forward.forwardId, {
      port: forward.port,
      stop: () => stopById(forward.nativeForwardId),
    });
    entry.statuses.set(forward.forwardId, { kind: 'listening', port: forward.port });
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
  const pending = [...(pendingStops.get(sessionId)?.values() ?? [])];
  if (entry === undefined) {
    await Promise.all(pending);
    return;
  }
  const handles = [...entry.handles.entries()];
  entry.handles.clear();
  sessions.delete(sessionId);
  publish();
  const stops = handles.map(([forwardId, handle]) => trackStop(sessionId, forwardId, handle));
  stops.push(...pending);
  await Promise.all(stops);
}

/**
 * Synchronously drops every session's forward state and stops all tracked
 * native listeners in the background. Safe to call at an account boundary:
 * never throws and never lets one failed stop skip the rest.
 */
export async function clearAllSessionForwards(): Promise<void> {
  clearGeneration += 1;
  const stops: Promise<void>[] = [];
  for (const [sessionId, entry] of sessions) {
    for (const [forwardId, handle] of entry.handles) {
      stops.push(trackStop(sessionId, forwardId, handle));
    }
  }
  for (const byForward of pendingStops.values()) {
    stops.push(...byForward.values());
  }
  if (sessions.size > 0) {
    sessions.clear();
    publish();
  }
  await Promise.all(stops);
}

function trackStop(sessionId: string, forwardId: string, handle: Forward): Promise<void> {
  let byForward = pendingStops.get(sessionId);
  if (byForward === undefined) {
    byForward = new Map();
    pendingStops.set(sessionId, byForward);
  }
  const previous = byForward.get(forwardId);
  const stop = (async () => {
    if (previous !== undefined) {
      await previous;
    }
    await stopQuietly(handle);
  })();
  byForward.set(forwardId, stop);
  void (async () => {
    await stop;
    if (byForward.get(forwardId) === stop) {
      byForward.delete(forwardId);
      if (byForward.size === 0) {
        pendingStops.delete(sessionId);
      }
    }
  })();
  return stop;
}

async function stopQuietly(handle: Forward): Promise<void> {
  try {
    await handle.stop();
  } catch {
    // The connection the listener ran on is already gone.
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
