import { and, eq, gt, ne, or, sql, type SQL } from 'drizzle-orm';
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
import { type FeedMode, endGrant } from '../grants/end';
import { StoredFeedEntrySchema } from '../revocation/entries';
import { feedEntriesOfTransaction, liveFeedEntries } from '../revocation/store';
import { handleAccountId } from '../sso-authority/prefetch';
import { lockSubject } from '../subjects/authority-locks';
import { revokeWorkflowGrant } from '../workflow-grants/store';
import { writeSessionAudit } from './session-audit';
import { acceptClientAssertion, byteaParameter, webSessionState } from './session-queries';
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
      ...(web ? { clientId: 'kilo-web' } : {}),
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
  const accountId = await handleAccountId(tx, handleHash);
  // Order end-all calls on different handles before any session row lock.
  if (accountId !== null) await lockSubject(tx, accountId);
  const state = accountId === null ? undefined : await webSessionState(tx, handleHash, 'update');
  if (state && state.session.accountId === accountId && state.sessionLive && state.accountHeld)
    return { outcome: 'temporarily_unavailable' };
  const { jkt, jti, expiresAt } = assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt)))
    return { outcome: 'assertion_replay' };
  if (!state || state.session.accountId !== accountId) return { outcome: 'invalid_session' };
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
    .from(revocations)
    .innerJoin(
      browserSessions,
      sql`${browserSessions.id} = CASE
        WHEN ${revocations.kind} = 'session' AND ${revocations.subjectId} ~ ${UUID_TEXT}
        THEN ${revocations.subjectId}::uuid END`
    )
    .where(
      and(
        eq(revocations.kind, 'session'),
        eq(revocations.revokedAt, revokedAt),
        eq(browserSessions.accountId, named.accountId),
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
  const accountId = await handleAccountId(tx, input.handleHash);
  if (accountId !== null) await lockSubject(tx, accountId);
  const state =
    accountId === null ? undefined : await webSessionState(tx, input.handleHash, 'update');
  if (state && state.session.accountId === accountId && state.sessionLive && state.accountHeld)
    return { outcome: 'temporarily_unavailable' };
  if (!(await acceptClientAssertion(tx, assertion.jkt, assertion.jti, assertion.expiresAt)))
    return { outcome: 'assertion_replay' };
  if (!state || state.session.accountId !== accountId || !state.sessionLive || !state.accountActive)
    return { outcome: 'invalid_session' };
  const caller = state.session;
  const grants = await tx
    .select({ id: refreshGrants.id })
    .from(refreshGrants)
    .where(
      and(
        eq(refreshGrants.accountId, caller.accountId),
        or(
          eq(refreshGrants.id, sid),
          eq(refreshGrants.deviceSessionId, sid),
          eq(refreshGrants.parentGrantId, sid)
        )
      )
    )
    .orderBy(refreshGrants.id);
  const ended: string[] = [];
  for (const { id } of grants) {
    if ((await endGrant(tx, 'first_party', id, 'user_revoke')) !== null) ended.push(id);
  }
  if (ended.length > 0)
    await writeSessionAudit(tx, {
      environment,
      type: 'ai.kilo.uts.grant.revoked',
      classUid: 3002,
      activity: 2,
      accountId: caller.accountId,
      attributes: {
        clientId: 'kilo-web',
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
        clientId: 'kilo-web',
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
            grants.map(row => row.id)
          )),
          ...(namedWorkflow ? await liveFeedEntries(tx, 'workflow_grant', namedWorkflow.id) : []),
        ];
  return { outcome: 'ended', feedEntries };
}

export async function endBrowserSessionsOf(
  tx: UtsDb,
  subject: string,
  reason: RevokeReason,
  feedMode: FeedMode
) {
  const rows = await tx
    .update(browserSessions)
    .set({ ...endedAt, revokeReason: reason })
    .where(and(eq(browserSessions.accountId, subject), eq(browserSessions.status, 'active')))
    .returning({ id: browserSessions.id });
  return rows.length + (await endSubjectSessionGrants(tx, subject, reason, true, feedMode));
}

/** A canonical lowercase or uppercase UUID text, so the guarded cast can never fail. */
const UUID_TEXT = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

/**
 * The drizzle query behind `liveBrowserSessionFeedEntries`, exported so the plan test can prove
 * both primary-key probes. It starts from unexpired `uts.revocations` rows and guards the UUID
 * cast on `subject_id`, so the planner can probe `browser_sessions_pkey` and `refresh_grants_pkey`
 * instead of scanning either table as `id::text = …` forced.
 */
export function liveBrowserSessionFeedEntriesQuery(tx: UtsDb, subject: string) {
  return tx
    .select({
      kind: revocations.kind,
      id: revocations.subjectId,
      revoked_before: sql`floor(extract(epoch FROM ${revocations.revokedBefore}) * 1000)::float8`,
      revoked_at: sql`floor(extract(epoch FROM ${revocations.revokedAt}) * 1000)::float8`,
      expires_at: sql`floor(extract(epoch FROM ${revocations.feedExpiresAt}) * 1000)::float8`,
    })
    .from(revocations)
    .where(
      and(
        gt(revocations.feedExpiresAt, sql`now()`),
        or(
          and(
            eq(revocations.kind, 'session'),
            sql`EXISTS (SELECT 1 FROM ${browserSessions} bs WHERE bs.id = CASE
              WHEN ${revocations.kind} = 'session' AND ${revocations.subjectId} ~ ${UUID_TEXT}
              THEN ${revocations.subjectId}::uuid END
              AND bs.account_id = ${subject} AND bs.status = 'revoked')`
          ),
          and(
            eq(revocations.kind, 'grant'),
            sql`EXISTS (SELECT 1 FROM ${refreshGrants} rg WHERE rg.id = CASE
              WHEN ${revocations.kind} = 'grant' AND ${revocations.subjectId} ~ ${UUID_TEXT}
              THEN ${revocations.subjectId}::uuid END
              AND rg.account_id = ${subject} AND rg.client_id = 'kilo-web' AND rg.status = 'revoked')`
          )
        )
      )
    )
    .orderBy(revocations.id);
}

/**
 * Still-live revocation-feed entries of this subject's revoked browser sessions and `kilo-web`
 * grants, read in one constant-bind query starting from unexpired `uts.revocations` rows. Merged
 * into a subject-wide `end-browser-sessions` batch so a fresh confirmation after a failed feed
 * publish never reports success while the feed is still unavailable or missing the earlier entries.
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
  codeScope: 'first_party' | 'all' = 'first_party'
) {
  const deviceGrants = await endSubjectSessionGrants(tx, subject, reason, false, feedMode);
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
  // An issued first-party code of a device client redeems into a new device grant just as an
  // approved device code does. A revocation of everything (`'all'`) deletes every issued code
  // itself, so only the device-only end removes them here.
  let removedCodes = 0;
  if (codeScope === 'first_party') {
    const codes = authorizationCodes;
    const removed = await tx
      .delete(codes)
      .where(
        and(
          eq(codes.accountId, subject),
          eq(codes.status, 'issued'),
          eq(codes.clientKind, 'first_party'),
          ne(codes.clientId, 'kilo-web')
        )
      );
    removedCodes = removed.rowCount ?? 0;
  }
  return { deviceGrants, deviceCodes: rowCount ?? 0, authorizationCodes: removedCodes };
}

async function endSubjectSessionGrants(
  tx: UtsDb,
  subject: string,
  reason: RevokeReason,
  browser: boolean,
  feedMode: FeedMode
) {
  const rows = await tx
    .select({ id: refreshGrants.id })
    .from(refreshGrants)
    .where(
      and(
        eq(refreshGrants.accountId, subject),
        eq(refreshGrants.status, 'active'),
        browser ? eq(refreshGrants.clientId, 'kilo-web') : ne(refreshGrants.clientId, 'kilo-web')
      )
    );
  let ended = 0;
  for (const { id } of rows) {
    if ((await endGrant(tx, 'first_party', id, reason, feedMode)) !== null) ended++;
  }
  return ended;
}
