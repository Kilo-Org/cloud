import { ProviderCreationError } from '../../sandbox-control/provider.js';

const PREFIX = 'factory-allocation-evidence:';
const COUNT_KEY = 'factory-allocation-evidence-count';
const INDEX_VERSION_KEY = 'factory-allocation-evidence-index-version';
const INDEX_VERSION = 1;
const STOPPED_PREFIX = 'factory-allocation-evidence-stopped:';
export const COMPACT_STOP_PREFIX = 'isolated-allocation-stopped:';
const MAX_ALLOCATIONS = 256;
const MAX_PENDING_CALLS = 16;
export const FACTORY_EVIDENCE_ENABLED = 'factory-allocation-evidence-enabled';

// A fresh module instance means new Worker code (deploy or roll-forward). The
// persisted index can have been left behind by an older Worker release, so
// reconcile it once per Durable Object storage handle before relying on it.
const reconciledStorage = new WeakSet<object>();

class FactoryAllocationEvidenceFullError extends ProviderCreationError {
  constructor() {
    super('cleanup_required');
    this.name = 'FactoryAllocationEvidenceFullError';
  }
}

type FactoryAllocationEvidence = {
  provider: string;
  allocationName: string;
  dispatchedAt: number;
  pending: string[];
  stoppedAt: number | null;
};

function reconcileAllocationIndex(kv: DurableObjectStorage['kv']): number {
  const entries = Array.from(
    kv.list<FactoryAllocationEvidence>({ prefix: PREFIX, limit: MAX_ALLOCATIONS + 1 })
  );
  for (const [entryKey, entry] of entries) {
    if (entry.stoppedAt != null) {
      kv.put(STOPPED_PREFIX + entryKey.slice(PREFIX.length), true);
    }
  }
  const count = entries.length;
  kv.put(COUNT_KEY, count);
  kv.put(INDEX_VERSION_KEY, INDEX_VERSION);
  return count;
}

function hasCurrentAllocationIndex(kv: DurableObjectStorage['kv']): boolean {
  return (
    reconciledStorage.has(kv) &&
    kv.get<number>(INDEX_VERSION_KEY) === INDEX_VERSION &&
    kv.get<number>(COUNT_KEY) !== undefined
  );
}

function takeStoppedAllocationId(kv: DurableObjectStorage['kv']): string | undefined {
  while (true) {
    const stopped = Array.from(kv.list<boolean>({ prefix: STOPPED_PREFIX, limit: 1 }))[0];
    if (!stopped) return undefined;
    const [stoppedMarker] = stopped;
    const stoppedId = stoppedMarker.slice(STOPPED_PREFIX.length);
    const entry = kv.get<FactoryAllocationEvidence>(PREFIX + stoppedId);
    // Drop markers whose evidence was already compacted or replaced.
    if (entry?.stoppedAt != null) return stoppedId;
    kv.delete(stoppedMarker);
  }
}

export function recordFactoryAllocationDispatch(
  kv: DurableObjectStorage['kv'],
  allocationId: string,
  provider: string,
  allocationName: string,
  options?: { compactStopped: true }
): boolean {
  const key = PREFIX + allocationId;
  const existing = kv.get<FactoryAllocationEvidence>(key);
  if (existing !== undefined) return existing.stoppedAt === null;
  if (kv.get(COMPACT_STOP_PREFIX + allocationId) === true) return false;
  const count = hasCurrentAllocationIndex(kv)
    ? (kv.get<number>(COUNT_KEY) as number)
    : reconcileAllocationIndex(kv);
  reconciledStorage.add(kv);
  if (count >= MAX_ALLOCATIONS) {
    if (!options?.compactStopped) throw new FactoryAllocationEvidenceFullError();
    const stoppedId = takeStoppedAllocationId(kv);
    if (stoppedId === undefined) throw new FactoryAllocationEvidenceFullError();
    // Old stop receipts still need proof after their allocation leaves the bounded tracker.
    kv.put(COMPACT_STOP_PREFIX + stoppedId, true);
    kv.delete(PREFIX + stoppedId);
    kv.delete(STOPPED_PREFIX + stoppedId);
    kv.put(key, {
      provider,
      allocationName,
      dispatchedAt: Date.now(),
      pending: [],
      stoppedAt: null,
    });
    return true;
  }
  kv.put(key, { provider, allocationName, dispatchedAt: Date.now(), pending: [], stoppedAt: null });
  kv.put(COUNT_KEY, count + 1);
  return true;
}

export async function trackFactoryProviderCall<T>(
  kv: DurableObjectStorage['kv'],
  allocationId: string,
  call: () => Promise<T>
): Promise<T> {
  const key = PREFIX + allocationId;
  const entry = kv.get<FactoryAllocationEvidence>(key);
  if (!entry) {
    if (kv.get(COMPACT_STOP_PREFIX + allocationId) === true)
      throw new Error('The isolated allocation already stopped');
    return call();
  }
  if (entry.stoppedAt !== null) throw new Error('The Factory allocation already stopped');
  if (entry.pending.length >= MAX_PENDING_CALLS) {
    throw new Error('Factory allocation has too many unsettled provider calls');
  }
  const id = crypto.randomUUID();
  kv.put(key, { ...entry, pending: [...entry.pending, id] });
  try {
    return await call();
  } finally {
    const current = kv.get<FactoryAllocationEvidence>(key);
    if (current)
      kv.put(key, { ...current, pending: current.pending.filter(value => value !== id) });
  }
}

export function recordFactoryAllocationStop(
  kv: DurableObjectStorage['kv'],
  allocationId: string,
  providerFenced = false
): boolean {
  const key = PREFIX + allocationId;
  const entry = kv.get<FactoryAllocationEvidence>(key);
  if (
    entry === undefined ||
    entry.stoppedAt !== null ||
    (!providerFenced && entry.pending.length > 0)
  )
    return false;
  kv.put(key, { ...entry, pending: [], stoppedAt: Date.now() });
  if (hasCurrentAllocationIndex(kv)) kv.put(STOPPED_PREFIX + allocationId, true);
  return true;
}

export function listFactoryAllocationEvidence(kv: DurableObjectStorage['kv'], after?: string) {
  return Array.from(
    kv.list<FactoryAllocationEvidence>({
      prefix: PREFIX,
      ...(after === undefined ? {} : { startAfter: PREFIX + after }),
      limit: 100,
    }),
    ([key, { pending, ...evidence }]) => ({
      allocationId: key.slice(PREFIX.length),
      ...evidence,
      providerCallUnsettled: pending.length > 0,
    })
  );
}

export function hasFactoryAllocationStopped(kv: DurableObjectStorage['kv'], allocationId: string) {
  return (
    kv.get<FactoryAllocationEvidence>(PREFIX + allocationId)?.stoppedAt != null ||
    kv.get(COMPACT_STOP_PREFIX + allocationId) === true
  );
}

export function factoryAllocationNeverDispatched(
  kv: DurableObjectStorage['kv'],
  allocationId: string
) {
  return (
    kv.get(FACTORY_EVIDENCE_ENABLED) === true &&
    kv.get(PREFIX + allocationId) === undefined &&
    kv.get(COMPACT_STOP_PREFIX + allocationId) !== true
  );
}

export function factoryProviderCallUnsettled(kv: DurableObjectStorage['kv'], allocationId: string) {
  return (kv.get<FactoryAllocationEvidence>(PREFIX + allocationId)?.pending.length ?? 0) > 0;
}

export function factoryAllocationNeedsStop(kv: DurableObjectStorage['kv'], allocationId: string) {
  const entry = kv.get<FactoryAllocationEvidence>(PREFIX + allocationId);
  return entry !== undefined && entry.stoppedAt === null;
}
