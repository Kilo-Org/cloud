import { chainSave } from '@/lib/hooks/save-chain';
import { type OutboxRow } from '@/lib/persist/mutation-outbox';

/**
 * What one load did: applied its rows, failed to read them, or was superseded
 * by an identity change or retirement and applied nothing.
 */
export type OutboxLoadOutcome = 'loaded' | 'failed' | 'superseded';

export type LoadAttempt = {
  readonly id: number;
  readonly promise: Promise<OutboxLoadOutcome>;
};

/**
 * The store lifecycle is one tagged phase. Each phase owns the payload that
 * only it can have: rows and load failure live on the active phases, the
 * in-flight load lives on `loading`/`loaded`, and `retired` keeps just the
 * failure bit `hasLoadFailed` exposes until revival.
 */
export type StorePhase =
  | { kind: 'waiting'; reason: 'unstarted' | 'identity'; rows: readonly OutboxRow[] }
  | { kind: 'loading'; rows: readonly OutboxRow[]; attempt: LoadAttempt }
  | {
      kind: 'loaded';
      rows: readonly OutboxRow[];
      failed: boolean;
      attempt: LoadAttempt | null;
    }
  | { kind: 'retired'; failed: boolean };

type ActivePhase = Extract<StorePhase, { kind: 'loading' | 'loaded' }>;

export function activeAttempt(phase: StorePhase): LoadAttempt | null {
  if (phase.kind === 'loading' || phase.kind === 'loaded') {
    return phase.attempt;
  }
  return null;
}

export function ownedPhase(phase: StorePhase, attemptId: number): ActivePhase | null {
  if (phase.kind !== 'loading' && phase.kind !== 'loaded') {
    return null;
  }
  return phase.attempt?.id === attemptId ? phase : null;
}

export function phaseLoadFailed(phase: StorePhase): boolean {
  if (phase.kind === 'loaded' || phase.kind === 'retired') {
    return phase.failed;
  }
  return false;
}

export function withRows(phase: StorePhase, rows: readonly OutboxRow[]): StorePhase {
  if (phase.kind === 'retired') {
    return phase;
  }
  return { ...phase, rows };
}

export const EMPTY_OUTBOX_ROWS: readonly OutboxRow[] = Object.freeze([]);

export const storeKey = (userId: string | undefined): string => userId ?? '';

export function findOutboxRow(
  rows: readonly OutboxRow[],
  fingerprint: string,
  taxonomy: OutboxRow['taxonomy']
): OutboxRow | undefined {
  return rows.find(row => row.fingerprint === fingerprint && row.taxonomy === taxonomy);
}

export function isUnusedPhase(phase: StorePhase): boolean {
  return phase.kind === 'waiting' && phase.reason === 'unstarted';
}

export function serializeByFingerprint<T>(
  key: string,
  fingerprint: string,
  task: () => Promise<T>
): Promise<T> {
  return chainSave(`outbox-store:${key}\u0000${fingerprint}`, task);
}
