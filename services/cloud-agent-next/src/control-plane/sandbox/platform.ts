import type { Env } from '../../types.js';
import type { AllocationEvent, AllocationState, SandboxTimers } from './allocation.js';
import type { RouteSnapshot } from './routes.js';
import type { WorkspaceSpecSnapshot } from './workspace-spec.js';

/** Cached workspace spec and hydrated routes for one serialized maintenance pass. */
export type AlarmReadSnapshot = RouteSnapshot & WorkspaceSpecSnapshot;

export type DispatchOptions = {
  /**
   * Skip the alarm re-arm an allocation dispatch normally performs. Used when the caller re-arms
   * once after its serialized pass completes.
   */
  suppressReschedule?: boolean;
  /** Serialized read cache shared with the dispatch, invalidated on possible writes. */
  snapshot?: AlarmReadSnapshot;
};

/**
 * A hook that runs inside the transaction that writes the allocation row. It must be synchronous:
 * it may only perform synchronous storage mutations. An event that leaves the allocation unchanged
 * skips it.
 */
export type AllocationCommit = () => void;

/**
 * What every Sandbox DO owner and flow may use besides the owners it asks: the object's identity,
 * its clock settings, its serial queue and the two event wires. It holds no storage; owners get
 * that when they are built.
 */
export type Platform = {
  sandboxId: string;
  /** Read at call time: tests change the env on a live instance. */
  env(): Env;
  timers(): SandboxTimers;
  waitUntil(work: Promise<unknown>): void;
  /** The serial queue. Not re-entrant: a queued task must not enqueue. */
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  /**
   * "This happened to the allocation." Call it on the queue. `commit` runs inside
   * the same synchronous SQLite/KV transaction as the allocation row write and
   * must be synchronous. It is skipped when the event leaves the allocation
   * unchanged, such as a refused `ensure` or a holding `tick`.
   */
  dispatch(
    event: AllocationEvent,
    commit?: AllocationCommit,
    options?: DispatchOptions
  ): Promise<AllocationState>;

  /**
   * "One of my deadlines changed." Rearms the alarm from the stored allocation, so write the
   * allocation first, or from `state` when the caller already holds the stored one. Does not
   * enqueue, so a queued task may call it.
   */
  reschedule(state?: AllocationState): Promise<void>;
  /**
   * "I am about to store a deadline at `at`." Makes the alarm fire no later than `at` before that
   * write, so the deadline is kept even when the caller fails or the object is evicted before its
   * `reschedule`. Does not enqueue.
   */
  armBy(at: number): Promise<void>;
};
