import { and, desc, eq } from 'drizzle-orm';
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

const MULTI_TENANT_ISSUER_PREFIX_RULES: Record<string, RegExp> = {
  'https://token.actions.githubusercontent.com': /^repo:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+:/,
  'https://gitlab.com': /^project_path:[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+:ref_type:/,
};

export function validateMultiTenantSubjectPinning(issuer: string, subjectPattern: string): boolean {
  const normalized = issuer.replace(/\/+$/, '');
  const rule = MULTI_TENANT_ISSUER_PREFIX_RULES[normalized];
  if (!rule) return true;
  return rule.test(subjectPattern);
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
  if (!validateMultiTenantSubjectPinning(normalizedIssuer, input.subjectPattern)) {
    throw new Error(
      'Multi-tenant OIDC issuer requires a tenant-pinned subject pattern (for example repo:<owner>/<repo>:...)'
    );
  }
  const maxTtlSeconds = Math.min(
    UTS_OIDC_MAX_TTL_SECONDS,
    Math.max(UTS_OIDC_MIN_TTL_SECONDS, input.maxTtlSeconds ?? UTS_OIDC_DEFAULT_TTL_SECONDS)
  );
  const [inserted] = await store.drizzle(db =>
    db
      .insert(oidcTrustPolicies)
      .values({
        orgId: input.orgId,
        botUserId: input.botUserId,
        name: input.name.trim(),
        issuer: normalizedIssuer,
        audience: input.audience?.trim() || null,
        subjectPattern: input.subjectPattern,
        extraClaims: input.extraClaims ?? {},
        maxTtlSeconds,
        createdBy: input.createdBy,
      })
      .returning()
  );
  if (!inserted) {
    throw new Error('Failed to create OIDC trust policy');
  }
  return toStoredPolicy(inserted);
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
  return updated.length > 0;
}

export async function touchOidcPolicyLastUsed(
  store: IdentityStore,
  policyId: string
): Promise<boolean> {
  const updated = await store.drizzle(db =>
    db
      .update(oidcTrustPolicies)
      .set({ lastUsedAt: new Date().toISOString() })
      .where(and(eq(oidcTrustPolicies.id, policyId), eq(oidcTrustPolicies.status, 'active')))
      .returning({ id: oidcTrustPolicies.id })
  );
  return updated.length > 0;
}
