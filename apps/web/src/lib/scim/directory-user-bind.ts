import type { user_auth_provider } from '@kilocode/db/schema';
import {
  getDeliveredEmailAddress,
  getLowerDomainFromEmail,
} from '@kilocode/web-shared/lib/email-address';
import type { SsoDomainAuthority } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  utsAuthMethodProofSchema,
  type UtsAuthMethodProof,
} from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';

import { backfillSearchableDisplayName } from '@/lib/user/profile-image-url';

export type ExistingDirectoryUserProvider = Pick<
  typeof user_auth_provider.$inferSelect,
  | 'provider'
  | 'provider_account_id'
  | 'email'
  | 'avatar_url'
  | 'display_name'
  | 'hosted_domain'
  | 'uts_import_proof'
>;

export type PreservedInteractiveWorkosMethod = {
  provider: ExistingDirectoryUserProvider;
  hostedDomain: string;
  utsImportProof?: UtsAuthMethodProof;
};

export type ExistingDirectoryUserBindPlan =
  | {
      kind: 'preserve_interactive_workos';
      preserved: PreservedInteractiveWorkosMethod;
    }
  | {
      kind: 'settle_takeover';
      preserved?: PreservedInteractiveWorkosMethod;
    };

/**
 * Returns a display-name backfill for a first SCIM bind when the user has not
 * customized their display name and their stored name is missing or an email
 * fallback.
 */
export function directoryBindDisplayNameBackfill(params: {
  existingName: string | null;
  displayNameEditedAt: string | null;
  incomingDisplayName: string;
  existingEmail: string;
  incomingEmail: string;
}): string | null {
  if (params.displayNameEditedAt !== null) return null;
  const trimmedIncoming = params.incomingDisplayName.trim();
  if (trimmedIncoming === '') return null;
  return backfillSearchableDisplayName(params.existingName, trimmedIncoming, [
    params.existingEmail,
    params.incomingEmail,
  ]);
}

/**
 * Decides whether a first SCIM bind onto an existing Kilo account binds
 * `external_id` in place (preserving browser sessions and verified
 * `hosted_domain`) or runs WorkOS settlement.
 *
 * Preserving an existing interactive WorkOS SSO identity requires:
 * - the existing account's primary address matches the directory event's
 *   delivered address (case-insensitively, not across `+` aliases) and belongs
 *   to the domain the directory proved it owns;
 * - `kilocode_users.hosted_domain` equals that lowercased domain;
 * - the domain's live SSO authority is not misconfigured and does not belong to
 *   another organization;
 * - a `user_auth_provider` row exists with `provider = 'workos'`, matching
 *   delivered email, and `hosted_domain` equal to that domain;
 * - when `uts_import_proof` is present, it parses as a valid WorkOS proof whose
 *   `providerAccountId` matches the row and whose `workosOrganizationId` equals
 *   a non-null `directoryExternalOrgId` (malformed, receipt-only, or mismatched
 *   proofs fail closed to takeover);
 * - when `uts_import_proof` is absent, the domain's live SSO authority must be
 *   actively `required` for the directory's organization (`not_required` only
 *   preserves rows backed by a validated matching `uts_import_proof`).
 *
 * When every provider row on the account satisfies that check, binding in place
 * keeps `web_session_pepper`, `hosted_domain`, and the interactive `prof_...`
 * provider row intact. When non-WorkOS or unverified rows also exist,
 * settlement still removes them and rotates `web_session_pepper` while
 * preserving the verified WorkOS row's identity and `hosted_domain`.
 */
export function classifyExistingDirectoryUserBind(params: {
  user: {
    google_user_email: string;
    hosted_domain: string | null;
  };
  providers: readonly ExistingDirectoryUserProvider[];
  incomingEmail: string;
  directoryEmailDomain: string;
  directoryOwnerOrganizationId: string;
  directoryExternalOrgId: string | null;
  domainSsoAuthority: SsoDomainAuthority;
}): ExistingDirectoryUserBindPlan {
  const {
    user,
    providers,
    incomingEmail,
    directoryEmailDomain,
    directoryOwnerOrganizationId,
    directoryExternalOrgId,
    domainSsoAuthority,
  } = params;

  const primaryEmail = getDeliveredEmailAddress(user.google_user_email);
  const deliveredIncomingEmail = getDeliveredEmailAddress(incomingEmail);
  if (primaryEmail !== deliveredIncomingEmail) {
    return { kind: 'settle_takeover' };
  }

  const primaryDomain = getLowerDomainFromEmail(primaryEmail);
  if (primaryDomain === null || primaryDomain !== directoryEmailDomain) {
    return { kind: 'settle_takeover' };
  }

  if (user.hosted_domain !== primaryDomain) {
    return { kind: 'settle_takeover' };
  }

  if (domainSsoAuthority.status === 'misconfigured') {
    return { kind: 'settle_takeover' };
  }
  if (
    domainSsoAuthority.status === 'required' &&
    domainSsoAuthority.sourceOrganizationId !== directoryOwnerOrganizationId
  ) {
    return { kind: 'settle_takeover' };
  }

  const matchInteractiveWorkos = (
    row: ExistingDirectoryUserProvider
  ): PreservedInteractiveWorkosMethod | null => {
    if (
      row.provider !== 'workos' ||
      row.hosted_domain !== primaryDomain ||
      getDeliveredEmailAddress(row.email) !== primaryEmail
    ) {
      return null;
    }

    if (row.uts_import_proof !== null && row.uts_import_proof !== undefined) {
      const parsed = utsAuthMethodProofSchema.safeParse(row.uts_import_proof);
      if (
        !parsed.success ||
        parsed.data.provider !== 'workos' ||
        parsed.data.providerAccountId !== row.provider_account_id ||
        directoryExternalOrgId === null ||
        parsed.data.workosOrganizationId !== directoryExternalOrgId
      ) {
        return null;
      }
      return { provider: row, hostedDomain: primaryDomain, utsImportProof: parsed.data };
    }

    if (domainSsoAuthority.status !== 'required') {
      return null;
    }

    return { provider: row, hostedDomain: primaryDomain };
  };

  let preserved: PreservedInteractiveWorkosMethod | null = null;
  let allProvidersAreInteractiveWorkos = providers.length > 0;

  for (const row of providers) {
    const matched = matchInteractiveWorkos(row);
    if (matched) {
      if (
        preserved === null ||
        (preserved.utsImportProof === undefined && matched.utsImportProof !== undefined) ||
        (Boolean(preserved.utsImportProof) === Boolean(matched.utsImportProof) &&
          matched.provider.provider_account_id < preserved.provider.provider_account_id)
      ) {
        preserved = matched;
      }
    } else {
      allProvidersAreInteractiveWorkos = false;
    }
  }

  if (!preserved) {
    return { kind: 'settle_takeover' };
  }

  if (allProvidersAreInteractiveWorkos) {
    return { kind: 'preserve_interactive_workos', preserved };
  }

  return { kind: 'settle_takeover', preserved };
}
