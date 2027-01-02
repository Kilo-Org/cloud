import { getWorkOsClient } from '@/lib/workos';
import type { Organization } from '@workos-inc/node';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import 'server-only';

function canonicalVerifiedDomain(domain: string): string {
  return normalizeSsoDomain(domain) ?? domain.trim().toLowerCase();
}

/**
 * The domains a WorkOS organization has proven it owns.
 *
 * Directory sync binds a Kilo account to a directory user's address, which for
 * a pre-existing account means taking that account over. The organization's
 * SSO domains are too narrow for that: an enterprise routinely runs several
 * mail domains through one directory, and an organization may claim several of
 * them, but the identity provider can verify domains the SSO policy does not
 * list. So the bind is also allowed for any other domain the organization
 * owns, and WorkOS's `verified` state is the bar — whichever route reached it,
 * a DNS TXT record or a dashboard tick. Both are set through the WorkOS
 * organization that the directory is bound to, so the verified state is the
 * organization's claim to the domain.
 *
 * This is deliberately not read from the `dsync.activated` payload. That
 * event's domain objects are `{object, id, domain}` only — no `state` — so the
 * event cannot distinguish a verified domain from one pending verification.
 * The Organizations API is the only source that can.
 */

/**
 * Raised when WorkOS could not be asked: a 5xx, a timeout, a transport error,
 * a rejected key. Separate from "the domain is not verified", because the two
 * are not the same answer — a refusal is terminal and parks the event, while
 * an unreachable WorkOS is transient and must hold the caller's cursor so no
 * bind is wrongly refused during an outage.
 */
export class VerifiedDomainLookupError extends Error {}

/**
 * Raised when WorkOS answers 404: the organization behind
 * `organizations.external_org_id` is gone, or the binding is stale.
 *
 * Distinct from `VerifiedDomainLookupError` because it is a *completed*
 * answer. Retrying cannot produce an organization that does not exist, so the
 * caller turns this into a terminal conflict and the event parks immediately —
 * rather than a 500, which the Worker classifies `unavailable` and retries
 * across its backoff budget before parking, stalling every other directory
 * behind it (`.specs/organization-sso.md`, Directory Sync rule 7).
 */
export class VerifiedDomainOwnerMissingError extends Error {}

/**
 * Lowercased domains the WorkOS organization verified specifically through DNS.
 *
 * Adoption takes over a whole pre-existing organization, not one account, so it
 * holds a stronger bar than rule 13's verified state: a dashboard assertion is
 * evidence of access to the WorkOS dashboard, while DNS is evidence the
 * customer controls the domain. Reads an organization the caller already
 * fetched, so adoption does not ask WorkOS twice.
 */
export function dnsVerifiedDomains(organization: Organization): string[] {
  return (organization.domains ?? [])
    .filter(domain => domain.state === 'verified' && domain.verificationStrategy === 'dns')
    .map(domain => canonicalVerifiedDomain(domain.domain))
    .filter(domain => domain !== '');
}

/**
 * Lowercased domains the WorkOS organization has verified, from an
 * organization object the caller already fetched.
 *
 * `?? []` because the SDK types `domains` as present but other readers in this
 * repo do not trust that (`organization-sso-router.ts:150,158,182`).
 */
export function verifiedDomainsOf(organization: {
  domains?: readonly { state: string; domain: string }[];
}): string[] {
  return (organization.domains ?? [])
    .filter(domain => domain.state === 'verified')
    .map(domain => canonicalVerifiedDomain(domain.domain))
    .filter(domain => domain !== '');
}

/**
 * Lowercased domains the organization has verified.
 *
 * `workOSOrganizationId` is `organizations.external_org_id`, which directory
 * sync writes when it binds the directory.
 */
export async function listVerifiedDomains(workOSOrganizationId: string): Promise<string[]> {
  let organization: Organization;
  try {
    organization = await (
      await getWorkOsClient()
    ).organizations.getOrganization(workOSOrganizationId);
  } catch (error) {
    // A 404 is a completed answer, not an outage. The organization is gone, or
    // the binding is stale, and no retry changes that — so it must not become
    // a lookup failure: the caller turns those into a 500, which the Worker
    // classifies `unavailable` and retries across its backoff budget before
    // parking, stalling every other directory behind it
    // (`.specs/organization-sso.md`, Directory Sync rule 7).
    if (isNotFound(error)) {
      throw new VerifiedDomainOwnerMissingError(
        `WorkOS organization ${workOSOrganizationId} does not exist`
      );
    }

    // Everything else is outage-shaped: a 5xx, a timeout, a transport error,
    // or a rejected key. Whether this address is allowed is still unknown, so
    // the caller holds its cursor rather than refusing a bind that may be
    // valid.
    throw new VerifiedDomainLookupError(
      `Could not read WorkOS organization ${workOSOrganizationId}: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  return verifiedDomainsOf(organization);
}

/**
 * WorkOS answers 404 with a `status` on the thrown error. Checked
 * structurally rather than by error class, because the SDK's
 * `NotFoundException` is not exported from its `workerd`-conditioned entry and
 * `organization-sso-router.ts` reads the same field the same way.
 */
function isNotFound(error: unknown): boolean {
  // `in` narrows the property to `unknown`, so the comparison needs no cast.
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 404;
}
