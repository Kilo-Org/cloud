import type { HarnessActivityEvent } from './harness-activity.js';
import type { KiloServer } from '../kilo-server-auth.js';

export type KiloFeedEvent = {
  type: string;
  properties: Record<string, unknown>;
  directory?: string;
  nativeRuntimeId: string;
  /**
   * Runtime key of the runtime that emitted the event: the route's session id
   * under per-session isolation, or the directory under directory-shared
   * isolation. Lets the turn manager attribute an event to the route that
   * produced it instead of trusting a descendant's reported parent, which can
   * point at another route in the same worktree.
   */
  runtimeKey?: string;
};

export type KiloEventFeedSource = Readonly<{
  directory: string;
  server: KiloServer;
  nativeRuntimeId: string;
}>;

export type KiloEventFeed = {
  open(): Promise<void>;
  close(): void;
};

/**
 * The contract between a runtime and its feed. The Kilo v2 feed
 * (`kilo2-event-feed.ts`) is the only implementation: it owns one native event
 * connection, reports harness activity, and leaves watchdog, timeout and
 * reconnect budgets to `kilo-runtime.ts`.
 */
export type KiloEventFeedOptions = {
  source: KiloEventFeedSource;
  /** The runtime's abort signal; aborting it ends the connection. */
  signal: AbortSignal;
  onEvent: (event: KiloFeedEvent) => void;
  onHarnessActivity?: (event: HarnessActivityEvent) => void;
  /** The connection ended or failed after `open()` resolved. */
  onFailure: () => void;
  log?: (message: string) => void;
};
