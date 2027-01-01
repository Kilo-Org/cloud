import { ProviderCreationError } from '../../sandbox-control/provider.js';

const PREFIX = 'factory-allocation-evidence:';
const COUNT_KEY = 'factory-allocation-evidence-count';
const STOPPED_PREFIX = 'factory-allocation-evidence-stopped:';
export const COMPACT_STOP_PREFIX = 'isolated-allocation-stopped:';
const MAX_ALLOCATIONS = 256;
const MAX_PENDING_CALLS = 16;
export const FACTORY_EVIDENCE_ENABLED = 'factory-allocation-evidence-enabled';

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

function bootstrapAllocationIndex(kv: DurableObjectStorage['kv']): number {
  const entries = Array.from(
    kv.list<FactoryAllocationEvidence>({ prefix: PREFIX, limit: MAX_ALLOCATIONS })
  );
  for (const [entryKey, entry] of entries) {
    if (entry.stoppedAt != null) {
      kv.put(STOPPED_PREFIX + entryKey.slice(PREFIX.length), true);
    }
  }
  const count = entries.length;
  kv.put(COUNT_KEY, count);
  return count;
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
  const count = kv.get<number>(COUNT_KEY) ?? bootstrapAllocationIndex(kv);
  if (count >= MAX_ALLOCATIONS) {
    if (!options?.compactStopped) throw new FactoryAllocationEvidenceFullError();
    const stopped = Array.from(kv.list<boolean>({ prefix: STOPPED_PREFIX, limit: 1 }))[0];
    if (!stopped) throw new FactoryAllocationEvidenceFullError();
    const [stoppedMarker] = stopped;
    const stoppedId = stoppedMarker.slice(STOPPED_PREFIX.length);
    // Old stop receipts still need proof after their allocation leaves the bounded tracker.
    kv.put(COMPACT_STOP_PREFIX + stoppedId, true);
    kv.delete(PREFIX + stoppedId);
    kv.delete(stoppedMarker);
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
  if (kv.get(COUNT_KEY) !== undefined) kv.put(STOPPED_PREFIX + allocationId, true);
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
