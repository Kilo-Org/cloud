import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, or, sql, type SQL } from 'drizzle-orm';
import {
  UTS_CREDENTIAL_CREATES_PER_HOUR,
  UTS_GITLAB_ISSUER,
  UTS_GOOGLE_ISSUER,
  UTS_OIDC_DEFAULT_TTL_SECONDS,
  UTS_OIDC_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
  WORKLOAD_OIDC_CLIENT_ID,
  isServiceAccountUserId,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { DPOP_REPLAY_LIFETIME_SECONDS } from '@kilocode/verify';
import { auditClientId, writeAuditEvent } from '../audit/write';
import type { JtiUse } from '../bff/client-auth';
import { advisoryHashLockSql } from '../db/advisory-locks';
import type { IdentityStore, UtsDb } from '../db/client';
import {
  accounts,
  dpopProofs,
  oidcTrustPolicies,
  revocations,
  subjectTombstones,
} from '../db/tables';
import type { DpopProof } from '../oauth/dpop';
import { lockSubjectShared } from '../subjects/authority-locks';
import { serviceAccountRevokingTombstone } from '../subjects/service-account';
import { authorityFenceSql, orgAuthorityUnavailable } from '../subjects/selected-sso';
import { type FeedEntry, StatementFeedEntriesSchema, grantFeedExpiry } from '../revocation/entries';
import { base64url, sha256 } from '../token/credentials';
import { isValidOidcSubjectPattern } from './match';
import { parsePolicyPinnedScopes } from './scopes';
import { isAllowedOidcHttpsUrl } from './ssrf-jwks';

export interface StoredOidcTrustPolicy {
  id: string;
  orgId: string;
  botUserId: string;
  name: string;
  issuer: string;
  audience: string | null;
  subjectPattern: string;
  extraClaims: Record<string, string>;
  maxTtlSeconds: number;
  status: 'active' | 'revoked';
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface CreateOidcTrustPolicyInput {
  orgId: string;
  botUserId: string;
  name: string;
  issuer: string;
  audience?: string | null;
  subjectPattern: string;
  extraClaims?: Record<string, string>;
  maxTtlSeconds?: number;
  createdBy: string;
}

const MULTI_TENANT_ISSUER_RULES: Record<
  string,
  {
    /** A named group is an immutable ID that must equal the pinned extra claim of the same name. */
    subjectPattern: RegExp;
    requiredNumericClaims?: readonly string[];
    requiredNonEmptyClaims?: readonly string[];
  }
> = {
  'https://token.actions.githubusercontent.com': {
    // `repo:owner/name:` or GitHub's immutable `repo:owner@ownerId/name@repoId:`.
    subjectPattern:
      /^repo:[A-Za-z0-9_.-]+(?:@(?<repository_owner_id>\d+))?\/[A-Za-z0-9_.-]+(?:@(?<repository_id>\d+))?:/,
    requiredNumericClaims: ['repository_id', 'repository_owner_id'],
  },
  [UTS_GITLAB_ISSUER]: {
    subjectPattern: /^project_path:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+:ref_type:/,
    requiredNumericClaims: ['project_id', 'namespace_id'],
  },
  [UTS_GOOGLE_ISSUER]: {
    // Require exact numeric Google subject ID (no wildcards) so any Google account cannot match.
    subjectPattern: /^\d{10,30}$/,
  },
  'https://app.terraform.io': {
    subjectPattern: /^organization:[A-Za-z0-9_-]+:/,
    requiredNonEmptyClaims: ['terraform_organization_id'],
  },
};

export function validateMultiTenantSubjectPinning(
  issuer: string,
  subjectPattern: string,
  extraClaims: Record<string, string> = {}
): boolean {
  const normalized = issuer.replace(/\/+$/, '');
  const rule = MULTI_TENANT_ISSUER_RULES[normalized];
  if (!rule) return true;
  const subject = rule.subjectPattern.exec(subjectPattern);
  if (!subject) return false;
  if (
    rule.requiredNumericClaims &&
    !rule.requiredNumericClaims.every(claim => {
      if (!Object.hasOwn(extraClaims, claim)) return false;
      const val = extraClaims[claim];
      return typeof val === 'string' && /^\d+$/.test(val);
    })
  ) {
    return false;
  }
  for (const [claim, id] of Object.entries<string | undefined>(subject.groups ?? {})) {
    if (id !== undefined && extraClaims[claim] !== id) return false;
  }
  if (
    rule.requiredNonEmptyClaims &&
    !rule.requiredNonEmptyClaims.every(claim => {
      if (!Object.hasOwn(extraClaims, claim)) return false;
      const val = extraClaims[claim];
      return typeof val === 'string' && val.trim().length > 0;
    })
  ) {
    return false;
  }
  return true;
}

function parseExtraClaims(raw: unknown): Record<string, string> {
  const result = Object.create(null) as Record<string, string>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') result[k] = v;
  }
  return result;
}

function toStoredPolicy(row: typeof oidcTrustPolicies.$inferSelect): StoredOidcTrustPolicy {
  return {
    id: row.id,
    orgId: row.orgId,
    botUserId: row.botUserId,
    name: row.name,
    issuer: row.issuer,
    audience: row.audience,
    subjectPattern: row.subjectPattern,
    extraClaims: parseExtraClaims(row.extraClaims),
    maxTtlSeconds: row.maxTtlSeconds,
    status: row.status === 'revoked' ? 'revoked' : 'active',
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    revokedAt: row.revokedAt,
  };
}

export async function listActiveOidcPoliciesForBot(
  store: IdentityStore,
  botUserId: string
): Promise<StoredOidcTrustPolicy[]> {
  if (!isServiceAccountUserId(botUserId)) return [];
  const rows = await store.drizzle(db =>
    db
      .select()
      .from(oidcTrustPolicies)
      .where(
        and(eq(oidcTrustPolicies.botUserId, botUserId), eq(oidcTrustPolicies.status, 'active'))
      )
  );
  return rows.map(toStoredPolicy);
}

export interface WorkloadOidcDelegatedExchangeInput {
  environment: string;
  policyId: string;
  orgId: string;
  botUserId: string;
  clientId: string;
  subjectScope: string;
  subjectIssuedAt: Date;
  subjectTokenId: string;
  subjectKid: string;
  scope: string;
  actor: string;
  lifetimeSeconds: number;
  authorityVersion?: number;
  serviceAccountActive: boolean;
}

/**
 * Audited, subject-locked delegated exchange for a `workload-oidc` MCP subject token.
 * Mirrors `exchangeDelegated` in `src/token/delegated-store.ts`:
 * 1. Acquires `lockSubjectShared(tx, botUserId)` before locking the trust policy row `FOR SHARE`.
 * 2. Re-verifies policy liveness + explicit MCP `extraClaims.scope` opt-in + service-account status.
 * 3. Runs a fresh post-lock subject-authority fence and `uts.revocations` check for subject
 *    `revokedBefore` and `kid`.
 * 4. Writes `ai.kilo.uts.token.exchanged` or `ai.kilo.uts.token.exchange_refused` audit rows.
 */
export async function exchangeWorkloadOidcDelegated(
  store: IdentityStore,
  input: WorkloadOidcDelegatedExchangeInput
): Promise<
  { outcome: 'issued'; tokenId: string } | { outcome: 'invalid_grant' | 'invalid_scope' }
> {
  return await store.transaction(async tx => {
    await lockSubjectShared(tx, input.botUserId);
    let refusal: 'invalid_grant' | 'invalid_scope' | undefined;
    if (!isServiceAccountUserId(input.botUserId) || !input.serviceAccountActive) {
      refusal = 'invalid_grant';
    } else {
      const [policyRow] = await tx
        .select({
          id: oidcTrustPolicies.id,
          extraClaims: oidcTrustPolicies.extraClaims,
        })
        .from(oidcTrustPolicies)
        .where(
          and(
            eq(oidcTrustPolicies.id, input.policyId),
            eq(oidcTrustPolicies.orgId, input.orgId),
            eq(oidcTrustPolicies.botUserId, input.botUserId),
            eq(oidcTrustPolicies.status, 'active')
          )
        )
        .for('share');
      if (!policyRow) {
        refusal = 'invalid_grant';
      } else {
        // Post-lock fresh statement so concurrent authority changes are always visible.
        const { rows: fenceRows } = await tx.execute<{ authority_fenced: boolean }>(sql`
          select (${authorityFenceSql(input.botUserId, input.authorityVersion)}) as authority_fenced
        `);
        if (fenceRows[0]?.authority_fenced === true) orgAuthorityUnavailable();
        // Post-lock fresh statement so concurrent subject/kid revocations are always visible.
        const [revoked] = await tx
          .select({ id: revocations.id })
          .from(revocations)
          .where(
            or(
              and(
                eq(revocations.kind, 'subject'),
                eq(revocations.subjectId, input.botUserId),
                sql`date_trunc('second', ${revocations.revokedBefore}) >= ${input.subjectIssuedAt.toISOString()}::timestamptz`
              ),
              and(eq(revocations.kind, 'kid'), eq(revocations.subjectId, input.subjectKid))
            )
          )
          .limit(1);
        const pinnedScopes = parsePolicyPinnedScopes(
          parseExtraClaims(policyRow.extraClaims)['scope']
        );
        const policyOptedIn = pinnedScopes.includes(input.subjectScope);
        if (revoked !== undefined) {
          refusal = 'invalid_grant';
        } else if (
          !policyOptedIn ||
          !utsScopeEntry(input.subjectScope)?.delegatesTo.includes(input.scope)
        ) {
          refusal = 'invalid_scope';
        }
      }
    }

    const clientId = await auditClientId(input.clientId);
    const attributes = {
      grantType: 'token_exchange',
      clientId,
      clientKind: 'workload_oidc',
      grantId: input.policyId,
      actor: input.actor,
      subjectTokenRef: input.subjectTokenId,
      scopes: [input.scope],
    };
    if (refusal) {
      if (claimWorkloadDeniedAudit(input.policyId, refusal)) {
        await writeAuditEvent(tx, {
          environment: input.environment,
          type: 'ai.kilo.uts.token.exchange_refused',
          classUid: 6003,
          activityId: 1,
          outcome: 'denied',
          outcomeDetail: refusal,
          accountId: input.botUserId,
          attributes,
        });
      }
      return { outcome: refusal };
    }
    const tokenId = randomUUID();
    await writeAuditEvent(tx, {
      environment: input.environment,
      type: 'ai.kilo.uts.token.exchanged',
      classUid: 6003,
      activityId: 1,
      outcome: 'success',
      accountId: input.botUserId,
      attributes: {
        ...attributes,
        subjectScope: input.subjectScope,
        tokenRefs: [tokenId],
        audiences: [input.scope.split(':', 1)[0]],
        tokenLifetimeSeconds: [String(input.lifetimeSeconds)],
        org: input.orgId,
      },
    });
    return { outcome: 'issued', tokenId };
  });
}

export async function listOidcPoliciesForOrg(
  db: UtsDb,
  orgId: string,
  botUserId?: string
): Promise<StoredOidcTrustPolicy[]> {
  const rows = await db
    .select()
    .from(oidcTrustPolicies)
    .where(
      and(
        eq(oidcTrustPolicies.orgId, orgId),
        eq(oidcTrustPolicies.status, 'active'),
        ...(botUserId ? [eq(oidcTrustPolicies.botUserId, botUserId)] : [])
      )
    )
    .orderBy(desc(oidcTrustPolicies.createdAt));
  return rows.map(toStoredPolicy);
}

export type PreparedOidcTrustPolicyInput = {
  orgId: string;
  botUserId: string;
  name: string;
  issuer: string;
  audience: string | null;
  subjectPattern: string;
  extraClaims: Record<string, string>;
  maxTtlSeconds: number;
  createdBy: string;
};

/** A request-level refusal of an OIDC trust policy input (validation or active-policy quota). */
export class OidcTrustPolicyInputError extends Error {
  override name = 'OidcTrustPolicyInputError';
}

/** The organization created `UTS_CREDENTIAL_CREATES_PER_HOUR` policies in the last hour. */
export class OidcTrustPolicyRateLimitError extends Error {
  override name = 'OidcTrustPolicyRateLimitError';
}

/** Validates and normalizes a policy input without touching the identity store. */
export function prepareOidcTrustPolicyInput(
  input: CreateOidcTrustPolicyInput
): PreparedOidcTrustPolicyInput {
  if (!isServiceAccountUserId(input.botUserId)) {
    throw new OidcTrustPolicyInputError(
      'OIDC trust policies can only be attached to managed service accounts'
    );
  }
  const rawIssuer = input.issuer.trim();
  if (!isAllowedOidcHttpsUrl(rawIssuer)) {
    throw new OidcTrustPolicyInputError('OIDC issuer must be a public HTTPS URL');
  }
  const normalizedIssuer = new URL(rawIssuer).toString().replace(/\/+$/, '');
  if (!isValidOidcSubjectPattern(input.subjectPattern)) {
    throw new OidcTrustPolicyInputError('Invalid OIDC subject pattern');
  }
  const sanitizedExtraClaims = parseExtraClaims(input.extraClaims ?? {});
  if (
    !validateMultiTenantSubjectPinning(normalizedIssuer, input.subjectPattern, sanitizedExtraClaims)
  ) {
    throw new OidcTrustPolicyInputError(
      'Multi-tenant OIDC issuer requires a tenant-pinned subject pattern and immutable repository/project owner ID claims'
    );
  }
  return {
    orgId: input.orgId,
    botUserId: input.botUserId,
    name: input.name.trim(),
    issuer: normalizedIssuer,
    audience: input.audience?.trim() || null,
    subjectPattern: input.subjectPattern,
    extraClaims: sanitizedExtraClaims,
    maxTtlSeconds: Math.min(
      UTS_OIDC_MAX_TTL_SECONDS,
      Math.max(UTS_OIDC_MIN_TTL_SECONDS, input.maxTtlSeconds ?? UTS_OIDC_DEFAULT_TTL_SECONDS)
    ),
    createdBy: input.createdBy,
  };
}

/**
 * Inserts a prepared policy in the caller's transaction, bound to the fresh Tier B gate pass
 * issued for this create. The caller writes the matching audit event and notice before commit.
 * The organization lock orders the creates the hourly cap counts, and the service-account lock those
 * the active cap counts, which can come from several organizations. Every create takes the
 * organization lock first, so two creates cannot deadlock. The hourly count includes
 * revoked rows: each revoke adds a global feed entry, so a create-and-revoke loop must not reset it.
 */
export async function createOidcTrustPolicy(
  tx: UtsDb,
  input: PreparedOidcTrustPolicyInput & { gatePassId: string }
): Promise<StoredOidcTrustPolicy> {
  await tx.execute(sql`SELECT ${advisoryHashLockSql('oidcPolicy', sql`${input.orgId}`)}`);
  await tx.execute(sql`SELECT ${advisoryHashLockSql('oidcPolicy', sql`${input.botUserId}`)}`);
  const existing = await tx
    .select({ id: oidcTrustPolicies.id })
    .from(oidcTrustPolicies)
    .where(
      and(eq(oidcTrustPolicies.botUserId, input.botUserId), eq(oidcTrustPolicies.status, 'active'))
    );
  if (existing.length >= 10) {
    throw new OidcTrustPolicyInputError(
      'Maximum of 10 active OIDC trust policies per service account reached'
    );
  }
  const recent = await tx
    .select({ id: oidcTrustPolicies.id })
    .from(oidcTrustPolicies)
    .where(
      and(
        eq(oidcTrustPolicies.orgId, input.orgId),
        gt(oidcTrustPolicies.createdAt, sql`now() - interval '1 hour'`)
      )
    )
    .limit(UTS_CREDENTIAL_CREATES_PER_HOUR);
  if (recent.length >= UTS_CREDENTIAL_CREATES_PER_HOUR) {
    throw new OidcTrustPolicyRateLimitError('OIDC trust policy hourly create limit reached');
  }
  const { rows } = await tx.execute(sql`
    INSERT INTO uts.oidc_trust_policies (
      org_id, bot_user_id, name, issuer, audience,
      subject_pattern, extra_claims, max_ttl_seconds, created_by, gate_pass_id
    )
    VALUES (
      ${input.orgId}, ${input.botUserId}, ${input.name}, ${input.issuer},
      ${input.audience}, ${input.subjectPattern},
      ${JSON.stringify(input.extraClaims)}::jsonb, ${input.maxTtlSeconds}, ${input.createdBy},
      ${input.gatePassId}
    )
    RETURNING
      id,
      org_id AS "orgId",
      bot_user_id AS "botUserId",
      name,
      issuer,
      audience,
      subject_pattern AS "subjectPattern",
      extra_claims AS "extraClaims",
      max_ttl_seconds AS "maxTtlSeconds",
      created_by AS "createdBy",
      created_at::text AS "createdAt",
      revoked_at::text AS "revokedAt",
      revoked_by AS "revokedBy",
      last_used_at::text AS "lastUsedAt",
      status
  `);
  const inserted = rows[0] as typeof oidcTrustPolicies.$inferSelect | undefined;
  if (!inserted) {
    throw new Error('Failed to create OIDC trust policy');
  }
  return toStoredPolicy(inserted);
}

/** How often display-only `last_used_at` metadata is written, matching other UTS credentials. */
export const OIDC_POLICY_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
const OIDC_POLICY_TOUCH_CACHE_MAX = 4096;

/** Bounded in-isolate record of when a policy's last_used_at was last confirmed touched. */
const oidcPolicyTouchCache = new Map<string, number>();

const WORKLOAD_DENIED_AUDIT_INTERVAL_MS = 60_000;
const WORKLOAD_DENIED_AUDIT_CACHE_MAX = 4096;
const workloadDeniedAuditCache = new Map<string, number>();

/** Whether this isolate may write a denied row now: one per policy and refusal per minute. */
export function claimWorkloadDeniedAudit(policyId: string, refusal: string): boolean {
  const now = Date.now();
  const key = `${policyId}:${refusal}`;
  const last = workloadDeniedAuditCache.get(key);
  if (last !== undefined && now - last < WORKLOAD_DENIED_AUDIT_INTERVAL_MS) {
    return false;
  }
  workloadDeniedAuditCache.set(key, now);
  if (workloadDeniedAuditCache.size > WORKLOAD_DENIED_AUDIT_CACHE_MAX) {
    const oldest = workloadDeniedAuditCache.keys().next().value;
    if (oldest !== undefined) workloadDeniedAuditCache.delete(oldest);
  }
  return true;
}

export type WorkloadGrantType = 'token_exchange' | 'jwt_bearer' | 'client_credentials';

/** What a mint's audit row says of the external token, its trust policy and the request. */
export interface WorkloadMintAudit {
  environment: string;
  grantType: WorkloadGrantType;
  policy: Pick<StoredOidcTrustPolicy, 'id' | 'orgId' | 'botUserId' | 'issuer'>;
  /** The verified external `sub` and `jti`; the row holds only their SHA-256. */
  subject: string;
  externalTokenId: string | undefined;
  scope: string;
}

const hashReference = async (value: string) => `sha256:${base64url(await sha256(value))}`;

async function workloadMintAttributes(audit: WorkloadMintAudit) {
  return {
    grantType: audit.grantType,
    clientId: WORKLOAD_OIDC_CLIENT_ID,
    clientKind: 'workload_oidc',
    policyId: audit.policy.id,
    org: audit.policy.orgId,
    botUserId: audit.policy.botUserId,
    issuer: audit.policy.issuer,
    externalSubjectRef: await hashReference(audit.subject),
    ...(audit.externalTokenId === undefined
      ? {}
      : { externalTokenRef: await hashReference(audit.externalTokenId) }),
    scopes: [audit.scope],
  };
}

/** Records a workload token the signer returned. Never call it before the signature exists. */
export async function recordWorkloadTokenIssued(
  store: IdentityStore,
  audit: WorkloadMintAudit & { tokenId: string; audience: string; lifetimeSeconds: number }
): Promise<void> {
  const attributes = await workloadMintAttributes(audit);
  await store.drizzle(db =>
    writeAuditEvent(db, {
      environment: audit.environment,
      type: 'ai.kilo.uts.token.issued',
      classUid: 6003,
      activityId: 1,
      outcome: 'success',
      accountId: audit.policy.botUserId,
      attributes: {
        ...attributes,
        tokenRefs: [audit.tokenId],
        audiences: [audit.audience],
        tokenLifetimeSeconds: [String(audit.lifetimeSeconds)],
      },
    })
  );
}

/** Records the refusal of an external token whose signature verified. */
export async function recordWorkloadTokenDenied(
  store: IdentityStore,
  audit: WorkloadMintAudit & { reason: string }
): Promise<void> {
  const attributes = await workloadMintAttributes(audit);
  await store.drizzle(db =>
    writeAuditEvent(db, {
      environment: audit.environment,
      type: 'ai.kilo.uts.token.denied',
      classUid: 6003,
      activityId: 1,
      outcome: 'denied',
      outcomeDetail: audit.reason,
      accountId: audit.policy.botUserId,
      attributes: { ...attributes, reason: audit.reason },
    })
  );
}

export function clearOidcPolicyTouchCache(): void {
  oidcPolicyTouchCache.clear();
  workloadDeniedAuditCache.clear();
}

function recordOidcPolicyTouch(policyId: string, at: number): void {
  oidcPolicyTouchCache.delete(policyId);
  oidcPolicyTouchCache.set(policyId, at);
  if (oidcPolicyTouchCache.size > OIDC_POLICY_TOUCH_CACHE_MAX) {
    const oldest = oidcPolicyTouchCache.keys().next().value;
    if (oldest !== undefined) oidcPolicyTouchCache.delete(oldest);
  }
}

/** Revokes an active policy and returns the feed entries it wrote, or null when none was active. */
export async function revokeOidcTrustPolicy(
  tx: UtsDb,
  input: { orgId: string; policyId: string; revokedBy: string }
): Promise<FeedEntry[] | null> {
  const { orgId, policyId, revokedBy } = input;
  const rows = await tx
    .update(oidcTrustPolicies)
    .set({
      status: 'revoked',
      revokedAt: sql`now()`,
      revokedBy,
    })
    .where(
      and(
        eq(oidcTrustPolicies.id, policyId),
        eq(oidcTrustPolicies.orgId, orgId),
        eq(oidcTrustPolicies.status, 'active')
      )
    )
    .returning({ id: oidcTrustPolicies.id });
  if (rows.length === 0) return null;
  // Publish a `grant` revocation entry keyed by `policyId` (used as `sid` on MCP tokens)
  // so `requiresSession: true` verifiers stop revoked-policy tokens on the feed.
  const { rows: entries } = await tx.execute(sql`
    INSERT INTO ${revocations} (kind, subject_id, feed_expires_at)
    VALUES ('grant', ${policyId}, ${grantFeedExpiry})
    ON CONFLICT (kind, subject_id) DO NOTHING
    RETURNING kind, subject_id AS id, NULL AS revoked_before,
      floor(extract(epoch FROM revoked_at) * 1000)::float8 AS revoked_at,
      floor(extract(epoch FROM feed_expires_at) * 1000)::float8 AS expires_at`);
  oidcPolicyTouchCache.delete(policyId);
  return StatementFeedEntriesSchema.parse(entries);
}

/** Whether `policyId` names a policy of the organization, whatever its status. */
export async function oidcTrustPolicyExists(
  tx: UtsDb,
  input: { orgId: string; policyId: string }
): Promise<boolean> {
  const rows = await tx
    .select({ id: oidcTrustPolicies.id })
    .from(oidcTrustPolicies)
    .where(and(eq(oidcTrustPolicies.id, input.policyId), eq(oidcTrustPolicies.orgId, input.orgId)));
  return rows.length > 0;
}

function isOidcPolicyTouchDue(
  policyId: string,
  lastUsedAt: string | null | undefined,
  now: number
): boolean {
  let knownTouch = oidcPolicyTouchCache.get(policyId);
  if (knownTouch === undefined && lastUsedAt) {
    const parsed = Date.parse(lastUsedAt);
    if (Number.isFinite(parsed)) {
      knownTouch = parsed;
      if (now - parsed < OIDC_POLICY_TOUCH_INTERVAL_MS) {
        recordOidcPolicyTouch(policyId, parsed);
      }
    }
  }
  return knownTouch === undefined || now - knownTouch >= OIDC_POLICY_TOUCH_INTERVAL_MS;
}

export async function touchOidcPolicyLastUsed(
  store: IdentityStore,
  policyId: string,
  options: { lastUsedAt?: string | null } = {}
): Promise<boolean> {
  const now = Date.now();
  if (!isOidcPolicyTouchDue(policyId, options.lastUsedAt, now)) {
    const active = await store.drizzle(db =>
      db
        .select({ id: oidcTrustPolicies.id })
        .from(oidcTrustPolicies)
        .where(and(eq(oidcTrustPolicies.id, policyId), eq(oidcTrustPolicies.status, 'active')))
    );
    if (active.length > 0) return true;
    oidcPolicyTouchCache.delete(policyId);
    return false;
  }

  const updated = await store.drizzle(db =>
    db
      .update(oidcTrustPolicies)
      .set({ lastUsedAt: sql`now()` })
      .where(
        and(
          eq(oidcTrustPolicies.id, policyId),
          eq(oidcTrustPolicies.status, 'active'),
          sql`(${oidcTrustPolicies.lastUsedAt} is null or ${oidcTrustPolicies.lastUsedAt} < now() - interval '1 hour')`
        )
      )
      .returning({ id: oidcTrustPolicies.id })
  );
  if (updated.length > 0) {
    recordOidcPolicyTouch(policyId, now);
    return true;
  }

  // Another isolate touched last_used_at concurrently, or the policy was revoked. Confirm the
  // active status with a read-only lookup so concurrent exchanges still succeed.
  const active = await store.drizzle(db =>
    db
      .select({ id: oidcTrustPolicies.id })
      .from(oidcTrustPolicies)
      .where(and(eq(oidcTrustPolicies.id, policyId), eq(oidcTrustPolicies.status, 'active')))
  );
  if (active.length > 0) {
    recordOidcPolicyTouch(policyId, now);
    return true;
  }
  oidcPolicyTouchCache.delete(policyId);
  return false;
}

export interface OidcPolicyReplayOutcome {
  active: boolean;
  dpopConsumed: boolean;
  assertionConsumed: boolean;
  authorityFenced: boolean;
  subjectRevoked: boolean;
}

function buildOidcPolicyReplayQuery(
  policyActiveCte: SQL,
  input: { dpopProof?: DpopProof; jtiUse?: JtiUse }
): SQL {
  const { dpopProof, jtiUse } = input;
  const replayCtes: SQL[] = [];
  if (dpopProof) {
    const jkt = Buffer.from(
      dpopProof.jkt.buffer,
      dpopProof.jkt.byteOffset,
      dpopProof.jkt.byteLength
    );
    replayCtes.push(sql`dpop_consumed as (
      insert into ${dpopProofs} (jkt, jti, expires_at)
      select
        ${jkt}::bytea,
        ${dpopProof.jti}::text,
        greatest(
          to_timestamp(${dpopProof.iat}) + make_interval(secs => ${DPOP_REPLAY_LIFETIME_SECONDS}),
          now() + make_interval(secs => ${DPOP_REPLAY_LIFETIME_SECONDS})
        )
      where exists (select 1 from policy_active)
      on conflict (jkt, jti) do nothing
      returning jti
    )`);
  }
  if (jtiUse) {
    const jkt = Buffer.from(jtiUse.jkt.buffer, jtiUse.jkt.byteOffset, jtiUse.jkt.byteLength);
    replayCtes.push(sql`assertion_consumed as (
      insert into ${dpopProofs} (jkt, jti, expires_at)
      select
        ${jkt}::bytea,
        ${jtiUse.jti}::text,
        ${jtiUse.expiresAt.toISOString()}::timestamptz
      where exists (select 1 from policy_active)
        ${dpopProof ? sql`and exists (select 1 from dpop_consumed)` : sql``}
      on conflict (jkt, jti) do nothing
      returning jti
    )`);
  }
  const replayCteList = replayCtes.length > 0 ? sql`, ${sql.join(replayCtes, sql`, `)}` : sql``;
  const dpopConsumed = dpopProof ? sql`exists (select 1 from dpop_consumed)` : sql`true`;
  const assertionConsumed = jtiUse ? sql`exists (select 1 from assertion_consumed)` : sql`true`;
  return policyActiveCte.append(sql`${replayCteList}
    select
      exists (select 1 from policy_active) as active,
      ${dpopConsumed} as dpop_consumed,
      ${assertionConsumed} as assertion_consumed`);
}

/**
 * Verifies that `policyId` is still active, conditionally refreshes its throttled `last_used_at`
 * metadata, and records single-use replay markers in `uts.dpop_proofs`. Runs inside a transaction
 * under the subject's shared advisory lock and performs a fresh post-lock check of prepared
 * authority holds, newer subject operations, tombstones, subject/blocked-account revocations, and
 * account standing before touching or consuming any marker. A fenced or revoked subject consumes
 * neither marker. A recorded DPoP proof blocks the client assertion marker in the same statement.
 *
 * When the guarded touch updates no row, liveness is re-checked in a separate statement so a
 * concurrent revocation committed while the UPDATE waited on the row is observed rather than
 * masked by the first statement's snapshot.
 */
export async function touchOidcPolicyAndConsumeReplay(
  store: IdentityStore,
  policyId: string,
  input: {
    botUserId: string;
    authorityVersion?: number;
    lastUsedAt?: string | null;
    dpopProof?: DpopProof;
    jtiUse?: JtiUse;
  }
): Promise<OidcPolicyReplayOutcome> {
  const now = Date.now();
  const shouldTouch = isOidcPolicyTouchDue(policyId, input.lastUsedAt, now);
  const markers = { dpopProof: input.dpopProof, jtiUse: input.jtiUse };

  return await store.transaction(async tx => {
    await lockSubjectShared(tx, input.botUserId);
    const { rows: stateRows } = await tx.execute<{
      authority_fenced: boolean;
      subject_revoked: boolean;
    }>(sql`
      select
        (${authorityFenceSql(input.botUserId, input.authorityVersion)}) as authority_fenced,
        (
          ${serviceAccountRevokingTombstone(input.botUserId)}
          or exists (
            select 1 from ${revocations} r
            where r.subject_id = ${input.botUserId}
              and r.feed_expires_at > now()
              and (
                (
                  r.kind = 'subject'
                  and not exists (
                    select 1 from ${subjectTombstones} u
                    where u.subject = r.subject_id
                      and u.operation = 'unblock'
                      and u.created_at >= r.revoked_at
                  )
                )
                or (
                  r.kind = 'blocked_account'
                  and not exists (
                    select 1 from ${revocations} u
                    where u.subject_id = r.subject_id
                      and u.kind = 'unblocked_account'
                      and u.feed_expires_at > now()
                      and u.revoked_at >= r.revoked_at
                  )
                  and not exists (
                    select 1 from ${subjectTombstones} u
                    where u.subject = r.subject_id
                      and u.operation = 'unblock'
                      and u.created_at >= r.revoked_at
                  )
                )
              )
          )
          or exists (
            select 1 from ${accounts} a
            where a.id = ${input.botUserId}
              and (a.status <> 'active' or a.revoked_before is not null)
          )
        ) as subject_revoked
    `);
    const state = stateRows[0];
    if (state?.authority_fenced === true || state?.subject_revoked === true) {
      return {
        active: false,
        dpopConsumed: false,
        assertionConsumed: false,
        authorityFenced: state.authority_fenced === true,
        subjectRevoked: state.subject_revoked === true,
      };
    }

    const run = async (query: SQL): Promise<OidcPolicyReplayOutcome> => {
      const { rows } = await tx.execute<{
        active: boolean;
        dpop_consumed: boolean;
        assertion_consumed: boolean;
      }>(query);
      const row = rows[0];
      return {
        active: row?.active === true,
        dpopConsumed: row?.dpop_consumed === true,
        assertionConsumed: row?.assertion_consumed === true,
        authorityFenced: false,
        subjectRevoked: false,
      };
    };

    let outcome: OidcPolicyReplayOutcome;
    if (shouldTouch) {
      outcome = await run(
        buildOidcPolicyReplayQuery(
          sql`
            with touched_policy as (
              update ${oidcTrustPolicies}
              set last_used_at = now()
              where id = ${policyId}
                and status = 'active'
                and (last_used_at is null or last_used_at < now() - interval '1 hour')
              returning id
            ),
            policy_active as (
              select id from touched_policy
            )
          `,
          markers
        )
      );
      if (!outcome.active) {
        outcome = await run(
          buildOidcPolicyReplayQuery(
            sql`
              with policy_active as (
                select id from ${oidcTrustPolicies}
                where id = ${policyId} and status = 'active'
              )
            `,
            markers
          )
        );
      }
    } else {
      outcome = await run(
        buildOidcPolicyReplayQuery(
          sql`
            with policy_active as (
              select id from ${oidcTrustPolicies}
              where id = ${policyId} and status = 'active'
            )
          `,
          markers
        )
      );
    }
    if (!outcome.active) {
      oidcPolicyTouchCache.delete(policyId);
    } else if (shouldTouch) {
      recordOidcPolicyTouch(policyId, now);
    }
    return outcome;
  });
}
