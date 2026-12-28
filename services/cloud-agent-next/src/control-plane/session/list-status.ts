import { decodeTime, ulid } from 'ulid';
import { z } from 'zod';
import {
  isDefaultSessionTitle,
  kilo2ConversationSourceSchema,
  publishCloudAgentSessionStatusSchema,
  sessionLiveSummaryChanged,
  sessionTitleSchema,
  type PublishCloudAgentSessionStatusParams,
  type SessionLiveSummary,
} from '@kilocode/session-ingest-contracts';
import { withTimeout } from '@kilocode/worker-utils';
import { logger } from '../../logger.js';
import type { SessionMessage } from './messages.js';
import type { PendingInteractions } from '../../sandbox-session/sandbox-control-event.js';

const LIST_STATUS_KEY = 'session_list_status';
export const LIST_STATUS_RETRY_MS = 30_000;
export const LIST_STATUS_REFRESH_MS = 60_000;
/** The Kilo v1 session card summary write window; a changed Kilo v2 summary refreshes at this pace. */
export const LIST_STATUS_SUMMARY_REFRESH_MS = 10_000;
const PUBLISH_TIMEOUT_MS = 5_000;

type ListStatus = PublishCloudAgentSessionStatusParams['status'];

export function deriveSessionListStatus(input: {
  messages: readonly Pick<SessionMessage, 'state'>[];
  nativeStatus: string | undefined;
  pendingInteractions: PendingInteractions | undefined;
  routeState: string;
}): ListStatus {
  const hasOpenMessage = input.messages.some(
    message => message.state === 'queued' || message.state === 'accepted'
  );
  if (
    !hasOpenMessage &&
    (input.routeState === 'failed' ||
      (input.messages.at(-1)?.state === 'failed' &&
        input.nativeStatus !== 'busy' &&
        input.nativeStatus !== 'retry'))
  )
    return 'failed';
  if (input.pendingInteractions?.permissions.length) return 'permission';
  if (input.pendingInteractions?.questions.length) return 'question';
  if (input.nativeStatus === 'retry' || input.nativeStatus === 'offline') return 'retry';
  if (input.nativeStatus === 'busy' || hasOpenMessage) return 'busy';
  if (input.routeState === 'failed' || input.messages.at(-1)?.state === 'failed') return 'failed';
  return 'idle';
}

/**
 * Events that write the transcript: the evidence session-ingest records as a
 * CLI's `last_activity_at`. Kilo v2 has no ingest client, so the Session DO
 * publishes it with the list status.
 */
export const TRANSCRIPT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'message.updated',
  'message.part.updated',
  'message.part.delta',
  'conversation.message.updated',
  'conversation.event',
]);

/**
 * The name a Kilo v2 `conversation.source` gives the session `sessionId`;
 * undefined for the source of another session, a missing title or a creation
 * placeholder. Kilo v1 never sends this event: its CLI reports its own titles
 * to session-ingest.
 */
export function nativeSessionTitle(source: unknown, sessionId: string): string | undefined {
  const parsed = kilo2ConversationSourceSchema.safeParse(source);
  if (
    !parsed.success ||
    parsed.data.session.id !== sessionId ||
    isDefaultSessionTitle(parsed.data.session.title)
  )
    return undefined;
  return sessionTitleSchema.safeParse(parsed.data.session.title).data;
}

const storedStatusSchema = z.object({
  update: publishCloudAgentSessionStatusSchema,
  dueAt: z.number().finite().nullable(),
});

export function createSessionListStatusOutbox(input: {
  storage: Pick<DurableObjectStorage, 'kv'>;
  publish: (update: PublishCloudAgentSessionStatusParams) => Promise<void>;
  /**
   * The Session Sync summary mirror of the same snapshot: status and activity only, never the
   * native rename (that is the CLI's title, not the user's override). A failure is recorded by the
   * sink and does not stop the ingest publication.
   */
  publishMetadata?: (update: PublishCloudAgentSessionStatusParams) => Promise<unknown>;
}) {
  let inFlight: Promise<void> | undefined;
  const current = () => {
    const raw = input.storage.kv.get<unknown>(LIST_STATUS_KEY);
    if (raw === undefined) return undefined;
    const parsed = storedStatusSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    input.storage.kv.delete(LIST_STATUS_KEY);
    logger.warn('Discarded invalid session list status; the current session will rebuild it');
    return undefined;
  };

  /**
   * `activityAt` is the latest transcript activity the Session DO observed; it
   * rides every snapshot and never moves back. `title` is a native rename: it
   * forces a snapshot, and stays in newer ones until a publication delivers it,
   * naming the snapshot that first carried it so ingest never applies a repeat
   * of a rename it already applied. `transcript` is the session card summary
   * and cost total of a Kilo v2 transcript; it rides every snapshot, and a
   * changed summary refreshes at most once per summary window, the first one
   * at once. `gitBranch` is a branch the wrapper observed; ingest applies it as
   * a metadata change and notifies the browser even when the status is the same.
   * An undelivered snapshot's branch rides a newer status change until a
   * publication succeeds, so a busy update cannot drop the pending notice.
   */
  function record(
    identity: Pick<
      PublishCloudAgentSessionStatusParams,
      'sessionId' | 'kiloUserId' | 'cloudAgentSessionId'
    >,
    status: ListStatus,
    now = Date.now(),
    observed: {
      activityAt?: number;
      title?: string;
      transcript?: { liveSummary: SessionLiveSummary; totalCostMicrodollars: number };
      gitBranch?: string;
      /** Publish a fresh snapshot even when status and activity are unchanged. */
      force?: boolean;
    } = {}
  ): void {
    const previous = current();
    // An undelivered snapshot is still pending: a newer snapshot keeps its
    // branch until one publication succeeds, so a busy update cannot drop the
    // only notification of a branch change.
    const undeliveredBranch =
      previous !== undefined && previous.dueAt !== null ? previous.update.gitBranch : undefined;
    const gitBranch = observed.gitBranch ?? undeliveredBranch;
    const recordedActivityAt =
      previous?.update.lastActivityAt === undefined
        ? -Infinity
        : Date.parse(previous.update.lastActivityAt);
    const activityAt = Math.max(observed.activityAt ?? -Infinity, recordedActivityAt);
    const sincePrevious =
      previous === undefined ? Infinity : now - Date.parse(previous.update.occurredAt);
    const recordedSummary = previous?.update.liveSummary;
    const summaryChanged =
      observed.transcript !== undefined &&
      (recordedSummary === undefined ||
        sessionLiveSummaryChanged(recordedSummary, observed.transcript.liveSummary));
    // Refresh on observed activity, not a timer that would keep a silent or
    // disconnected runtime looking fresh indefinitely. Busy and retry refresh on
    // any event; other statuses on newer transcript activity, so a wait on input
    // while subagents keep working still proves the session live.
    const activityDue =
      sincePrevious >= LIST_STATUS_REFRESH_MS &&
      (status === 'busy' || status === 'retry' || activityAt > recordedActivityAt);
    const summaryDue =
      summaryChanged &&
      (recordedSummary === undefined || sincePrevious >= LIST_STATUS_SUMMARY_REFRESH_MS);
    if (
      observed.force !== true &&
      observed.gitBranch === undefined &&
      observed.title === undefined &&
      previous?.update.status === status &&
      !activityDue &&
      !summaryDue
    )
      return;
    // The ULID source cursor survives eviction and wall-clock rollback. It uses
    // the existing ingest ordering contract, including same-millisecond changes.
    const at = Math.max(
      now,
      previous === undefined ? 0 : decodeTime(previous.update.transitionId) + 1
    );
    const transitionId = ulid(at);
    const rename =
      observed.title === undefined
        ? previous?.dueAt === null
          ? undefined
          : previous?.update.rename
        : { title: observed.title, transitionId };
    const snapshot = storedStatusSchema.safeParse({
      update: {
        ...identity,
        status,
        occurredAt: new Date(at).toISOString(),
        transitionId,
        ...(Number.isFinite(activityAt)
          ? { lastActivityAt: new Date(activityAt).toISOString() }
          : {}),
        ...(rename === undefined ? {} : { rename }),
        ...(gitBranch === undefined ? {} : { gitBranch }),
        ...(observed.transcript === undefined
          ? {}
          : {
              liveSummary: observed.transcript.liveSummary,
              totalCostMicrodollars: observed.transcript.totalCostMicrodollars,
            }),
      },
      dueAt: now,
    });
    if (!snapshot.success) {
      logger
        .withFields({ sessionId: identity.cloudAgentSessionId })
        .warn('Skipped invalid session list status; the turn is unaffected');
      return;
    }
    input.storage.kv.put(LIST_STATUS_KEY, snapshot.data);
  }

  async function deliver(now: number): Promise<void> {
    const pending = current();
    if (pending === undefined || pending.dueAt === null || pending.dueAt > now) return;
    // Reserve a retry before external I/O, so eviction or an ambiguous RPC
    // outcome cannot lose the latest snapshot. Newer statuses replace it.
    input.storage.kv.put(LIST_STATUS_KEY, { ...pending, dueAt: now + LIST_STATUS_RETRY_MS });
    try {
      await withTimeout(
        input.publish(pending.update),
        PUBLISH_TIMEOUT_MS,
        'Session status publish timed out'
      );
      // The mirror is a second sink of the same committed snapshot. It runs after the ingest
      // publication so a slow mirror never delays the status the session card already shows.
      if (input.publishMetadata !== undefined) {
        await input.publishMetadata(pending.update).catch(() => undefined);
      }
      if (current()?.update.transitionId === pending.update.transitionId) {
        input.storage.kv.put(LIST_STATUS_KEY, { ...pending, dueAt: null });
      }
    } catch {
      logger
        .withFields({ sessionId: pending.update.cloudAgentSessionId })
        .warn('Session list status publish failed; retry scheduled');
    }
  }

  function repair(now = Date.now()): Promise<void> {
    if (inFlight !== undefined) return inFlight;
    inFlight = deliver(now).finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  }

  return { record, repair, nextDueAt: () => current()?.dueAt ?? null };
}
