import { IdentityStoreError } from '../db/client';
import {
  NOTICE_CHANNEL_PLAN,
  type OutOfBandChannel,
  type RenderedNotice,
  noticeEmail,
  noticePush,
  renderNotice,
} from './kinds';
import type { ClaimedNotice, FinishResult, NoticeAttempt, NoticesAccess } from './store';
import type { ChannelOutcome, NoticeTransports } from './transports';

/**
 * Delivers claimed notices: push, then email, for the channels the kind uses and an earlier round
 * did not settle, then one finish statement with the round's attempts. The identity-store
 * connection is not held while a provider answers: the claim and the finish each open their own.
 *
 * A provider that throws counts as a retryable failure of its channel; the next channel is still
 * tried, and the notice comes back in a later round (design 5.13: a notice failure never blocks
 * the action that caused it, and the in-app row stays whatever happens).
 */

export type NoticeDeps = {
  notices: NoticesAccess;
  transports: NoticeTransports;
  now: () => Date;
};

export type DeliveryResult = {
  noticeId: string;
  attempts: NoticeAttempt[];
  finish: FinishResult;
};

/** Delivery rounds one claim takes at most; each round makes at most 2 provider calls. */
export const NOTICE_SWEEP_LIMIT = 20;

/**
 * Claims one background pass makes at most: while a claim comes back full, the pass claims again,
 * so up to 100 due notices go out each minute, oldest first, and a burst drains in minutes instead
 * of waiting past the 24-hour limit at 20 a minute.
 */
export const NOTICE_SWEEP_ROUNDS = 5;

/**
 * A pass starts no further claim this long after it began. A round waits at most 2 provider
 * timeouts, so a pass ends within about 50 seconds; a pass that overlaps the next minute's is still
 * safe, because a claim skips the rows another holds.
 */
export const NOTICE_SWEEP_DEADLINE_MS = 30_000;

/** Rows of each kind one background pass deletes at most. */
export const NOTICE_RETENTION_BATCH = 500;

/**
 * One sweep round finishes up to `NOTICE_SWEEP_LIMIT` notices sequentially on one connection, so
 * its operation deadline covers the whole batch rather than a single finish transaction.
 */
export const NOTICE_FINISH_BATCH_DEADLINE_MS = 60_000;

async function sendOn(
  channel: OutOfBandChannel,
  claimed: ClaimedNotice,
  rendered: RenderedNotice,
  transports: NoticeTransports
): Promise<ChannelOutcome> {
  try {
    if (channel === 'push') {
      if (transports.push === null) return 'not_configured';
      return await transports.push({
        accountId: claimed.accountId,
        idempotencyKey: `uts-notice:${claimed.noticeId}`,
        kind: claimed.kind,
        ...noticePush(rendered),
      });
    }
    if (transports.email === null) return 'not_configured';
    // The address on file when the event happened, the address on file now, and the address an
    // email change replaced, each once.
    const to = [
      ...new Set([claimed.recipientEmail, claimed.primaryEmail, claimed.oldEmail]),
    ].filter((address): address is string => address !== null);
    return await transports.email({
      to,
      ...noticeEmail(rendered, claimed.createdAt.getUTCFullYear()),
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'uts.notice.provider_failed',
        channel,
        kind: claimed.kind,
        error: error instanceof Error ? error.name : 'unknown',
      })
    );
    return 'retryable_failure';
  }
}

type ChannelDelivery = {
  planned: readonly OutOfBandChannel[];
  attempts: NoticeAttempt[];
};

/**
 * Renders and delivers the channels a round has not settled, without touching the identity store.
 * A text that cannot be rendered without a link (which `renderNotice` refuses) settles every
 * channel as a permanent failure: no retry renders it differently, and the in-app row still shows
 * the event.
 */
async function deliverChannels(deps: NoticeDeps, claimed: ClaimedNotice): Promise<ChannelDelivery> {
  const planned = NOTICE_CHANNEL_PLAN[claimed.kind];
  let rendered: RenderedNotice | null = null;
  try {
    rendered = renderNotice(claimed.kind, claimed.details, claimed.createdAt);
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'uts.notice.render_refused',
        kind: claimed.kind,
        error: error instanceof Error ? error.name : 'unknown',
      })
    );
  }
  const attempts: NoticeAttempt[] = [];
  for (const channel of planned) {
    if (claimed.settledChannels.includes(channel)) continue;
    const outcome =
      rendered === null
        ? 'permanent_failure'
        : await sendOn(channel, claimed, rendered, deps.transports);
    attempts.push({ channel, outcome, attemptedAt: deps.now() });
  }
  return { planned, attempts };
}

function logStaleClaim(claimed: ClaimedNotice): void {
  // The claim outlived its 5 minutes and another round took the notice; this result is dropped.
  console.error(
    JSON.stringify({ event: 'uts.notice.stale_claim', kind: claimed.kind, round: claimed.round })
  );
}

/**
 * One delivery round of a claimed notice. A text that cannot be rendered without a link (which
 * `renderNotice` refuses) settles every channel as a permanent failure: no retry renders it
 * differently, and the in-app row still shows the event.
 */
export async function deliverClaimed(
  deps: NoticeDeps,
  claimed: ClaimedNotice
): Promise<DeliveryResult> {
  const { planned, attempts } = await deliverChannels(deps, claimed);
  const finish = await deps.notices(store =>
    store.finishNotice({
      noticeId: claimed.noticeId,
      claimId: claimed.claimId,
      planned,
      attempts,
    })
  );
  if (finish.outcome === 'stale_claim') logStaleClaim(claimed);
  return { noticeId: claimed.noticeId, attempts, finish };
}

/** Claims one notice and delivers it; null when it is not due (delivered, or claimed elsewhere). */
export async function dispatchNotice(
  deps: NoticeDeps,
  noticeId: string
): Promise<DeliveryResult | null> {
  const claimed = await deps.notices(store => store.claimNotice(noticeId));
  return claimed === null ? null : await deliverClaimed(deps, claimed);
}

export type SweepResult = {
  claimed: number;
  delivered: number;
  pending: number;
  failed: number;
  /** Rounds whose finish statement failed; their notices come back after 5 minutes. */
  unfinished: number;
  retention: { status: 'done'; deleted: number } | { status: 'failed' };
};

function errorFields(error: unknown) {
  return error instanceof IdentityStoreError
    ? { failure: error.failure, sqlState: error.sqlState }
    : { error: error instanceof Error ? error.name : 'unknown' };
}

/** A retention failure is logged and answered, not thrown. */
export async function retainNotices(notices: NoticesAccess): Promise<SweepResult['retention']> {
  try {
    const steps = await notices(store => store.maintainNoticeRows(NOTICE_RETENTION_BATCH));
    return { status: 'done', deleted: steps.reduce((total, step) => total + step.deleted, 0) };
  } catch (error) {
    console.error(JSON.stringify({ event: 'uts.notice.retention_failed', ...errorFields(error) }));
    return { status: 'failed' };
  }
}

/**
 * The background pass: claims up to `NOTICE_SWEEP_LIMIT` due notices (new ones whose immediate
 * delivery never ran, retries, and claims left by a stopped Worker), delivers them in parallel,
 * and claims again while the claim came back full, at most `NOTICE_SWEEP_ROUNDS` times and never
 * after `NOTICE_SWEEP_DEADLINE_MS`; then it runs one retention step. A delivered round's notices
 * are finished or pending for a later minute, so no round claims them again. A failed retention
 * step is logged and does not fail the pass.
 */
export async function sweepNotices(deps: NoticeDeps): Promise<SweepResult> {
  const startedAt = deps.now().getTime();
  const result: SweepResult = {
    claimed: 0,
    delivered: 0,
    pending: 0,
    failed: 0,
    unfinished: 0,
    retention: { status: 'failed' },
  };
  for (let round = 0; round < NOTICE_SWEEP_ROUNDS; round += 1) {
    if (round > 0 && deps.now().getTime() - startedAt >= NOTICE_SWEEP_DEADLINE_MS) break;
    const claimed = await deps.notices(store => store.claimDueNotices(NOTICE_SWEEP_LIMIT));
    result.claimed += claimed.length;
    const deliveries = await Promise.allSettled(
      claimed.map(async notice => ({ claimed: notice, ...(await deliverChannels(deps, notice)) }))
    );
    const pendingFinishes: (ChannelDelivery & { claimed: ClaimedNotice; settled: boolean })[] = [];
    for (const settled of deliveries) {
      if (settled.status === 'rejected') {
        result.unfinished += 1;
        console.error(
          JSON.stringify({ event: 'uts.notice.finish_failed', ...errorFields(settled.reason) })
        );
        continue;
      }
      pendingFinishes.push({ ...settled.value, settled: false });
    }
    if (pendingFinishes.length > 0) {
      const markFinished = (
        pending: (typeof pendingFinishes)[number],
        finish: FinishResult
      ): void => {
        if (pending.settled) return;
        pending.settled = true;
        if (finish.outcome === 'finished') result[finish.delivery] += 1;
        else logStaleClaim(pending.claimed);
      };
      const markUnfinished = (pending: (typeof pendingFinishes)[number], error: unknown): void => {
        if (pending.settled) return;
        pending.settled = true;
        result.unfinished += 1;
        console.error(JSON.stringify({ event: 'uts.notice.finish_failed', ...errorFields(error) }));
      };
      try {
        await deps.notices(
          async store => {
            for (const pending of pendingFinishes) {
              // The batch may have aborted while the previous finish was in flight; every notice is
              // already settled then, so do not start detached store work after sweepNotices returns.
              if (pending.settled) break;
              try {
                const finish = await store.finishNotice({
                  noticeId: pending.claimed.noticeId,
                  claimId: pending.claimed.claimId,
                  planned: pending.planned,
                  attempts: pending.attempts,
                });
                markFinished(pending, finish);
              } catch (error) {
                markUnfinished(pending, error);
              }
            }
          },
          { operationDeadlineMillis: NOTICE_FINISH_BATCH_DEADLINE_MS }
        );
      } catch (error) {
        // A connection-level failure or the operation deadline rejects the whole batch; count
        // every notice that has not settled, and ignore any finish that settles later.
        for (const pending of pendingFinishes) markUnfinished(pending, error);
      }
    }
    if (claimed.length < NOTICE_SWEEP_LIMIT) break;
  }
  result.retention = await retainNotices(deps.notices);
  return result;
}
