import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { getWorkerDb } from '@kilocode/db/client';
import { user_notification_preferences, user_push_tokens } from '@kilocode/db/schema';
import {
  androidChannelIdForPushData,
  androidChannelIdForPushDataToAppVersion,
  genericPushContentForPushData,
  iosInterruptionLevelForPushData,
  iosMutableContentForPushData,
  localizedPushParams,
  pushBodyCatalogKey,
  pushTitleCatalogKey,
  resolvePushLocale,
  translatePush,
  type DispatchPushInput,
  type DispatchPushOutcome,
} from '@kilocode/notifications';
import { eq, sql } from 'drizzle-orm';

import { skipProviderPush } from '../lib/push-gate';
import { isPushSinkEnabled } from '../lib/push-sink';
import type { ExpoPushMessage, SendResult, TicketTokenPair } from '../lib/expo-push';
import { sendPushNotifications } from '../lib/expo-push';
import { deleteStalePushRegistrations, type StalePushRegistration } from '../lib/stale-push-tokens';
import { glanceableDeliveryDeps } from '../lib/glanceable-delivery-deps';
import { deliverableRows, utsGrantLiveness } from '../lib/delivery-grants';
import {
  foldPendingGlanceableRefreshDeadline,
  flushDueGlanceableRefreshesSafely,
  reclaimUndeliverableGlanceableRefreshesSafely,
  refreshGlanceableSnapshot,
} from '../lib/glanceable-refresh';
import { expoPushExtrasForPushData } from '../lib/push-message-extras';
import { agentBriefingDispatchGate, pushIdempotencyTtlMs } from '../lib/agent-briefing-push';
import { recordNotificationHistory } from '../lib/notification-history';
import { toDiagnosticError, withDiagnosticStage } from '../lib/diagnostic-error';
import { readNotificationsSecret } from '../secrets';

type ReceiptCheckMessage = { ticketTokenPairs: TicketTokenPair[] };

// `pending` means badge mutation happened before an Expo attempt and must not
// repeat. `accepted` means Expo accepted at least one push and only post-send
// bookkeeping may be retried. Terminal stages make later attempts duplicates;
// `push_disabled` records a dispatch the staging push gate stopped before Expo.
type TerminalIdemRecord = {
  stage:
    | 'pending'
    | 'delivered'
    | 'suppressed'
    | 'suppressed_rate_limit'
    | 'no_tokens'
    | 'push_disabled'
    | 'failed';
  ts: number;
};

type AcceptedDeliveryIdemRecord = {
  stage: 'accepted';
  ts: number;
  ticketTokenPairs: TicketTokenPair[];
  staleTokens: string[];
  /** Versioned stale registrations; absent on records written before versioning. */
  staleRegistrations?: StalePushRegistration[];
  finalStage: 'delivered' | 'failed';
};

type IdemRecord = TerminalIdemRecord | AcceptedDeliveryIdemRecord;

// Per-key sliding-window rate-limit record. Correctness comes from
// prune-on-read (§4.6); this stored shape is only used for GC scheduling.
type RateLimitRecord = {
  expiresAt: number;
  timestamps: number[];
};

const IDEM_PREFIX = 'idem:';
const BUCKET_PREFIX = 'bucket:';
const RL_PREFIX = 'rl:';
const TOTAL_KEY = 'total';
const IDEM_TTL_MS = 60 * 60 * 1000; // 1 hour
/** How long an alarm sweep waits before retrying work a transient failure left undone. */
const RETRY_AFTER_MS = 30_000;
/** `storage.delete(keys)` and `put(entries)` accept at most this many entries per call. */
const STORAGE_BATCH_SIZE = 128;
/** A retryable dispatch failure: UTS could not say whether a stamped token's grant is live. */
const GRANTS_UNKNOWN_ERROR = 'Delivery grant liveness unavailable';
/** A prepared hold masks the grant: retry, never a terminal marker, so push resumes after it. */
const GRANTS_HELD_ERROR = 'Delivery grant masked by a prepared authority hold';

/**
 * The one-time whole-object copy of the KV-backed channel into the SQLite
 * channel, recorded in the SQLite channel's storage. `pending_alarm` carries the
 * alarm the source held and the user id the source is named after (an alarm's
 * context carries no `ctx.id.name`); `pending_clear` means the alarm is durable
 * here and only the source's keys are left; `done` means the copy is complete.
 */
const LEGACY_MIGRATION_KEY = 'meta:migrated_v1';
const MIGRATION_PENDING_ALARM = 'pending_alarm';
const MIGRATION_PENDING_CLEAR = 'pending_clear';
const MIGRATION_DONE = 'done';
type LegacyMigrationRecord =
  | {
      state: typeof MIGRATION_PENDING_ALARM;
      userId: string;
      transferredAlarmAt: number | null;
    }
  | { state: typeof MIGRATION_PENDING_CLEAR; userId: string }
  | { state: typeof MIGRATION_DONE };

/**
 * The legacy object's durable freeze fence. It is written before the first page
 * is read, empty sources included, and survives `clearLegacyState`: it is what
 * routes a late old-Worker call to the SQLite destination for the whole rollout,
 * not just while this isolate is warm.
 */
const LEGACY_FROZEN_KEY = 'meta:frozen_for_v2';
const LEGACY_FROZEN_ERROR = 'Legacy notification channel migrated to v2';
/** One export page stays well under the Workers RPC message limit. */
const LEGACY_EXPORT_MAX_ENTRIES = 100;
const LEGACY_EXPORT_MAX_BYTES = 1_000_000;

type LegacyFreezeRecord = {
  frozenAt: number;
  userId: string;
  originalAlarmAt: number | null;
  hadStorage: boolean;
};

/** One bounded page of a legacy channel's storage, for its one-time copy. */
export type LegacyStatePage = {
  entries: Array<[string, unknown]>;
  nextCursor: string | null;
  alarmAt: number | null;
  hadStorage: boolean;
};

/**
 * The channel's bindings: the Worker's `Env` plus the KV object being drained
 * and the SQLite object the legacy alarm wakes to finish an interrupted copy.
 * The intersection keeps both typed without depending on the ambient `Env` of
 * another Worker that compiles this module (services/session-ingest).
 */
type ChannelEnv = Env & {
  LEGACY_NOTIFICATION_CHANNEL_DO?: DurableObjectNamespace<NotificationChannelDO>;
  NOTIFICATION_CHANNEL_SQL_DO?: DurableObjectNamespace<NotificationChannelSqlDO>;
};

export class NotificationChannelDO extends DurableObject<ChannelEnv> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // Both are storage scans plus, for the export, one idempotent fence write:
    // `freezeAndExportLegacyState` returns the same page for the same cursor on
    // every replay, so a retry after a dropped connection is safe. Every other
    // method here mutates channel state or dispatches a push.
    retryable(this.prototype.listNonZeroBuckets, this.prototype.freezeAndExportLegacyState);
  }
  /* oxlint-enable typescript/unbound-method */

  // In-flight claims by idempotency key. The DO serializes turns, but a turn
  // yields the isolate on every external `await` (presence RPC, Expo send), so a
  // concurrent replay of the same key can interleave: it would read the storage
  // `pending` marker the first attempt left before its send, treat it as a
  // reusable retry slot, and send a second time. This in-memory claim closes
  // that window — a replay seeing a live claim returns `duplicate`, while a
  // sequential post-failure retry (claim already released) still reuses the
  // `pending` slot as before.
  private readonly inFlight = new Set<string>();

  /**
   * The in-memory half of the freeze fence: set synchronously by the export
   * before it waits, so a call that arrives during the wait is stopped at once.
   */
  private frozenInMemory = false;
  /**
   * The user id the export froze this object for, captured before it waits. The
   * durable tombstone is written only after the drain, so a call that arrives
   * mid-drain can name its destination only from here.
   */
  private frozenUserId: string | undefined;
  /** Admitted legacy operations whose writes or sends must not cross the copy. */
  private activeLegacyOps = 0;
  private readonly legacyDrainWaiters: Array<() => void> = [];

  /**
   * Run one legacy operation behind the freeze gate, or forward it to the
   * SQLite destination once this object is frozen. The in-memory and durable
   * fences stop a new operation from starting, and the counter lets the export
   * wait for every operation already admitted to settle before it snapshots.
   *
   * A frozen operation is forwarded only after it releases its admission slot:
   * the export that froze this object may be waiting on that slot, and the
   * destination's copy waits on that export, so holding the slot across the
   * forward would deadlock the two. A frozen object with no bound destination,
   * or no user to name one, is refused instead.
   */
  protected async withLegacyAdmission<T>(
    fn: () => Promise<T>,
    forward: (
      destination: DurableObjectNamespace<NotificationChannelSqlDO>,
      userId: string
    ) => Promise<T>,
    userId?: string
  ): Promise<T> {
    let fence: LegacyFreezeRecord | undefined;
    if (!this.frozenInMemory) {
      this.activeLegacyOps += 1;
      try {
        fence = await this.ctx.storage.get<LegacyFreezeRecord>(LEGACY_FROZEN_KEY);
        if (fence === undefined) return await fn();
      } finally {
        this.releaseLegacyOp();
      }
    }
    const destination = this.env.NOTIFICATION_CHANNEL_SQL_DO;
    // The caller's id names this channel on every real path; the export's
    // capture covers a call that omits it mid-drain, and the tombstone covers a
    // cold isolate.
    const destinationUserId = userId ?? this.frozenUserId ?? fence?.userId ?? this.ctx.id.name;
    if (destination === undefined || destinationUserId === undefined) {
      throw new Error(LEGACY_FROZEN_ERROR);
    }
    return forward(destination, destinationUserId);
  }

  private releaseLegacyOp(): void {
    this.activeLegacyOps -= 1;
    if (this.activeLegacyOps !== 0) return;
    for (const resolve of this.legacyDrainWaiters.splice(0)) resolve();
  }

  /** Resolve once every operation admitted before this point has settled. */
  private async drainLegacyOps(): Promise<void> {
    while (this.activeLegacyOps > 0) {
      const { promise, resolve } = Promise.withResolvers<void>();
      this.legacyDrainWaiters.push(resolve);
      await promise;
    }
  }

  /**
   * Copy the KV-backed channel this Worker wrote before the SQLite class
   * existed, once per user. `NotificationChannelSqlDO` overrides this; the KV
   * channel is that source itself, so it has nothing to copy.
   */
  protected async ensureMigratedFromLegacy(_userId: string | undefined): Promise<void> {
    // The KV channel is where every record in it already lives.
  }

  /**
   * Finish a copy whose state and alarm are already here but whose legacy clear
   * did not. Returns the epoch deadline to retry by, or null when nothing is
   * pending. Runs before the alarm decides whether this object's storage is
   * empty, so a pending clear never loses the record that stops a second copy.
   */
  protected async retryPendingLegacyClear(): Promise<number | null> {
    return null;
  }

  /**
   * Whether the alarm may reclaim this object's storage. The KV channel keeps
   * nothing back, so an empty storage is all it needs; the SQLite channel also
   * keeps its migration marker, and a sole `done` marker is still reclaimable.
   */
  protected storageIsReclaimable(remaining: ReadonlyMap<string, unknown>): boolean {
    return remaining.size === 0;
  }

  /**
   * Move the alarm to `deadline` unless one already fires earlier. `setAlarm`
   * replaces, so an unconditional call would delay work already queued.
   */
  protected async requestAlarmAt(deadline: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || deadline < current) {
      await this.ctx.storage.setAlarm(deadline);
    }
  }

  /** Best-effort alarm scheduling: a failed write must not fail the caller. */
  protected async scheduleCleanup(schedule: () => Promise<void>): Promise<void> {
    try {
      await schedule();
    } catch (error) {
      console.warn('Failed to schedule channel cleanup; continuing', {
        error: toDiagnosticError('cleanup_alarm', error).message,
      });
    }
  }

  /**
   * The durable fence says the SQLite channel started copying this object and
   * never committed. Drive its migration from here so deferred work cannot
   * strand, and keep this alarm armed until the destination commits.
   */
  private async recoverFrozenAlarm(frozen: LegacyFreezeRecord): Promise<void> {
    const sqlite = this.env.NOTIFICATION_CHANNEL_SQL_DO;
    if (sqlite) {
      try {
        // The RPC is marked `retryable`, so Cloudflare replays it on a transient
        // failure; the alarm re-arm below is the scheduled retry that outlives
        // this attempt.
        await sqlite.getByName(frozen.userId).ensureMigratedFromLegacyRpc(frozen.userId);
        return;
      } catch (error) {
        console.warn('Legacy notification channel recovery failed; retrying later', {
          error: toDiagnosticError('legacy_state_drain', error).message,
        });
      }
    }
    await this.ctx.storage.setAlarm(Date.now() + RETRY_AFTER_MS);
  }

  async refreshGlanceableSnapshot(params: {
    userId: string;
    organizationId: string | null;
    approvalChanged?: boolean;
  }): Promise<void> {
    // Staging push gate: a refresh exists only to reach devices, so a gated
    // deployment writes no refresh state and reads no snapshot, database row
    // or credential. The adapter gates below stay as a second line.
    if (skipProviderPush(this.env, 'glanceable_refresh')) return;
    await this.withLegacyAdmission(
      async () => {
        await this.ensureMigratedFromLegacy(params.userId);
        const { userId, organizationId, approvalChanged } = params;
        // A thrown error leaves this Durable Object as an exported exception record:
        // only the fixed label crosses, never a database message with its params.
        await withDiagnosticStage('glanceable_refresh', () =>
          refreshGlanceableSnapshot(
            { userId, organizationId },
            this.ctx.storage,
            glanceableDeliveryDeps(this.env, this.ctx),
            Date.now,
            { approvalChanged }
          )
        );
      },
      (destination, userId) => destination.getByName(userId).refreshGlanceableSnapshot(params),
      params.userId
    );
  }

  async dispatchPush(input: DispatchPushInput): Promise<DispatchPushOutcome> {
    return this.withLegacyAdmission(
      async () => {
        await this.ensureMigratedFromLegacy(input.userId);
        if (this.inFlight.has(input.idempotencyKey)) {
          return { kind: 'duplicate' };
        }
        this.inFlight.add(input.idempotencyKey);
        try {
          return await this.dispatchPushInner(input);
        } finally {
          this.inFlight.delete(input.idempotencyKey);
        }
      },
      (destination, userId) => destination.getByName(userId).dispatchPush(input),
      input.userId
    );
  }

  private async dispatchPushInner(input: DispatchPushInput): Promise<DispatchPushOutcome> {
    // 1. Idempotency. DO is single-threaded — requests for a given
    //    user serialize on this instance. Retryable send failures leave the
    //    record at `pending` so upstream can retry the send without
    //    re-incrementing the badge.
    const idemKey = `${IDEM_PREFIX}${input.idempotencyKey}`;
    const existing = await this.ctx.storage.get<IdemRecord>(idemKey);
    if (existing?.stage === 'accepted') {
      const bookkeepingError = await this.completeAcceptedDelivery(idemKey, existing);
      if (bookkeepingError) {
        await this.requestAcceptedBookkeepingRepair();
        return { kind: 'failed', error: bookkeepingError };
      }
      return { kind: 'duplicate' };
    }
    if (
      existing?.stage === 'delivered' ||
      existing?.stage === 'suppressed' ||
      existing?.stage === 'suppressed_rate_limit' ||
      existing?.stage === 'no_tokens' ||
      existing?.stage === 'push_disabled' ||
      existing?.stage === 'failed'
    ) {
      return { kind: 'duplicate' };
    }
    const isRetry = existing?.stage === 'pending';

    // Staging push gate (`lib/push-gate.ts`), before presence, the rate limit
    // and any database client: a gated deployment calls no presence service,
    // reads no token and never reaches the local sink or Expo. An optional
    // badge still applies exactly once, as below. Recorded as `push_disabled`
    // and terminal like `no_tokens`, the outcome it reports, so a replay
    // answers `duplicate`; never `failed`, so no caller retries it, and never
    // `delivered`.
    if (skipProviderPush(this.env, 'expo_push')) {
      if (input.badge && !isRetry) await this.applyBadgeOnce(idemKey, input.badge);
      const ts = Date.now();
      await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'push_disabled', ts });
      await this.ensureCleanupAlarm(ts);
      return { kind: 'no_tokens' };
    }

    // 2. Presence
    if (input.presenceContext) {
      let inContext = false;
      try {
        // An unbound presence service fails like a failed lookup: delivery continues.
        const eventService = this.env.EVENT_SERVICE;
        if (eventService === undefined) throw new Error('EVENT_SERVICE binding is missing');
        inContext = await eventService.isUserInContext(input.userId, input.presenceContext);
      } catch (err) {
        console.warn('Presence lookup failed while dispatching push; continuing delivery', {
          presenceContext: input.presenceContext,
          badgeBucket: input.badge?.badgeBucket,
          error: toDiagnosticError('presence_lookup', err).message,
        });
      }
      if (inContext) {
        const ts = Date.now();
        await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'suppressed', ts });
        await this.ensureCleanupAlarm(ts);
        return { kind: 'suppressed_presence' };
      }
    }

    // 3. Rate limit. Per §4.6: only attempts that pass the check consume
    //    quota on the first attempt; retries reuse the slot already consumed.
    //    Suppressed/presence-suppressed attempts never reach this point.
    //    A rejected attempt records its idempotency key with the outcome so
    //    replays dedup as `duplicate` (drop, never defer).
    if (input.rateLimit && !isRetry) {
      const rl = await this.checkAndConsumeRateLimit(input.rateLimit);
      if (rl.kind === 'rejected') {
        const ts = Date.now();
        await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'suppressed_rate_limit', ts });
        await this.ensureCleanupAlarm(ts);
        return { kind: 'suppressed_rate_limit' };
      }

      // Agent notifications have no badge, so the badge path below never
      // writes a `pending` marker. A later send failure would otherwise leave
      // the idempotency key empty and cause a replay to re-consume a quota
      // slot. Mirror the badge path by marking `pending` before token/send.
      if (!input.badge) {
        const ts = Date.now();
        await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'pending', ts });
        await this.ensureCleanupAlarm(ts);
      }
    }

    const db = getWorkerDb(this.env.HYPERDRIVE.connectionString);

    // 4. Badge math. On a retry the badge was already incremented during
    //    the prior attempt; re-applying the delta would double-count.
    if (input.badge && !isRetry) {
      await this.applyBadgeOnce(idemKey, input.badge);
    }

    // 5. Tokens. Missing Expo tokens only means no OS push can be sent; the
    //    in-app badge state above is still authoritative for client hydration.
    //    A token a UTS delivery grant registered is sent to only while UTS
    //    answers that grant live, checked on every attempt, retries included.
    const tokenRows = await withDiagnosticStage('push_token_lookup', () =>
      db
        .select({
          id: user_push_tokens.id,
          token: user_push_tokens.token,
          app_version: user_push_tokens.app_version,
          locale: user_push_tokens.locale,
          utsSid: user_push_tokens.uts_sid,
          updatedAt: sql<string>`extract(epoch from ${user_push_tokens.updated_at})::text`,
        })
        .from(user_push_tokens)
        .where(eq(user_push_tokens.user_id, input.userId))
    );
    const liveness = utsGrantLiveness(this.env, this.ctx);
    const listed = await deliverableRows(
      tokenRows.map(row => ({ ...row, userId: input.userId })),
      liveness
    );
    const tokens = listed.rows;
    // Whether any check skipped a stamped token only because UTS could not
    // answer. A dispatch that then sends nothing stays retryable: no terminal
    // marker, so a replay after UTS recovers can still send it.
    let grantsUnknown = listed.unknown;
    let grantsHeld = listed.held;

    // Preview mode + notification kind routing. Resolved before the sink
    // branch so the sink log can record them (both are non-content). Fail
    // closed: a read that throws, or an absent row, is treated as 'generic'.
    //
    // iOS has no per-kind channel: the interruption level is the iOS
    // equivalent of the Android channel and is what lets needs-input break
    // through a Focus / Do Not Disturb. The per-Focus filter that lets the
    // user choose which Focuses allow agent progress is applied on the client:
    // the foreground handler reads the stored choice, and `mutableContent`
    // below routes a progress push through the extension that reads the same
    // choice when the app is not in the foreground.
    const channelId = androidChannelIdForPushData(input.push.data);
    // Attention extras keep the action category; the shared kind model below
    // owns interruption levels and Focus filtering for every push. Progress
    // extras additionally carry the iOS thread, which is scoped to this
    // account because the DO instance is the account's.
    const pushExtras = await expoPushExtrasForPushData(input.push.data, input.userId);
    const interruptionLevel = iosInterruptionLevelForPushData(input.push.data);
    const mutableContent = iosMutableContentForPushData(input.push.data);
    let previews: 'generic' | 'full' = 'generic';
    try {
      const [prefRow] = await db
        .select({ notification_previews: user_notification_preferences.notification_previews })
        .from(user_notification_preferences)
        .where(eq(user_notification_preferences.user_id, input.userId));
      previews = prefRow?.notification_previews ?? 'generic';
    } catch {
      previews = 'generic';
    }

    if (tokens.length === 0) {
      if (grantsUnknown) return { kind: 'failed', error: GRANTS_UNKNOWN_ERROR };
      // A hold clears on its own: leave no terminal marker and retire no token.
      if (grantsHeld) return { kind: 'failed', error: GRANTS_HELD_ERROR };
      const ts = Date.now();
      await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'no_tokens', ts });
      await this.ensureCleanupAlarm(ts);
      return { kind: 'no_tokens' };
    }

    // 6. Local push sink (dev/E2E-only, §4.15). Only runs after a non-empty
    //    token lookup, so a missing token row still exits as `no_tokens`.
    //    Replaces the Expo send with a redacted payload recording + terminal
    //    `delivered` state. No receipt work is created; `delivered` here
    //    means the sink captured the payload, never device delivery.
    if (isPushSinkEnabled(this.env)) {
      const briefingSuppression = await agentBriefingDispatchGate(db, input);
      if (briefingSuppression) return briefingSuppression;
      const ts = Date.now();
      // Content-free observability only. Title, body, and the `data` object are
      // agent/user-controlled and can carry credentials or private customer
      // content; logging their values would retain that in local, CI, and
      // aggregated Worker logs. Record sizes, `data` key names, and the fixed
      // `type` discriminator instead — enough to trace the send without content.
      const data = input.push.data;
      console.log('agent_push_sink_payload', {
        idempotencyKey: input.idempotencyKey,
        payload: {
          titleLength: input.push.title.length,
          bodyLength: input.push.body.length,
          dataKeys: data && typeof data === 'object' ? Object.keys(data).sort() : [],
          dataType:
            data && typeof data === 'object' && 'type' in data
              ? (data as { type?: unknown }).type
              : undefined,
          sound: input.push.sound ?? null,
          priority: input.push.priority ?? 'default',
          channelId,
          interruptionLevel,
          mutableContent,
          previews,
        },
        to: '<redacted>',
      });
      await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'delivered', ts });
      await this.ensureCleanupAlarm(ts);
      // The sink stands in for an accepted send, so it records history the
      // same way. Never throws: a failed write cannot change the outcome.
      await recordNotificationHistory(db, input);
      return { kind: 'delivered', tokenCount: tokens.length };
    }

    // 7. Send via Expo. Each token resolves its own locale and gets its own
    //    title/body pair; a user with two tokens can receive two locales in
    //    one dispatch.
    const builtMessages: ExpoPushMessage[] = tokens.map(({ token, app_version, locale }) => {
      // Null and unsupported tags fall back to English.
      const resolvedLocale = resolvePushLocale(locale);

      let title: string;
      let body: string;
      if (previews === 'generic' || input.push.data.type === 'agent_briefing') {
        ({ title, body } = genericPushContentForPushData(input.push.data, resolvedLocale));
      } else if (input.push.i18nKey !== undefined) {
        // Per-token translation of the system copy. User-authored fields
        // (session title, conversation title, finding title, instance name)
        // arrive as i18nParams and pass through the catalog templates. Both
        // keys come from the mapping because sibling kinds can share one
        // entry: the security-finding kinds read one body, both session kinds
        // read one title, and each kind keeps its own entry otherwise. A
        // finding's severity is the one param translated rather than passed
        // through, because it is a fixed set of words and not the user's text.
        const params = localizedPushParams(
          resolvedLocale,
          input.push.i18nKey,
          input.push.i18nParams
        );
        title = translatePush(
          resolvedLocale,
          pushTitleCatalogKey(input.push.i18nKey),
          params,
          input.push.title
        );
        body = translatePush(
          resolvedLocale,
          pushBodyCatalogKey(input.push.i18nKey),
          params,
          input.push.body
        );
      } else {
        // Old form is raw English title/body; remove when every producer sends i18nKey.
        title = input.push.title;
        body = input.push.body;
      }

      // A resolved locale can still yield empty copy: an i18nKey with no
      // catalog entry falls back to `input.push.title`/`input.push.body`, which
      // a producer may leave blank. With no title and no body, Expo/FCM surfaces
      // a bare app-name "Kilo" row on the lock screen and in the shade. Anchor
      // every token to content-free generic copy so no token can ever post a
      // contentless notification. Content-free observability only: record the
      // fixed `type` discriminator and lengths, never the empty or substituted
      // strings themselves.
      if (title.trim() === '' && body.trim() === '') {
        const substituted = genericPushContentForPushData(input.push.data, resolvedLocale);
        console.warn('push_content_substituted', {
          idempotencyKey: input.idempotencyKey,
          dataType: input.push.data.type,
          titleLength: title.length,
          bodyLength: body.length,
          substitutedTitleLength: substituted.title.length,
          substitutedBodyLength: substituted.body.length,
        });
        title = substituted.title;
        body = substituted.body;
      }

      // Android 8+ drops a notification addressed to a channel that does not
      // exist. Only clients that create channels (a non-null app version at
      // registration) get a channelId; older clients fall back to the default
      // channel. The split agent channels are newer than the rest, so a token
      // registered before they shipped only has the legacy `agent` channel and
      // keeps routing there. iOS ignores channelId either way.
      const clientChannelId = androidChannelIdForPushDataToAppVersion(input.push.data, app_version);
      return {
        to: token,
        title,
        body,
        data: input.push.data,
        ...(input.push.data.type === 'agent_briefing' && input.agentBriefing
          ? { expiration: Math.floor(Date.parse(input.agentBriefing.expiresAt) / 1000) }
          : {}),
        ...pushExtras,
        ...(clientChannelId !== undefined && { channelId: clientChannelId }),
        // iOS has no per-kind channel; the interruption level is its
        // equivalent and it is what lets a needs-input push break through a
        // Focus / Do Not Disturb. Applied to every message — unlike
        // channelId there is no older-client failure mode for the field.
        interruptionLevel,
        // A progress push carries `mutable-content` so the iOS notification
        // service extension can drop it when the active Focus excluded agent
        // progress. Older clients without the extension still show it: the
        // extension only filters, it never adds a banner.
        ...(mutableContent && { mutableContent: true }),
        sound: input.push.sound ?? undefined,
        priority: input.push.priority ?? 'default',
      } satisfies ExpoPushMessage;
    });

    const accessToken = await readNotificationsSecret(
      this.env,
      'NOTIFICATIONS_EXPO_ACCESS_TOKEN',
      this.ctx
    );
    let briefingSuppression = await agentBriefingDispatchGate(db, input);
    if (briefingSuppression) return briefingSuppression;
    // The send checks the grants again right before every submission, each
    // chunk's first and every Expo retry: a grant ended since the token read
    // above must not receive this push.
    const grantOf = new Map(tokens.map(row => [row.token, row]));
    // Whether any submission's admission ran, and whether any let a message
    // through: one that ran and never did means every grant ended before sending.
    const admission = { ran: false, admitted: false };
    const admit = async (candidates: ExpoPushMessage[]) => {
      const checked = await deliverableRows(
        candidates.map(message => {
          const row = grantOf.get(String(message.to));
          // Every message was built from a token row; one that was not is never sent.
          return {
            message,
            userId: input.userId,
            utsSid: row === undefined ? 'unlisted' : row.utsSid,
          };
        }),
        liveness
      );
      if (checked.unknown) grantsUnknown = true;
      if (checked.held) grantsHeld = true;
      admission.ran = true;
      if (checked.rows.length > 0) admission.admitted = true;
      return checked.rows.map(row => row.message);
    };
    let result: SendResult;
    try {
      if (input.push.data.type === 'agent_briefing') {
        result = await sendPushNotifications(
          builtMessages,
          accessToken,
          async () => {
            briefingSuppression = await agentBriefingDispatchGate(db, input);
            return briefingSuppression === null;
          },
          admit
        );
      } else {
        result = await sendPushNotifications(builtMessages, accessToken, undefined, admit);
      }
    } catch (err) {
      // Leave any `pending` marker in place — retries will re-attempt the
      // send while skipping the badge increment.
      return { kind: 'failed', error: toDiagnosticError('expo_send', err).message };
    }

    if (result.ticketTokenPairs.length > 0) {
      const plural = result.ticketErrors.length === 1 ? '' : 's';
      const deliveryOutcome: DispatchPushOutcome =
        result.ticketErrors.length > 0
          ? {
              kind: 'failed',
              error: `Expo rejected ${result.ticketErrors.length} push ticket${plural}`,
            }
          : { kind: 'delivered', tokenCount: result.ticketTokenPairs.length };
      const acceptedDelivery = {
        stage: 'accepted',
        ts: Date.now(),
        ticketTokenPairs: result.ticketTokenPairs.map(pair => {
          const row = grantOf.get(pair.token);
          return row === undefined
            ? pair
            : { ...pair, registrationId: row.id, registrationUpdatedAt: row.updatedAt };
        }),
        staleTokens: result.staleTokens,
        staleRegistrations: result.staleTokens.flatMap(token => {
          const row = grantOf.get(token);
          return row === undefined
            ? []
            : [{ token, registrationId: row.id, registrationUpdatedAt: row.updatedAt }];
        }),
        finalStage: result.ticketErrors.length > 0 ? 'failed' : 'delivered',
      } satisfies AcceptedDeliveryIdemRecord;

      // Record history before the acceptance marker. After the marker a replay
      // answers `duplicate` and would never write the row again, so a crash
      // between the two would lose that push from history for good. The insert
      // is idempotent on the dispatch key, so writing it first cannot double it.
      await recordNotificationHistory(db, input);

      // Persist acceptance before side effects that can fail independently. A
      // replay then repairs bookkeeping rather than sending another OS push.
      await this.ctx.storage.put<IdemRecord>(idemKey, acceptedDelivery);
      try {
        await this.ensureCleanupAlarm(acceptedDelivery.ts);
      } catch (error) {
        console.warn('Failed to schedule accepted push cleanup before bookkeeping; continuing', {
          error: toDiagnosticError('cleanup_alarm', error).message,
        });
      }
      const bookkeepingError = await this.completeAcceptedDelivery(idemKey, acceptedDelivery, db);
      if (bookkeepingError) {
        await this.requestAcceptedBookkeepingRepair();
        return { kind: 'failed', error: bookkeepingError };
      }
      return deliveryOutcome;
    }

    if (result.staleTokens.length > 0) {
      await withDiagnosticStage('stale_push_token_cleanup', () =>
        deleteStalePushRegistrations(
          db,
          result.staleTokens.flatMap(token => {
            const row = grantOf.get(token);
            return row === undefined
              ? [{ token }]
              : [{ token, registrationId: row.id, registrationUpdatedAt: row.updatedAt }];
          })
        )
      );
    }

    // Nothing was accepted, so a replay cannot repeat a push; a token skipped
    // only because UTS could not answer may still be sent by it. A grant a
    // prepared hold masks resumes after the abort the same way, with no marker.
    if (grantsUnknown) return { kind: 'failed', error: GRANTS_UNKNOWN_ERROR };
    if (grantsHeld) return { kind: 'failed', error: GRANTS_HELD_ERROR };

    if (result.ticketErrors.length > 0) {
      const isTerminalFailure = result.ticketErrors.every(ticketError => !ticketError.retryable);
      if (isTerminalFailure) {
        const ts = Date.now();
        await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'failed', ts });
        await this.ensureCleanupAlarm(ts);
      }

      const plural = result.ticketErrors.length === 1 ? '' : 's';
      return {
        kind: 'failed',
        error: `Expo rejected ${result.ticketErrors.length} push ticket${plural}`,
      };
    }

    if (result.staleTokens.length > 0) {
      const ts = Date.now();
      await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'no_tokens', ts });
      await this.ensureCleanupAlarm(ts);
      return { kind: 'no_tokens' };
    }

    if (briefingSuppression) return briefingSuppression;

    if (admission.ran && !admission.admitted) {
      // UTS answered completely: every grant-stamped token's grant ended before its send.
      const ts = Date.now();
      await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'no_tokens', ts });
      await this.ensureCleanupAlarm(ts);
      return { kind: 'no_tokens' };
    }

    console.warn('Expo returned no classified ticket outcomes for attempted push dispatch', {
      tokenCount: tokens.length,
      hasBadge: input.badge !== null,
    });
    return { kind: 'failed', error: 'Expo returned no classified push ticket outcomes' };
  }

  private async completeAcceptedDelivery(
    idemKey: string,
    record: AcceptedDeliveryIdemRecord,
    db?: ReturnType<typeof getWorkerDb>
  ): Promise<string | null> {
    // An acceptance recorded before the staging push gate closed settles from
    // Durable Object storage alone: its stale-token cleanup and receipt check
    // would reach the database, the queue and then Expo, so neither runs and
    // no database client is created. The open path resolves the client where
    // the former default argument did, before the `try`.
    const gated = skipProviderPush(this.env, 'accepted_bookkeeping');
    const workerDb = gated ? null : (db ?? getWorkerDb(this.env.HYPERDRIVE.connectionString));
    try {
      if (workerDb !== null) {
        if (record.staleTokens.length > 0) {
          await withDiagnosticStage('stale_push_token_cleanup', () =>
            deleteStalePushRegistrations(
              workerDb,
              record.staleRegistrations ?? record.staleTokens.map(token => ({ token }))
            )
          );
        }

        const receiptMsg = {
          ticketTokenPairs: record.ticketTokenPairs,
        } satisfies ReceiptCheckMessage;
        // An unbound queue fails the bookkeeping like a failed send, so it is repaired.
        await withDiagnosticStage('receipt_enqueue', async () => {
          const receipts = this.env.RECEIPTS_QUEUE;
          if (receipts === undefined) throw new Error('RECEIPTS_QUEUE binding is missing');
          await receipts.send(receiptMsg, { delaySeconds: 900 });
        });
      }

      const ts = Date.now();
      await this.ctx.storage.put<IdemRecord>(idemKey, { stage: record.finalStage, ts });
      await this.ensureCleanupAlarm(ts);
      return null;
    } catch (error) {
      // The fixed prefix is what `classifyDispatchError` reports; the rest is a
      // bounded label, never the database or queue message.
      return `Accepted push bookkeeping failed: ${toDiagnosticError('accepted_bookkeeping', error).message}`;
    }
  }

  private async requestAcceptedBookkeepingRepair(): Promise<void> {
    const repairAt = Date.now() + RETRY_AFTER_MS;
    const currentAlarm = await this.ctx.storage.getAlarm();
    if (currentAlarm === null || currentAlarm > repairAt) {
      await this.ctx.storage.setAlarm(repairAt);
    }
  }

  /**
   * Clear a bucket and return the user's new total. Called when a user
   * marks a conversation as read. `userId` names the legacy channel to drain
   * first and defaults to this object's own name.
   */
  async markBucketRead(bucket: string, userId?: string): Promise<number> {
    return this.withLegacyAdmission(
      async () => {
        await this.ensureMigratedFromLegacy(userId);
        const key = `${BUCKET_PREFIX}${bucket}`;
        const current = (await this.ctx.storage.get<number>(key)) ?? 0;
        if (current <= 0) {
          return this.getTotalWithoutPersisting();
        }

        const total = await this.getTotal();
        await this.ctx.storage.delete(key);
        const nextTotal = Math.max(0, total - current);
        await this.ctx.storage.put<number>(TOTAL_KEY, nextTotal);
        return nextTotal;
      },
      (destination, destinationUserId) =>
        destination.getByName(destinationUserId).markBucketRead(bucket, destinationUserId),
      userId
    );
  }

  /**
   * Return all non-zero buckets for this user, used to hydrate clients on
   * cold start. `userId` names the legacy channel to drain first and defaults
   * to this object's own name.
   */
  async listNonZeroBuckets(
    userId?: string
  ): Promise<{ badgeBucket: string; badgeCount: number }[]> {
    await this.ensureMigratedFromLegacy(userId);
    const frozen = await this.ctx.storage.get<LegacyFreezeRecord>(LEGACY_FROZEN_KEY);
    if (this.frozenInMemory || frozen !== undefined) {
      return this.listFrozenBuckets(
        userId ?? this.frozenUserId ?? frozen?.userId ?? this.ctx.id.name
      );
    }
    const entries = await this.ctx.storage.list<number>({ prefix: BUCKET_PREFIX });
    const out: { badgeBucket: string; badgeCount: number }[] = [];
    for (const [key, count] of entries) {
      if (count > 0) {
        out.push({ badgeBucket: key.slice(BUCKET_PREFIX.length), badgeCount: count });
      }
    }
    return out;
  }

  /**
   * A frozen source reads its channel from the SQLite destination: its own
   * storage stops changing at the freeze and is cleared after the copy, so an
   * answer from it would be partial or empty. A caller that cannot reach the
   * destination is refused rather than served a stale snapshot.
   */
  private async listFrozenBuckets(
    userId: string | undefined
  ): Promise<{ badgeBucket: string; badgeCount: number }[]> {
    const sqlite = this.env.NOTIFICATION_CHANNEL_SQL_DO;
    if (!sqlite || userId === undefined) throw new Error(LEGACY_FROZEN_ERROR);
    return sqlite.getByName(userId).listNonZeroBuckets(userId);
  }

  override async alarm(): Promise<void> {
    // The durable fence decides, warm or cold: once the SQLite channel started
    // copying this object, finish the copy from here so deferred glanceable or
    // receipt work cannot strand, and keep the alarm armed until it commits.
    const frozen = await this.ctx.storage.get<LegacyFreezeRecord>(LEGACY_FROZEN_KEY);
    if (frozen !== undefined) {
      await this.recoverFrozenAlarm(frozen);
      return;
    }
    if (this.frozenInMemory) {
      // A warm object can be frozen before its fence is written (a live export
      // waiting for admitted work). Keep a trigger instead of consuming the
      // alarm; the export owns the destination commit.
      await this.scheduleCleanup(() => this.requestAlarmAt(Date.now() + RETRY_AFTER_MS));
      return;
    }
    this.activeLegacyOps += 1;
    try {
      if ((await this.ctx.storage.get<LegacyFreezeRecord>(LEGACY_FROZEN_KEY)) !== undefined) {
        // The fence landed between the two reads: release this turn and let
        // the running export finish the migration.
        await this.scheduleCleanup(() => this.requestAlarmAt(Date.now() + RETRY_AFTER_MS));
        return;
      }
      await this.runAlarmSweep();
    } finally {
      this.releaseLegacyOp();
    }
  }

  /** The alarm sweep itself, shared by the legacy channel and its successor. */
  protected async runAlarmSweep(): Promise<void> {
    const now = Date.now();
    // Deliver any glanceable refresh the rate-limit window deferred. Its
    // remaining deadline folds into this sweep's alarm so the trailing
    // delivery is not stranded when no idem/rl record outlives it. The flush runs
    // safely: a failure inside it must not skip the idem/rate-limit GC below,
    // which is storage reclamation. The fold re-reads the pending deadlines, so
    // a failed flush still reschedules the trailing delivery.
    //
    // Under the staging push gate nothing is flushed and no due time re-arms
    // the alarm: a record still worth delivering stays for the push path once
    // the gate reopens, an expired one is reclaimed, and the alarm comes back
    // once, at the earliest remaining expiry. A gated refresh writes no new
    // record, so there is nothing to fold in again at the end.
    const glanceableGated = skipProviderPush(this.env, 'glanceable_refresh');
    const glanceableAlarmAt = glanceableGated
      ? await reclaimUndeliverableGlanceableRefreshesSafely(this.ctx.storage)
      : await flushDueGlanceableRefreshesSafely(
          this.ctx.storage,
          glanceableDeliveryDeps(this.env, this.ctx)
        );
    let nextAlarmAt: number | undefined;
    const requestAlarmAtOrBefore = (deadline: number) => {
      if (nextAlarmAt === undefined || deadline < nextAlarmAt) {
        nextAlarmAt = deadline;
      }
    };
    if (glanceableAlarmAt !== null) requestAlarmAtOrBefore(glanceableAlarmAt);

    // A drain whose copy committed but whose legacy clear failed retries here,
    // before reading `idem:` snapshots (avoiding an inter-DO await between read
    // and delete) and before the empty-storage probe can reclaim the marker.
    const legacyClearAt = await this.retryPendingLegacyClear();
    if (legacyClearAt !== null) requestAlarmAtOrBefore(legacyClearAt);

    const idemEntries = await this.ctx.storage.list<IdemRecord>({ prefix: IDEM_PREFIX });
    const expiredIdem: string[] = [];

    for (const [key, rec] of idemEntries) {
      if (rec.stage === 'accepted') {
        const bookkeepingError = await this.completeAcceptedDelivery(key, rec);
        if (bookkeepingError) {
          console.warn('Accepted push bookkeeping repair failed', { error: bookkeepingError });
          requestAlarmAtOrBefore(now + RETRY_AFTER_MS);
        } else {
          requestAlarmAtOrBefore(Date.now() + pushIdempotencyTtlMs(key));
        }
        continue;
      }

      if (now - rec.ts >= pushIdempotencyTtlMs(key)) {
        expiredIdem.push(key);
      } else {
        requestAlarmAtOrBefore(rec.ts + pushIdempotencyTtlMs(key));
      }
    }

    // Rate-limit GC: delete expired `rl:` records and reschedule the alarm
    // to the earliest remaining unexpired record across both prefixes.
    // Correctness does not depend on this sweep — prune-on-read handles
    // hot-path accuracy — this is purely storage reclamation (§4.6).
    const rlEntries = await this.ctx.storage.list<RateLimitRecord>({ prefix: RL_PREFIX });
    const expiredRl: string[] = [];
    for (const [key, rec] of rlEntries) {
      if (rec.expiresAt <= now) {
        expiredRl.push(key);
      } else {
        requestAlarmAtOrBefore(rec.expiresAt);
      }
    }

    const toDelete = [...expiredIdem, ...expiredRl];
    // `storage.delete(keys)` rejects more than STORAGE_BATCH_SIZE keys, so a
    // long-idle user with many expired records must be reclaimed in batches.
    for (let i = 0; i < toDelete.length; i += STORAGE_BATCH_SIZE) {
      await this.ctx.storage.delete(toDelete.slice(i, i + STORAGE_BATCH_SIZE));
    }
    // A deferral can land during the awaits above. Fold the pending deadline in
    // again rather than trusting the flush's earlier capture, so the final
    // setAlarm cannot overwrite it and delay the trailing delivery.
    const alarmAt = glanceableGated
      ? nextAlarmAt
      : await foldPendingGlanceableRefreshDeadline(this.ctx.storage, nextAlarmAt);
    if (alarmAt !== undefined) {
      await this.ctx.storage.setAlarm(alarmAt);
      return;
    }

    // No deadline remains. Probe in the same storage-only chain as the
    // deletes above, so a record a concurrent dispatch wrote during this
    // sweep's external I/O is already visible and is never wiped. Two entries
    // are enough to tell an empty storage, a sole drain marker, and anything
    // else apart; only the first two are reclaimed, badge counters and every
    // other key keep the alarm.
    const remaining = await this.ctx.storage.list({ limit: 2 });
    if (this.storageIsReclaimable(remaining)) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    }
  }

  // Schedule cleanup `IDEM_TTL_MS` from `refTs` only if no alarm is pending.
  // `setAlarm` replaces any existing alarm; calling it unconditionally would
  // push cleanup forward indefinitely on a busy user. The alarm sweep
  // (`alarm()`) reschedules to the earliest unexpired record across both
  // `idem:` and `rl:` prefixes.
  protected async ensureCleanupAlarm(refTs: number): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(refTs + IDEM_TTL_MS);
    }
  }

  // Sliding-window rate-limit check (§4.6). Prune-on-read is the
  // correctness mechanism — the persisted record is only used for GC
  // scheduling and to amortize repeated prunes within the same window.
  // Returns `rejected` without consuming quota; the caller is responsible
  // for recording the idempotency outcome on rejection.
  private async checkAndConsumeRateLimit(rateLimit: {
    key: string;
    limit: number;
    windowSeconds: number;
  }): Promise<{ kind: 'allowed' } | { kind: 'rejected' }> {
    const now = Date.now();
    const windowMs = rateLimit.windowSeconds * 1000;
    const storageKey = `${RL_PREFIX}${rateLimit.key}`;
    const existing = await this.ctx.storage.get<RateLimitRecord>(storageKey);
    const pruned = (existing?.timestamps ?? []).filter(ts => now - ts < windowMs);

    if (pruned.length >= rateLimit.limit) {
      // Reject without consuming quota. Persist the pruned state so a
      // later read within the same window doesn't redo the prune and so
      // the alarm sweep knows the window is still active. Drop empty
      // records so they don't linger as alarm anchors.
      if (pruned.length > 0) {
        await this.ctx.storage.put<RateLimitRecord>(storageKey, {
          expiresAt: now + windowMs,
          timestamps: pruned,
        });
        await this.ensureCleanupAlarm(now);
      } else if (existing) {
        await this.ctx.storage.delete(storageKey);
      }
      return { kind: 'rejected' };
    }

    // Consume quota: append the current attempt's timestamp.
    const newTimestamps = [...pruned, now];
    await this.ctx.storage.put<RateLimitRecord>(storageKey, {
      expiresAt: now + windowMs,
      timestamps: newTimestamps,
    });
    await this.ensureCleanupAlarm(now);
    return { kind: 'allowed' };
  }

  // Mark `pending` BEFORE the increment so any later failure path is gated on
  // the marker and a retry skips the increment. Also schedule cleanup at this
  // point: if Expo keeps failing and no future push ever lands, `pending`
  // would otherwise leak.
  private async applyBadgeOnce(
    idemKey: string,
    badge: { badgeBucket: string; delta: number }
  ): Promise<void> {
    const ts = Date.now();
    await this.ctx.storage.put<IdemRecord>(idemKey, { stage: 'pending', ts });
    await this.ensureCleanupAlarm(ts);
    await this.incrementBucket(badge.badgeBucket, badge.delta);
  }

  // Read-modify-write of a bucket counter. The DO is single-threaded, so
  // this is race-free without explicit locking.
  private async incrementBucket(bucket: string, delta: number): Promise<void> {
    const key = `${BUCKET_PREFIX}${bucket}`;
    const total = await this.getTotal();
    const current = (await this.ctx.storage.get<number>(key)) ?? 0;
    const next = Math.max(0, current + delta);
    if (next === 0) {
      await this.ctx.storage.delete(key);
    } else {
      await this.ctx.storage.put<number>(key, next);
    }

    const nextTotal = Math.max(0, total + delta);
    await this.ctx.storage.put<number>(TOTAL_KEY, nextTotal);
  }

  // Aggregate badge count. Existing DOs without the aggregate fall back to one
  // bucket scan and persist the total for subsequent push/read paths.
  private async getTotal(): Promise<number> {
    const stored = await this.ctx.storage.get<number>(TOTAL_KEY);
    if (stored !== undefined) return stored;

    const entries = await this.ctx.storage.list<number>({ prefix: BUCKET_PREFIX });
    let total = 0;
    for (const value of entries.values()) total += value;
    await this.ctx.storage.put<number>(TOTAL_KEY, total);
    return total;
  }

  private async getTotalWithoutPersisting(): Promise<number> {
    const stored = await this.ctx.storage.get<number>(TOTAL_KEY);
    if (stored !== undefined) return stored;

    const entries = await this.ctx.storage.list<number>({ prefix: BUCKET_PREFIX });
    let total = 0;
    for (const value of entries.values()) total += value;
    return total;
  }

  /**
   * Freeze this KV channel and return one bounded page of its storage, for the
   * SQLite channel's one-time copy. The in-memory fence plus the drain wait stop
   * new work and let every admitted operation settle first; the durable fence is
   * written before the first page is read, empty sources included, and outlives
   * the clear, so a late old-Worker call keeps reaching the destination for the
   * whole rollout.
   */
  async freezeAndExportLegacyState(
    userId: string,
    options: { cursor?: string; maxEntries?: number; maxBytes?: number } = {}
  ): Promise<LegacyStatePage> {
    // Captured before the wait: a call that arrives mid-drain must be able to
    // name the destination before the durable tombstone exists.
    this.frozenUserId = userId;
    this.frozenInMemory = true;
    await this.drainLegacyOps();
    let fence = await this.ctx.storage.get<LegacyFreezeRecord>(LEGACY_FROZEN_KEY);
    if (fence === undefined) {
      const alarmAt = await this.ctx.storage.getAlarm();
      const hadStorage = (await this.ctx.storage.list({ limit: 1 })).size > 0 || alarmAt !== null;
      fence = { frozenAt: Date.now(), userId, originalAlarmAt: alarmAt, hadStorage };
      await this.ctx.storage.put<LegacyFreezeRecord>(LEGACY_FROZEN_KEY, fence);
    }
    const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? LEGACY_EXPORT_MAX_ENTRIES));
    const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? LEGACY_EXPORT_MAX_BYTES));
    const fetched = await this.ctx.storage.list({
      startAfter: options.cursor,
      limit: maxEntries + 1,
    });
    const entries: Array<[string, unknown]> = [];
    let bytes = 0;
    let lastEmitted: string | null = null;
    let stopped = false;
    for (const [key, value] of fetched) {
      if (key === LEGACY_FROZEN_KEY) continue;
      const size = key.length + (JSON.stringify(value)?.length ?? 0);
      if (entries.length > 0 && bytes + size > maxBytes) {
        stopped = true;
        break;
      }
      entries.push([key, value]);
      bytes += size;
      lastEmitted = key;
    }
    // `limit + 1` proves more keys follow; a byte stop leaves the first refused
    // entry for the next page. Either way the cursor is the last key emitted, so
    // the next page starts after it and progress is guaranteed.
    const more = stopped || fetched.size === maxEntries + 1;
    return {
      entries,
      nextCursor: more ? lastEmitted : null,
      alarmAt: fence.originalAlarmAt,
      hadStorage: fence.hadStorage,
    };
  }

  /**
   * Delete every key and the alarm, once the SQLite copy committed. The freeze
   * tombstone survives: it is what keeps a late old-Worker call refused until
   * the class itself is retired.
   */
  async clearLegacyState(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    // Bounded pages: a user can hold thousands of keys, and one unbounded
    // `list()` would read them all into memory.
    let cursor: string | undefined;
    for (;;) {
      const page = await this.ctx.storage.list({ startAfter: cursor, limit: STORAGE_BATCH_SIZE });
      if (page.size === 0) break;
      const keysToDelete: string[] = [];
      let lastKey: string | undefined;
      for (const key of page.keys()) {
        lastKey = key;
        if (key !== LEGACY_FROZEN_KEY) keysToDelete.push(key);
      }
      if (keysToDelete.length > 0) await this.ctx.storage.delete(keysToDelete);
      if (page.size < STORAGE_BATCH_SIZE || lastKey === undefined) break;
      cursor = lastKey;
    }
  }
}

/**
 * The SQLite-backed notification channel. It holds the same badge, idempotency,
 * rate-limit and glanceable state as `NotificationChannelDO`; what it adds is a
 * one-time, paged copy of the KV-backed channel every user's state was written
 * to before this class existed.
 *
 * The copy runs before any entry point acts, so nothing is computed against
 * half the state. `meta:migrated_v1` records the step: absent before the copy,
 * `pending_alarm` once every page is here and the source's alarm still has to
 * be armed, `pending_clear` once the alarm is durable and only the source's keys
 * are left, `done` once they are gone. The alarm is committed before the source
 * is cleared, so a crash can never leave deferred work on an unrescheduled
 * object.
 */
export class NotificationChannelSqlDO extends NotificationChannelDO {
  /** Set once the copy is here, so entry points stop reading the marker. */
  private migrated = false;
  /** A cold start's single in-flight copy, shared by the entry points that wake it. */
  private migrationPromise: Promise<void> | null = null;

  /**
   * This object is the destination, so its operations take no legacy admission
   * and never forward: the KV source's freeze fence does not apply here.
   */
  protected override async withLegacyAdmission<T>(
    fn: () => Promise<T>,
    _forward: (
      destination: DurableObjectNamespace<NotificationChannelSqlDO>,
      userId: string
    ) => Promise<T>
  ): Promise<T> {
    return fn();
  }

  /** The SQLite channel runs the shared sweep with its own migration hooks. */
  override async alarm(): Promise<void> {
    await this.runAlarmSweep();
  }

  override async ensureMigratedFromLegacy(userId: string | undefined): Promise<void> {
    if (this.migrated) return;
    const legacy = this.env.LEGACY_NOTIFICATION_CHANNEL_DO;
    if (!legacy) {
      // No legacy channel is bound (the unit tests, and the closed staging
      // environment), so there is nothing to copy.
      this.migrated = true;
      return;
    }
    // The object's own name is the user id every caller derives it from
    // (`idFromName(userId)`), so it wins over the parameter; a context that
    // carries none (a directly constructed object) falls back to the caller's id.
    const name = this.ctx.id.name ?? userId;
    if (name === undefined) {
      // An alarm's context (and a directly constructed object) carries no
      // `ctx.id.name`; only a copy that recorded its user id can be finished.
      const deadline = await this.retryPendingLegacyClear();
      if (deadline !== null) await this.requestAlarmAt(deadline);
      return;
    }
    const inFlight = this.migrationPromise;
    if (inFlight !== null) {
      await inFlight;
      return;
    }
    const migration = this.migrateFromLegacy(legacy, name);
    // Fail closed: a pre-copy failure rejects every caller of this window, and
    // clearing the promise lets the next call retry instead of reusing it.
    this.migrationPromise = migration.finally(() => {
      this.migrationPromise = null;
    });
    await this.migrationPromise;
  }

  /** Finish an interrupted copy when the legacy object's own alarm wakes us. */
  async ensureMigratedFromLegacyRpc(userId: string): Promise<void> {
    await this.ensureMigratedFromLegacy(userId);
  }

  /**
   * Advance a copy a crash or a failed clear left behind: arm the transferred
   * alarm first, then clear the source. Returns the epoch deadline to retry by,
   * or null when nothing is pending or the step completed.
   */
  override async retryPendingLegacyClear(): Promise<number | null> {
    if (this.migrated) return null;
    const record = await this.ctx.storage.get<LegacyMigrationRecord>(LEGACY_MIGRATION_KEY);
    if (record === undefined || record.state === MIGRATION_DONE) return null;
    if (record.state === MIGRATION_PENDING_ALARM) {
      try {
        await this.commitTransferredAlarm(record);
      } catch (error) {
        console.warn('Migrated alarm is not armed yet; retrying later', {
          error: toDiagnosticError('cleanup_alarm', error).message,
        });
        return Date.now() + RETRY_AFTER_MS;
      }
    }
    const cleared = await this.clearPendingSource(record.userId);
    return cleared ? null : Date.now() + RETRY_AFTER_MS;
  }

  /** An empty storage, or a sole `done` marker, is reclaimable; pending work is not. */
  protected override storageIsReclaimable(remaining: ReadonlyMap<string, unknown>): boolean {
    if (remaining.size === 0) return true;
    const record = remaining.get(LEGACY_MIGRATION_KEY);
    return (
      remaining.size === 1 &&
      typeof record === 'object' &&
      record !== null &&
      'state' in record &&
      record.state === MIGRATION_DONE
    );
  }

  /**
   * Copy the legacy object page by page, commit its alarm durably, then clear
   * it. A failure before the commit propagates so the caller retries; only the
   * final clear is best-effort, retried by the alarm.
   */
  private async migrateFromLegacy(
    legacy: DurableObjectNamespace<NotificationChannelDO>,
    name: string
  ): Promise<void> {
    const record = await this.ctx.storage.get<LegacyMigrationRecord>(LEGACY_MIGRATION_KEY);
    if (record?.state === MIGRATION_DONE) {
      this.migrated = true;
      return;
    }
    if (record?.state === MIGRATION_PENDING_ALARM) {
      // The alarm write never landed; arm it before touching the source again.
      await this.commitTransferredAlarm(record);
    }
    if (record?.state === MIGRATION_PENDING_ALARM || record?.state === MIGRATION_PENDING_CLEAR) {
      // The copy is here; only its clear is left. Re-copying would overwrite
      // state the user changed since (a cleared bucket, a new idem record).
      if (await this.clearPendingSource(record.userId)) return;
      await this.scheduleCleanup(() => this.requestAlarmAt(Date.now() + RETRY_AFTER_MS));
      return;
    }

    let cursor: string | undefined;
    let alarmAt: number | null = null;
    let hadStorage = false;
    let first = true;
    for (;;) {
      const page = await withDiagnosticStage('legacy_state_drain', () =>
        this.readLegacyPage(legacy, name, cursor)
      );
      if (first) {
        alarmAt = page.alarmAt;
        hadStorage = page.hadStorage;
        first = false;
      }
      await this.writeLegacyEntries(page.entries);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }

    if (!hadStorage) {
      // A lone marker still needs a sweep to be reclaimed, so arm it first; a
      // scheduling failure stays best-effort because there is nothing to lose.
      await this.scheduleCleanup(() => this.ensureCleanupAlarm(Date.now()));
      await this.ctx.storage.put<LegacyMigrationRecord>(LEGACY_MIGRATION_KEY, {
        state: MIGRATION_DONE,
      });
      this.migrated = true;
      return;
    }

    // The transferred alarm is part of the commit: record it, write it durably,
    // and only then may the source be cleared.
    await this.ctx.storage.put<LegacyMigrationRecord>(LEGACY_MIGRATION_KEY, {
      state: MIGRATION_PENDING_ALARM,
      userId: name,
      transferredAlarmAt: alarmAt,
    });
    await this.commitTransferredAlarm({ userId: name, transferredAlarmAt: alarmAt });
    if (!(await this.clearPendingSource(name))) {
      await this.scheduleCleanup(() => this.requestAlarmAt(Date.now() + RETRY_AFTER_MS));
    }
  }

  /** Read one page from the source. The RPC is `retryable`, so Cloudflare retries it. */
  private async readLegacyPage(
    legacy: DurableObjectNamespace<NotificationChannelDO>,
    userId: string,
    cursor?: string
  ): Promise<LegacyStatePage> {
    return legacy.getByName(userId).freezeAndExportLegacyState(userId, { cursor });
  }

  /** Persist one page's entries in storage-sized batches. */
  private async writeLegacyEntries(entries: Array<[string, unknown]>): Promise<void> {
    for (let i = 0; i < entries.length; i += STORAGE_BATCH_SIZE) {
      await this.ctx.storage.put(Object.fromEntries(entries.slice(i, i + STORAGE_BATCH_SIZE)));
    }
  }

  /**
   * Arm the alarm the copy transferred, then record that only the clear is
   * left. A failure here must reach the caller: without the alarm neither the
   * transferred deadline nor the pending clear has a trigger.
   */
  private async commitTransferredAlarm(record: {
    userId: string;
    transferredAlarmAt: number | null;
  }): Promise<void> {
    const target =
      record.transferredAlarmAt === null
        ? Date.now() + RETRY_AFTER_MS
        : Math.min(record.transferredAlarmAt, Date.now() + RETRY_AFTER_MS);
    await this.requestAlarmAt(target);
    await this.ctx.storage.put<LegacyMigrationRecord>(LEGACY_MIGRATION_KEY, {
      state: MIGRATION_PENDING_CLEAR,
      userId: record.userId,
    });
  }

  /**
   * Clear the legacy source's keys (its freeze tombstone stays), then record
   * the copy `done`. A failure leaves `pending_clear` for the alarm; cleanup
   * never fails the request that triggered the copy.
   */
  private async clearPendingSource(userId: string): Promise<boolean> {
    const legacy = this.env.LEGACY_NOTIFICATION_CHANNEL_DO;
    if (!legacy) return false;
    try {
      await legacy.getByName(userId).clearLegacyState();
    } catch (error) {
      console.warn('Legacy notification channel state is not cleared yet; retrying later', {
        error: toDiagnosticError('legacy_state_clear', error).message,
      });
      return false;
    }
    await this.ctx.storage.put<LegacyMigrationRecord>(LEGACY_MIGRATION_KEY, {
      state: MIGRATION_DONE,
    });
    this.migrated = true;
    return true;
  }
}
