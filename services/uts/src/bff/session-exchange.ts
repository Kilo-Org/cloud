import { audienceOfScope } from '@kilocode/uts-contracts';
import { and, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { UtsDb } from '../db/client';
import { ORG_ROLES } from '../db/enums';
import { accounts, authorizationCodes, browserSessions, orgMemberships, orgSsoPolicies, stepUps } from '../db/schema';
import { accessTokenLifetimeSeconds } from '../token/mint';
import { writeSessionAudit } from './session-audit';
import { acceptClientAssertion, byteaParameter } from './session-queries';
import type { BridgeInput, BridgeResult, WebCodeInput, WebCodeResult, WebSession } from './store';

const clock = z.object({ at: z.string() });
const choice = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('ok'), scopes: z.array(z.string()) }),
  z.object({ outcome: z.enum(['invalid_scope', 'invalid_target']) }),
]);
const roleCheck = z.object({ role: z.enum(ORG_ROLES).nullable(), org_allowed: z.boolean(), scope_allowed: z.boolean() });

export function currentHandleSession(row: typeof browserSessions.$inferSelect): WebSession {
  const current = z.object({
    handleAuthTime: z.string(), handleIssuedAt: z.string(), handleAmr: z.array(z.string()).min(1),
  }).parse(row);
  return {
    sessionId: row.id, subject: row.accountId, authTime: new Date(current.handleAuthTime), amr: current.handleAmr,
    sso: row.ssoConnectionId === null ? null : { connection: row.ssoConnectionId, organization: row.ssoOrganizationId },
    issuedAt: new Date(current.handleIssuedAt), idleExpiresAt: new Date(row.idleExpiresAt), expiresAt: new Date(row.expiresAt),
  };
}

async function tokenDetails(tx: UtsDb, row: typeof browserSessions.$inferSelect, scopes: string[]) {
  const session = currentHandleSession(row);
  const mintTime = new Date(clock.parse((await tx.execute(sql`SELECT now()::text AS at`)).rows[0]).at);
  const tokenIds = scopes.map(() => crypto.randomUUID());
  const lifetime = scopes.map(accessTokenLifetimeSeconds);
  const cap = Math.max(0, Math.floor(session.idleExpiresAt.getTime() / 1000) - Math.floor(mintTime.getTime() / 1000));
  const attributes = {
    tokenRefs: tokenIds, scopes, audiences: scopes.map(audienceOfScope),
    tokenLifetimeSeconds: lifetime.map(String), tokenLifetimeCapSeconds: lifetime.map(seconds => String(Math.min(seconds, cap))),
  };
  return { attributes, minted: { session, mintTime, subjectId: session.subject, authTime: session.authTime, amr: session.amr, tokenIds, scopes } };
}

export async function exchangeWebCode(tx: UtsDb, input: WebCodeInput): Promise<WebCodeResult> {
  const codeHash = byteaParameter(input.codeHash);
  const handleHash = byteaParameter(input.handleHash);
  const match = eq(authorizationCodes.codeHash, codeHash);
  const prepared = input.recovery;
  if (prepared) {
    if (input.clientId !== 'kilo-web') return { outcome: 'invalid_grant' };
    const [code] = await tx.select({ sessionId: authorizationCodes.browserSessionId }).from(authorizationCodes)
      .where(and(match, eq(authorizationCodes.clientId, 'kilo-web'), eq(authorizationCodes.codeChallenge, input.codeChallenge),
        eq(authorizationCodes.accountId, prepared.subject), gt(authorizationCodes.authTime, prepared.freshAfter.toISOString()),
        isNull(authorizationCodes.orgId), sql`${authorizationCodes.scopes} = ARRAY['uts:browser-session.read']::text[]`,
        gt(authorizationCodes.expiresAt, sql`now()`))).for('update');
    if (!code?.sessionId) return { outcome: 'invalid_grant' };
    const [session] = await tx.select({ id: browserSessions.id }).from(browserSessions)
      .where(and(eq(browserSessions.id, code.sessionId), eq(browserSessions.accountId, prepared.subject),
        isNotNull(browserSessions.tokenHash), gt(browserSessions.authTime, prepared.freshAfter.toISOString()))).for('update');
    if (!session) return { outcome: 'invalid_grant' };
  }
  const { jkt, jti, expiresAt } = input.assertion;
  if (!(await acceptClientAssertion(tx, jkt, jti, expiresAt))) return { outcome: 'assertion_replay' };
  const [code] = await tx.select().from(authorizationCodes).where(and(match,
    gt(authorizationCodes.expiresAt, sql`now()`), eq(authorizationCodes.clientId, input.clientId),
    eq(authorizationCodes.clientKind, 'first_party'), isNull(authorizationCodes.dpopJkt),
    eq(authorizationCodes.redirectUri, input.redirectUri), eq(authorizationCodes.codeChallenge, input.codeChallenge)
  )).for('update');
  if (!code?.browserSessionId) return { outcome: 'invalid_grant' };
  const retry = code.status === 'consumed';
  const chosen = choice.parse((await tx.execute(sql`SELECT * FROM uts.select_token_scopes(
    ${sql.param(code.scopes)}::text[], ${sql.param(input.scopes)}::text[], ${sql.param(input.resources)}::text[])`)).rows[0]);
  if (chosen.outcome !== 'ok') return { outcome: chosen.outcome };
  const [stepUp] = await tx.select({ needed: sql<boolean>`uts.scopes_need_step_up(${sql.param(chosen.scopes)}::text[])` }).from(accounts).where(eq(accounts.id, code.accountId));
  if (stepUp?.needed) return { outcome: 'invalid_scope' };
  const { rows: [authority] } = await tx.execute(sql`SELECT ${orgMemberships.role} AS role,
    uts.org_requirement_met(${code.orgId}::uuid, ${orgMemberships.status}, ${orgSsoPolicies.enforcement}, ${sql.param(code.amr)}::uts.auth_method[]) IS TRUE AS org_allowed,
    uts.role_allows_scopes(${sql.param(chosen.scopes)}::text[], ${orgMemberships.role}) AS scope_allowed
    FROM ${accounts} LEFT JOIN ${orgMemberships} ON ${orgMemberships.accountId} = ${accounts.id} AND ${orgMemberships.orgId} = ${code.orgId}::uuid
    LEFT JOIN ${orgSsoPolicies} ON ${orgSsoPolicies.orgId} = ${orgMemberships.orgId}
    WHERE ${accounts.id} = ${code.accountId} AND ${accounts.status} = 'active'`);
  if (!authority) return { outcome: 'invalid_grant' };
  const checked = roleCheck.parse(authority);
  if (!checked.org_allowed) return { outcome: 'invalid_grant' };
  if (!checked.scope_allowed) return { outcome: 'invalid_scope' };
  const [session] = await tx.select().from(browserSessions).where(and(
    eq(browserSessions.id, code.browserSessionId), eq(browserSessions.accountId, code.accountId),
    eq(browserSessions.status, 'active'), gt(browserSessions.idleExpiresAt, sql`now()`), gt(browserSessions.expiresAt, sql`now()`),
    sql`NOT uts.subject_revoked_since(${browserSessions.accountId}, ${browserSessions.createdAt})`,
    retry ? eq(browserSessions.handleHash, handleHash) : undefined
  )).for('update');
  if (!session) return { outcome: 'invalid_grant' };
  let live = session;
  if (!retry) {
    await tx.update(authorizationCodes).set({ status: 'consumed', consumedAt: sql`now()`, grantId: session.id }).where(match);
    const [step] = await tx.select({ at: sql<string | null>`max(${stepUps.completedAt})::text` }).from(stepUps)
      .where(and(eq(stepUps.accountId, code.accountId), eq(stepUps.browserSessionId, session.id),
        gt(stepUps.completedAt, code.authTime), lte(stepUps.completedAt, code.createdAt)));
    const [updated] = await tx.update(browserSessions).set({
      handleHash, handleIssuedAt: sql`now()`, handleAuthTime: sql`greatest(${code.authTime}::timestamptz, ${step.at}::timestamptz)`,
      handleAmr: step.at !== null && !code.amr.includes('passkey') ? [...code.amr, 'passkey'] : code.amr,
      lastSeenAt: sql`now()`, idleExpiresAt: sql`least(${browserSessions.expiresAt}, now() + interval '14 days')`,
    }).where(eq(browserSessions.id, session.id)).returning();
    live = updated;
  }
  const { attributes, minted } = await tokenDetails(tx, live, chosen.scopes);
  await writeSessionAudit(tx, {
    environment: input.environment, type: 'ai.kilo.uts.token.issued', activity: 1, accountId: code.accountId,
    attributes: { ...attributes, grantType: 'authorization_code', clientId: code.clientId, clientKind: 'confidential_web', sessionId: live.id,
      rotation: retry ? 'code_retry' : 'session_handle', codeRef: codeHash.toString('base64url').slice(0, 8),
      handleRef: handleHash.toString('base64url').slice(0, 8), org: code.orgId },
  });
  return { outcome: 'issued', ...minted, orgRole: checked.role, orgId: code.orgId };
}

export async function bridgeLegacySession(tx: UtsDb, input: BridgeInput): Promise<BridgeResult> {
  const { assertion, subjectToken } = input;
  if (!(await acceptClientAssertion(tx, assertion.jkt, assertion.jti, assertion.expiresAt))) return { outcome: 'assertion_replay' };
  if (!(await acceptClientAssertion(tx, subjectToken.jkt, subjectToken.jti, subjectToken.expiresAt))) return { outcome: 'invalid_grant' };
  const legacyTime = sql`least(${input.authTime.toISOString()}::timestamptz, now())`;
  const scopeSet = sql`${sql.param(input.scopes)}::text[]`;
  const [live] = await tx.select({ allowed: sql<boolean>`uts.is_scope_set(${scopeSet})
    AND uts.role_allows_scopes(${scopeSet}, NULL) AND NOT uts.scopes_need_step_up(${scopeSet})` }).from(accounts)
    .where(and(eq(accounts.id, input.accountId), eq(accounts.status, 'active'), sql`NOT uts.subject_revoked_since(${accounts.id}, ${legacyTime})`));
  if (!live) return { outcome: 'invalid_grant' };
  if (!live.allowed) return { outcome: 'invalid_scope' };
  const amr: (typeof browserSessions.$inferInsert)['amr'] = input.sso === null ? ['legacy_session'] : ['legacy_session', 'sso'];
  const hash = byteaParameter(input.handleHash);
  await tx.execute(sql`INSERT INTO ${browserSessions} (account_id, auth_time, amr, idle_expires_at,
    expires_at, handle_hash, handle_issued_at, handle_auth_time, handle_amr, sso_connection_id, sso_organization_id)
    VALUES (${input.accountId}, ${legacyTime}, ${sql.param(amr)}::uts.auth_method[], now() + interval '14 days',
      now() + interval '30 days', ${hash}, now(), ${legacyTime}, ${sql.param(amr)}::uts.auth_method[],
      ${input.sso?.connection ?? null}, ${input.sso?.organization ?? null})`);
  const [created] = await tx.select().from(browserSessions).where(eq(browserSessions.handleHash, hash));
  const { attributes, minted } = await tokenDetails(tx, created, [...input.scopes]);
  await writeSessionAudit(tx, {
    environment: input.environment, type: 'ai.kilo.uts.session.created', classUid: 3002, activity: 1,
    accountId: input.accountId, attributes: { ...attributes, method: 'legacy_session', sessionKind: 'browser',
      sessionId: created.id, clientId: 'kilo-web', ssoVerified: input.sso !== null,
      handleRef: hash.toString('base64url').slice(0, 8) },
  });
  return { outcome: 'issued', ...minted, orgId: null, orgRole: null };
}
