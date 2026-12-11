import { withTimeout } from '@kilocode/worker-utils';
import type {
  CloudAgentLiveStateUpdate,
  CloudAgentSessionId,
} from '@kilocode/session-ingest-contracts';
import { logger } from '../../logger.js';

/**
 * How long one background-activity invalidation covers. The browser reads the
 * wrapper inventory once per publication, so the window bounds how many reads
 * one busy turn can cause while keeping the strip responsive: a change
 * publishes at the leading edge, and changes inside the window collapse into
 * one trailing publication.
 */
export const BACKGROUND_ACTIVITY_PUBLISH_WINDOW_MS = 1_000;
export const LIVE_STATE_PUBLISH_TIMEOUT_MS = 5_000;

const ACTIVITY_WINDOW_KEY = 'background_activity_publish_window';

type ActivityWindow = { dueAt: number; dirty: boolean };

/** What one activity-changing event does to the publication window. */
export type ActivityWindowDecision =
  | { kind: 'leading'; window: ActivityWindow }
  | { kind: 'coalesced'; window: ActivityWindow };

/**
 * Leading edge publishes at once; later changes inside the window set `dirty`
 * and one trailing publication covers them. A window whose deadline passed
 * without an alarm pass (an evicted or busy object) starts a new leading edge
 * instead of publishing an unexplained trailing frame.
 */
export function decideActivityWindow(
  current: ActivityWindow | null,
  now: number
): ActivityWindowDecision {
  if (current !== null && now < current.dueAt) {
    return { kind: 'coalesced', window: { dueAt: current.dueAt, dirty: true } };
  }
  return {
    kind: 'leading',
    window: { dueAt: now + BACKGROUND_ACTIVITY_PUBLISH_WINDOW_MS, dirty: false },
  };
}

/** What an alarm pass owes for the stored window, or null when none is due. */
export function dueActivityPublication(
  current: ActivityWindow | null,
  now: number
): 'publish' | 'clear' | null {
  if (current === null || now < current.dueAt) return null;
  return current.dirty ? 'publish' : 'clear';
}

/**
 * The live-state publication seam for one Session DO. A wakeup or
 * background-activity frame only tells the browser to read (the wakeup prompt
 * stays on `getWakeup`); a personal sandbox frame is the observed snapshot,
 * while an organization sandbox frame is a routing-only read trigger because
 * the authorized organization read is the only source of that snapshot.
 * Activity frames are coalesced through a stored window so a burst of
 * transcript events cannot become a burst of reads.
 */
export function createSessionLiveStatePublisher(input: {
  storage: Pick<DurableObjectStorage, 'kv'>;
  cloudAgentSessionId: CloudAgentSessionId;
  publish: (update: CloudAgentLiveStateUpdate) => Promise<void>;
  schedule: (task: Promise<void>) => void;
}) {
  function deliver(
    update: CloudAgentLiveStateUpdate,
    edge: 'leading' | 'trailing' | 'single'
  ): void {
    const task = (async () => {
      try {
        await withTimeout(
          input.publish(update),
          LIVE_STATE_PUBLISH_TIMEOUT_MS,
          'Live-state publication timed out'
        );
        logger
          .withFields({
            event: 'cloud_agent_live_state_push',
            kind: update.kind,
            outcome: 'published',
            edge,
            sessionId: input.cloudAgentSessionId,
          })
          .info('Cloud agent live-state publication');
      } catch (error) {
        logger
          .withFields({
            event: 'cloud_agent_live_state_push',
            kind: update.kind,
            outcome: 'failed',
            edge,
            sessionId: input.cloudAgentSessionId,
            error: error instanceof Error ? error.message : String(error),
          })
          .warn('Cloud agent live-state publication failed');
      }
    })();
    input.schedule(task);
  }

  const storedWindow = (): ActivityWindow | null => {
    const raw = input.storage.kv.get<unknown>(ACTIVITY_WINDOW_KEY);
    if (raw === undefined) return null;
    if (
      typeof raw === 'object' &&
      raw !== null &&
      'dueAt' in raw &&
      typeof raw.dueAt === 'number' &&
      'dirty' in raw &&
      typeof raw.dirty === 'boolean'
    )
      return { dueAt: raw.dueAt, dirty: raw.dirty };
    input.storage.kv.delete(ACTIVITY_WINDOW_KEY);
    return null;
  };

  return {
    /** A read trigger; the authorized read returns the wakeup or a null bar. */
    publishWakeup(): void {
      deliver({ kind: 'wakeup', cloudAgentSessionId: input.cloudAgentSessionId }, 'single');
    },

    /**
     * A tenant-scoped roster read trigger, sent once a hosted summary is readable. A hosted chat
     * has no legacy row, so the roster cannot learn about it from a session event; the authorized
     * roster read is the authority.
     */
    publishRoster(): void {
      deliver({ kind: 'roster', cloudAgentSessionId: input.cloudAgentSessionId }, 'single');
    },

    publishSandboxStatus(sandbox: unknown, worktreeId: string | null): void {
      deliver(
        {
          kind: 'sandbox-status',
          cloudAgentSessionId: input.cloudAgentSessionId,
          worktreeId,
          sandbox,
        },
        'single'
      );
    },

    /**
     * Record that the wrapper's activity inventory may have changed. The caller
     * re-arms the alarm after the operation, so a coalesced change is delivered
     * by the alarm pass at the window deadline.
     */
    recordActivityChange(now = Date.now()): ActivityWindowDecision['kind'] {
      const decision = decideActivityWindow(storedWindow(), now);
      input.storage.kv.put(ACTIVITY_WINDOW_KEY, decision.window);
      if (decision.kind === 'leading')
        deliver(
          { kind: 'background-activity', cloudAgentSessionId: input.cloudAgentSessionId },
          'leading'
        );
      return decision.kind;
    },

    activityPublishDueAt(): number | null {
      return storedWindow()?.dueAt ?? null;
    },

    /** The alarm pass: publish one trailing invalidation when changes arrived. */
    publishActivityIfDue(now = Date.now()): void {
      const current = storedWindow();
      const due = dueActivityPublication(current, now);
      if (due === null) return;
      input.storage.kv.delete(ACTIVITY_WINDOW_KEY);
      if (due === 'publish')
        deliver(
          { kind: 'background-activity', cloudAgentSessionId: input.cloudAgentSessionId },
          'trailing'
        );
    },
  };
}

/**
 * Kilo events that can change the wrapper's background-activity inventory: a
 * shell job or subagent starts or ends, or the session starts or stops waiting
 * for input. Narrower than the browser's own former trigger set, so a stream of
 * tool updates cannot become a stream of inventory reads.
 *
 * Kilo v2 delivers these inside a `conversation.event` envelope, so the match
 * runs on the inner event type the SDK used to read.
 */
const ACTIVITY_EVENT_PREFIXES = [
  'session.shell.',
  'session.execution.',
  'session.synthetic',
  'question.',
  'permission.',
  'form.',
] as const;

/** The native event type a wire event carries, unwrapping `conversation.event`. */
function nativeEventType(event: { type: string; properties: unknown }): string {
  if (event.type !== 'conversation.event') return event.type;
  if (typeof event.properties !== 'object' || event.properties === null) return event.type;
  if (!('event' in event.properties)) return event.type;
  const inner = event.properties.event;
  if (typeof inner !== 'object' || inner === null) return event.type;
  if (!('type' in inner) || typeof inner.type !== 'string') return event.type;
  return inner.type;
}

export function isBackgroundActivityEvent(event: { type: string; properties: unknown }): boolean {
  const type = nativeEventType(event);
  if (ACTIVITY_EVENT_PREFIXES.some(prefix => type.startsWith(prefix))) return true;
  // A subagent is a child Kilo session; its creation starts one.
  if (type !== 'session.created') return false;
  const properties = event.properties;
  const info =
    typeof properties === 'object' && properties !== null && 'info' in properties
      ? properties.info
      : undefined;
  return (
    typeof info === 'object' &&
    info !== null &&
    'parentID' in info &&
    typeof info.parentID === 'string' &&
    info.parentID.length > 0
  );
}
