import { and, count, eq, gt, inArray, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { IdentityStoreError, type UtsDb } from '../db/client';
import { gatePasses, notices, orgBotKeys, orgMemberships, orgSsoPolicies, personalAccessTokens, revocations } from '../db/schema';
import { tierBChecks } from '../signin/gates-store';
import { claimDeniedAudit } from '../token/denied-audit';
import { accountSession, type CredentialHolder } from './credential-reads';
import type { AccountSession, BotKeyActionInput, CreateBotKeyInput, CreateBotKeyResult, CreatePatInput, CreatePatResult, KeepBotKeyResult, RevokeBotKeyResult, RevokePatInput, RevokeResult } from './store';

const now = sql`now()`;
const botLapse = sql`now() - interval '168 hours'`;
const pats = personalAccessTokens;
const keys = orgBotKeys;
const member = orgMemberships;
const rule = orgSsoPolicies;
const CreatedRow = z.object({ id: z.uuid(), createdAt: z.string(), expiresAt: z.string() });
const FeedRow = z.object({ subjectId: z.string(), revokedAt: z.string(), feedExpiresAt: z.string() });
type Holder = CredentialHolder;
type Action = 'pat_create' | 'bot_key_create' | 'bot_key_keep';
type GateCheck = 'recent_sign_in' | 'passkey';

function validateLifetime(days: number) {
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    throw new IdentityStoreError('permanent', { sqlState: '22023', table: undefined, constraint: undefined, systemCode: undefined });
  }
}

function membership(tx: UtsDb, accountId: string, orgId: string, holder: Holder, requireAdmin: boolean) {
  return tx.select({ role: member.role }).from(member)
    .leftJoin(rule, eq(rule.orgId, member.orgId))
    .where(and(eq(member.orgId, orgId), eq(member.accountId, accountId), eq(member.status, 'active'),
      requireAdmin ? inArray(member.role, ['owner', 'admin']) : undefined,
      sql`(${rule.enforcement} IS DISTINCT FROM 'required' OR ${holder.amr?.includes('sso') === true})`));
}

async function lockMember(
  tx: UtsDb, accountId: string, orgId: string, admin: boolean, holder?: Holder,
) {
  const { rows } = await tx.execute(sql`
    select uts.lock_credential_member(${orgId}, ${accountId}, ${admin},
      ${holder !== undefined}, ${holder?.amr?.includes('sso') === true}) as allowed
  `);
  return z.object({ allowed: z.boolean() }).parse(rows[0]).allowed;
}

async function auditGateRefusal(tx: UtsDb, input: Pick<CreatePatInput, 'environment' | keyof AccountSession>, holder: Holder, action: Action) {
  const browser = holder.browserSessionId !== null;
  if (!await claimDeniedAudit(tx, browser ? 'confidential_web' : 'first_party', input.grantId)) return;
  await writeAuditEvent(tx, {
    environment: input.environment, type: 'ai.kilo.uts.gate.refused', classUid: 3001,
    activityId: 99, outcome: 'denied', outcomeDetail: 'fresh sign-in required', accountId: input.accountId,
    attributes: { action, tier: 'b', clientId: await auditClientId(holder.clientId),
      ...(browser ? { sessionId: input.grantId } : { grantId: input.grantId }) },
  });
}

async function insertPass(tx: UtsDb, accountId: string, holder: Holder, action: Action, checks: GateCheck[]) {
  const { rows } = await tx.execute(sql`
    insert into ${gatePasses} (account_id, browser_session_id, device_session_id, tier, action,
      satisfied_by, expires_at, status, consumed_at)
    values (${accountId}, ${holder.browserSessionId}, ${holder.deviceSessionId}, 'b', ${action},
      ${`{${checks.join(',')}}`}::uts.gate_check[], now() + interval '10 minutes', 'consumed', now())
    returning id
  `);
  return z.object({ id: z.uuid() }).parse(rows[0]).id;
}

async function recordCreate(tx: UtsDb, input: CreatePatInput | CreateBotKeyInput, holder: Holder,
  kind: 'pat' | 'bot_key', row: z.infer<typeof CreatedRow>, gatePassId: string, gateChecks: GateCheck[]):
  Promise<{ outcome: 'created'; id: string; createdAt: Date; expiresAt: Date }> {
  const { environment, accountId, orgId, scope, grantId, lifetimeDays, tokenHash } = input;
  const ref = Buffer.from(tokenHash).toString('base64url').slice(0, 8);
  const expiresAt = new Date(row.expiresAt);
  const identifier = kind === 'pat' ? { patId: row.id } : { botKeyId: row.id };
  const eventId = await writeAuditEvent(tx, {
    environment, type: `ai.kilo.uts.${kind}.created`, classUid: 6003, activityId: 1,
    outcome: 'success', accountId, attributes: { ...identifier, org: orgId,
      ...(kind === 'pat' ? { patRef: ref } : { botKeyRef: ref }),
      audience: scope.split(':', 1)[0], scope, expiresAt: expiresAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      lifetimeDays, grantId, clientId: await auditClientId(holder.clientId), gatePassId, gateChecks },
  });
  const details = { credential: kind, ...identifier, ...(kind === 'pat' ? { scope } : { org: orgId }) };
  await tx.execute(sql`
    insert into ${notices} (account_id, kind, audit_event_id, details)
    values (${accountId}, 'credential_created', ${eventId}, ${JSON.stringify(details)}::jsonb)
  `);
  return { outcome: 'created', id: row.id, createdAt: new Date(row.createdAt), expiresAt };
}

export async function createPat(tx: UtsDb, input: CreatePatInput): Promise<CreatePatResult> {
  validateLifetime(input.lifetimeDays);
  const { accountId, orgId, name, tokenHash, lastFour, scope, lifetimeDays } = input;
  const [holder] = await accountSession(tx, input).limit(1);
  if (!holder) return { outcome: 'invalid_session' };
  if (orgId !== null && !(await membership(tx, accountId, orgId, holder, false)).length) return { outcome: 'org_denied' };
  const checks = await tierBChecks(tx, accountId, holder.browserSessionId, holder.deviceSessionId);
  if (!checks) return { outcome: 'invalid_session' };
  await tx.execute(sql`select uts.lock_credential_account(${accountId}, true)`);
  if (orgId !== null && !await lockMember(tx, accountId, orgId, false)) return { outcome: 'org_denied' };
  if (checks.length === 0) {
    await auditGateRefusal(tx, input, holder, 'pat_create');
    return { outcome: 'gate_required' };
  }
  const [live] = await tx.select({ size: count() }).from(pats).where(and(eq(pats.accountId, accountId), eq(pats.status, 'active'), gt(pats.expiresAt, now)));
  if (live.size >= 100) return { outcome: 'limit_reached' };
  const [recent] = await tx.select({ size: count() }).from(pats).where(and(eq(pats.accountId, accountId), gt(pats.createdAt, sql`now() - interval '1 hour'`)));
  if (recent.size >= 20) return { outcome: 'rate_limited' };
  const gatePassId = await insertPass(tx, accountId, holder, 'pat_create', checks);
  const { rows } = await tx.execute(sql`
    insert into ${pats} (account_id, org_id, name, token_hash, last_four, scope, audience, gate_pass_id, expires_at)
    values (${accountId}, ${orgId}, ${name}, ${Buffer.from(tokenHash)}, ${lastFour}, ${scope},
      ${scope.split(':', 1)[0]}, ${gatePassId}, now() + make_interval(days => ${lifetimeDays}))
    returning id, created_at::text as "createdAt", expires_at::text as "expiresAt"
  `);
  return recordCreate(tx, input, holder, 'pat', CreatedRow.parse(rows[0]), gatePassId, checks);
}

export async function createBotKey(tx: UtsDb, input: CreateBotKeyInput): Promise<CreateBotKeyResult> {
  validateLifetime(input.lifetimeDays);
  const { accountId, orgId, name, tokenHash, lastFour, scope, lifetimeDays } = input;
  const [holder] = await accountSession(tx, input).limit(1);
  if (!holder) return { outcome: 'invalid_session' };
  if (!(await membership(tx, accountId, orgId, holder, true)).length) return { outcome: 'not_org_admin' };
  const checks = await tierBChecks(tx, accountId, holder.browserSessionId, holder.deviceSessionId);
  if (!checks) return { outcome: 'invalid_session' };
  await tx.execute(sql`select uts.lock_credential_account(${accountId}, false)`);
  if (!await lockMember(tx, accountId, orgId, true)) return { outcome: 'not_org_admin' };
  if (checks.length === 0) {
    await auditGateRefusal(tx, input, holder, 'bot_key_create');
    return { outcome: 'gate_required' };
  }
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('uts.org_bot_keys:' || ${orgId}::uuid::text, 0))`);
  const [live] = await tx.select({ size: count() }).from(keys).where(and(eq(keys.orgId, orgId), gt(keys.expiresAt, now),
    or(inArray(keys.status, ['active', 'kept']), and(eq(keys.status, 'flagged'), gt(keys.flaggedAt, botLapse)))));
  if (live.size >= 100) return { outcome: 'limit_reached' };
  const [recent] = await tx.select({ size: count() }).from(keys).where(and(eq(keys.orgId, orgId), gt(keys.createdAt, sql`now() - interval '1 hour'`)));
  if (recent.size >= 20) return { outcome: 'rate_limited' };
  const gatePassId = await insertPass(tx, accountId, holder, 'bot_key_create', checks);
  const { rows } = await tx.execute(sql`
    insert into ${keys} (org_id, name, created_by, token_hash, last_four, scope, audience, gate_pass_id, expires_at)
    values (${orgId}, ${name}, ${accountId}, ${Buffer.from(tokenHash)}, ${lastFour}, ${scope},
      ${scope.split(':', 1)[0]}, ${gatePassId}, now() + make_interval(days => ${lifetimeDays}))
    returning id, created_at::text as "createdAt", expires_at::text as "expiresAt"
  `);
  return recordCreate(tx, input, holder, 'bot_key', CreatedRow.parse(rows[0]), gatePassId, checks);
}

function credentialRevocation(kind: 'pat' | 'bot_key', row: { subjectId: string; revokedAt: string; feedExpiresAt: string }) {
  return { kind, id: row.subjectId, revokedBefore: null, revokedAt: Date.parse(row.revokedAt), expiresAt: Date.parse(row.feedExpiresAt) };
}

async function replayRevocation(tx: UtsDb, kind: 'pat' | 'bot_key', id: string) {
  const [entry] = await tx.select({ subjectId: revocations.subjectId, revokedAt: revocations.revokedAt,
    feedExpiresAt: revocations.feedExpiresAt }).from(revocations).where(and(eq(revocations.kind, kind),
    eq(revocations.subjectId, id), gt(revocations.feedExpiresAt, now)));
  return entry ? [credentialRevocation(kind, entry)] : [];
}

async function recordRevocation(tx: UtsDb, input: RevokePatInput | BotKeyActionInput, hash: Buffer) {
  const { environment, accountId, grantId } = input;
  const kind = 'patId' in input ? 'pat' : 'bot_key';
  const id = 'patId' in input ? input.patId : input.keyId;
  const ref = hash.toString('base64url').slice(0, 8);
  const { rows } = await tx.execute(sql`
    insert into ${revocations} (kind, subject_id, feed_expires_at)
    values (${kind}, ${id}, now() + interval '15 minutes')
    on conflict (kind, subject_id) do nothing
    returning subject_id as "subjectId", revoked_at::text as "revokedAt", feed_expires_at::text as "feedExpiresAt"
  `);
  await writeAuditEvent(tx, { environment, type: `ai.kilo.uts.${kind}.revoked`, classUid: 6003,
    activityId: 4, outcome: 'success', accountId, attributes: { grantId, ...('patId' in input
      ? { patId: id, patRef: ref, reason: 'user_revoke' }
      : { botKeyId: id, botKeyRef: ref, org: input.orgId, reason: 'org_admin_revoke' }) } });
  return rows.length ? [credentialRevocation(kind, FeedRow.parse(rows[0]))] : [];
}

export async function revokePat(tx: UtsDb, input: RevokePatInput): Promise<RevokeResult> {
  const [holder] = await accountSession(tx, input).limit(1);
  if (!holder) return { outcome: 'invalid_session', feedEntries: [] };
  const owns = and(eq(pats.id, input.patId), eq(pats.accountId, input.accountId));
  const [revoked] = await tx.update(pats).set({ status: 'revoked', revokedAt: now, revokeReason: 'user_revoke' })
    .where(and(owns, eq(pats.status, 'active'))).returning({ hash: pats.tokenHash });
  if (revoked) return { outcome: 'revoked', feedEntries: await recordRevocation(tx, input, revoked.hash) };
  const [existing] = await tx.select({ id: pats.id }).from(pats).where(owns);
  return existing ? { outcome: 'already_revoked', feedEntries: await replayRevocation(tx, 'pat', input.patId) }
    : { outcome: 'not_found', feedEntries: [] };
}

export async function revokeBotKey(tx: UtsDb, input: BotKeyActionInput): Promise<RevokeBotKeyResult> {
  const [holder] = await accountSession(tx, input).limit(1);
  if (!holder) return { outcome: 'invalid_session', feedEntries: [] };
  if (!(await membership(tx, input.accountId, input.orgId, holder, true)).length) return { outcome: 'not_org_admin', feedEntries: [] };
  const owns = and(eq(keys.id, input.keyId), eq(keys.orgId, input.orgId));
  const [revoked] = await tx.update(keys).set({ status: 'revoked', revokedAt: now, revokedBy: input.accountId })
    .where(and(owns, ne(keys.status, 'revoked'))).returning({ hash: keys.tokenHash });
  if (revoked) return { outcome: 'revoked', feedEntries: await recordRevocation(tx, input, revoked.hash) };
  const [existing] = await tx.select({ id: keys.id }).from(keys).where(owns);
  return existing ? { outcome: 'already_revoked', feedEntries: await replayRevocation(tx, 'bot_key', input.keyId) }
    : { outcome: 'not_found', feedEntries: [] };
}

export async function keepBotKey(tx: UtsDb, input: BotKeyActionInput): Promise<KeepBotKeyResult> {
  const { environment, accountId, orgId, grantId, keyId } = input;
  const [holder] = await accountSession(tx, input).limit(1);
  if (!holder) return 'invalid_session';
  if (!await lockMember(tx, accountId, orgId, true, holder)) return 'not_org_admin';
  const checks = await tierBChecks(tx, accountId, holder.browserSessionId, holder.deviceSessionId);
  if (!checks?.length) {
    await auditGateRefusal(tx, input, holder, 'bot_key_keep');
    return 'gate_required';
  }
  const [key] = await tx.select({ status: keys.status, hash: keys.tokenHash, createdBy: keys.createdBy,
    lapsed: sql<boolean>`${keys.flaggedAt} <= ${botLapse} OR ${keys.expiresAt} <= now()` })
    .from(keys).where(and(eq(keys.id, keyId), eq(keys.orgId, orgId))).for('update');
  if (!key) return 'not_found';
  if (key.status !== 'flagged') return 'not_flagged';
  if (key.lapsed) return 'lapsed';
  await tx.update(keys).set({ status: 'kept', keptBy: accountId, keptAt: now }).where(eq(keys.id, keyId));
  await writeAuditEvent(tx, { environment, type: 'ai.kilo.uts.bot_key.kept', classUid: 6003, activityId: 3,
    outcome: 'success', accountId, attributes: { botKeyId: keyId, botKeyRef: key.hash.toString('base64url').slice(0, 8),
      org: orgId, createdBy: key.createdBy, grantId, clientId: await auditClientId(holder.clientId), gateChecks: checks } });
  return 'kept';
}
