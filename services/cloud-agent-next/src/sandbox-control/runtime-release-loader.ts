import { ProviderCreationError } from './provider.js';
import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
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

/** The preflight steps whose storage errors stay transient but need attribution. */
export type RuntimeReleaseStep = 'runtime_release_read' | 'runtime_release_artifact_head';

/** R2's code for an internal error that clears without a configuration change. */
const TRANSIENT_STORAGE_CODE = 10001;

/** Bounds for the in-isolate cache of validated content-addressed descriptors. */
export const RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES = 32;
export const RUNTIME_DESCRIPTOR_CACHE_TTL_MS = 5 * 60_000;

type DescriptorCacheEntry = {
  descriptor: RuntimeReleaseDescriptor;
  expiresAt: number;
  reference: string;
  state: ReaderCacheState;
};

type InFlightEntry = {
  promise: Promise<RuntimeReleaseDescriptor>;
  reference: string;
  state: ReaderCacheState;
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

/**
 * An R2 failure in the runtime-release preflight. It keeps an Error's message
 * and `step` names the failing subsystem for the create diagnostic so triage
 * does not attribute it to the container provider. A non-Error rejection keeps
 * the base diagnostic's `unknown` cause text. Only an error whose parsed R2 code
 * is the transient internal error may retry on the bounded storage ladder; a
 * permission denial or an unclassified error keeps the ordinary create budget.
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
    this.transient = describeStorageError(cause).errorCode === TRANSIENT_STORAGE_CODE;
  }
}

async function storageStep<T>(step: RuntimeReleaseStep, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw new RuntimeReleaseStorageError(step, error);
  }
}

async function readDescriptor(reference: string, reader: RuntimeArtifactReader): Promise<string> {
  // Existing allocations can retain the original inline descriptor format.
  if (!SHA256_PATTERN.test(reference)) return reference;
  const read = reader.get?.bind(reader);
  if (!read) throw new ProviderCreationError('invalid_configuration');
  const object = await storageStep('runtime_release_read', () =>
    read(runtimeArtifactReleaseKey(reference))
  );
  if (!object) throw new ProviderCreationError('invalid_configuration');
  if (object.size > RUNTIME_DESCRIPTOR_MAX_BYTES) {
    await object.body.cancel().catch(() => {});
    throw new ProviderCreationError('invalid_configuration');
  }
  const result = await storageStep('runtime_release_read', () =>
    readBoundedStream(object.body, RUNTIME_DESCRIPTOR_MAX_BYTES)
  );
  if (!result.ok) throw new ProviderCreationError('invalid_configuration');
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new Uint8Array(result.bytes).buffer)
  );
  const hash = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (hash !== reference) throw new ProviderCreationError('invalid_configuration');
  return new TextDecoder().decode(result.bytes);
}

async function verifyRuntimeArtifacts(
  release: RuntimeReleaseDescriptor,
  reader: RuntimeArtifactReader
): Promise<void> {
  await Promise.all(
    release.artifacts.map(async artifact => {
      const object = await storageStep('runtime_release_artifact_head', () =>
        reader.head(runtimeArtifactObjectKey(artifact.sha256))
      );
      if (object === null || object.size !== artifact.transferBytes)
        throw new ProviderCreationError('invalid_configuration');
    })
  );
}

async function loadAndVerify(
  descriptor: string,
  reader: RuntimeArtifactReader
): Promise<RuntimeReleaseDescriptor> {
  const contents = await readDescriptor(descriptor, reader);
  let release: RuntimeReleaseDescriptor;
  try {
    release = parseRuntimeRelease(contents);
  } catch {
    throw new ProviderCreationError('invalid_configuration');
  }
  await verifyRuntimeArtifacts(release, reader);
  return release;
}

function startColdLoad(
  descriptor: string,
  reader: RuntimeArtifactReader,
  generation: number
): Promise<RuntimeReleaseDescriptor> {
  return loadAndVerify(descriptor, reader).then(release => {
    if (generation === cacheGeneration) {
      writeCachedDescriptor(reader, descriptor, release);
    }
    return release;
  });
}

/**
 * Descriptor and payload checks precede provider work. Storage errors are
 * typed and may retry on the ladder when transient; a missing or mismatched
 * object stays a configuration error.
 */
export async function loadRuntimeRelease(
  descriptor: string,
  reader: RuntimeArtifactReader | undefined
): Promise<RuntimeReleaseDescriptor> {
  if (!reader) throw new ProviderCreationError('invalid_configuration');
  const contentAddressed = SHA256_PATTERN.test(descriptor);
  if (!contentAddressed) return loadAndVerify(descriptor, reader);
  // Preserve the configuration error before consulting the cache.
  if (typeof reader.get !== 'function') throw new ProviderCreationError('invalid_configuration');
  const cached = readCachedDescriptor(reader, descriptor);
  if (cached) return cached;
  const state = readerCacheState(reader);
  const pending = state.inFlight.get(descriptor);
  if (pending) return pending.promise;
  const generation = cacheGeneration;
  if (inFlightLoads.size >= RUNTIME_DESCRIPTOR_CACHE_MAX_ENTRIES) {
    return startColdLoad(descriptor, reader, generation);
  }
  const entry: InFlightEntry = {
    promise: undefined as unknown as Promise<RuntimeReleaseDescriptor>,
    reference: descriptor,
    state,
  };
  state.inFlight.set(descriptor, entry);
  inFlightLoads.add(entry);
  const promise = (async () => {
    try {
      return await startColdLoad(descriptor, reader, generation);
    } finally {
      inFlightLoads.delete(entry);
      if (state.inFlight.get(descriptor) === entry) {
        state.inFlight.delete(descriptor);
      }
    }
  })();
  entry.promise = promise;
  return promise;
}
