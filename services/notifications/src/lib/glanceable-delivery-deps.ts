import { GLANCEABLE_STALE_MS } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { getWorkerDb } from '@kilocode/db/client';
import { user_activity_tokens, user_push_tokens } from '@kilocode/db/schema';
import { pushDataSchema, SESSION_LIVE_ACTIVITY_MAX_AGE_MS } from '@kilocode/notifications';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import type { MintBinding } from '@kilocode/service-token-client';
import { STS_WEB_GLANCEABLE_SNAPSHOT_READ } from '@kilocode/sts-contracts';
import { withTimeoutSignal } from '@kilocode/worker-utils';
import {
  productionWebInternalAuth,
  webInternalCredential,
} from '@kilocode/worker-utils/web-internal-credential';
import { and, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';

import { checkWidgetGrantRevocations } from '../auth';
import { readNotificationsSecret, secretsSource } from '../secrets';
import { withDiagnosticStage } from './diagnostic-error';
import { sendLiveActivityApns, type ApnsCredentials } from './apns-live-activity';
import { sendWidgetApns } from './apns-widget';
import { deliverableRows, utsGrantLiveness, type DeliveryGrantRow } from './delivery-grants';
import { sendPushNotifications, type ExpoPushMessage } from './expo-push';
import type { GlanceableDeliveryDeps, IosActivityToken } from './glanceable-delivery';
import { sessionCardSourceSchema, sessionLiveUpdateExpoMessage } from './session-card-delivery';

const deliveryExtrasSchema = z.object({
  liveActivitySnapshot: z.record(z.string(), z.unknown()).optional(),
  sessionCards: sessionCardSourceSchema.array().optional(),
});

/** The identity store's widget-grant read accepts at most 200 SIDs per request. */
const WIDGET_GRANT_STATUS_CHUNK = 200;

/**
 * How long one snapshot read may stay open. The refresh runs inside a caller's
 * post-response budget (about 30 s for the ingest path), so a read that outlives
 * this bound would hold the caller until it cancels the whole refresh instead of
 * returning a failed read. Well above the route's normal and p99 latency.
 */
export const GLANCEABLE_SNAPSHOT_READ_TIMEOUT_MS = 10_000;

/**
 * One countable record for a read that produced no body: our own deadline, a body
 * that was not JSON, or a transport failure. Carries no request or response content.
 */
function logSnapshotReadFailure(signal: AbortSignal, error: unknown): void {
  console.warn('Glanceable snapshot read failed', {
    reason: signal.aborted
      ? 'timeout'
      : error instanceof SyntaxError
        ? 'invalid_json'
        : 'transport',
  });
}

/**
 * One target per installation token. A grant-bound row outranks a legacy row,
 * and among grant-bound rows the newest `updated_at` wins, so a replaced
 * grant's row is never delivered.
 */
export function selectWidgetTargets<
  T extends { token: string; grant_id: string | null; updated_at: string },
>(rows: T[]): T[] {
  const newest = new Map<string, T>();
  for (const row of rows) {
    const current = newest.get(row.token);
    if (current === undefined) {
      newest.set(row.token, row);
    } else if (row.grant_id === null) {
      // A legacy row only wins when no grant bound this installation.
      if (current.grant_id === null && row.updated_at > current.updated_at) {
        newest.set(row.token, row);
      }
    } else if (current.grant_id === null || row.updated_at > current.updated_at) {
      newest.set(row.token, row);
    }
  }
  return [...newest.values()];
}

/**
 * Per-refresh I/O dependencies, shared by every entrypoint through the user DO. `ctx` is that
 * Durable Object's state: secret reads run under its lifetime.
 */
export function glanceableDeliveryDeps(
  env: Env & {
    GLANCEABLE_SNAPSHOT_SENDER_AUTH?: string;
    STS?: BundleBinding & MintBinding;
  },
  ctx: SecretsExecutionContext
): GlanceableDeliveryDeps {
  let db: ReturnType<typeof getWorkerDb> | undefined;
  const getDbForCall = () => (db ??= getWorkerDb(env.HYPERDRIVE.connectionString));
  // The grant each listed registration was written under (`uts_sid`), kept beside its token until
  // that token's provider send. A row a UTS delivery grant wrote is sent to only if UTS answers
  // its grant live right before each provider batch; nothing answered is reused for a later
  // batch. A row with no grant sends as before.
  const grants = new Map<string, DeliveryGrantRow>();
  const grantKey = (token: string, sessionId: string | null = null) =>
    `${token}\u0000${sessionId ?? ''}`;
  const remember = (
    userId: string,
    rows: readonly { token: string; utsSid?: string | null; sessionId?: string | null }[],
    keyed: 'token' | 'session'
  ) => {
    for (const row of rows) {
      grants.set(grantKey(row.token, keyed === 'session' ? (row.sessionId ?? null) : null), {
        userId,
        // A read that returned no `uts_sid` column names no grant.
        utsSid: row.utsSid ?? null,
      });
    }
  };
  const liveness = utsGrantLiveness(env, ctx);
  // Every production target comes from a list above. A target no list returned names no row
  // whose grant could be checked, so it is never sent to.
  const sendable = async <Item>(items: readonly Item[], keyOf: (item: Item) => string) =>
    (
      await deliverableRows(
        items.flatMap(item => {
          const grant = grants.get(keyOf(item));
          return grant === undefined ? [] : [{ item, ...grant }];
        }),
        liveness
      )
    ).rows.map(row => row.item);
  const iosTargets = new Map<
    string,
    Pick<typeof user_activity_tokens.$inferSelect, 'id' | 'updated_at' | 'kind'>
  >();
  // Retire a token that can no longer reach a card: a successful end, or an
  // APNs 410 on any event. A delayed end must not delete another activity or a
  // registration refreshed since this delivery selected its target.
  const retireIosTarget = async (token: string) => {
    const target = iosTargets.get(token);
    if (!target) return;
    await withDiagnosticStage('activity_token_cleanup', () =>
      getDbForCall()
        .delete(user_activity_tokens)
        .where(
          and(
            eq(user_activity_tokens.id, target.id),
            eq(user_activity_tokens.token, token),
            eq(user_activity_tokens.kind, target.kind),
            eq(user_activity_tokens.updated_at, target.updated_at)
          )
        )
    );
  };

  return {
    buildSnapshot: async (userId, organizationId) => {
      const baseUrl = env.KILO_WEB_API_BASE_URL;
      if (!baseUrl) {
        console.warn('KILO_WEB_API_BASE_URL missing; skipping glanceable aggregate delivery');
        return null;
      }
      const credential = await webInternalCredential(
        productionWebInternalAuth(
          {
            WEB_INTERNAL_AUTH: env.GLANCEABLE_SNAPSHOT_SENDER_AUTH,
            STS: env.STS,
            STS_ISSUER: env.STS_ISSUER,
          },
          env.WORKER_ENV === 'production'
        ),
        STS_WEB_GLANCEABLE_SNAPSHOT_READ,
        {
          header: 'x-internal-secret',
          secret: async () => {
            try {
              return await readNotificationsSecret(env, 'INTERNAL_API_SECRET', ctx);
            } catch {
              return undefined;
            }
          },
        },
        baseUrl,
        { ctx }
      );
      if (credential.kind === 'unavailable') {
        if (credential.reason === 'secret_missing') {
          console.warn('INTERNAL_API_SECRET missing; skipping glanceable aggregate delivery');
        } else {
          console.warn('Glanceable snapshot credential unavailable; skipping aggregate delivery', {
            reason: credential.reason,
          });
        }
        return null;
      }

      // One deadline covers the request and its body: a body read that outlives it
      // is the same failed read, not an invalid snapshot. The timer is cleared as
      // soon as the read settles: `AbortSignal.timeout` cannot be cleared, and its
      // pending timer holds this Durable Object invocation to the full deadline
      // after the read has already finished.
      return await withTimeoutSignal(GLANCEABLE_SNAPSHOT_READ_TIMEOUT_MS, async signal => {
        let response: Response;
        try {
          response = await fetch(`${baseUrl}/api/internal/glanceable-agents-snapshot`, {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
              [credential.header]: credential.value,
            },
            body: JSON.stringify({ userId, organizationId }),
            // A redirect would carry the credential to wherever it points; a 3xx is a failed read
            // below (not `ok`, not a 403), so the cards stay.
            redirect: 'manual',
            signal,
          });
        } catch (error) {
          // An unclosed read is a failed read, like a 5xx: keep the cards and let
          // the next status change refresh them. Without the bound the caller's
          // post-response budget expired first and cancelled the whole refresh.
          logSnapshotReadFailure(signal, error);
          return null;
        }
        if (!response.ok) {
          // The read discards this body; cancel it so a stalled answer cannot hold
          // the invocation open now that the deadline timer no longer aborts it.
          void response.body?.cancel().catch(() => undefined);
          console.warn('Glanceable snapshot route failed', { status: response.status });
          // The route rechecks organization membership: a 403 means the user
          // lost the scope, so its session cards must end at once. A 403 with a
          // `WWW-Authenticate` challenge refuses this Worker's credential
          // instead and says nothing about the user, so the cards stay.
          return response.status === 403 && !response.headers.has('www-authenticate')
            ? 'access_denied'
            : null;
        }
        if (response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
          // Same for a body this read will not parse.
          void response.body?.cancel().catch(() => undefined);
          console.warn('Glanceable snapshot route returned a non-JSON response');
          return null;
        }
        let raw: unknown;
        try {
          raw = await response.json();
        } catch (error) {
          logSnapshotReadFailure(signal, error);
          return null;
        }
        const body = typeof raw === 'object' && raw !== null ? raw : {};
        const parsed = pushDataSchema.safeParse({ type: 'active_agents_glanceable', ...body });
        if (!parsed.success || parsed.data.type !== 'active_agents_glanceable') {
          console.warn('Glanceable snapshot route returned an invalid snapshot');
          return null;
        }
        // Server-only fields beside the snapshot. A web build older than session
        // cards omits both, and the aggregate card then counts every session.
        const extras = deliveryExtrasSchema.safeParse(body);
        const liveActivity =
          extras.success && extras.data.liveActivitySnapshot !== undefined
            ? pushDataSchema.safeParse({
                type: 'active_agents_glanceable',
                ...extras.data.liveActivitySnapshot,
              })
            : undefined;
        if (
          !extras.success ||
          (liveActivity !== undefined &&
            (!liveActivity.success || liveActivity.data.type !== 'active_agents_glanceable'))
        ) {
          console.warn('Glanceable snapshot route returned invalid session card facts');
          return null;
        }
        return {
          ...parsed.data,
          ...(liveActivity?.success && liveActivity.data.type === 'active_agents_glanceable'
            ? { liveActivitySnapshot: liveActivity.data }
            : {}),
          ...(extras.data.sessionCards === undefined
            ? {}
            : { sessionCards: extras.data.sessionCards }),
        };
      });
    },
    listIosSessionActivityTokens: async (userId, organizationId) => {
      // ActivityKit ends a card at its maximum lifetime, often with no APNs
      // rejection to tell the server. Compare on the database clock.
      const expired = sql<boolean>`${user_activity_tokens.created_at} <= now() - make_interval(secs => ${SESSION_LIVE_ACTIVITY_MAX_AGE_MS / 1000})`;
      const rows = await getDbForCall()
        .select({
          token: user_activity_tokens.token,
          sessionId: user_activity_tokens.session_id,
          kind: user_activity_tokens.kind,
          id: user_activity_tokens.id,
          updated_at: user_activity_tokens.updated_at,
          expired,
          utsSid: user_activity_tokens.uts_sid,
        })
        .from(user_activity_tokens)
        .where(
          and(
            eq(user_activity_tokens.user_id, userId),
            organizationId === null
              ? isNull(user_activity_tokens.organization_id)
              : eq(user_activity_tokens.organization_id, organizationId),
            eq(user_activity_tokens.kind, 'ios_session_activity'),
            isNull(user_activity_tokens.superseded_at),
            isNotNull(user_activity_tokens.session_id)
          )
        );
      // An expired row can no longer reach a card: drop it, so its session
      // counts as unfollowed again. The age check repeats in the delete, so a
      // row renewed meanwhile stays.
      await withDiagnosticStage('activity_token_cleanup', () =>
        Promise.all(
          rows
            .filter(row => row.expired)
            .map(row =>
              getDbForCall()
                .delete(user_activity_tokens)
                .where(
                  and(
                    eq(user_activity_tokens.id, row.id),
                    eq(user_activity_tokens.kind, 'ios_session_activity'),
                    expired
                  )
                )
            )
        )
      );
      const live = rows.filter(row => !row.expired);
      remember(userId, live, 'token');
      for (const row of live) {
        iosTargets.set(row.token, row);
      }
      return live.flatMap(row =>
        row.sessionId === null ? [] : [{ token: row.token, sessionId: row.sessionId }]
      );
    },
    sendIosSessionLiveActivity: async (send, timestampSeconds, isCurrent) => {
      const credentials = await readApnsCredentials(env, ctx);
      if (credentials === null || (isCurrent && !(await isCurrent()))) return false;
      if ((await sendable([send], item => grantKey(item.token))).length === 0) return false;
      const nowSeconds = Math.floor(Date.now() / 1000);
      const result = await sendLiveActivityApns({
        credentials,
        tokens: [{ token: send.token, event: send.event }],
        contentState: send.content,
        nowSeconds,
        timestampSeconds,
        // The aggregate window, or the end of the quiet window after the last
        // activity for a working card: a stale card keeps its last-known
        // content with an honest time, and the layout draws its quiet warning
        // from this moment. It never reads as expired.
        staleDateSeconds: send.staleAtSeconds ?? nowSeconds + GLANCEABLE_STALE_MS / 1000,
        priority: send.priority,
        relevanceScore: send.relevanceScore,
        dismissalDateSeconds: send.dismissalDateSeconds,
        isCurrent,
        onEnded: retireIosTarget,
      });
      return result.ok === 1;
    },
    listAndroidSessionTokens: async (userId, organizationId) => {
      const rows = await getDbForCall()
        .select({
          token: user_activity_tokens.token,
          sessionId: user_activity_tokens.session_id,
          utsSid: user_activity_tokens.uts_sid,
        })
        .from(user_activity_tokens)
        .where(
          and(
            eq(user_activity_tokens.user_id, userId),
            organizationId === null
              ? isNull(user_activity_tokens.organization_id)
              : eq(user_activity_tokens.organization_id, organizationId),
            eq(user_activity_tokens.kind, 'android_session_ongoing'),
            isNull(user_activity_tokens.superseded_at),
            isNotNull(user_activity_tokens.session_id)
          )
        );
      remember(userId, rows, 'session');
      return rows.flatMap(row =>
        row.sessionId === null ? [] : [{ token: row.token, sessionId: row.sessionId }]
      );
    },
    sendAndroidSessionLiveUpdate: async (send, isCurrent) => {
      const accessToken = await readNotificationsSecret(
        env,
        'NOTIFICATIONS_EXPO_ACCESS_TOKEN',
        ctx
      );
      if (isCurrent && !(await isCurrent())) return false;
      // The send checks the grant right before every submission, retries included.
      const result = await sendPushNotifications(
        [sessionLiveUpdateExpoMessage(send)],
        accessToken,
        isCurrent,
        admitted => sendable(admitted, () => grantKey(send.token, send.sessionId))
      );
      const accepted = result.ticketTokenPairs.length > 0;
      // An accepted end and an unregistered device both leave nothing to
      // update: retire this one session row. The device's other rows stay.
      if ((accepted && send.event === 'end') || result.staleTokens.includes(send.token)) {
        await withDiagnosticStage('activity_token_cleanup', () =>
          getDbForCall()
            .delete(user_activity_tokens)
            .where(
              and(
                eq(user_activity_tokens.token, send.token),
                eq(user_activity_tokens.kind, 'android_session_ongoing'),
                eq(user_activity_tokens.session_id, send.sessionId)
              )
            )
        );
      }
      return accepted;
    },
    listIosActivityTokens: async (userId, organizationId) => {
      const orgPredicate =
        organizationId === null
          ? isNull(user_activity_tokens.organization_id)
          : eq(user_activity_tokens.organization_id, organizationId);
      const rows = await getDbForCall()
        .select({
          token: user_activity_tokens.token,
          kind: user_activity_tokens.kind,
          id: user_activity_tokens.id,
          updated_at: user_activity_tokens.updated_at,
          superseded_at: user_activity_tokens.superseded_at,
          utsSid: user_activity_tokens.uts_sid,
        })
        .from(user_activity_tokens)
        .where(
          and(
            eq(user_activity_tokens.user_id, userId),
            orgPredicate,
            inArray(user_activity_tokens.kind, ['ios_activity', 'ios_push_to_start'])
          )
        )
        // Newest registration first, so `apnsSendsForTokens` can pick one live
        // target deterministically and never thrash between two candidates.
        .orderBy(desc(user_activity_tokens.updated_at), desc(user_activity_tokens.id));
      remember(userId, rows, 'token');
      // Both kinds: an APNs 410 retires whichever registration it names, and a
      // dead push-to-start row would otherwise keep raising rejected starts.
      for (const row of rows) {
        iosTargets.set(row.token, row);
      }
      return rows.map(row => ({
        token: row.token,
        kind: row.kind as IosActivityToken['kind'],
        id: row.id,
        updated_at: row.updated_at,
        superseded: row.superseded_at !== null,
      }));
    },
    sendIosLiveActivity: async (
      tokens,
      contentState,
      startAlert,
      timestampSeconds,
      isCurrent,
      beforeEnd,
      onEndRejected,
      onStarted,
      relevanceScore
    ) => {
      if (tokens.length === 0) return;
      const credentials = await readApnsCredentials(env, ctx);
      if (credentials === null || (isCurrent && !(await isCurrent()))) return;
      const allowed = await sendable(tokens, item => grantKey(item.token));
      if (allowed.length === 0) return;
      const result = await sendLiveActivityApns({
        credentials,
        tokens: allowed,
        contentState,
        startAlert,
        nowSeconds: Math.floor(Date.now() / 1000),
        timestampSeconds,
        // A card whose updates stop must dim rather than keep asserting counts
        // the device can no longer confirm. Same window the local sink uses.
        staleDateSeconds: Math.floor(Date.now() / 1000) + GLANCEABLE_STALE_MS / 1000,
        isCurrent,
        beforeEnd,
        onEndRejected,
        onStarted,
        relevanceScore,
        onEnded: retireIosTarget,
      });
      if (result.failed > 0) {
        console.warn('Some Live Activity APNs sends failed', {
          attempted: result.attempted,
          failed: result.failed,
        });
      }
    },
    sendIosWidgetHints: async (userId, organizationId, isCurrent) => {
      const orgPredicate =
        organizationId === null
          ? isNull(user_activity_tokens.organization_id)
          : eq(user_activity_tokens.organization_id, organizationId);
      const rows = await getDbForCall()
        .select({
          id: user_activity_tokens.id,
          token: user_activity_tokens.token,
          updated_at: user_activity_tokens.updated_at,
          grant_id: user_activity_tokens.grant_id,
          grant_expires_at: user_activity_tokens.grant_expires_at,
        })
        .from(user_activity_tokens)
        .where(
          and(
            eq(user_activity_tokens.user_id, userId),
            orgPredicate,
            eq(user_activity_tokens.kind, 'ios_widget'),
            // A retired row is a tombstone for the ownership order, not a target.
            isNull(user_activity_tokens.retired_at),
            // A grant that has ended stops waking the installation. Legacy rows carry no
            // expiry and keep the behaviour they had.
            or(
              isNull(user_activity_tokens.grant_expires_at),
              gt(user_activity_tokens.grant_expires_at, sql`now()`)
            )
          )
        );
      // An installation may still hold a row from a grant that a newer grant
      // replaced. Deliver only the newest grant-bound row per installation, and
      // never a legacy row beside one.
      const targets = selectWidgetTargets(rows);
      // A grant that has ended stops waking the installation before any session
      // is checked. The query already drops ended rows; this repeats the rule.
      const nowMs = Date.now();
      const live = targets.filter(row => {
        if (row.grant_id === null) return true;
        if (row.grant_expires_at === null) return false;
        const expiresAt = Date.parse(row.grant_expires_at);
        return Number.isFinite(expiresAt) && expiresAt > nowMs;
      });
      const grants = live.flatMap(row =>
        row.grant_id === null ? [] : [{ row, sid: row.grant_id }]
      );
      const sids = [...new Set(grants.map(grant => grant.sid))];
      const revoked = new Set<string>();
      const held = new Set<string>();
      // SIDs of a chunk whose read failed. Only those rows are suppressed: a confirmed chunk
      // keeps delivering while another one is unreachable.
      const unavailableSids = new Set<string>();
      for (let start = 0; start < sids.length; start += WIDGET_GRANT_STATUS_CHUNK) {
        const chunk = sids.slice(start, start + WIDGET_GRANT_STATUS_CHUNK);
        const check = await checkWidgetGrantRevocations(env, chunk);
        // A chunk whose read failed is suppressed: a wake is never sent on an unconfirmed grant.
        if (check.status !== 'ok') {
          for (const sid of chunk) unavailableSids.add(sid);
          console.warn('notifications_widget_grant_check_unavailable');
          continue;
        }
        // The producer this deployment negotiates with always answers `held` when delivery asks
        // for it. An answer without it comes from a degraded or rolled-back producer that cannot
        // name a masked grant, so the chunk is unconfirmed: its rows skip this wake without being
        // retired, and a later hint delivers them again once the answer is whole.
        if (check.held === undefined) {
          for (const sid of chunk) unavailableSids.add(sid);
          console.warn('notifications_widget_grant_check_unavailable');
          continue;
        }
        for (const sid of check.revoked) revoked.add(sid);
        for (const sid of check.held) held.add(sid);
      }
      // A revoked grant is retired here so the suppression outlives the feed entry. A held grant
      // is only suppressed: its account is under a prepared hold that clears on its own, so
      // delivery resumes without a new registration.
      for (const grant of grants) {
        if (!revoked.has(grant.sid)) continue;
        await withDiagnosticStage('activity_token_cleanup', () =>
          getDbForCall()
            .update(user_activity_tokens)
            .set({ retired_at: sql`now()` })
            .where(
              and(
                eq(user_activity_tokens.id, grant.row.id),
                eq(user_activity_tokens.updated_at, grant.row.updated_at),
                eq(user_activity_tokens.grant_id, grant.sid)
              )
            )
        );
      }
      const deliverable = live.filter(row => {
        if (row.grant_id === null) return true;
        if (unavailableSids.has(row.grant_id)) return false;
        return !revoked.has(row.grant_id) && !held.has(row.grant_id);
      });
      // Revoked grants are retired above regardless. With no deliverable row
      // the widget send is a no-op, so reading the APNs credentials from STS
      // would be wasted work.
      if (deliverable.length === 0) return;
      const credentials = await readApnsCredentials(env, ctx);
      if (!credentials || (isCurrent && !(await isCurrent()))) return;
      await sendWidgetApns({
        credentials,
        tokens: deliverable.map(row => row.token),
        isCurrent,
        onGone: async token => {
          const row = deliverable.find(candidate => candidate.token === token);
          if (!row) return;
          const grantId = row.grant_id;
          // A grant row keeps the ownership high-water mark: retire it with the same
          // compare-and-set a registration checks. Only a legacy row is deleted.
          await withDiagnosticStage('activity_token_cleanup', () => {
            const table = getDbForCall();
            return grantId === null
              ? table
                  .delete(user_activity_tokens)
                  .where(
                    and(
                      eq(user_activity_tokens.id, row.id),
                      eq(user_activity_tokens.updated_at, row.updated_at),
                      eq(user_activity_tokens.kind, 'ios_widget')
                    )
                  )
              : table
                  .update(user_activity_tokens)
                  .set({ retired_at: sql`now()` })
                  .where(
                    and(
                      eq(user_activity_tokens.id, row.id),
                      eq(user_activity_tokens.updated_at, row.updated_at),
                      eq(user_activity_tokens.kind, 'ios_widget'),
                      eq(user_activity_tokens.grant_id, grantId)
                    )
                  );
          });
        },
      });
    },
    listIosExpoTokens: async userId => {
      const rows = await getDbForCall()
        .select({
          token: user_push_tokens.token,
          locale: user_push_tokens.locale,
          utsSid: user_push_tokens.uts_sid,
        })
        .from(user_push_tokens)
        .where(and(eq(user_push_tokens.user_id, userId), eq(user_push_tokens.platform, 'ios')));
      remember(userId, rows, 'token');
      return rows.map(row => ({ token: row.token, locale: row.locale }));
    },
    listAndroidExpoTokens: async userId => {
      const rows = await getDbForCall()
        .select({
          token: user_push_tokens.token,
          locale: user_push_tokens.locale,
          utsSid: user_push_tokens.uts_sid,
        })
        .from(user_push_tokens)
        .where(
          and(
            eq(user_push_tokens.user_id, userId),
            eq(user_push_tokens.platform, 'android'),
            isNotNull(user_push_tokens.app_version)
          )
        );
      remember(userId, rows, 'token');
      return rows.map(row => ({ token: row.token, locale: row.locale }));
    },
    hasAndroidOngoingToken: async (userId, organizationId) => {
      const orgPredicate =
        organizationId === null
          ? isNull(user_activity_tokens.organization_id)
          : eq(user_activity_tokens.organization_id, organizationId);
      const [row] = await getDbForCall()
        .select({ id: user_activity_tokens.id })
        .from(user_activity_tokens)
        .where(
          and(
            eq(user_activity_tokens.user_id, userId),
            orgPredicate,
            eq(user_activity_tokens.kind, 'android_ongoing')
          )
        )
        .limit(1);
      return row !== undefined;
    },
    sendExpoPush: async (messages, isCurrent) => {
      if (messages.length === 0) return;
      const accessToken = await readNotificationsSecret(
        env,
        'NOTIFICATIONS_EXPO_ACCESS_TOKEN',
        ctx
      );
      if (isCurrent && !(await isCurrent())) return;
      const keyOf = (message: ExpoPushMessage) => grantKey(String(message.to));
      // The send checks every grant right before every submission, retries included.
      await sendPushNotifications(messages, accessToken, isCurrent, admitted =>
        sendable(admitted, keyOf)
      );
    },
  };
}

/**
 * `null` skips the APNs send.
 */
async function readApnsCredentials(
  env: Env,
  ctx: SecretsExecutionContext
): Promise<ApnsCredentials | null> {
  const { APNS_TEAM_ID: teamId, APNS_KEY_ID: keyId, APNS_TOPIC: topic } = env;
  // The Secrets Store binding is optional; the STS bundle holds the key or reports it unavailable,
  // which skips delivery below like a failed Secrets Store read.
  const keyBound = secretsSource(env) === 'sts' || env.APNS_PRIVATE_KEY !== undefined;
  if (!teamId || !keyId || !topic || !keyBound) {
    console.warn('APNs Live Activity credentials missing; skipping Live Activity delivery');
    return null;
  }
  let privateKeyPem: string;
  try {
    privateKeyPem = await readNotificationsSecret(env, 'NOTIFICATIONS_APNS_PRIVATE_KEY', ctx);
  } catch {
    console.warn('APNs Live Activity private key read failed; skipping Live Activity delivery');
    return null;
  }
  if (!privateKeyPem) {
    console.warn('APNs Live Activity private key empty; skipping Live Activity delivery');
    return null;
  }
  return { teamId, keyId, topic, privateKeyPem };
}
