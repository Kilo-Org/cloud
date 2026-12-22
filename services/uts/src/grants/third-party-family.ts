import {
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  type UtsAuthorizationDetails,
  UtsAuthorizationDetailsSchema,
} from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { thirdPartyGrantFamilies, thirdPartyRefreshTokens } from '../db/schema';

export const BEARER_FAMILY_LIFETIME_SECONDS = UTS_ACCESS_TOKEN_LIFETIME_SECONDS + 60;

/**
 * The idle window one third-party refresh token lives: family creation stamps it, renewal
 * slides it, always clamped to the family's absolute deadline. The
 * `third_party_refresh_tokens_lifetime` check repeats the bound as an independent storage
 * boundary; changing it here must move that check too.
 */
export const THIRD_PARTY_REFRESH_IDLE_DAYS = 30;
export const THIRD_PARTY_REFRESH_IDLE_INTERVAL = sql`make_interval(days => ${THIRD_PARTY_REFRESH_IDLE_DAYS})`;

type NewFamily = Pick<
  typeof thirdPartyGrantFamilies.$inferInsert,
  | 'accountId'
  | 'clientId'
  | 'consentId'
  | 'scopes'
  | 'orgId'
  | 'authTime'
  | 'selectedSsoBrowserSessionId'
  | 'selectedSsoConnection'
  | 'selectedSsoOrganization'
> & {
  id: string;
  amr: readonly string[];
  refreshable: boolean;
  /** The organization the approving browser proved through SSO, or null; written only here. */
  ssoOrganizationId: string | null;
  /** Optional delegated organization Service Account (`bot-sa-<uuid>`). */
  serviceAccountId?: string | null;
  /** The RFC 9396 details the code was approved with; absent for a scope-only grant. */
  authorizationDetails?: UtsAuthorizationDetails;
  /** The issuer browser session that authorized this family (null for device grants). */
  issuerBrowserSessionId?: string | null;
};

/**
 * A stored `authorization_details` column as `Minted` carries it: absent for a grant authorized by
 * scope alone. The column held a value `UtsAuthorizationDetailsSchema` accepted when it was
 * written; a row that no longer parses fails the mint rather than dropping the details.
 */
export function storedAuthorizationDetails(value: unknown): {
  authorizationDetails?: UtsAuthorizationDetails;
} {
  return value === null ? {} : { authorizationDetails: UtsAuthorizationDetailsSchema.parse(value) };
}

export async function createThirdPartyFamily(tx: UtsDb, family: NewFamily) {
  // Signing starts after commit. Leave one minute before the family itself becomes unusable.
  const lifetime = family.refreshable
    ? sql`interval '90 days'`
    : sql`make_interval(secs => ${BEARER_FAMILY_LIFETIME_SECONDS})`;
  await tx.execute(sql`
    INSERT INTO ${thirdPartyGrantFamilies} (
      id, account_id, client_id, consent_id, scopes, org_id, auth_time, amr, expires_at,
      selected_sso_browser_session_id, selected_sso_connection, selected_sso_organization,
      sso_organization_id, service_account_id, authorization_details, issuer_browser_session_id
    ) VALUES (
      ${family.id}, ${family.accountId}, ${family.clientId}, ${family.consentId},
      ${sql.param(family.scopes)}::text[], ${family.orgId}, ${family.authTime},
      array(select distinct method from unnest(${sql.param(family.amr)}::uts.auth_method[]) method order by method),
      now() + ${lifetime}, ${family.selectedSsoBrowserSessionId},
      ${family.selectedSsoConnection}, ${family.selectedSsoOrganization}, ${family.ssoOrganizationId},
      ${family.serviceAccountId ?? null},
      ${family.authorizationDetails === undefined ? null : JSON.stringify(family.authorizationDetails)}::jsonb,
      ${family.issuerBrowserSessionId ?? null}
    )
  `);
}

export async function createThirdPartyRefresh(tx: UtsDb, familyId: string, tokenHash: Uint8Array) {
  const {
    rows: [token],
  } = await tx.execute<{ deadline: string }>(sql`
    INSERT INTO ${thirdPartyRefreshTokens} (family_id, token_hash, idle_expires_at)
    VALUES (${familyId}, ${tokenHash}, now() + ${THIRD_PARTY_REFRESH_IDLE_INTERVAL})
    RETURNING idle_expires_at::text AS deadline
  `);
  return token.deadline;
}
