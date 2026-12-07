import { GLANCEABLE_SNAPSHOT_EXPIRY_MS } from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  type SessionLiveActivityContentState,
  sessionLiveActivityContentStateSchema,
} from '@kilocode/notifications';
import { z } from 'zod';

import { toDiagnosticError } from './diagnostic-error';
import {
  aggregateCardWork,
  deliverGlanceableSnapshot,
  type GlanceableDeliveryDeps,
  hasSessionCardIo,
} from './glanceable-delivery';
import { deliverSessionCards, type SessionCardMemory } from './session-card-delivery';

/**
 * At most one aggregate device wake per account scope per window for a refresh
 * that does not carry an approval move. A change inside the window leaves a
 * trailing refresh for the DO alarm, so the final counts still land. See #6112:
 * these surfaces must never add device wakeups; the one exception is the
 * approval path, which uses the shorter `GLANCEABLE_APPROVAL_MIN_INTERVAL_MS`
 * below so the Approve control stays responsive, and still coalesces a burst
 * into one wake per interval rather than one per change.
 */
export const GLANCEABLE_DELIVERY_MIN_INTERVAL_MS = 10_000;

/**
 * Minimum interval between two device wakes for a refresh that carries an
 * approval move. `needsApproval` gates the Approve control, so that path must
 * advance promptly on the locked and background surfaces rather than wait out
 * the full window, exactly as the in-app publisher emits a question <->
 * permission move without waiting. One eighth of the window keeps the control
 * inside a screen-refresh interval; a move inside the interval is deferred and
 * lands from the trailing alarm.
 */
export const GLANCEABLE_APPROVAL_MIN_INTERVAL_MS = GLANCEABLE_DELIVERY_MIN_INTERVAL_MS / 8;

/**
 * Ceiling for the trailing-refresh retry backoff. A permanently failing build
 * or transport re-arms its pending record instead of dropping the deferred
 * counts, so without a ceiling it would rebuild and resend every window
 * forever. Backing off to at most one attempt per five minutes bounds that
 * loop while still landing the counts once the route recovers.
 */
export const GLANCEABLE_REFRESH_RETRY_MAX_MS = 5 * 60_000;

/**
 * Wait before the next trailing attempt, from the number of consecutive
 * attempts that failed to deliver a snapshot: one window for the first, then
 * doubling up to the ceiling. A landed delivery or a fresh deferral drops the
 * count, so a route that recovers is back to the normal cadence at once.
 */
export function glanceableRetryDelayMs(attempts: number): number {
  const delay = GLANCEABLE_DELIVERY_MIN_INTERVAL_MS * 2 ** Math.max(0, attempts - 1);
  return Math.min(delay, GLANCEABLE_REFRESH_RETRY_MAX_MS);
}

/** KV `storage.delete(keys)` throws above this many keys in one call. */
const DELETE_BATCH_SIZE = 128;

async function deleteStorageKeys(
  storage: DurableObjectStorage,
  keys: readonly string[]
): Promise<void> {
  for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
    await storage.delete(keys.slice(i, i + DELETE_BATCH_SIZE));
  }
}

const scopeSchema = z.object({
  userId: z.string().min(1),
  organizationId: z.string().min(1).nullable(),
});

const refreshStateSchema = z.object({
  revision: z.number().int().positive(),
  updatedAt: z.string().datetime(),
  apnsTimestampSeconds: z.number().int().nonnegative(),
});
// `needsInputSince` comes from the session rows on every build, so no eligible
// interval is carried across revisions and only the dates are validated here.
const snapshotTimestampsSchema = refreshStateSchema
  .pick({ updatedAt: true })
  .extend({ expiresAt: z.string().datetime(), needsInputSince: z.string().datetime().nullable() });

/**
 * The last device wake for a scope, used to rate-limit aggregate delivery. A
 * failed attempt writes the same record with `outcome: 'failed'` — it still
 * spends the window, but it delivered no snapshot, so a trailing refresh must
 * not read it as a landed delivery that supersedes its deferred change.
 * Optional for records written before this field existed: those only ever came
 * from a successful delivery.
 */
const deliveryStateSchema = z.object({
  deliveredAt: z.number(),
  outcome: z.enum(['delivered', 'failed']).optional(),
});

/** A refresh deferred until the delivery window elapses. */
const pendingRefreshSchema = z.object({
  userId: z.string().min(1),
  organizationId: z.string().min(1).nullable(),
  dueAt: z.number(),
  // When the deferral was written. A delivery can tell a record it superseded
  // from one that landed while it was in flight only by write time: both carry
  // the same `dueAt` when they defer inside the same window. Optional for
  // records written before this field existed.
  deferredAt: z.number().optional(),
  // Consecutive trailing attempts that failed to deliver this change. Each
  // re-arm increments it so a permanently failing build or transport backs off
  // instead of re-arming every window forever; a new deferral or a landed
  // delivery clears it. Optional for records written before this field existed.
  attempts: z.number().int().nonnegative().optional(),
  // Set when the deferred change carries an approval move. The trailing
  // refresh that lands it must not be bounced a second time by the delivery
  // window it was deferred out of. Optional: a record without it defers a
  // counts-only change, which only ever lands after the full window.
  approvalChanged: z.boolean().optional(),
});
type PendingGlanceableRefresh = z.infer<typeof pendingRefreshSchema>;
type DeliveryState = z.infer<typeof deliveryStateSchema>;

const PENDING_PREFIX = 'glanceable-pending:';

function pendingKey(scope: { userId: string; organizationId: string | null }): string {
  return `${PENDING_PREFIX}${JSON.stringify([scope.userId, scope.organizationId])}`;
}

/** The delivery record's key, so the sweep can read it before it runs a refresh. */
function deliveryStateKey(scope: { userId: string; organizationId: string | null }): string {
  return `glanceable:${JSON.stringify([scope.userId, scope.organizationId])}:delivery`;
}

/**
 * Whether a pending record read after a delivery is the same one that was
 * already stored when the delivery started. A deferral written while the
 * delivery was in flight carries a later `deferredAt`, so the delivery must not
 * cancel it: its counts are not in the delivered snapshot.
 */
function isSameDeferral(
  before: PendingGlanceableRefresh | undefined,
  after: PendingGlanceableRefresh | undefined
): boolean {
  if (before === undefined || after === undefined) return before === after;
  return before.dueAt === after.dueAt && before.deferredAt === after.deferredAt;
}

/**
 * Re-arm the deferred change a trailing refresh owes when nothing else carried
 * it, so the flush's consumed pending record is replaced instead of dropped.
 *
 * `buildSnapshot` is awaited after the revision bump, so a concurrent refresh
 * for this scope can deliver while the fetch is in flight. That delivery
 * already covers the change; re-arming would leave a record the alarm later
 * fires a redundant build+send for. Two things keep that from happening:
 *
 * - The delivery record is read and the re-arm is written in one transaction,
 *   the same slot the superseding delivery writes. If the delivery commits
 *   first this read sees it and skips; if the re-arm commits first the
 *   delivery's own landing transaction sees the re-arm and removes it. A plain
 *   read-then-write pair would let the delivery land in between and leave a
 *   record behind.
 * - The re-arm keeps the deferral's original write time in `deferredAt`. The
 *   landing transaction cancels a pending record whose change predates the
 *   delivery's revision, so a re-arm written while the delivery was in flight
 *   is still recognised as superseded. Without the preserved time its own
 *   `deferredAt` would look newer than the snapshot and survive.
 *
 * Skip the re-arm when a delivery actually landed, told by the outcome in the
 * record it wrote: the failure branch writes the same record with
 * `outcome: 'failed'` after spending the window, and treating that as a landed
 * delivery would drop the deferred change with no pending record and no alarm
 * left to retry it. A record without an outcome predates the field and only
 * ever meant a delivery. A pending record already in the slot is a newer
 * deferral this flush did not consume; leave its deadline alone.
 *
 * Each re-arm increments the consumed record's `attempts` and spaces the
 * deadline by `glanceableRetryDelayMs`, so a build or transport that keeps
 * failing retries at a bounded rate instead of every window forever.
 */
async function rearmTrailingRefresh(
  scope: { userId: string; organizationId: string | null },
  storage: DurableObjectStorage,
  deliveryKey: string,
  deliveryAtStart: DeliveryState | undefined,
  deferredChangeAt: number | undefined,
  retryAttempts: number | undefined,
  approvalChanged: boolean,
  nowMs: () => number
): Promise<void> {
  const pendingK = pendingKey(scope);
  const now = nowMs();
  const attempts = (retryAttempts ?? 0) + 1;
  await storage.transaction(async tx => {
    const landed = deliveryStateSchema.optional().parse(await tx.get(deliveryKey));
    if (
      landed !== undefined &&
      landed.outcome !== 'failed' &&
      landed.deliveredAt !== deliveryAtStart?.deliveredAt
    ) {
      return;
    }
    if ((await tx.get(pendingK)) !== undefined) return;
    await tx.put<PendingGlanceableRefresh>(pendingK, {
      userId: scope.userId,
      organizationId: scope.organizationId,
      dueAt: now + glanceableRetryDelayMs(attempts),
      deferredAt: deferredChangeAt ?? now,
      attempts,
      // A retried approval move is still an approval move: without the flag its
      // next attempt would be bounced by the window it was deferred out of.
      ...(approvalChanged ? { approvalChanged: true } : {}),
    });
  });
}

/** The user DO owns these records; no ordering or interval state lives in a Worker instance. */
export async function refreshGlanceableSnapshot(
  params: { userId: string; organizationId: string | null },
  storage: DurableObjectStorage,
  deps: GlanceableDeliveryDeps,
  nowMs: () => number = Date.now,
  options: {
    trailing?: boolean;
    approvalChanged?: boolean;
    deferredAt?: number;
    attempts?: number;
  } = {}
): Promise<void> {
  const scope = scopeSchema.parse(params);
  const key = `glanceable:${JSON.stringify([scope.userId, scope.organizationId])}`;
  const deliveryKey = deliveryStateKey(scope);
  // Rate-limit the device wake per scope. A change inside the interval is
  // deferred to the alarm rather than dropped, so the final counts land.
  // `needsApproval` gates the Approve control, which must appear and clear on
  // the locked/background surfaces promptly, so that path uses the shorter
  // approval interval.
  const delivery = deliveryStateSchema.optional().parse(await storage.get(deliveryKey));
  const floorMs =
    options.approvalChanged === true
      ? GLANCEABLE_APPROVAL_MIN_INTERVAL_MS
      : GLANCEABLE_DELIVERY_MIN_INTERVAL_MS;
  if (delivery !== undefined && nowMs() - delivery.deliveredAt < floorMs) {
    const now = nowMs();
    const dueAt = delivery.deliveredAt + floorMs;
    // Merge with a deferral already stored instead of overwriting it, so an
    // approval deferral keeps its floor deadline when a counts-only change
    // defers later in the same window: the earliest deadline wins, and the
    // approval exemption travels with it. The write time stays this change's,
    // so a delivery that lands meanwhile cannot treat its counts as covered.
    const stored = pendingRefreshSchema.optional().parse(await storage.get(pendingKey(scope)));
    const storedDueAt = stored?.dueAt;
    const storedAttempts = stored?.attempts;
    const keepStoredDeadline = storedDueAt !== undefined && storedDueAt <= dueAt;
    const effectiveDueAt = keepStoredDeadline ? storedDueAt : dueAt;
    const approvalChanged = options.approvalChanged === true || stored?.approvalChanged === true;
    await storage.put<PendingGlanceableRefresh>(pendingKey(scope), {
      userId: scope.userId,
      organizationId: scope.organizationId,
      dueAt: effectiveDueAt,
      deferredAt: now,
      // A fresh change retries at the normal cadence, so the backoff of a
      // record it replaces is dropped unless that record's deadline is kept and
      // has not elapsed: a record already due is about to be flushed, and its
      // lost attempts do not describe this change.
      ...(keepStoredDeadline && storedDueAt > now && storedAttempts !== undefined
        ? { attempts: storedAttempts }
        : {}),
      ...(approvalChanged ? { approvalChanged: true } : {}),
    });
    const currentAlarm = await storage.getAlarm();
    // Only keep an alarm that will actually fire and reschedule before the
    // stored deadline. A past alarm is not a usable schedule — it may be a stale
    // record left by a restart — so a deferral must (re)arm at that deadline or
    // the trailing delivery that lands the final counts is never delivered.
    if (currentAlarm === null || currentAlarm <= now || effectiveDueAt < currentAlarm) {
      await storage.setAlarm(effectiveDueAt);
    }
    return;
  }
  // The delivery that follows supersedes any deferral already stored: its
  // snapshot is built after that change. A deferral written while it is in
  // flight is not superseded, so remember the one that existed at the start and
  // keep a newer one when the delivery completes.
  const pendingBeforeDelivery = pendingRefreshSchema
    .optional()
    .parse(await storage.get(pendingKey(scope)));
  // Row renewal or temporary absence cannot prove that the native token is live.
  const iosEndPrefix = (token: string) => `glanceable-ios-end:${JSON.stringify(token)}:`;
  // A card raised by push-to-start carries no update token until the app runs
  // and adopts it, so nothing here can update or end it. Without this fence
  // every later refresh raises another card and the Lock Screen stacks them.
  const iosStartPrefix = 'glanceable-ios-start:';
  const iosStartKey = (token: string) => `${iosStartPrefix}${JSON.stringify(token)}`;
  const request = await storage.transaction(async tx => {
    const previous = refreshStateSchema.optional().parse(await tx.get(key));
    const now = nowMs();
    const next = {
      revision: (previous?.revision ?? 0) + 1,
      updatedAt: new Date(
        Math.max(now, previous ? Date.parse(previous.updatedAt) + 1 : now)
      ).toISOString(),
      // APNs orders by whole seconds. Reserve a strict order even for same-second refreshes.
      apnsTimestampSeconds: Math.max(
        Math.floor(now / 1000),
        (previous?.apnsTimestampSeconds ?? 0) + 1
      ),
    };
    await tx.put(key, next);
    return next;
  });

  const snapshot = await deps.buildSnapshot(scope.userId, scope.organizationId);
  const isCurrent = async () =>
    refreshStateSchema.parse(await storage.get(key)).revision === request.revision;
  const cardMemory = sessionCardMemory(storage, scope);
  if (snapshot === 'access_denied') {
    // The user lost the scope: end its session cards at once (spec "Ending"
    // rule 2). Nothing else in the scope may be delivered.
    if (hasSessionCardIo(deps)) {
      await deliverSessionCards(
        {
          ...scope,
          sources: 'end_all',
          updatedAt: request.updatedAt,
          timestampSeconds: request.apnsTimestampSeconds,
          nowSeconds: Math.floor(nowMs() / 1000),
        },
        {
          listIosSessionActivityTokens: deps.listIosSessionActivityTokens,
          sendIosSessionLiveActivity: deps.sendIosSessionLiveActivity,
          listAndroidSessionTokens: deps.listAndroidSessionTokens,
          sendAndroidSessionLiveUpdate: deps.sendAndroidSessionLiveUpdate,
          sessionCardMemory: cardMemory,
          isCurrent,
        }
      );
    }
    return;
  }
  // Only the authoritative happy/empty result can change an eligible interval.
  if (snapshot === null || (snapshot.status !== 'happy' && snapshot.status !== 'empty')) {
    // A trailing refresh owes the deferred change its final counts. Production
    // `buildSnapshot` returns null (it never throws) when the route or its
    // credentials fail, and the flush has already consumed the pending record,
    // so re-arm the next window instead of dropping the change with no alarm.
    if (options.trailing === true) {
      await rearmTrailingRefresh(
        scope,
        storage,
        deliveryKey,
        delivery,
        options.deferredAt,
        options.attempts,
        options.approvalChanged === true,
        nowMs
      );
    }
    return;
  }
  // The shared wire schema accepts strings; validate the dates before delivery.
  snapshotTimestampsSchema.parse(snapshot);

  const committed = await storage.transaction(async tx => {
    const current = refreshStateSchema.parse(await tx.get(key));
    if (current.revision !== request.revision) return null;
    const aligned = {
      revision: request.revision,
      updatedAt: request.updatedAt,
      expiresAt: new Date(
        Date.parse(request.updatedAt) +
          Date.parse(snapshot.expiresAt) -
          Date.parse(snapshot.updatedAt)
      ).toISOString(),
    };
    return {
      ...snapshot,
      ...aligned,
      // The aggregate card counts share the revision and times of the snapshot.
      ...(snapshot.liveActivitySnapshot === undefined
        ? {}
        : { liveActivitySnapshot: { ...snapshot.liveActivitySnapshot, ...aligned } }),
    };
  });
  if (committed === null) {
    // A concurrent refresh bumped the revision while this build was in flight,
    // so the newer revision owns the surface and this attempt must not deliver.
    // It can still have delivered nothing — its own build returns no snapshot
    // when the route fails, and a failed attempt only records a spent window —
    // while the sweep has already consumed the pending record. Re-arm the
    // deferred change unless a delivery actually landed, exactly as the
    // no-snapshot branch above does.
    if (options.trailing === true) {
      await rearmTrailingRefresh(
        scope,
        storage,
        deliveryKey,
        delivery,
        options.deferredAt,
        options.attempts,
        options.approvalChanged === true,
        nowMs
      );
    }
    return;
  }

  // Content-free success evidence for the one-build-per-window invariant
  // (§4.15 rules: identifiers and aggregate counts, never session content).
  // Without this line a passing delivery window leaves no trace in the
  // notifications log and the per-scope window cannot be audited.
  console.log({
    event: 'glanceable_snapshot_build',
    scope: [scope.userId, scope.organizationId],
    revision: request.revision,
    trailing: options.trailing === true,
    status: committed.status,
    running: committed.running,
    needsInput: committed.needsInput,
    idle: committed.idle,
    needsApproval: committed.needsApproval ?? 0,
  });

  const { eligible } = aggregateCardWork(committed);
  try {
    await deliverGlanceableSnapshot(scope, {
      ...deps,
      buildSnapshot: async () => committed,
      apnsTimestampSeconds: request.apnsTimestampSeconds,
      isCurrent,
      sessionCardMemory: cardMemory,
      listIosActivityTokens: async (userId, organizationId) => {
        const tokens = await deps.listIosActivityTokens(userId, organizationId);
        const current = refreshStateSchema.parse(await storage.get(key));
        if (current.revision !== request.revision) return [];
        const withoutFencedStarts = await dropFencedStarts(tokens, storage, {
          prefix: iosStartPrefix,
        });
        // Empty work can retry ends. Eligible work excludes every accepted or uncertain end.
        if (!eligible) return withoutFencedStarts;
        const retiring = await Promise.all(
          withoutFencedStarts.map(async ({ token, kind }) =>
            kind === 'ios_activity'
              ? (await storage.list({ prefix: iosEndPrefix(token), limit: 1 })).size > 0
              : false
          )
        );
        return withoutFencedStarts.filter((_, index) => !retiring[index]);
      },
      onIosStarted: async token => {
        // Hold the fence for the whole maximum life of the card it raised. An
        // orphan card cannot be ended remotely, so a second one would simply sit
        // beside it until ActivityKit dismisses them both.
        await storage.put(iosStartKey(token), Date.now() + GLANCEABLE_SNAPSHOT_EXPIRY_MS);
      },
      beforeIosEnd: async token => {
        return storage.transaction(async tx => {
          const current = refreshStateSchema.parse(await tx.get(key));
          if (current.revision !== request.revision) return false;
          // Each revision sends at most one end per token. Keep its obligation separate.
          await tx.put(`${iosEndPrefix(token)}${key}:${request.revision}`, true);
          return true;
        });
      },
      onIosEndRejected: async token => {
        // A delayed rejection releases only its attempt, not another pending or accepted end.
        await storage.delete(`${iosEndPrefix(token)}${key}:${request.revision}`);
      },
    });
  } catch (error) {
    // A failed attempt still spent the window: the send reached for every
    // device (or the transport is down for all of them), and without a
    // recorded window every later change inside GLANCEABLE_DELIVERY_MIN_INTERVAL_MS
    // retries the whole build+send at once — a failing transport turns each
    // session flip into another burst of builds and device wakes. One attempt
    // per window per scope, and the trailing refresh still carries the final
    // counts at the window end. Re-check the revision first so a superseded
    // attempt opens no window (same rule as the delivered path below), and
    // keep any pending trailing refresh so the deferred change still lands.
    // The error propagates: the entrypoints' existing failure logs stay the
    // per-attempt evidence.
    const current = refreshStateSchema.optional().parse(await storage.get(key));
    if (current?.revision === request.revision) {
      await storage.put(deliveryKey, { deliveredAt: nowMs(), outcome: 'failed' });
    }
    throw error;
  }

  // A superseded delivery sent nothing: a newer revision already owns the
  // surface, so opening a window or cancelling its trailing refresh here would
  // drop the change that superseded this one. Re-check the revision first.
  const current = refreshStateSchema.optional().parse(await storage.get(key));
  if (current?.revision !== request.revision) return;

  // A delivered snapshot starts the next window and cancels the trailing
  // refresh it superseded. The record write and the cancel are one transaction
  // so the re-arm in `rearmTrailingRefresh` cannot interleave: whichever
  // commits second sees the other and either skips or removes the record, so a
  // re-arm can never survive as a redundant device wake.
  const deliveredAt = nowMs();
  const deliveredRevisionAt = Date.parse(request.updatedAt);
  await storage.transaction(async tx => {
    await tx.put(deliveryKey, { deliveredAt, outcome: 'delivered' });
    const pendingAfterDelivery = pendingRefreshSchema
      .optional()
      .parse(await tx.get(pendingKey(scope)));
    if (pendingAfterDelivery === undefined) return;
    // A deferral whose change predates this delivery's revision is in the
    // snapshot, whether it was the one this delivery superseded or a re-arm
    // written while the delivery was in flight (a re-arm carries the original
    // deferral's write time). A deferral written after the revision (an
    // approval-exempt delivery can run inside an open window) is not in the
    // snapshot, so keep it: its counts must still land on the trailing alarm.
    const supersededByRevision =
      pendingAfterDelivery.deferredAt !== undefined &&
      pendingAfterDelivery.deferredAt <= deliveredRevisionAt;
    if (isSameDeferral(pendingBeforeDelivery, pendingAfterDelivery) || supersededByRevision) {
      await tx.delete(pendingKey(scope));
    }
  });
  // One delivery event per window per scope; the trailing flush's line carries
  // the final counts so a deferred burst settles on them.
  console.log({
    event: 'glanceable_delivery',
    scope: [scope.userId, scope.organizationId],
    revision: request.revision,
    trailing: options.trailing === true,
    status: committed.status,
    running: committed.running,
    needsInput: committed.needsInput,
    idle: committed.idle,
    needsApproval: committed.needsApproval ?? 0,
  });
}

/**
 * Deliver every deferred refresh whose window has elapsed, then report the
 * earliest deadline still pending so the caller can reschedule its alarm.
 *
 * A scope that throws must not abort the sweep or the DO's idem GC, so each
 * refresh is isolated. The pending record is consumed before the refresh runs,
 * so a refresh that throws (a rejected build or a rejected transport) re-arms
 * the record here: a build that returns no snapshot re-arms itself, and a
 * record written while the sweep runs is caught by the second list. Either way
 * the deferred change keeps a deadline instead of being dropped.
 */
export async function flushDueGlanceableRefreshes(
  storage: DurableObjectStorage,
  deps: GlanceableDeliveryDeps,
  nowMs: () => number = Date.now
): Promise<number | null> {
  const pending = await storage.list<PendingGlanceableRefresh>({ prefix: PENDING_PREFIX });
  for (const [key, record] of pending) {
    if (record.dueAt > nowMs()) continue;
    const scope = { userId: record.userId, organizationId: record.organizationId };
    const deliveryKey = deliveryStateKey(scope);
    // The re-arm below tells a delivery that landed while the refresh ran apart
    // from one already recorded by comparing this read with the record's at
    // re-arm time, so it must happen before the refresh starts.
    const deliveryAtStart = deliveryStateSchema.optional().parse(await storage.get(deliveryKey));
    await storage.delete(key);
    try {
      await refreshGlanceableSnapshot(scope, storage, deps, nowMs, {
        trailing: true,
        deferredAt: record.deferredAt,
        attempts: record.attempts,
        // A deferred approval move lands on the short floor, not the window it
        // was deferred out of, or the Approve control would wait the window.
        approvalChanged: record.approvalChanged === true,
      });
    } catch (error) {
      console.warn('Glanceable trailing refresh failed', {
        scope: [record.userId, record.organizationId],
        error: toDiagnosticError('glanceable_refresh', error).message,
      });
      // The refresh threw before it could deliver or re-arm itself: the build
      // rejected (a network/DNS failure on the snapshot route) or the transport
      // rejected. The pending record was consumed above, so re-arm the next
      // window or the deferred counts are dropped with no alarm left to retry
      // them. Re-arm through the same transaction-hardened helper the trailing
      // refresh uses, not a plain get-then-put: a delivery landing between the
      // slot check and the write would leave a record behind that later fires a
      // redundant device wake. A record written while the refresh ran already
      // owns the key and a later deadline; only an empty slot is re-armed. Keep
      // the consumed record's write time: a delivery that lands later covers
      // that change and cancels this record, while a fresh `now` would look
      // newer than the delivery's snapshot and survive as a redundant wake. The
      // re-arm escalates the consumed record's backoff so a permanently failing
      // route is retried at a bounded rate, not once per window forever.
      await rearmTrailingRefresh(
        scope,
        storage,
        deliveryKey,
        deliveryAtStart,
        record.deferredAt,
        record.attempts,
        record.approvalChanged === true,
        nowMs
      );
    }
  }

  // Re-list so a record written during the sweep is not stranded.
  return earliestPendingGlanceableRefresh(storage);
}

/**
 * `flushDueGlanceableRefreshes` with its own failures contained. The
 * NotificationChannelDO alarm runs the flush before its idem/rate-limit GC, and
 * that GC is storage reclamation that must not be skipped by a transient
 * glanceable failure (a rejected `list`, a bug in the sweep). The alarm re-reads
 * the pending deadlines after the GC, so a swallowed failure still reschedules
 * the trailing delivery instead of stranding it.
 */
export async function flushDueGlanceableRefreshesSafely(
  storage: DurableObjectStorage,
  deps: GlanceableDeliveryDeps,
  nowMs: () => number = Date.now
): Promise<number | null> {
  try {
    return await flushDueGlanceableRefreshes(storage, deps, nowMs);
  } catch (error) {
    console.warn('Glanceable trailing refresh sweep failed', {
      error: toDiagnosticError('glanceable_refresh', error).message,
    });
    return null;
  }
}

/**
 * The NotificationChannelDO alarm's sweep under the staging push gate
 * (`push-gate.ts`), in place of `flushDueGlanceableRefreshesSafely`: nothing is
 * delivered and no due time is rescheduled. A pending record whose change is
 * older than any card can show (`GLANCEABLE_SNAPSHOT_EXPIRY_MS` after it was
 * deferred) is reclaimed. Every other record stays untouched for the trailing
 * flush once the gate reopens, and its expiry is reported so the alarm returns
 * once to reclaim it rather than leaving it stored for good. A failure is
 * contained like the flush's, so the idem/rate-limit GC still runs.
 */
export async function reclaimUndeliverableGlanceableRefreshesSafely(
  storage: DurableObjectStorage,
  nowMs: () => number = Date.now
): Promise<number | null> {
  try {
    const pending = await storage.list<PendingGlanceableRefresh>({ prefix: PENDING_PREFIX });
    const expired: string[] = [];
    let earliestExpiry: number | null = null;
    for (const [key, record] of pending) {
      const expiresAt = (record.deferredAt ?? record.dueAt) + GLANCEABLE_SNAPSHOT_EXPIRY_MS;
      if (expiresAt <= nowMs()) expired.push(key);
      else if (earliestExpiry === null || expiresAt < earliestExpiry) earliestExpiry = expiresAt;
    }
    if (expired.length > 0) await deleteStorageKeys(storage, expired);
    return earliestExpiry;
  } catch (error) {
    console.warn('Glanceable pending refresh reclaim failed', {
      error: toDiagnosticError('glanceable_refresh', error).message,
    });
    return null;
  }
}

/**
 * Earliest `dueAt` among the pending refreshes still stored, or null when none
 * remains. The alarm sweep re-reads this after its awaits so a deferral that
 * landed mid-sweep is not overwritten by the alarm it schedules.
 */
export async function earliestPendingGlanceableRefresh(
  storage: DurableObjectStorage
): Promise<number | null> {
  const remaining = await storage.list<PendingGlanceableRefresh>({ prefix: PENDING_PREFIX });
  let earliest: number | null = null;
  for (const [, record] of remaining) {
    if (earliest === null || record.dueAt < earliest) earliest = record.dueAt;
  }
  return earliest;
}

/**
 * Fold the earliest pending glanceable deadline into the alarm the sweep chose.
 * The sweep awaits between choosing `candidate` and setting it, so a deferral
 * that landed in between must not be overwritten by the later `candidate`.
 */
export async function foldPendingGlanceableRefreshDeadline(
  storage: DurableObjectStorage,
  candidate: number | undefined
): Promise<number | undefined> {
  const pending = await earliestPendingGlanceableRefresh(storage);
  if (pending === null) return candidate;
  return candidate === undefined || pending < candidate ? pending : candidate;
}

/**
 * Drop the push-to-start tokens that already raised a card nobody has adopted.
 *
 * Exactly one live (non-superseded) `ios_activity` row proves the app adopted
 * its single card, so it owns duplicate retirement from here and every fence in
 * the scope is released. Zero live rows leave no adopted card, and two or more
 * are an unsettled stack, so neither releases the fences: a push-to-start whose
 * fence has not lapsed is removed from the list, which leaves
 * `apnsSendsForTokens` with no start to send while that ambiguity stands.
 *
 * The fence belongs to the scope, not to the token that wrote it. A card raised
 * by push-to-start is still on screen while the device registers a fresh
 * push-to-start token, and a start on that token would raise a second card
 * beside it. APNs requires an `alert` on every push-to-start, and that alert is
 * what lights the screen and expands the card, so while any fence in the scope
 * is live every push-to-start token in it stays out of the list.
 *
 * Every read also drops the lapsed fences, including those of tokens the device
 * has since rotated away and will never present again.
 */
async function dropFencedStarts<T extends { token: string; kind: string; superseded?: boolean }>(
  tokens: readonly T[],
  storage: DurableObjectStorage,
  fence: { prefix: string }
): Promise<T[]> {
  const held = await storage.list<number>({ prefix: fence.prefix });
  // Only exactly one live (non-superseded) `ios_activity` row means the scope is
  // settled and its card owns duplicate retirement. Two live rows are an
  // unsettled stack, and zero leaves no adopted card, so neither may release the
  // push-to-start fences: a release there would let a later refresh raise
  // another card beside a card that already exists.
  const liveActivityCount = tokens.filter(
    ({ kind, superseded }) => kind === 'ios_activity' && superseded !== true
  ).length;
  if (liveActivityCount === 1) {
    if (held.size > 0) {
      await storage.delete([...held.keys()]);
    }
    return [...tokens];
  }
  const now = Date.now();
  const lapsed = [...held].filter(([, until]) => until <= now).map(([key]) => key);
  if (lapsed.length > 0) {
    await storage.delete(lapsed);
  }
  const scopeHeld = [...held].some(([, until]) => until > now);
  return scopeHeld ? tokens.filter(({ kind }) => kind !== 'ios_push_to_start') : [...tokens];
}

/**
 * The content each session card token last accepted, kept per scope in the
 * user DO. It lets a refresh skip a push that does not change the card (spec
 * "Updates" rule 2) and keep a timer when a row carries no status time.
 */
function sessionCardMemory(
  storage: DurableObjectStorage,
  scope: { userId: string; organizationId: string | null }
): SessionCardMemory {
  const prefix = `glanceable-session-card:${JSON.stringify([scope.userId, scope.organizationId])}:`;
  const keyOf = (token: string) => `${prefix}${JSON.stringify(token)}`;
  return {
    list: async () => {
      const stored = await storage.list<unknown>({ prefix });
      const memory = new Map<string, SessionLiveActivityContentState>();
      for (const [storedKey, value] of stored) {
        const parsed = sessionLiveActivityContentStateSchema.safeParse(value);
        const token: unknown = JSON.parse(storedKey.slice(prefix.length));
        // A record that no longer parses only costs one extra push.
        if (parsed.success && typeof token === 'string') memory.set(token, parsed.data);
      }
      return memory;
    },
    put: async (token, content) => {
      await storage.put(keyOf(token), content);
    },
    delete: async tokens => {
      await storage.delete(tokens.map(keyOf));
    },
  };
}
