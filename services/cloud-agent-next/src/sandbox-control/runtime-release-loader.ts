import { ProviderCreationError } from './provider.js';
import { NonByteStreamChunkError } from '@kilocode/worker-utils/bounded-stream-reader';
import {
  parseRuntimeRelease,
  RUNTIME_DESCRIPTOR_MAX_BYTES,
  SHA256_PATTERN,
  type RuntimeReleaseDescriptor,
} from './runtime-release.js';
import { runtimeArtifactObjectKey, runtimeArtifactReleaseKey } from './runtime-artifact-keys.js';
import { describeStorageError } from './storage-failure.js';

export type RuntimeArtifactReader = {
  head(key: string): Promise<{ size: number } | null>;
  get?(key: string): Promise<{ size: number; body: ReadableStream<Uint8Array> } | null>;
};

export type RuntimeReleaseLoadOptions = {
  /** Absolute deadline for the whole preflight, including get, body and artifact HEADs. */
  deadlineAt?: number;
  /** Cancels this caller without cancelling a shared load other callers still wait on. */
  signal?: AbortSignal;
};

/** The preflight steps whose storage errors stay transient but need attribution. */
export type RuntimeReleaseStep = 'runtime_release_read' | 'runtime_release_artifact_head';

/** R2's code for an internal error that clears without a configuration change. */
const TRANSIENT_STORAGE_CODE = 10001;

/** Bounds for the in-isolate cache of validated content-addressed descriptors. */
export const RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES = 32;
export const RUNTIME_DESCRIPTOR_CACHE_TTL_MS = 5 * 60_000;
/** Finite total deadline for one storage preflight when the caller gives no deadline. */
export const RUNTIME_PREFLIGHT_TIMEOUT_MS = 30_000;

type DescriptorCacheEntry = {
  descriptor: RuntimeReleaseDescriptor;
  expiresAt: number;
  reference: string;
  state: ReaderCacheState;
};

type LoadControl = {
  controller: AbortController;
  abandoned: boolean;
  step: RuntimeReleaseStep;
};

type InFlightEntry = {
  promise: Promise<RuntimeReleaseDescriptor>;
  reference: string;
  state: ReaderCacheState;
  control: LoadControl;
  waiters: number;
  registered: boolean;
};

type ReaderCacheState = {
  cache: Map<string, DescriptorCacheEntry>;
  inFlight: Map<string, InFlightEntry>;
};

const readerCacheStates = new WeakMap<RuntimeArtifactReader, ReaderCacheState>();
/** Completed entries across every storage binding, in LRU order. */
const descriptorCache = new Set<DescriptorCacheEntry>();
/** All registered in-flight loads, bounded in aggregate. */
const inFlightLoads = new Set<InFlightEntry>();
let cacheGeneration = 0;

function readerCacheState(reader: RuntimeArtifactReader): ReaderCacheState {
  const existing = readerCacheStates.get(reader);
  if (existing) return existing;
  const state: ReaderCacheState = { cache: new Map(), inFlight: new Map() };
  readerCacheStates.set(reader, state);
  return state;
}

function removeCachedEntry(entry: DescriptorCacheEntry): void {
  descriptorCache.delete(entry);
  if (entry.state.cache.get(entry.reference) === entry) {
    entry.state.cache.delete(entry.reference);
  }
}

/** Drops cached descriptors and detaches in-flight loads from future callers. */
export function invalidateRuntimeReleaseCache(): void {
  cacheGeneration += 1;
  for (const entry of descriptorCache) {
    if (entry.state.cache.get(entry.reference) === entry) {
      entry.state.cache.delete(entry.reference);
    }
  }
  descriptorCache.clear();
  for (const entry of inFlightLoads) {
    if (entry.state.inFlight.get(entry.reference) === entry) {
      entry.state.inFlight.delete(entry.reference);
    }
    entry.registered = false;
  }
  inFlightLoads.clear();
}

function readCachedDescriptor(
  reader: RuntimeArtifactReader,
  reference: string
): RuntimeReleaseDescriptor | undefined {
  const state = readerCacheState(reader);
  const entry = state.cache.get(reference);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    removeCachedEntry(entry);
    return undefined;
  }
  // Refresh recency for LRU eviction without extending the expiry.
  descriptorCache.delete(entry);
  descriptorCache.add(entry);
  return entry.descriptor;
}

function writeCachedDescriptor(
  reader: RuntimeArtifactReader,
  reference: string,
  descriptor: RuntimeReleaseDescriptor
): void {
  const state = readerCacheState(reader);
  const existing = state.cache.get(reference);
  if (existing) removeCachedEntry(existing);
  const entry: DescriptorCacheEntry = {
    descriptor,
    expiresAt: Date.now() + RUNTIME_DESCRIPTOR_CACHE_TTL_MS,
    reference,
    state,
  };
  state.cache.set(reference, entry);
  descriptorCache.add(entry);
  while (descriptorCache.size > RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES) {
    const oldest = descriptorCache.values().next().value;
    if (oldest === undefined) break;
    removeCachedEntry(oldest);
  }
}

class RuntimeReleasePreflightTimeoutError extends Error {
  constructor() {
    super('Runtime release preflight timed out');
    this.name = 'RuntimeReleasePreflightTimeoutError';
  }
}

class RuntimeReleasePreflightAbortedError extends Error {
  constructor() {
    super('Runtime release preflight abandoned');
    this.name = 'RuntimeReleasePreflightAbortedError';
  }
}

class DescriptorTooLargeError extends Error {
  constructor() {
    super('Runtime release descriptor exceeds the byte limit');
    this.name = 'DescriptorTooLargeError';
  }
}

/**
 * An R2 failure in the runtime-release preflight. It keeps an Error's message
 * and `step` names the failing subsystem for the create diagnostic so triage
 * does not attribute it to the container provider. A non-Error rejection keeps
 * the base diagnostic's `unknown` cause text. Only an error whose parsed R2 code
 * is the transient internal error, or a locally detected preflight timeout, may
 * retry on the bounded storage ladder; a permission denial or an unclassified
 * error keeps the ordinary create budget.
 */
export class RuntimeReleaseStorageError extends Error {
  readonly transient: boolean;

  constructor(
    readonly step: RuntimeReleaseStep,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : 'unknown', { cause });
    this.name = 'RuntimeReleaseStorageError';
    // The binding reports its numeric code as a parenthesised suffix; digits
    // elsewhere in the message are never the code.
    this.transient =
      cause instanceof RuntimeReleasePreflightTimeoutError ||
      describeStorageError(cause).errorCode === TRANSIENT_STORAGE_CODE;
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Runtime release preflight aborted', 'AbortError');
}

function raceWithSignal<T>(
  operation: () => Promise<T>,
  signal: AbortSignal,
  onLateResolve?: (value: T) => void
): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  let pending: Promise<T>;
  try {
    pending = operation();
  } catch (error) {
    return Promise.reject(error);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let aborted = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      aborted = true;
      cleanup();
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    pending.then(
      value => {
        if (settled) {
          if (aborted) onLateResolve?.(value);
          return;
        }
        settled = true;
        cleanup();
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

function preflightTimeout(step: RuntimeReleaseStep): RuntimeReleaseStorageError {
  return new RuntimeReleaseStorageError(step, new RuntimeReleasePreflightTimeoutError());
}

async function storageStep<T>(
  step: RuntimeReleaseStep,
  control: LoadControl,
  operation: () => Promise<T>,
  onLateResolve?: (value: T) => void
): Promise<T> {
  control.step = step;
  try {
    return await raceWithSignal(operation, control.controller.signal, onLateResolve);
  } catch (error) {
    throw new RuntimeReleaseStorageError(step, error);
  }
}

function cancelStreamBody(body: ReadableStream<Uint8Array>): void {
  // Cancellation can stall independently of the read; never wait on it.
  void body.cancel('runtime release preflight abandoned').catch(() => {});
}

async function readDescriptorStream(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  const reader = body.getReader();
  let cancelRequested = false;
  const cancelReader = (reason: string) => {
    if (cancelRequested) return;
    cancelRequested = true;
    void reader.cancel(reason).catch(() => {});
  };
  const onAbort = () => cancelReader('runtime release preflight aborted');
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal.aborted) {
      onAbort();
      throw abortReason(signal);
    }
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      if (signal.aborted) throw abortReason(signal);
      const { done, value } = await raceWithSignal(() => reader.read(), signal);
      if (signal.aborted) throw abortReason(signal);
      if (done) {
        const bytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      }
      if (!(value instanceof Uint8Array)) {
        cancelReader('stream yielded non-byte chunk');
        throw new NonByteStreamChunkError();
      }
      if (value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        cancelReader('stream exceeded descriptor byte limit');
        throw new DescriptorTooLargeError();
      }
      chunks.push(value);
    }
  } catch (error) {
    cancelReader('runtime release preflight read failed');
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // A successful long-lived stream can already have released the lock.
    }
  }
}

async function readDescriptor(
  reference: string,
  reader: RuntimeArtifactReader,
  control: LoadControl
): Promise<string> {
  // Existing allocations can retain the original inline descriptor format.
  if (!SHA256_PATTERN.test(reference)) return reference;
  const read = reader.get?.bind(reader);
  if (!read) throw new ProviderCreationError('invalid_configuration');
  const object = await storageStep(
    'runtime_release_read',
    control,
    () => read(runtimeArtifactReleaseKey(reference)),
    lateObject => {
      if (lateObject) cancelStreamBody(lateObject.body);
    }
  );
  if (!object) throw new ProviderCreationError('invalid_configuration');
  if (object.size > RUNTIME_DESCRIPTOR_MAX_BYTES) {
    cancelStreamBody(object.body);
    throw new ProviderCreationError('invalid_configuration');
  }
  if (control.controller.signal.aborted) {
    cancelStreamBody(object.body);
    throw new RuntimeReleaseStorageError(
      'runtime_release_read',
      abortReason(control.controller.signal)
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = await storageStep('runtime_release_read', control, () =>
      readDescriptorStream(object.body, RUNTIME_DESCRIPTOR_MAX_BYTES, control.controller.signal)
    );
  } catch (error) {
    if (
      error instanceof RuntimeReleaseStorageError &&
      error.cause instanceof DescriptorTooLargeError
    )
      throw new ProviderCreationError('invalid_configuration');
    throw error;
  }
  if (control.controller.signal.aborted) throw abortReason(control.controller.signal);
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer)
  );
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (hash !== reference) throw new ProviderCreationError('invalid_configuration');
  return new TextDecoder().decode(bytes);
}

async function verifyRuntimeArtifacts(
  release: RuntimeReleaseDescriptor,
  reader: RuntimeArtifactReader,
  control: LoadControl
): Promise<void> {
  await Promise.all(
    release.artifacts.map(async artifact => {
      const object = await storageStep('runtime_release_artifact_head', control, () =>
        reader.head(runtimeArtifactObjectKey(artifact.sha256))
      );
      if (object === null || object.size !== artifact.transferBytes)
        throw new ProviderCreationError('invalid_configuration');
    })
  );
}

async function loadAndVerify(
  descriptor: string,
  reader: RuntimeArtifactReader,
  control: LoadControl
): Promise<RuntimeReleaseDescriptor> {
  if (control.controller.signal.aborted) throw abortReason(control.controller.signal);
  const contents = await readDescriptor(descriptor, reader, control);
  let release: RuntimeReleaseDescriptor;
  try {
    release = parseRuntimeRelease(contents);
  } catch {
    throw new ProviderCreationError('invalid_configuration');
  }
  // Inline descriptors have no read step; attribute head work from here on.
  control.step = 'runtime_release_artifact_head';
  await verifyRuntimeArtifacts(release, reader, control);
  return release;
}

function startColdLoad(
  descriptor: string,
  reader: RuntimeArtifactReader,
  generation: number,
  control: LoadControl,
  populateCache: boolean
): Promise<RuntimeReleaseDescriptor> {
  return loadAndVerify(descriptor, reader, control).then(
    release => {
      if (populateCache && !control.abandoned && generation === cacheGeneration) {
        writeCachedDescriptor(reader, descriptor, release);
      }
      return release;
    },
    error => {
      // Stop any sibling artifact checks still running after one failure.
      control.controller.abort(error);
      throw error;
    }
  );
}

function detachEntry(entry: InFlightEntry): void {
  if (!entry.registered) return;
  entry.registered = false;
  inFlightLoads.delete(entry);
  if (entry.state.inFlight.get(entry.reference) === entry) {
    entry.state.inFlight.delete(entry.reference);
  }
}

function abandonEntry(entry: InFlightEntry): void {
  entry.control.abandoned = true;
  entry.control.controller.abort(new RuntimeReleasePreflightAbortedError());
  detachEntry(entry);
}

function createEntry(
  descriptor: string,
  reader: RuntimeArtifactReader,
  state: ReaderCacheState,
  generation: number,
  registered: boolean,
  populateCache: boolean
): InFlightEntry {
  const control: LoadControl = {
    controller: new AbortController(),
    abandoned: false,
    step: 'runtime_release_read',
  };
  const entry: InFlightEntry = {
    promise: undefined as unknown as Promise<RuntimeReleaseDescriptor>,
    reference: descriptor,
    state,
    control,
    waiters: 0,
    registered,
  };
  if (registered) {
    state.inFlight.set(descriptor, entry);
    inFlightLoads.add(entry);
  }
  const promise = (async () => {
    try {
      return await startColdLoad(descriptor, reader, generation, control, populateCache);
    } finally {
      detachEntry(entry);
    }
  })();
  // The caller's race observes the shared promise, including after a waiter leaves.
  void promise.catch(() => {});
  entry.promise = promise;
  return entry;
}

async function awaitWaiter(
  entry: InFlightEntry,
  deadlineAt: number,
  signal: AbortSignal | undefined
): Promise<RuntimeReleaseDescriptor> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let callerLeft = false;
  try {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      callerLeft = true;
      throw preflightTimeout(entry.control.step);
    }
    if (signal?.aborted) {
      callerLeft = true;
      throw abortReason(signal);
    }
    const contenders: Promise<RuntimeReleaseDescriptor>[] = [entry.promise];
    contenders.push(
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          callerLeft = true;
          reject(preflightTimeout(entry.control.step));
        }, remaining);
      })
    );
    if (signal) {
      contenders.push(
        new Promise<never>((_, reject) => {
          onAbort = () => {
            callerLeft = true;
            reject(abortReason(signal));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        })
      );
    }
    return await Promise.race(contenders);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (callerLeft && entry.waiters === 0) abandonEntry(entry);
  }
}

/**
 * Descriptor and payload checks precede provider work. Storage errors are
 * typed and may retry on the ladder when transient; a missing or mismatched
 * object stays a configuration error. Every cold preflight is bounded by one
 * finite deadline and detached from the in-flight map when its last caller
 * leaves, so a stalled binding cannot wedge later launches.
 */
export async function loadRuntimeRelease(
  descriptor: string,
  reader: RuntimeArtifactReader | undefined,
  options?: RuntimeReleaseLoadOptions
): Promise<RuntimeReleaseDescriptor> {
  if (!reader) throw new ProviderCreationError('invalid_configuration');
  const contentAddressed = SHA256_PATTERN.test(descriptor);
  // Preserve the configuration error before consulting the cache.
  if (contentAddressed && typeof reader.get !== 'function')
    throw new ProviderCreationError('invalid_configuration');
  const signal = options?.signal;
  const deadlineAt = options?.deadlineAt ?? Date.now() + RUNTIME_PREFLIGHT_TIMEOUT_MS;
  if (signal?.aborted) throw abortReason(signal);
  if (deadlineAt <= Date.now()) throw preflightTimeout('runtime_release_read');
  if (contentAddressed) {
    const cached = readCachedDescriptor(reader, descriptor);
    if (cached) return cached;
  }
  const state = readerCacheState(reader);
  if (contentAddressed) {
    const pending = state.inFlight.get(descriptor);
    if (pending) {
      pending.waiters += 1;
      return awaitWaiter(pending, deadlineAt, signal);
    }
  }
  const generation = cacheGeneration;
  const registered = contentAddressed && inFlightLoads.size < RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES;
  const entry = createEntry(descriptor, reader, state, generation, registered, contentAddressed);
  entry.waiters += 1;
  return awaitWaiter(entry, deadlineAt, signal);
}
