import { audienceOfScope, UtsScopeSchema, utsScopeEntry } from '@kilocode/uts-contracts';
import { and, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { accounts, authorizationCodes, browserSessions, stepUps } from '../db/schema';
import { roleAllowsScopes, selectTokenScopes } from '../grants/refresh-queries';
import { orgRequirementMet } from '../subjects/selected-sso';
import { accessTokenLifetimeSeconds } from '../token/mint';
import { writeSessionAudit } from './session-audit';
import {
  acceptClientAssertion,
  byteaParameter,
  readSessionAuthority,
  subjectNotRevoked,
} from './session-queries';
import type { BridgeInput, BridgeResult, WebCodeInput, WebCodeResult, WebSession } from './store';

const clock = z.object({ at: z.string() });
const scopeSet = z.array(UtsScopeSchema).min(1).max(64);

export function currentHandleSession(row: typeof browserSessions.$inferSelect): WebSession {
  const current = z
    .object({
      handleAuthTime: z.string(),
      handleIssuedAt: z.string(),
      handleAmr: z.array(z.string()).min(1),
    })
    .parse(row);
  return {
    sessionId: row.id,
    subject: row.accountId,
    authTime: new Date(current.handleAuthTime),
    amr: current.handleAmr,
    sso:
      row.ssoConnectionId === null
        ? null
        : { connection: row.ssoConnectionId, organization: row.ssoOrganizationId },
    issuedAt: new Date(current.handleIssuedAt),
    idleExpiresAt: new Date(row.idleExpiresAt),
    expiresAt: new Date(row.expiresAt),
  };
}

async function tokenDetails(tx: UtsDb, row: typeof browserSessions.$inferSelect, scopes: string[]) {
  const session = currentHandleSession(row);
  const mintTime = new Date(
    clock.parse((await tx.execute(sql`SELECT now()::text AS at`)).rows[0]).at
  );
  const tokenIds = scopes.map(() => crypto.randomUUID());
  const lifetime = scopes.map(accessTokenLifetimeSeconds);
  const cap = Math.max(
    0,
    Math.floor(session.idleExpiresAt.getTime() / 1000) - Math.floor(mintTime.getTime() / 1000)
  );
  const attributes = {
    tokenRefs: tokenIds,
    scopes,
    audiences: scopes.map(audienceOfScope),
    tokenLifetimeSeconds: lifetime.map(String),
    tokenLifetimeCapSeconds: lifetime.map(seconds => String(Math.min(seconds, cap))),
  };
  return {
    attributes,
    minted: {
      session,
      mintTime,
      subjectId: session.subject,
      authTime: session.authTime,
      amr: session.amr,
      tokenIds,
      scopes,
    },
  };
}

export async function exchangeWebCode(tx: UtsDb, input: WebCodeInput): Promise<WebCodeResult> {
  const codeHash = byteaParameter(input.codeHash);
  const handleHash = byteaParameter(input.handleHash);
  const match = eq(authorizationCodes.codeHash, codeHash);
  const prepared = input.recovery;
  if (prepared) {
    if (input.clientId !== 'kilo-web') return { outcome: 'invalid_grant' };
    const [code] = await tx
      .select({ sessionId: authorizationCodes.browserSessionId })
      .from(authorizationCodes)
      .where(
        and(
          match,
          eq(authorizationCodes.clientId, 'kilo-web'),
          eq(authorizationCodes.codeChallenge, input.codeChallenge),
          eq(authorizationCodes.accountId, prepared.subject),
          gt(authorizationCodes.authTime, prepared.freshAfter.toISOString()),
          isNull(authorizationCodes.orgId),
          sql`${authorizationCodes.scopes} = ARRAY['uts:browser-session.read']::text[]`,
          gt(authorizationCodes.expiresAt, sql`now()`)
        )
      )
      .for('update');
    if (!code?.sessionId) return { outcome: 'invalid_grant' };
    const [session] = await tx
      .select({ id: browserSessions.id })
      .from(browserSessions)
      .where(
        and(
          eq(browserSessions.id, code.sessionId),
          eq(browserSessions.accountId, prepared.subject),
          isNotNull(browserSessions.tokenHash),
          gt(browserSessions.authTime, prepared.freshAfter.toISOString())
        )
      )
      .for('update');
    if (!session) return { outcome: 'invalid_grant' };
  }
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt)))
    return { outcome: 'assertion_replay' };
  const [code] = await tx
    .select()
    .from(authorizationCodes)
    .where(
      and(
        match,
        gt(authorizationCodes.expiresAt, sql`now()`),
        eq(authorizationCodes.clientId, input.clientId),
        eq(authorizationCodes.clientKind, 'first_party'),
        isNull(authorizationCodes.dpopJkt),
        eq(authorizationCodes.redirectUri, input.redirectUri),
        eq(authorizationCodes.codeChallenge, input.codeChallenge)
      )
    )
    .for('update');
  if (!code?.browserSessionId) return { outcome: 'invalid_grant' };
  const retry = code.status === 'consumed';
  const chosen = selectTokenScopes(code.scopes, input);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome };
  if (chosen.scopes.some(scope => utsScopeEntry(scope)?.stepUp))
    return { outcome: 'invalid_scope' };
  const authority = await readSessionAuthority(tx, code.accountId, code.orgId);
  if (
    authority?.status !== 'active' ||
    !orgRequirementMet(code.orgId, authority.membership, authority.enforcement, code.amr)
  ) {
    return { outcome: 'invalid_grant' };
  }
  if (!roleAllowsScopes(chosen.scopes, authority.role)) return { outcome: 'invalid_scope' };
  // A retry reissues for the session the first exchange created (grant_id), not the approved
  // predecessor an ordinary exchange leaves untouched.
  const targetSessionId = retry ? (code.grantId ?? code.browserSessionId) : code.browserSessionId;
  const [session] = await tx
    .select()
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, targetSessionId),
        eq(browserSessions.accountId, code.accountId),
        eq(browserSessions.status, 'active'),
        gt(browserSessions.idleExpiresAt, sql`now()`),
        gt(browserSessions.expiresAt, sql`now()`),
        subjectNotRevoked(tx, browserSessions.accountId, browserSessions.createdAt),
        retry ? eq(browserSessions.handleHash, handleHash) : undefined
      )
    )
    .for('update');
  if (!session) return { outcome: 'invalid_grant' };
  let live = session;
  if (!retry) {
    const [step] = await tx
      .select({ at: sql<string | null>`max(${stepUps.completedAt})::text` })
      .from(stepUps)
      .where(
        and(
          eq(stepUps.accountId, code.accountId),
          eq(stepUps.browserSessionId, session.id),
          gt(stepUps.completedAt, code.authTime),
          lte(stepUps.completedAt, code.createdAt)
        )
      );
    const handleAmr: typeof code.amr =
      step.at !== null && !code.amr.includes('passkey') ? [...code.amr, 'passkey'] : code.amr;
    if (prepared) {
      const [rotated] = await tx
        .update(browserSessions)
        .set({
          handleHash,
          handleIssuedAt: sql`now()`,
          handleAuthTime: sql`greatest(${code.authTime}::timestamptz, ${step.at}::timestamptz)`,
          handleAmr,
          lastSeenAt: sql`now()`,
          idleExpiresAt: sql`least(${browserSessions.expiresAt}, now() + interval '14 days')`,
        })
        .where(eq(browserSessions.id, session.id))
        .returning();
      live = rotated;
    } else {
      const [created] = await tx
        .insert(browserSessions)
        .values({
          accountId: session.accountId,
          authTime: code.authTime,
          amr: code.amr,
          idleExpiresAt: sql`least(${session.expiresAt}::timestamptz, now() + interval '14 days')`,
          expiresAt: session.expiresAt,
          handleHash,
          handleIssuedAt: sql`now()`,
          handleAuthTime: sql`greatest(${code.authTime}::timestamptz, ${step.at}::timestamptz)`,
          handleAmr,
          ssoConnectionId: session.ssoConnectionId,
          ssoOrganizationId: session.ssoOrganizationId,
        })
        .returning();
      live = created;
    }
    await tx
      .update(authorizationCodes)
      .set({
        status: 'consumed',
        consumedAt: sql`now()`,
        grantId: live.id,
      })
      .where(match);
  }
  const { attributes, minted } = await tokenDetails(tx, live, chosen.scopes);
  await writeSessionAudit(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.token.issued',
    activity: 1,
    accountId: code.accountId,
    attributes: {
      ...attributes,
      grantType: 'authorization_code',
      clientId: code.clientId,
      clientKind: 'confidential_web',
      sessionId: live.id,
      rotation: retry ? 'code_retry' : prepared ? 'session_handle' : 'new_session',
      codeRef: codeHash.toString('base64url').slice(0, 8),
      handleRef: handleHash.toString('base64url').slice(0, 8),
      org: code.orgId,
    },
  });
  return { outcome: 'issued', ...minted, orgRole: authority.role, orgId: code.orgId };
}

export async function bridgeLegacySession(tx: UtsDb, input: BridgeInput): Promise<BridgeResult> {
  const { assertion, subjectToken } = input;
  if (!(await acceptClientAssertion(tx, assertion.jkt, assertion.jti, assertion.expiresAt)))
    return { outcome: 'assertion_replay' };
  if (
    !(await acceptClientAssertion(tx, subjectToken.jkt, subjectToken.jti, subjectToken.expiresAt))
  )
    return { outcome: 'invalid_grant' };
  const legacyTime = sql`least(${input.authTime.toISOString()}::timestamptz, now())`;
  const [live] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(
        eq(accounts.id, input.accountId),
        eq(accounts.status, 'active'),
        subjectNotRevoked(tx, accounts.id, legacyTime)
      )
    );
  if (!live) return { outcome: 'invalid_grant' };
  if (
    !scopeSet.safeParse(input.scopes).success ||
    input.scopes.some(
      (scope, index) =>
        (index > 0 && input.scopes[index - 1] >= scope) || utsScopeEntry(scope)?.stepUp
    ) ||
    !roleAllowsScopes(input.scopes, null)
  )
    return { outcome: 'invalid_scope' };
  const amr: (typeof browserSessions.$inferInsert)['amr'] =
    input.sso === null ? ['legacy_session'] : ['legacy_session', 'sso'];
  const hash = byteaParameter(input.handleHash);
  await tx.execute(sql`INSERT INTO ${browserSessions} (account_id, auth_time, amr, idle_expires_at,
    expires_at, handle_hash, handle_issued_at, handle_auth_time, handle_amr, sso_connection_id, sso_organization_id)
    VALUES (${input.accountId}, ${legacyTime}, ${sql.param(amr)}::uts.auth_method[], now() + interval '14 days',
      now() + interval '30 days', ${hash}, now(), ${legacyTime}, ${sql.param(amr)}::uts.auth_method[],
      ${input.sso?.connection ?? null}, ${input.sso?.organization ?? null})`);
  const [created] = await tx
    .select()
    .from(browserSessions)
    .where(eq(browserSessions.handleHash, hash));
  const { attributes, minted } = await tokenDetails(tx, created, [...input.scopes]);
  await writeSessionAudit(tx, {
    environment: input.environment,
    type: 'ai.kilo.uts.session.created',
    classUid: 3002,
    activity: 1,
    accountId: input.accountId,
    attributes: {
      ...attributes,
      method: 'legacy_session',
      sessionKind: 'browser',
      sessionId: created.id,
      clientId: 'kilo-web',
      ssoVerified: input.sso !== null,
      handleRef: hash.toString('base64url').slice(0, 8),
    },
  });
  return { outcome: 'issued', ...minted, orgId: null, orgRole: null };
}
