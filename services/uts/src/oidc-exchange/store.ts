import { and, desc, eq, sql } from 'drizzle-orm';
import {
  UTS_OIDC_DEFAULT_TTL_SECONDS,
  UTS_OIDC_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
} from '@kilocode/uts-contracts';
import type { IdentityStore } from '../db/client';
import { oidcTrustPolicies } from '../db/tables';
import { isValidOidcSubjectPattern } from './match';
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
    subjectPattern: RegExp;
    requiredNumericClaims?: readonly string[];
    requiredNonEmptyClaims?: readonly string[];
  }
> = {
  'https://token.actions.githubusercontent.com': {
    subjectPattern: /^repo:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+:/,
    requiredNumericClaims: ['repository_id', 'repository_owner_id'],
  },
  'https://gitlab.com': {
    subjectPattern: /^project_path:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+:ref_type:/,
    requiredNumericClaims: ['project_id', 'namespace_id'],
  },
  'https://accounts.google.com': {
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
  if (!rule.subjectPattern.test(subjectPattern)) return false;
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
  if (!botUserId.startsWith('bot-sa-')) return [];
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

export async function listOidcPoliciesForOrg(
  store: IdentityStore,
  orgId: string,
  botUserId?: string
): Promise<StoredOidcTrustPolicy[]> {
  const rows = await store.drizzle(db =>
    db
      .select()
      .from(oidcTrustPolicies)
      .where(
        and(
          eq(oidcTrustPolicies.orgId, orgId),
          ...(botUserId ? [eq(oidcTrustPolicies.botUserId, botUserId)] : [])
        )
      )
      .orderBy(desc(oidcTrustPolicies.createdAt))
  );
  return rows.map(toStoredPolicy);
}

export async function createOidcTrustPolicy(
  store: IdentityStore,
  input: CreateOidcTrustPolicyInput
): Promise<StoredOidcTrustPolicy> {
  if (!input.botUserId.startsWith('bot-sa-')) {
    throw new Error('OIDC trust policies can only be attached to managed service accounts');
  }
  const rawIssuer = input.issuer.trim();
  if (!isAllowedOidcHttpsUrl(rawIssuer)) {
    throw new Error('OIDC issuer must be a public HTTPS URL');
  }
  const normalizedIssuer = new URL(rawIssuer).toString().replace(/\/+$/, '');
  if (!isValidOidcSubjectPattern(input.subjectPattern)) {
    throw new Error('Invalid OIDC subject pattern');
  }
  const sanitizedExtraClaims = parseExtraClaims(input.extraClaims ?? {});
  if (
    !validateMultiTenantSubjectPinning(normalizedIssuer, input.subjectPattern, sanitizedExtraClaims)
  ) {
    throw new Error(
      'Multi-tenant OIDC issuer requires a tenant-pinned subject pattern and immutable repository/project owner ID claims'
    );
  }
  const maxTtlSeconds = Math.min(
    UTS_OIDC_MAX_TTL_SECONDS,
    Math.max(UTS_OIDC_MIN_TTL_SECONDS, input.maxTtlSeconds ?? UTS_OIDC_DEFAULT_TTL_SECONDS)
  );
  const inserted = await store.transaction(async db => {
    await db.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('oidc_policy:' || ${input.botUserId}))`
    );
    const existing = await db
      .select({ id: oidcTrustPolicies.id })
      .from(oidcTrustPolicies)
      .where(
        and(
          eq(oidcTrustPolicies.botUserId, input.botUserId),
          eq(oidcTrustPolicies.status, 'active')
        )
      );
    if (existing.length >= 10) {
      throw new Error('Maximum of 10 active OIDC trust policies per service account reached');
    }
    const { rows } = await db.execute(sql`
      INSERT INTO uts.oidc_trust_policies (
        org_id, bot_user_id, name, issuer, audience,
        subject_pattern, extra_claims, max_ttl_seconds, created_by
      )
      VALUES (
        ${input.orgId}, ${input.botUserId}, ${input.name.trim()}, ${normalizedIssuer},
        ${input.audience?.trim() || null}, ${input.subjectPattern},
        ${JSON.stringify(sanitizedExtraClaims)}::jsonb, ${maxTtlSeconds}, ${input.createdBy}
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
    return rows[0] as typeof oidcTrustPolicies.$inferSelect | undefined;
  });
  if (!inserted) {
    throw new Error('Failed to create OIDC trust policy');
  }
  return toStoredPolicy(inserted);
}

/** A policy's `last_used_at` is display metadata; touch it at most once an hour per policy. */
export const OIDC_POLICY_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

/** The most policy ids one isolate remembers before evicting the oldest entry. */
export const OIDC_POLICY_TOUCH_MEMORY = 4_096;

const OIDC_POLICY_TOUCHES = new Map<string, number>();

export function isOidcPolicyTouchDue(
  lastUsedAt: string | null | undefined,
  nowMs: number
): boolean {
  if (!lastUsedAt) return true;
  const usedAt = Date.parse(lastUsedAt);
  if (Number.isNaN(usedAt)) return true;
  return nowMs - usedAt >= OIDC_POLICY_TOUCH_INTERVAL_MS;
}

function rememberOidcPolicyTouch(policyId: string, nowMs: number): void {
  OIDC_POLICY_TOUCHES.delete(policyId);
  if (OIDC_POLICY_TOUCHES.size >= OIDC_POLICY_TOUCH_MEMORY) {
    const oldest = OIDC_POLICY_TOUCHES.keys().next().value;
    if (oldest !== undefined) OIDC_POLICY_TOUCHES.delete(oldest);
  }
  OIDC_POLICY_TOUCHES.set(policyId, nowMs);
}

function invalidateOidcPolicyTouch(policyId: string): void {
  OIDC_POLICY_TOUCHES.delete(policyId);
}

async function isOidcPolicyActive(store: IdentityStore, policyId: string): Promise<boolean> {
  const rows = await store.drizzle(db =>
    db
      .select({ id: oidcTrustPolicies.id })
      .from(oidcTrustPolicies)
      .where(and(eq(oidcTrustPolicies.id, policyId), eq(oidcTrustPolicies.status, 'active')))
  );
  return rows.length > 0;
}

export async function revokeOidcTrustPolicy(
  store: IdentityStore,
  orgId: string,
  policyId: string,
  revokedBy: string
): Promise<boolean> {
  const updated = await store.drizzle(db =>
    db
      .update(oidcTrustPolicies)
      .set({
        status: 'revoked',
        revokedAt: new Date().toISOString(),
        revokedBy,
      })
      .where(
        and(
          eq(oidcTrustPolicies.id, policyId),
          eq(oidcTrustPolicies.orgId, orgId),
          eq(oidcTrustPolicies.status, 'active')
        )
      )
      .returning({ id: oidcTrustPolicies.id })
  );
  if (updated.length > 0) invalidateOidcPolicyTouch(policyId);
  return updated.length > 0;
}

export async function touchOidcPolicyLastUsed(
  store: IdentityStore,
  policyId: string,
  lastUsedAt?: string | null
): Promise<boolean> {
  const nowMs = Date.now();
  const lastTouched = OIDC_POLICY_TOUCHES.get(policyId);
  const recentlyTouched =
    lastTouched !== undefined && nowMs - lastTouched < OIDC_POLICY_TOUCH_INTERVAL_MS;

  if (recentlyTouched || !isOidcPolicyTouchDue(lastUsedAt, nowMs)) {
    const active = await isOidcPolicyActive(store, policyId);
    if (!active) {
      invalidateOidcPolicyTouch(policyId);
      return false;
    }
    if (!recentlyTouched) {
      const usedAt = lastUsedAt ? Date.parse(lastUsedAt) : Number.NaN;
      rememberOidcPolicyTouch(policyId, Number.isNaN(usedAt) ? nowMs : Math.min(usedAt, nowMs));
    }
    return true;
  }

  rememberOidcPolicyTouch(policyId, nowMs);
  try {
    const updated = await store.drizzle(db =>
      db
        .update(oidcTrustPolicies)
        .set({ lastUsedAt: sql`now()` })
        .where(
          and(
            eq(oidcTrustPolicies.id, policyId),
            eq(oidcTrustPolicies.status, 'active'),
            sql`(${oidcTrustPolicies.lastUsedAt} is null
                 or ${oidcTrustPolicies.lastUsedAt} < now() - interval '1 hour')`
          )
        )
        .returning({ id: oidcTrustPolicies.id })
    );
    if (updated.length > 0) return true;
    const active = await isOidcPolicyActive(store, policyId);
    if (active) return true;
    invalidateOidcPolicyTouch(policyId);
    return false;
  } catch (error) {
    invalidateOidcPolicyTouch(policyId);
    throw error;
  }
}
