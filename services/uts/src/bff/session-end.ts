import { KILO_WEB_CLIENT_ID, UTS_FIRST_PARTY_CLIENTS } from '@kilocode/uts-contracts';
import { and, eq, gt, inArray, ne, or, sql, type SQL } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  auditEvents,
  authorizationCodes,
  browserSessions,
  deviceCodes,
  refreshGrants,
  revocations,
  workflowGrants,
} from '../db/schema';
import { type FeedMode, revokeFirstPartyGrants } from '../grants/end';
import { StoredFeedEntrySchema } from '../revocation/entries';
import { feedEntriesOfTransaction, liveFeedEntries } from '../revocation/store';

import { revokeWorkflowGrant } from '../workflow-grants/store';
import { writeSessionAudit } from './session-audit';
import {
  acceptClientAssertion,
  byteaParameter,
  lockWebSessionForWriteWithAssertion,
} from './session-queries';
import type { DeviceRevokeResult, EndAllResult, EndResult, HandleInput } from './store';

const endedAt = {
  status: 'revoked',
  revokedAt: sql`now()`,
  revokeReason: 'sign_out',
} satisfies Partial<Omit<typeof browserSessions.$inferInsert, 'revokedAt'>> & { revokedAt: SQL };

type RevokeReason = NonNullable<typeof browserSessions.$inferSelect.revokeReason>;

// The stored reason distinguishes an end-all retry from a single-session sign-out.
const endAllReason = 'session_ended';

async function auditEnd(
  tx: UtsDb,
  environment: string,
  named: { id: string; accountId: string },
  extent: 'current_session' | 'all_browser_sessions',
  ended: number,
  web: boolean
) {
  await writeSessionAudit(tx, {
    environment,
    type: 'ai.kilo.uts.session.revoked',
    classUid: 3002,
    activity: 2,
    accountId: named.accountId,
    attributes: {
      ...(web ? { clientId: KILO_WEB_CLIENT_ID } : {}),
      sessionKind: 'browser',
      sessionId: named.id,
      reason: 'sign_out',
      extent,
      ended,
    },
  });
}

export async function endWebSession(tx: UtsDb, input: HandleInput): Promise<EndResult> {
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt)))
    return { outcome: 'assertion_replay' };
  const [named] = await tx
    .select({
      id: browserSessions.id,
      accountId: browserSessions.accountId,
      status: browserSessions.status,
    })
    .from(browserSessions)
    .where(eq(browserSessions.handleHash, byteaParameter(input.handleHash)))
    .for('update');
  if (!named) return { outcome: 'invalid_session' };
  if (named.status === 'revoked')
    return {
      outcome: 'already_ended',
      feedEntries: await liveFeedEntries(tx, 'session', named.id),
    };
  await tx.update(browserSessions).set(endedAt).where(eq(browserSessions.id, named.id));
  await auditEnd(tx, input.environment, named, 'current_session', 1, true);
  return {
    outcome: 'ended',
    sessionId: named.id,
    feedEntries: await liveFeedEntries(tx, 'session', named.id),
  };
}

export async function endAllWebSessions(tx: UtsDb, input: HandleInput): Promise<EndAllResult> {
  const { handleHash, assertion } = input;
  const { state, proofAccepted } = await lockWebSessionForWriteWithAssertion(
    tx,
    handleHash,
    assertion
  );
  if (state?.sessionLive && state.accountHeld) return { outcome: 'temporarily_unavailable' };
  if (!proofAccepted) return { outcome: 'assertion_replay' };
  if (!state) return { outcome: 'invalid_session' };
  const { session: named, sessionLive, accountActive } = state;
  if (sessionLive && accountActive) {
    const rows = await tx
      .update(browserSessions)
      .set({ ...endedAt, revokeReason: endAllReason })
      .where(
        and(eq(browserSessions.accountId, named.accountId), eq(browserSessions.status, 'active'))
      )
      .returning({ id: browserSessions.id });
    if (!rows.some(row => row.id === named.id)) {
      throw new Error('End-all did not revoke the initiating session');
    }
    await auditEnd(tx, input.environment, named, 'all_browser_sessions', rows.length, true);
    return {
      outcome: 'ended',
      ended: rows.length,
      feedEntries: await liveFeedEntries(
        tx,
        'session',
        rows.map(row => row.id)
      ),
    };
  }
  const { revokeReason, revokedAt } = named;
  if (revokedAt === null) return { outcome: 'invalid_session' };
  if (revokeReason !== endAllReason) {
    if (revokeReason !== endedAt.revokeReason) return { outcome: 'invalid_session' };
    const [historicalBatch] = await tx
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.createdAt, revokedAt),
          eq(auditEvents.accountId, named.accountId),
          eq(auditEvents.eventType, 'ai.kilo.uts.session.revoked'),
          sql`${auditEvents.event} #>> '{data,attributes,extent}' = 'all_browser_sessions'`
        )
      )
      .limit(1);
    if (!historicalBatch) return { outcome: 'invalid_session' };
  }
  const rows = await tx
    .select({ id: browserSessions.id })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.accountId, named.accountId),
        eq(browserSessions.status, 'revoked'),
        eq(browserSessions.revokedAt, revokedAt),
        eq(browserSessions.revokeReason, revokeReason)
      )
    );
  return {
    outcome: 'ended',
    ended: 0,
    replayed: true,
    feedEntries: await liveFeedEntries(
      tx,
      'session',
      rows.map(row => row.id)
    ),
  };
}

export async function endIssuerBrowserSession(
  tx: UtsDb,
  environment: string,
  tokenHash: Uint8Array
) {
  const match = eq(browserSessions.tokenHash, byteaParameter(tokenHash));
  const [ended] = await tx
    .update(browserSessions)
    .set(endedAt)
    .where(and(match, eq(browserSessions.status, 'active')))
    .returning({ id: browserSessions.id, accountId: browserSessions.accountId });
  if (ended) {
    await auditEnd(tx, environment, ended, 'current_session', 1, false);
    return liveFeedEntries(tx, 'session', ended.id);
  }
  const [named] = await tx.select({ id: browserSessions.id }).from(browserSessions).where(match);
  return named ? liveFeedEntries(tx, 'session', named.id) : [];
}

export async function revokeWebDevice(
  tx: UtsDb,
  input: HandleInput & { sid: string }
): Promise<DeviceRevokeResult> {
  const { environment, sid, assertion } = input;
  const { state, proofAccepted } = await lockWebSessionForWriteWithAssertion(
    tx,
    input.handleHash,
    assertion
  );
  if (state?.sessionLive && state.accountHeld) return { outcome: 'temporarily_unavailable' };
  if (!proofAccepted) return { outcome: 'assertion_replay' };
  if (!state?.sessionLive || !state.accountActive) return { outcome: 'invalid_session' };
  const caller = state.session;
  const grantsMatch = and(
    eq(refreshGrants.accountId, caller.accountId),
    or(
      eq(refreshGrants.id, sid),
      eq(refreshGrants.deviceSessionId, sid),
      eq(refreshGrants.parentGrantId, sid)
    )
  ) as SQL;
  const revoked = await revokeFirstPartyGrants(tx, grantsMatch, 'user_revoke');
  const ended = revoked.filter(row => row.root).map(row => row.id);
  if (ended.length > 0)
    await writeSessionAudit(tx, {
      environment,
      type: 'ai.kilo.uts.grant.revoked',
      classUid: 3002,
      activity: 2,
      accountId: caller.accountId,
      attributes: {
        clientId: KILO_WEB_CLIENT_ID,
        clientKind: 'first_party',
        grantIds: ended,
        sessionId: caller.id,
        reason: 'user_revoke',
      },
    });
  const workflowMatch = and(
    eq(workflowGrants.accountId, caller.accountId),
    eq(workflowGrants.id, sid)
  );
  const [namedWorkflow] = await tx
    .select({ id: workflowGrants.id })
    .from(workflowGrants)
    .where(workflowMatch);
  const endedWorkflow = await revokeWorkflowGrant(tx, sid, caller.accountId);
  if (endedWorkflow) {
    await writeSessionAudit(tx, {
      environment,
      type: 'ai.kilo.uts.workflow_grant.revoked',
      classUid: 3002,
      activity: 2,
      accountId: caller.accountId,
      attributes: {
        clientId: KILO_WEB_CLIENT_ID,
        clientKind: 'confidential_web',
        grantIds: [endedWorkflow.id],
        sessionId: caller.id,
        reason: 'user_revoke',
      },
    });
  }
  const written = await feedEntriesOfTransaction(tx);
  const feedEntries =
    written.length > 0
      ? written
      : [
          ...(await liveFeedEntries(
            tx,
            'grant',
            await tx
              .select({ id: refreshGrants.id })
              .from(refreshGrants)
              .where(grantsMatch)
              .orderBy(refreshGrants.id)
              .then(rows => rows.map(row => row.id))
          )),
          ...(namedWorkflow ? await liveFeedEntries(tx, 'workflow_grant', namedWorkflow.id) : []),
        ];
  return { outcome: 'ended', feedEntries };
}

export async function endBrowserSessionRows(tx: UtsDb, subject: string, reason: RevokeReason) {
  const rows = await tx
    .update(browserSessions)
    .set({ ...endedAt, revokeReason: reason })
    .where(and(eq(browserSessions.accountId, subject), eq(browserSessions.status, 'active')))
    .returning({ id: browserSessions.id });
  return rows.length;
}

export async function endBrowserSessionGrants(
  tx: UtsDb,
  subject: string,
  reason: RevokeReason,
  feedMode: FeedMode,
  feedOut?: string[]
) {
  return endSubjectSessionGrants(tx, subject, reason, true, feedMode, feedOut);
}

export async function endBrowserSessionsOf(
  tx: UtsDb,
  subject: string,
  reason: RevokeReason,
  feedMode: FeedMode,
  feedOut?: string[]
) {
  const rows = await endBrowserSessionRows(tx, subject, reason);
  return rows + (await endSubjectSessionGrants(tx, subject, reason, true, feedMode, feedOut));
}

/**
 * The drizzle query behind `liveBrowserSessionFeedEntries`, exported so the plan test can prove
 * the partial-index lookups. It starts from the subject's recently revoked browser sessions and
 * `kilo-web` grants (revocation feed entries expire within 48 hours of revocation), so the
 * planner probes their account indexes instead of scanning unexpired `uts.revocations` rows and
 * casting `subject_id` with a per-row correlated probe. It references only columns readable by
 * both `uts_app` and `uts_import` on the session and grant tables.
 */
export function liveBrowserSessionFeedEntriesQuery(tx: UtsDb, subject: string) {
  const targets = tx.$with('targets').as(
    tx
      .select({
        targetKind: sql<string>`'session'::uts.revocation_kind`.as('target_kind'),
        targetSubjectId: sql<string>`${browserSessions.id}::text`.as('target_subject_id'),
      })
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.accountId, subject),
          eq(browserSessions.status, 'revoked'),
          gt(browserSessions.revokedAt, sql`now() - interval '48 hours'`)
        )
      )
      .unionAll(
        tx
          .select({
            targetKind: sql<string>`'grant'::uts.revocation_kind`.as('target_kind'),
            targetSubjectId: sql<string>`${refreshGrants.id}::text`.as('target_subject_id'),
          })
          .from(refreshGrants)
          .where(
            and(
              eq(refreshGrants.accountId, subject),
              eq(refreshGrants.clientId, KILO_WEB_CLIENT_ID),
              eq(refreshGrants.status, 'revoked'),
              gt(refreshGrants.revokedAt, sql`now() - interval '48 hours'`)
            )
          )
      )
  );
  return tx
    .with(targets)
    .select({
      kind: revocations.kind,
      id: revocations.subjectId,
      revoked_before: sql`floor(extract(epoch FROM ${revocations.revokedBefore}) * 1000)::float8`,
      revoked_at: sql`floor(extract(epoch FROM ${revocations.revokedAt}) * 1000)::float8`,
      expires_at: sql`floor(extract(epoch FROM ${revocations.feedExpiresAt}) * 1000)::float8`,
    })
    .from(targets)
    .innerJoin(
      revocations,
      and(
        eq(revocations.kind, targets.targetKind),
        eq(revocations.subjectId, targets.targetSubjectId)
      )
    )
    .where(gt(revocations.feedExpiresAt, sql`now()`))
    .orderBy(revocations.id);
}

/**
 * Still-live revocation-feed entries of this subject's revoked browser sessions and `kilo-web`
 * grants, read in one constant-bind query through the account indexes. Merged into a
 * subject-wide `end-browser-sessions` batch so a fresh confirmation after a failed feed publish
 * never reports success while the feed is still unavailable or missing the earlier entries.
 */
export async function liveBrowserSessionFeedEntries(tx: UtsDb, subject: string) {
  const rows = await liveBrowserSessionFeedEntriesQuery(tx, subject);
  return rows.map(row => StoredFeedEntrySchema.parse(row));
}

export async function endDeviceGrantsOf(
  tx: UtsDb,
  subject: string,
  reason: RevokeReason,
  feedMode: FeedMode,
  codeScope: 'first_party' | 'all' = 'first_party',
  feedOut?: string[]
) {
  const deviceGrants = await endSubjectSessionGrants(tx, subject, reason, false, feedMode, feedOut);
  const { rowCount } = await tx
    .update(deviceCodes)
    .set({
      status: 'denied',
      deniedAt: sql`now()`,
      approvedAt: null,
      gatePassId: null,
      authTime: null,
      amr: null,
      selectedSsoConnection: null,
      selectedSsoOrganization: null,
      selectedSsoActivation: null,
    })
    .where(
      and(
        eq(deviceCodes.accountId, subject),
        eq(deviceCodes.status, 'approved'),
        codeScope === 'first_party' ? sql`${deviceCodes.clientId} NOT LIKE 'https://%'` : undefined
      )
    );
  // Outstanding first-party native authorization codes die with device-grant sign-out;
  // full-subject revocation (`codeScope === 'all'`) deletes all issued codes itself and
  // also runs under `uts_import`, which holds no SELECT privilege on `client_kind`/`client_id`.
  let deletedCodes = 0;
  if (codeScope === 'first_party') {
    const nativeClientIds = UTS_FIRST_PARTY_CLIENTS.filter(
      client => client.kind === 'public_native'
    ).map(client => client.clientId);
    const codes = await tx
      .delete(authorizationCodes)
      .where(
        and(
          eq(authorizationCodes.accountId, subject),
          eq(authorizationCodes.status, 'issued'),
          eq(authorizationCodes.clientKind, 'first_party'),
          inArray(authorizationCodes.clientId, nativeClientIds)
        )
      );
    deletedCodes = codes.rowCount ?? 0;
  }
  return { deviceGrants, deviceCodes: rowCount ?? 0, authorizationCodes: deletedCodes };
}

async function endSubjectSessionGrants(
  tx: UtsDb,
  subject: string,
  reason: RevokeReason,
  browser: boolean,
  feedMode: FeedMode,
  feedOut?: string[]
) {
  const revoked = await revokeFirstPartyGrants(
    tx,
    and(
      eq(refreshGrants.accountId, subject),
      browser
        ? eq(refreshGrants.clientId, KILO_WEB_CLIENT_ID)
        : ne(refreshGrants.clientId, KILO_WEB_CLIENT_ID)
    ) as SQL,
    reason,
    feedMode,
    feedOut
  );
  return revoked.filter(row => row.root).length;
}
