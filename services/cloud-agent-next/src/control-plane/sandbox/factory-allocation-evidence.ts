import { ProviderCreationError } from '../../sandbox-control/provider.js';

const PREFIX = 'factory-allocation-evidence:';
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

export function recordFactoryAllocationDispatch(
  kv: DurableObjectStorage['kv'],
  allocationId: string,
  provider: string,
  allocationName: string
): boolean {
  const key = PREFIX + allocationId;
  const existing = kv.get<FactoryAllocationEvidence>(key);
  if (existing !== undefined) return existing.stoppedAt === null;
  if (Array.from(kv.list({ prefix: PREFIX, limit: MAX_ALLOCATIONS })).length >= MAX_ALLOCATIONS) {
    throw new FactoryAllocationEvidenceFullError();
  }
  kv.put(key, { provider, allocationName, dispatchedAt: Date.now(), pending: [], stoppedAt: null });
  return true;
}

export async function trackFactoryProviderCall<T>(
  kv: DurableObjectStorage['kv'],
  allocationId: string,
  call: () => Promise<T>
): Promise<T> {
  const key = PREFIX + allocationId;
  const entry = kv.get<FactoryAllocationEvidence>(key);
  if (!entry) return call();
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
  return kv.get<FactoryAllocationEvidence>(PREFIX + allocationId)?.stoppedAt != null;
}

export function factoryAllocationNeverDispatched(
  kv: DurableObjectStorage['kv'],
  allocationId: string
) {
  return kv.get(FACTORY_EVIDENCE_ENABLED) === true && kv.get(PREFIX + allocationId) === undefined;
}

export function factoryProviderCallUnsettled(kv: DurableObjectStorage['kv'], allocationId: string) {
  return (kv.get<FactoryAllocationEvidence>(PREFIX + allocationId)?.pending.length ?? 0) > 0;
}

export function factoryAllocationNeedsStop(kv: DurableObjectStorage['kv'], allocationId: string) {
  const entry = kv.get<FactoryAllocationEvidence>(PREFIX + allocationId);
  return entry !== undefined && entry.stoppedAt === null;
}
