import {
  KILO_WEB_CLIENT_ID,
  UTS_FIRST_PARTY_CLIENTS,
  UTS_OPENID_EMAIL_SCOPE,
  UTS_OPENID_SCOPE,
} from '@kilocode/uts-contracts';
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  ne,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import { advisoryLockSql } from '../db/advisory-locks';
import type { UtsDb } from '../db/client';
import {
  auditEvents,
  authorizationCodes,
  browserSessions,
  deviceCodes,
  refreshGrants,
  revocations,
  thirdPartyClients,
  thirdPartyGrantFamilies,
  workflowGrants,
} from '../db/schema';
import {
  type FeedMode,
  flushThirdPartyFamilyFeedEntries,
  revokeFirstPartyGrants,
  revokeThirdPartyFamilies,
} from '../grants/end';
import {
  MAX_BACKCHANNEL_LOGOUT_TARGETS,
  type BackchannelLogoutTarget,
} from '../oauth/backchannel-logout-dispatch';
import {
  asksUnservedIdTokenAlg,
  backchannelLogoutUriOfDocument,
  signedResponseAlgOfDocument,
} from '../third-party/metadata';
import { type FeedEntry, StoredFeedEntrySchema, grantFeedCutoff } from '../revocation/entries';
import {
  feedEntriesOfTransaction,
  feedEntrySelection,
  liveFeedEntries,
  liveFeedEntryPredicate,
} from '../revocation/store';

import type { OrgAuthority } from '../sso-authority/ports';
import { originalConnectionLive } from '../subjects/selected-sso';
import { revokeWorkflowGrant } from '../workflow-grants/store';
import { writeSessionAudit } from './session-audit';
import {
  acceptClientAssertion,
  byteaParameter,
  classifyBrowserSession,
  lockWebSessionForWriteWithAssertion,
  lockWebSessionSubject,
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

async function sessionAndFamilyFeedEntries(
  tx: UtsDb,
  sessionIds: string | readonly string[],
  familyIds: readonly string[]
): Promise<FeedEntry[]> {
  const entries = await liveFeedEntries(tx, 'session', sessionIds);
  return familyIds.length === 0
    ? entries
    : [...entries, ...(await liveFeedEntries(tx, 'third_party_family', familyIds))];
}

async function replayedSessionAndFamilyFeedEntries(
  tx: UtsDb,
  accountId: string,
  sessionIds: string | readonly string[],
  revokedAt: string | null
): Promise<FeedEntry[]> {
  const entries = await liveFeedEntries(tx, 'session', sessionIds);
  if (revokedAt === null) return entries;
  const ids = typeof sessionIds === 'string' ? [sessionIds] : sessionIds;
  const families = await liveRevokedBackchannelFamilyFeedEntries(tx, accountId, ids, revokedAt);
  return [...entries, ...families];
}

export async function endWebSession(tx: UtsDb, input: HandleInput): Promise<EndResult> {
  // Acquire the subject advisory lock BEFORE spending the client assertion so concurrent calls
  // reusing the same assertion with `lockWebSessionForWriteWithAssertion` lock in the same order.
  const accountId = await lockWebSessionSubject(tx, input.handleHash);
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt)))
    return { outcome: 'assertion_replay' };
  if (accountId === null) return { outcome: 'invalid_session' };
  const [named] = await tx
    .select({
      id: browserSessions.id,
      accountId: browserSessions.accountId,
      status: browserSessions.status,
      revokedAt: browserSessions.revokedAt,
      replacedBySessionId: browserSessions.replacedBySessionId,
    })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.handleHash, byteaParameter(input.handleHash)),
        eq(browserSessions.accountId, accountId)
      )
    )
    .for('update');
  if (!named) return { outcome: 'invalid_session' };
  // A later sign-in in this browser took over the session's relying parties: signing out of the
  // web app ends that session too, unless it holds a web session of its own.
  const [successor] =
    named.replacedBySessionId === null
      ? []
      : await tx
          .select({ id: browserSessions.id })
          .from(browserSessions)
          .where(
            and(
              eq(browserSessions.id, named.replacedBySessionId),
              eq(browserSessions.accountId, accountId),
              isNull(browserSessions.handleHash),
              // A retry names the successor its first call ended.
              named.revokedAt === null
                ? eq(browserSessions.status, 'active')
                : eq(browserSessions.revokedAt, named.revokedAt)
            )
          )
          .for('update');
  const sessionIds = successor === undefined ? [named.id] : [named.id, successor.id];
  if (named.status === 'revoked') {
    return {
      outcome: 'already_ended',
      feedEntries: await replayedSessionAndFamilyFeedEntries(
        tx,
        named.accountId,
        sessionIds,
        named.revokedAt
      ),
    };
  }
  // Revoke bound OIDC families BEFORE updating browser_sessions with deferred feed writes so no
  // path ever holds `uts.revocation_feed_meta` while acquiring `browser_sessions` or family locks.
  const deferredFamilyFeedIds: string[] = [];
  const revokedFamilies = await revokeBackchannelOidcFamiliesForSessions(
    tx,
    named.accountId,
    sessionIds,
    'user_revoke',
    deferredFamilyFeedIds
  );
  await tx.update(browserSessions).set(endedAt).where(inArray(browserSessions.id, sessionIds));
  await flushThirdPartyFamilyFeedEntries(tx, deferredFamilyFeedIds);
  await auditEnd(tx, input.environment, named, 'current_session', sessionIds.length, true);
  return {
    outcome: 'ended',
    sessionId: named.id,
    feedEntries: await sessionAndFamilyFeedEntries(tx, sessionIds, revokedFamilies),
  };
}

export async function endAllWebSessions(
  tx: UtsDb,
  input: HandleInput,
  sessionSso?: OrgAuthority | null
): Promise<EndAllResult> {
  const { handleHash, assertion } = input;
  const { state, proofAccepted } = await lockWebSessionForWriteWithAssertion(
    tx,
    handleHash,
    assertion
  );
  const admission = classifyBrowserSession(state);
  if (admission === 'held') return { outcome: 'temporarily_unavailable' };
  if (!proofAccepted) return { outcome: 'assertion_replay' };
  if (!state) return { outcome: 'invalid_session' };
  const { session: named } = state;
  if (admission === 'active') {
    if (
      !originalConnectionLive(sessionSso, {
        connection: named.ssoConnectionId,
        organization: named.ssoOrganizationId,
      })
    )
      return { outcome: 'invalid_session' };
    const activeSessions = await tx
      .select({ id: browserSessions.id })
      .from(browserSessions)
      .where(
        and(eq(browserSessions.accountId, named.accountId), eq(browserSessions.status, 'active'))
      )
      .orderBy(browserSessions.id)
      .for('update');
    // Revoke bound OIDC families BEFORE updating browser_sessions with deferred feed writes so
    // `uts.revocation_feed_meta` is only locked after all family and browser-session row locks.
    const deferredFamilyFeedIds: string[] = [];
    const revokedFamilies = await revokeBackchannelOidcFamiliesForSessions(
      tx,
      named.accountId,
      activeSessions.map(row => row.id),
      'user_revoke',
      deferredFamilyFeedIds
    );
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
    await flushThirdPartyFamilyFeedEntries(tx, deferredFamilyFeedIds);
    await auditEnd(tx, input.environment, named, 'all_browser_sessions', rows.length, true);
    const endedIds = rows.map(row => row.id);
    return {
      outcome: 'ended',
      ended: rows.length,
      feedEntries: await sessionAndFamilyFeedEntries(tx, endedIds, revokedFamilies),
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
  const endedIds = rows.map(row => row.id);
  return {
    outcome: 'ended',
    ended: 0,
    replayed: true,
    feedEntries: await replayedSessionAndFamilyFeedEntries(
      tx,
      named.accountId,
      endedIds,
      revokedAt
    ),
  };
}

async function liveRevokedBackchannelFamilyFeedEntries(
  tx: UtsDb,
  accountId: string,
  sessionIds: readonly string[],
  revokedAt: string
): Promise<FeedEntry[]> {
  if (sessionIds.length === 0) return [];
  const rows = await tx
    .select({ id: thirdPartyGrantFamilies.id })
    .from(thirdPartyGrantFamilies)
    .where(
      and(
        eq(thirdPartyGrantFamilies.accountId, accountId),
        sql`${thirdPartyGrantFamilies.issuerBrowserSessionId} = ANY(${sql.param(sessionIds)}::uuid[])`,
        isNull(thirdPartyGrantFamilies.serviceAccountId),
        eq(thirdPartyGrantFamilies.status, 'revoked'),
        eq(thirdPartyGrantFamilies.revokedAt, revokedAt)
      )
    );
  if (rows.length === 0) return [];
  return liveFeedEntries(
    tx,
    'third_party_family',
    rows.map(row => row.id)
  );
}

type FamilyRevokeReason = NonNullable<typeof thirdPartyGrantFamilies.$inferSelect.revokeReason>;

/**
 * An active OIDC family, whose id is the `sid` of a relying party's session. `expires_at` does not
 * count: it bounds the family's tokens (11 minutes for a client without refresh tokens), while the
 * relying party can still have a session after the family's tokens expire.
 */
const activeOidcFamily = and(
  isNull(thirdPartyGrantFamilies.serviceAccountId),
  eq(thirdPartyGrantFamilies.status, 'active'),
  sql`${thirdPartyGrantFamilies.scopes} && ARRAY[${UTS_OPENID_SCOPE}, ${UTS_OPENID_EMAIL_SCOPE}]::text[]`
);

type ValidBackchannelClient = { uri: string; document: unknown };

async function validBackchannelClientsForSessions(
  tx: UtsDb,
  accountId: string,
  sessionIds: readonly string[]
): Promise<Map<string, ValidBackchannelClient>> {
  const family = thirdPartyGrantFamilies;
  // Validate each distinct client's `backchannel_logout_uri` once through the single canonical
  // validator before ranking families: non-canonical valid URIs (e.g. mixed-case scheme) stay
  // eligible and arbitrary numbers of malformed stored URIs can never starve valid expired ones.
  const clients = await tx
    .selectDistinct({
      clientId: thirdPartyClients.clientId,
      document: thirdPartyClients.document,
    })
    .from(family)
    .innerJoin(
      thirdPartyClients,
      and(eq(thirdPartyClients.clientId, family.clientId), eq(thirdPartyClients.status, 'active'))
    )
    .where(
      and(
        eq(family.accountId, accountId),
        sql`${family.issuerBrowserSessionId} = ANY(${sql.param(sessionIds)}::uuid[])`,
        activeOidcFamily,
        sql`${thirdPartyClients.document} ? 'backchannel_logout_uri'`
      )
    );
  const validClientById = new Map<string, ValidBackchannelClient>();
  for (const client of clients) {
    const uri = backchannelLogoutUriOfDocument(client.document);
    if (uri !== null) validClientById.set(client.clientId, { uri, document: client.document });
  }
  return validClientById;
}

/**
 * Selects all active OIDC families to revoke on browser session end independently from Back-Channel
 * Logout notification targeting:
 * - Every active OIDC family within feed grace (`expires_at > grantFeedCutoff`) is always revoked,
 *   regardless of whether its client declares a valid `backchannel_logout_uri` and without capping
 *   at `MAX_BACKCHANNEL_LOGOUT_TARGETS`.
 * - Already-expired families (`expires_at <= grantFeedCutoff`) can no longer mint or refresh tokens
 *   or emit feed entries; keep only the newest `MAX_BACKCHANNEL_LOGOUT_TARGETS` per session among
 *   active clients with a valid `backchannel_logout_uri` so `authorization_code`-only RPs still
 *   receive Logout Tokens without unbounded accumulation.
 * - Immediate `targets` include only revoked families whose active client has a valid
 *   `backchannel_logout_uri` and a served ID Token algorithm, capped at
 *   `MAX_BACKCHANNEL_LOGOUT_TARGETS`.
 */
async function oidcFamiliesForSessionEnd(
  tx: UtsDb,
  accountId: string,
  sessionIds: readonly string[]
): Promise<{
  revokeIds: string[];
  targets: BackchannelLogoutTarget[];
  truncated: boolean;
}> {
  if (sessionIds.length === 0) return { revokeIds: [], targets: [], truncated: false };
  const family = thirdPartyGrantFamilies;
  const liveRows = await tx
    .select({
      sid: family.id,
      clientId: family.clientId,
    })
    .from(family)
    .where(
      and(
        eq(family.accountId, accountId),
        sql`${family.issuerBrowserSessionId} = ANY(${sql.param(sessionIds)}::uuid[])`,
        activeOidcFamily,
        gt(family.expiresAt, grantFeedCutoff)
      )
    )
    .orderBy(desc(family.createdAt), family.id);

  const validClientById = await validBackchannelClientsForSessions(tx, accountId, sessionIds);
  let expiredRows: Array<{ sid: string; clientId: string }> = [];
  if (validClientById.size > 0) {
    const validClientIds = [...validClientById.keys()];
    const expiredCandidates = tx
      .select({
        sid: family.id,
        clientId: family.clientId,
        createdAt: family.createdAt,
        rank: sql<number>`row_number() over (
          partition by ${family.issuerBrowserSessionId}
          order by ${family.createdAt} desc, ${family.id}
        )`.as('rank'),
      })
      .from(family)
      .where(
        and(
          eq(family.accountId, accountId),
          sql`${family.issuerBrowserSessionId} = ANY(${sql.param(sessionIds)}::uuid[])`,
          sql`${family.clientId} = ANY(${sql.param(validClientIds)}::text[])`,
          activeOidcFamily,
          lte(family.expiresAt, grantFeedCutoff)
        )
      )
      .as('expired_candidates');
    expiredRows = await tx
      .select({
        sid: expiredCandidates.sid,
        clientId: expiredCandidates.clientId,
      })
      .from(expiredCandidates)
      .where(sql`${expiredCandidates.rank} <= ${MAX_BACKCHANNEL_LOGOUT_TARGETS}`)
      .orderBy(desc(expiredCandidates.createdAt), expiredCandidates.sid);
  }

  const seen = new Set<string>();
  const revokeIds: string[] = [];
  const targets: BackchannelLogoutTarget[] = [];
  let truncated = false;
  for (const row of [...liveRows, ...expiredRows]) {
    if (seen.has(row.sid)) continue;
    seen.add(row.sid);
    revokeIds.push(row.sid);
    const valid = validClientById.get(row.clientId);
    if (valid === undefined) continue;
    // The family still ends; the client would refuse any Logout Token UTS can sign.
    if (asksUnservedIdTokenAlg(valid.document)) continue;
    if (targets.length < MAX_BACKCHANNEL_LOGOUT_TARGETS) {
      const signedResponseAlg = signedResponseAlgOfDocument(valid.document);
      targets.push({
        clientId: row.clientId,
        subject: accountId,
        sid: row.sid,
        backchannelLogoutUri: valid.uri,
        ...(signedResponseAlg === undefined ? {} : { signedResponseAlg }),
      });
    } else {
      truncated = true;
    }
  }
  return { revokeIds, targets, truncated };
}

/**
 * Revokes all bound active within-grace OIDC families (plus bounded expired backchannel-logout
 * candidates) for the issuer sessions and enqueues Logout Tokens for clients with a valid
 * `backchannel_logout_uri`. `revokeThirdPartyFamilies` records feed entries for every revoked
 * family whose tokens can still be live.
 */
export async function revokeBackchannelOidcFamiliesForSessions(
  tx: UtsDb,
  accountId: string,
  sessionIds: readonly string[],
  reason: FamilyRevokeReason = 'user_revoke',
  feedOut?: string[]
): Promise<string[]> {
  if (sessionIds.length === 0) return [];
  const { revokeIds } = await oidcFamiliesForSessionEnd(tx, accountId, sessionIds);
  if (revokeIds.length === 0) return [];
  const revoked = await revokeThirdPartyFamilies(
    tx,
    sql`${thirdPartyGrantFamilies.id} = ANY(${sql.param(revokeIds)}::uuid[])`,
    reason,
    'credential',
    feedOut
  );
  return revoked.map(row => row.id);
}

/**
 * Revocation feed entries and immediate Logout Token targets for an issuer browser sign-out.
 */
export type SessionEndWithBackchannelLogouts = {
  feedEntries: FeedEntry[];
  targets: BackchannelLogoutTarget[];
};

export async function endIssuerBrowserSessionWithBackchannelLogouts(
  tx: UtsDb,
  environment: string,
  tokenHash: Uint8Array
): Promise<SessionEndWithBackchannelLogouts> {
  const tokenBytes = byteaParameter(tokenHash);
  const match = eq(browserSessions.tokenHash, tokenBytes);
  // Lock the subject advisory lock first, matching `endWebSession`, `endAllWebSessions`, and
  // `endBrowserSessionsOf`, so concurrent session-end paths serialize without deadlocking.
  const { rows: locked } = await tx.execute<{ account_id: string }>(sql`
    SELECT bs.account_id, ${advisoryLockSql('subject', sql`bs.account_id::text`, 'exclusive')} AS locked
    FROM uts.browser_sessions AS bs
    WHERE bs.token_hash = ${tokenBytes}
  `);
  if (locked.length === 0) return { feedEntries: [], targets: [] };

  // Lock `browser_sessions` FOR UPDATE before locking `third_party_grant_families` (without firing
  // `browser_session_end_feed` yet) so every path obeys one total lock order:
  // subject advisory lock -> browser_sessions -> third_party_grant_families -> revocation_feed_meta.
  const [session] = await tx
    .select({
      id: browserSessions.id,
      accountId: browserSessions.accountId,
      status: browserSessions.status,
      revokedAt: browserSessions.revokedAt,
    })
    .from(browserSessions)
    .where(match)
    .for('update');
  if (!session) return { feedEntries: [], targets: [] };

  if (session.status !== 'active') {
    // On a retry after a transient feed-publish failure, return live feed entries for BOTH the
    // ended browser session and any families previously revoked with it so no feed entry is lost.
    return {
      feedEntries: await replayedSessionAndFamilyFeedEntries(
        tx,
        session.accountId,
        session.id,
        session.revokedAt
      ),
      targets: [],
    };
  }

  const {
    revokeIds: allRevokeIds,
    targets,
    truncated,
  } = await oidcFamiliesForSessionEnd(tx, session.accountId, [session.id]);
  if (truncated) {
    console.warn(
      JSON.stringify({
        event: 'uts.backchannel_logout.truncated',
        limit: MAX_BACKCHANNEL_LOGOUT_TARGETS,
        revoked: allRevokeIds.length,
      })
    );
  }

  // OIDC Back-Channel Logout 1.0 §2.7: revoke matching OIDC families BEFORE updating
  // `browser_sessions` with deferred feed writes so `uts.revocation_feed_meta` is never held while
  // acquiring family or browser-session row locks.
  const deferredFamilyFeedIds: string[] = [];
  const revoked =
    allRevokeIds.length === 0
      ? []
      : await revokeThirdPartyFamilies(
          tx,
          sql`${thirdPartyGrantFamilies.id} = ANY(${sql.param(allRevokeIds)}::uuid[])`,
          'user_revoke',
          'credential',
          deferredFamilyFeedIds
        );

  const [ended] = await tx
    .update(browserSessions)
    .set(endedAt)
    .where(and(eq(browserSessions.id, session.id), eq(browserSessions.status, 'active')))
    .returning({ id: browserSessions.id, accountId: browserSessions.accountId });
  if (!ended) {
    throw new Error('Locked active browser session was not revoked');
  }
  await flushThirdPartyFamilyFeedEntries(tx, deferredFamilyFeedIds);

  const revokedSet = new Set(revoked.map(row => row.id));
  const revokedIds = allRevokeIds.filter(id => revokedSet.has(id));

  await auditEnd(tx, environment, ended, 'current_session', 1, false);
  return {
    feedEntries: await sessionAndFamilyFeedEntries(tx, ended.id, revokedIds),
    targets: revokedIds.length === 0 ? [] : targets.filter(target => revokedSet.has(target.sid)),
  };
}

/**
 * Takes the subject locks a sign-in needs before it settles the session it replaces: of the
 * account that signs in and of the replaced session's account, in byte order, as
 * `providers/backchannel-logout-store.ts` sorts and locks subjects. Every session end takes them
 * first, before any account or session row, so none runs between the insert of the new session and
 * the move of the families to it. Without a live replaced session it locks nothing.
 */
export async function lockReplacedSession(
  tx: UtsDb,
  replacedTokenHash: Uint8Array | undefined,
  { checkedAccountId }: { checkedAccountId: string | null }
): Promise<void> {
  if (replacedTokenHash === undefined || checkedAccountId === null) return;
  await tx.execute(sql`
    WITH replaced AS (
      SELECT account_id::text COLLATE "C" AS id FROM uts.browser_sessions
      WHERE token_hash = ${byteaParameter(replacedTokenHash)} AND status = 'active'
    )
    SELECT ${advisoryLockSql('subject', sql`subject.id`, 'exclusive')}
    FROM (
      SELECT id FROM replaced
      UNION
      SELECT ${checkedAccountId}::text COLLATE "C" FROM replaced
      ORDER BY id
    ) AS subject
  `);
}

/**
 * Settles the issuer session whose cookie a completed sign-in overwrites, in the sign-in's own
 * transaction, so no relying party stays signed in under a session that no sign-out can name. The
 * caller holds the locks of `lockReplacedSession`.
 *
 * * Another account's session ends as its own sign-out does, with its Logout Tokens.
 * * The same account's OIDC families move to the new session, so its sign-out notifies every
 *   relying party of this browser. The old row then ends without a Logout Token, unless it still
 *   backs something that signing in again must not end: the web app's session (its BFF handle) or
 *   an organization grant whose SSO proof it holds. A row that stays names the new session, so
 *   signing out of the web app still reaches the relying parties that moved (`endWebSession`).
 *   It names one session only, so when it is replaced again, the session it named until then is
 *   replaced with it, unless that one holds a web session of its own.
 */
export async function replaceIssuerBrowserSession(
  tx: UtsDb,
  environment: string,
  replacedTokenHash: Uint8Array,
  next: { id: string; accountId: string }
): Promise<void> {
  const match = and(
    eq(browserSessions.tokenHash, byteaParameter(replacedTokenHash)),
    eq(browserSessions.status, 'active')
  );
  const [named] = await tx
    .select({ accountId: browserSessions.accountId })
    .from(browserSessions)
    .where(match);
  if (!named) return;
  if (named.accountId !== next.accountId) {
    await endIssuerBrowserSessionWithBackchannelLogouts(tx, environment, replacedTokenHash);
    return;
  }
  // The browser session locks before its families, as in every session end.
  const [replaced] = await tx
    .select({
      id: browserSessions.id,
      replacedBySessionId: browserSessions.replacedBySessionId,
      hasHandle: sql<boolean>`${browserSessions.handleHash} IS NOT NULL`,
    })
    .from(browserSessions)
    .where(match)
    .for('update');
  if (!replaced) return;
  const earlier =
    replaced.replacedBySessionId === null
      ? []
      : await tx
          .select({ id: browserSessions.id })
          .from(browserSessions)
          .where(
            and(
              eq(browserSessions.id, replaced.replacedBySessionId),
              eq(browserSessions.accountId, next.accountId),
              eq(browserSessions.status, 'active'),
              isNull(browserSessions.handleHash)
            )
          )
          .for('update');
  const earlierIds = earlier.map(row => row.id);
  const replacedIds = [replaced.id, ...earlierIds];
  const family = thirdPartyGrantFamilies;
  // Families lock in id order, as `revokeThirdPartyFamilies` locks them.
  const moving = tx
    .select({ id: family.id })
    .from(family)
    .where(
      and(
        eq(family.accountId, next.accountId),
        inArray(family.issuerBrowserSessionId, replacedIds),
        activeOidcFamily
      )
    )
    .orderBy(family.id)
    .for('update');
  await tx
    .update(family)
    .set({ issuerBrowserSessionId: next.id })
    .where(inArray(family.id, moving));
  // A web session that named the replaced one follows its families to the new one. A replaced
  // session with a web session of its own keeps its place: its own sign-out ends it.
  const followed = replaced.hasHandle ? earlierIds : replacedIds;
  await tx
    .update(browserSessions)
    .set({ replacedBySessionId: next.id })
    .where(
      and(
        eq(browserSessions.accountId, next.accountId),
        eq(browserSessions.status, 'active'),
        or(
          inArray(browserSessions.id, replacedIds),
          inArray(browserSessions.replacedBySessionId, followed)
        )
      )
    );
  const ended = await tx
    .update(browserSessions)
    .set(endedAt)
    .where(
      and(
        inArray(browserSessions.id, replacedIds),
        isNull(browserSessions.handleHash),
        notExists(
          tx
            .select({ id: family.id })
            .from(family)
            .where(
              and(
                eq(family.accountId, next.accountId),
                eq(family.selectedSsoBrowserSessionId, browserSessions.id),
                eq(family.status, 'active'),
                gt(family.expiresAt, sql`now()`)
              )
            )
        )
      )
    )
    .returning({ id: browserSessions.id, accountId: browserSessions.accountId });
  for (const session of ended) {
    await auditEnd(tx, environment, session, 'current_session', 1, false);
  }
}

export async function revokeWebDevice(
  tx: UtsDb,
  input: HandleInput & { sid: string },
  sessionSso?: OrgAuthority | null
): Promise<DeviceRevokeResult> {
  const { environment, sid, assertion } = input;
  const { state, proofAccepted } = await lockWebSessionForWriteWithAssertion(
    tx,
    input.handleHash,
    assertion
  );
  const admission = classifyBrowserSession(state);
  if (admission === 'held') return { outcome: 'temporarily_unavailable' };
  if (!proofAccepted) return { outcome: 'assertion_replay' };
  if (admission !== 'active' || state === undefined) return { outcome: 'invalid_session' };
  const caller = state.session;
  if (
    !originalConnectionLive(sessionSso, {
      connection: caller.ssoConnectionId,
      organization: caller.ssoOrganizationId,
    })
  )
    return { outcome: 'invalid_session' };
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

async function endBrowserSessionRowIds(
  tx: UtsDb,
  subject: string,
  reason: RevokeReason
): Promise<string[]> {
  const rows = await tx
    .update(browserSessions)
    .set({ ...endedAt, revokeReason: reason })
    .where(and(eq(browserSessions.accountId, subject), eq(browserSessions.status, 'active')))
    .returning({ id: browserSessions.id });
  return rows.map(row => row.id);
}

export async function endBrowserSessionRows(tx: UtsDb, subject: string, reason: RevokeReason) {
  return (await endBrowserSessionRowIds(tx, subject, reason)).length;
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

async function canRevokeBackchannelOidcFamilies(tx: UtsDb): Promise<boolean> {
  const { rows } = await tx.execute<{ allowed: boolean }>(sql`
    SELECT (
      has_table_privilege(current_user, 'uts.third_party_clients', 'SELECT')
      AND has_column_privilege(current_user, 'uts.backchannel_logout_outbox', 'client_id', 'INSERT')
    ) AS allowed
  `);
  return rows[0]?.allowed === true;
}

export async function endBrowserSessionsOf(
  tx: UtsDb,
  subject: string,
  reason: RevokeReason,
  feedMode: FeedMode,
  feedOut?: string[],
  options?: { revokeOidcFamilies?: boolean }
) {
  const deferredFamilyFeedIds: string[] = [];
  if (
    feedMode === 'credential' &&
    options?.revokeOidcFamilies !== false &&
    (await canRevokeBackchannelOidcFamilies(tx))
  ) {
    // Revoke bound OIDC families BEFORE updating browser_sessions with deferred feed writes so
    // `uts.revocation_feed_meta` is never held while acquiring family or browser-session row locks.
    const activeRows = await tx
      .select({ id: browserSessions.id })
      .from(browserSessions)
      .where(and(eq(browserSessions.accountId, subject), eq(browserSessions.status, 'active')))
      .orderBy(browserSessions.id)
      .for('update');
    if (activeRows.length > 0) {
      await revokeBackchannelOidcFamiliesForSessions(
        tx,
        subject,
        activeRows.map(row => row.id),
        'user_revoke',
        deferredFamilyFeedIds
      );
    }
  }
  const endedIds = await endBrowserSessionRowIds(tx, subject, reason);
  await flushThirdPartyFamilyFeedEntries(tx, deferredFamilyFeedIds);
  return (
    endedIds.length + (await endSubjectSessionGrants(tx, subject, reason, true, feedMode, feedOut))
  );
}

/**
 * The drizzle query behind `liveBrowserSessionFeedEntries`, exported so the plan test can prove
 * the partial-index lookups. It starts from the subject's revoked browser sessions and
 * `kilo-web` grants, so the planner probes their account indexes instead of scanning unexpired
 * `uts.revocations` rows and casting `subject_id` with a per-row correlated probe. The join's
 * `feed_expires_at` guard bounds the result to expiry entries. It references only columns readable
 * by both `uts_app` and `uts_import` on the session and grant tables, so it cannot filter target
 * rows by `revoked_at`.
 */
export function liveBrowserSessionFeedEntriesQuery(tx: UtsDb, subject: string) {
  const targets = tx.$with('targets').as(
    tx
      .select({
        targetKind: sql<string>`'session'::uts.revocation_kind`.as('target_kind'),
        targetSubjectId: sql<string>`${browserSessions.id}::text`.as('target_subject_id'),
      })
      .from(browserSessions)
      .where(and(eq(browserSessions.accountId, subject), eq(browserSessions.status, 'revoked')))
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
              eq(refreshGrants.status, 'revoked')
            )
          )
      )
  );
  return tx
    .with(targets)
    .select(feedEntrySelection())
    .from(targets)
    .innerJoin(
      revocations,
      and(
        eq(revocations.kind, targets.targetKind),
        eq(revocations.subjectId, targets.targetSubjectId)
      )
    )
    .where(liveFeedEntryPredicate('revocations'))
    .orderBy(revocations.id);
}

/**
 * Still-live revocation-feed entries of this subject's revoked browser sessions and `kilo-web`
 * grants, read in one constant-bind query through the account indexes and bounded via
 * `feed_expires_at`. Merged into a subject-wide `end-browser-sessions` batch so a fresh
 * confirmation after a failed feed publish never reports success while the feed is still
 * unavailable or missing the earlier entries.
 */
export async function liveBrowserSessionFeedEntries(tx: UtsDb, subject: string) {
  const rows = await liveBrowserSessionFeedEntriesQuery(tx, subject);
  const base = rows.map(row => StoredFeedEntrySchema.parse(row));
  if (!(await canRevokeBackchannelOidcFamilies(tx))) return base;
  const familyRows = await tx
    .select({ id: thirdPartyGrantFamilies.id })
    .from(thirdPartyGrantFamilies)
    .where(
      and(
        eq(thirdPartyGrantFamilies.accountId, subject),
        sql`${thirdPartyGrantFamilies.issuerBrowserSessionId} IS NOT NULL`,
        isNull(thirdPartyGrantFamilies.serviceAccountId),
        eq(thirdPartyGrantFamilies.status, 'revoked'),
        eq(thirdPartyGrantFamilies.revokeReason, 'user_revoke')
      )
    );
  if (familyRows.length === 0) return base;
  const familyEntries = await liveFeedEntries(
    tx,
    'third_party_family',
    familyRows.map(row => row.id)
  );
  return [...base, ...familyEntries];
}

/**
 * Denies every approved device code matching `match`, clearing the grant fields that DB check
 * constraints and the `device_codes_guard_selected_sso` trigger keep consistent with `denied`.
 */
export async function denyApprovedDeviceCodes(tx: UtsDb, match: SQL | undefined) {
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
    .where(and(eq(deviceCodes.status, 'approved'), match));
  return rowCount ?? 0;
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
  const deviceCodesDenied = await denyApprovedDeviceCodes(
    tx,
    and(
      eq(deviceCodes.accountId, subject),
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
  return { deviceGrants, deviceCodes: deviceCodesDenied, authorizationCodes: deletedCodes };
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
