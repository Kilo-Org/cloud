import {
  kilocode_users,
  organization_membership_removals,
  organization_memberships,
  organization_sso_domains,
  organizations,
  user_auth_provider,
} from '@kilocode/db/schema';
import {
  db,
  sql,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import {
  advanceOrganizationAuthorityVersion,
  enqueueUserAuthority,
  membershipRemovedEvent,
  primaryEmailAuthorityEvent,
  withWebAuthorityWriter,
  type MembershipRemoval,
  type UserAuthorityEvent,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import pLimit from 'p-limit';
import { AUTHORITY_HOLD_CHUNK_SIZE } from '@kilocode/uts-contracts';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
  WebAuthorityHoldUnavailable,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { lockAndFindConflictingPrimaryMailbox } from '@kilocode/web-shared/lib/mailbox-claim';
import { getLowerDomainFromEmail, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { createHash, randomUUID } from 'node:crypto';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  lockOrganizationHierarchyMutations,
  lockSsoDomainAuthorities,
} from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import {
  resolveEffectiveOrganizationSsoPolicy,
  resolveSsoAuthorityForDomain,
  findIneligibleHumanMembersForSsoDomains,
  OrganizationSsoDomainMismatchError,
  OrganizationSsoMisconfiguredError,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  addUserToOrganization,
  createOrganization,
  lockOrganizationMembershipMutation,
  markOrganizationAsDeleted,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { errorExceptInTest, logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { invalidateOrganizationEntitlementCache } from '@kilocode/web-shared/lib/organizations/organization-entitlement-cache';
import { invalidateOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { invalidateProfileRedirectPathCache } from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { and, eq, inArray, isNotNull, isNull, ne, or, type SQL } from 'drizzle-orm';

import type { Organization as WorkOsOrganization } from '@workos-inc/node';
import { getWorkOsClient } from '@/lib/workos';
import { lookupLiveSso } from '@/lib/organizations/workos-authority';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { utsAuthMethodProofSchema } from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import {
  deletionFenceVerdict,
  precomputeDeletionEmailHmac,
} from '@/lib/user/deletion-queue/deletion-identity-fence';
import { readMailboxProofQuarantine } from '@/lib/user';
import { isValidUUID } from '@/lib/utils';
import { createChildOrganization } from '@/lib/organizations/organization-hierarchy';
import { deleteGitHubReviewRepositoryAssignmentsForLeavingOrganization } from '@/lib/integrations/github/review-repository-assignments';
import { disconnectLeavingFamilyReviewLinks } from '@/lib/integrations/github/review-family-cleanup';
import { syncOrganizationStripeRootMetadata } from '@/lib/organizations/organization-billing';
import {
  cleanupDestroyedOrganizationInstances,
  cleanupRemovedMemberInstances,
  closeMemberCloudAgentOrgStreams,
  inheritedOrganizationMembershipRemovals,
  inheritedParentAccessUserIds,
  invalidateMemberSessionAccess,
  invalidateOrganizationSessionAccessForUsers,
  MEMBER_SESSION_INVALIDATION_BUDGET_MS,
  organizationMembershipRemoval,
  OrganizationMembershipRemovalLimitError,
  removeUserFromOrganization,
  softDeleteOrganizationKiloClawInstances,
  type DestroyedOrganizationInstance,
  type RemovedMemberInstance,
} from '@/lib/organizations/organization-member-removal';
import { runAfterResponse } from '@/lib/after-response';
import { cleanupRemovedClaudeProfilesForUser } from '@/lib/claude-billing/delete';
import { extractEmailDomain } from '@/lib/email-domain';
import { createOrUpdateUser, findUserByNormalizedEmail } from '@/lib/user';
import {
  dnsVerifiedDomains,
  listVerifiedDomains,
  verifiedDomainsOf,
  VerifiedDomainLookupError,
  VerifiedDomainOwnerMissingError,
} from '@/lib/scim/directory-verified-domains';

import type {
  DirectoryMembership,
  DirectoryMembershipRemovalResult,
  DirectoryMembershipResult,
  DirectoryMembershipRevokeAllResult,
  DirectoryOrganizationUpsert,
  DirectorySubOrganizationUpsert,
  DirectorySyncConflictCode,
  DirectorySyncDeleteResult,
  DirectorySyncUpsertResult,
  DirectoryUserRevokeAll,
  DirectoryUserUpsert,
} from '@kilocode/scim-contracts';

/**
 * Directory-sync mutations, invoked by the `scim-sync` Worker.
 *
 * Every function here is idempotent on a WorkOS identifier and delegates the
 * actual write to the same primitive the product uses, so the advisory locks,
 * depth validation, soft-delete side effects, Stripe customer creation, and
 * removal tombstone all behave identically to a human performing the action.
 */

/** Rows are matched among live organizations only. The directory and external
 * id unique indexes are partial on `deleted_at IS NULL`, so a soft-deleted
 * organization can hold the same binding as a live one. */
const liveOrganization = isNull(organizations.deleted_at);

/**
 * The organization a directory belongs to is the unparented row carrying its
 * `directory_id`. The filter is load-bearing: a sub-organization inherits its
 * parent's `directory_id` as well, so once a group exists the directory matches
 * two live rows, and an unordered `limit(1)` would resolve to whichever the
 * planner returned — PostgreSQL gives no row order without `ORDER BY`, and an
 * update rewriting the parent's tuple is enough to move it behind the child.
 */
function directoryOwner(directoryId: string): SQL | undefined {
  return and(
    eq(organizations.directory_id, directoryId),
    isNull(organizations.parent_organization_id),
    liveOrganization
  );
}

/**
 * The SSO facts a held mailbox move revalidates under its locks: the
 * organization's recorded SSO domains, sorted, and its WorkOS binding. A domain
 * captured, released, or a provider mapping replaced between the proof and the
 * apply changes the digest, so the stale authorization cannot be bound to the
 * new state.
 */
async function organizationAuthorityDigest(
  dbOrTx: DrizzleConnection,
  organizationId: string,
  externalOrgId: string | null
): Promise<string> {
  const rows = await dbOrTx
    .select({ domain: organization_sso_domains.domain })
    .from(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, organizationId))
    .orderBy(organization_sso_domains.domain);
  return createHash('sha256')
    .update(`${rows.map(row => row.domain).join(',')}|${externalOrgId ?? ''}`)
    .digest('hex');
}

/**
 * A directory-sync write the current state cannot accept.
 *
 * The `code` is required rather than derived from the message, because it is
 * what the Worker branches on: a retryable missing dependency keeps the cursor
 * where it is, a terminal refusal parks the event. A message alone would make
 * that decision depend on prose.
 */
export class DirectorySyncConflictError extends Error {
  constructor(
    public readonly code: DirectorySyncConflictCode,
    message: string
  ) {
    super(message);
  }
}

/**
 * User provisioning could not run because a dependency was temporarily
 * unavailable. Unlike a conflict, retrying later can succeed, so this maps to
 * HTTP 500 (`unavailable`) and the Worker holds the cursor rather than parking
 * the event.
 */
export class DirectoryUserProvisioningUnavailableError extends Error {
  constructor(message: string) {
    super(message);
  }
}

function membershipRemovalLimitConflict(): DirectorySyncConflictError {
  return new DirectorySyncConflictError(
    'held_membership_removal_limit_exceeded',
    'Directory membership removal exceeds the supported hold size; an operator must resolve the memberships'
  );
}

function directoryNotFound(directoryId: string): DirectorySyncConflictError {
  return new DirectorySyncConflictError(
    'directory_not_found',
    `No live organization is bound to directory ${directoryId}`
  );
}

/**
 * The live unparented directory root, or the same conflict the caller must
 * raise: a directory whose only live row is parented cannot take children, and
 * the Worker branches on which of the two states it hit. Read again inside the
 * write transaction, after its locks, to bind the root the update actually uses.
 */
async function resolveDirectoryOwner(
  dbOrTx: DrizzleConnection,
  directoryId: string
): Promise<{ id: string }> {
  const [owner] = await dbOrTx
    .select({ id: organizations.id })
    .from(organizations)
    .where(directoryOwner(directoryId))
    .limit(1);
  if (owner) return owner;

  // The hierarchy is one level deep, so a group cannot nest under a group.
  const [parented] = await dbOrTx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.directory_id, directoryId), liveOrganization))
    .limit(1);

  throw parented
    ? new DirectorySyncConflictError(
        'sub_organization_cannot_nest',
        `Organization ${parented.id} is itself a sub-organization and cannot take children`
      )
    : directoryNotFound(directoryId);
}

const directoryBindingColumns = {
  id: organizations.id,
  directoryId: organizations.directory_id,
  externalId: organizations.external_org_id,
};

/** A WorkOS organization, or null when WorkOS does not have one with that id. */
async function findWorkOsOrganization(
  workOsOrganizationId: string
): Promise<WorkOsOrganization | null> {
  const workos = await getWorkOsClient();
  try {
    return await workos.organizations.getOrganization(workOsOrganizationId);
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && error.status === 404) {
      return null;
    }
    throw error;
  }
}

const unboundRootFilters = and(
  liveOrganization,
  isNull(organizations.parent_organization_id),
  isNull(organizations.external_org_id),
  isNull(organizations.directory_id),
  isNull(organizations.directory_group_id)
);

type UnboundRootCandidate = {
  id: string;
  /** Verified domains the organization must still claim under the row lock. */
  domains?: readonly string[];
};

/**
 * Bind the directory to one unbound root, re-validating it under the locks the
 * write depends on.
 *
 * Only an unbound organization can be adopted: a live, unparented row with no
 * external organization, directory, or directory group binding. The two
 * bindings are written together, so a replay cannot find one without the
 * other. A domain match is re-read under the row lock, because the organization
 * could have changed its SSO authority since the candidate query.
 */
async function adoptUnboundRoot(
  directoryId: string,
  workOsOrganizationId: string,
  candidate: UnboundRootCandidate
): Promise<{ id: string } | null> {
  const adopted = await db.transaction(async tx => {
    await lockOrganizationHierarchyMutations(tx, [candidate.id]);
    const [organization] = await tx
      .select({
        id: organizations.id,
        deletedAt: organizations.deleted_at,
        parentOrganizationId: organizations.parent_organization_id,
        externalOrgId: organizations.external_org_id,
        directoryId: organizations.directory_id,
        directoryGroupId: organizations.directory_group_id,
      })
      .from(organizations)
      .where(eq(organizations.id, candidate.id))
      .for('update');
    if (
      !organization ||
      organization.deletedAt !== null ||
      organization.parentOrganizationId !== null ||
      organization.externalOrgId !== null ||
      organization.directoryId !== null ||
      organization.directoryGroupId !== null
    ) {
      return null;
    }
    if (candidate.domains) {
      const domains = (
        await tx
          .select({ domain: organization_sso_domains.domain })
          .from(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, organization.id))
          .orderBy(organization_sso_domains.domain)
      ).map(row => normalizeSsoDomain(row.domain) ?? row.domain);
      if (!domains.some(domain => candidate.domains?.includes(domain))) return null;
    }

    const [bound] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(directoryOwner(directoryId))
      .limit(1);
    if (bound) return null;

    await tx
      .update(organizations)
      .set({
        external_org_id: workOsOrganizationId,
        directory_id: directoryId,
        directory_adopted_at: new Date().toISOString(),
      })
      .where(eq(organizations.id, candidate.id));
    await advanceOrganizationAuthorityVersion(tx, candidate.id);
    return { id: candidate.id };
  });
  if (adopted) invalidateOrganizationSsoPolicyCache(adopted.id);
  return adopted;
}

/**
 * Adopt the Kilo organization an existing WorkOS organization already names.
 *
 * Two exact matches are tried, in order. First the WorkOS organization's
 * `externalId`, which is how an organization configured for SSO before this
 * binding existed names itself. Then a unique DNS-verified domain equal to an
 * unbound root's SSO domains, which covers a WorkOS organization created
 * without an external identifier. Domain matching deliberately uses the
 * Organizations API's verification state, never the `dsync.activated`
 * payload's bare domains, because only the API reports how a domain was
 * verified.
 *
 * Zero candidates leaves the caller to create an organization. More than one
 * domain candidate is ambiguous: creating a root would duplicate one of the
 * existing organizations, so the event is refused terminally for an operator.
 */
async function adoptDirectoryOrganization(
  directoryId: string,
  workOsOrganizationId: string,
  workosOrganization: WorkOsOrganization | null | undefined
): Promise<{ id: string } | null> {
  if (!workosOrganization) return null;

  const externalId = workosOrganization.externalId;
  if (externalId && isValidUUID(externalId)) {
    const [candidate] = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.id, externalId), unboundRootFilters))
      .limit(1);
    if (candidate) {
      const adopted = await adoptUnboundRoot(directoryId, workOsOrganizationId, candidate);
      if (adopted) return adopted;
    }
  }

  const domains = dnsVerifiedDomains(workosOrganization);
  if (domains.length === 0) return null;
  const canonicalDomains = new Set(domains);
  const storedDomainMatch = or(
    inArray(organization_sso_domains.domain, [...canonicalDomains]),
    sql`${organization_sso_domains.domain} ~ '[^[:ascii:]]'`
  );

  const matchingRows = await db
    .select({ id: organizations.id, domain: organization_sso_domains.domain })
    .from(organizations)
    .innerJoin(
      organization_sso_domains,
      eq(organization_sso_domains.organization_id, organizations.id)
    )
    .where(and(unboundRootFilters, storedDomainMatch));
  const candidateIds = [
    ...new Set(
      matchingRows
        .filter(row => canonicalDomains.has(normalizeSsoDomain(row.domain) ?? row.domain))
        .map(row => row.id)
    ),
  ];

  if (candidateIds.length === 0) return null;
  if (candidateIds.length > 1) {
    throw new DirectorySyncConflictError(
      'directory_organization_ambiguous',
      `More than one unbound organization claims a DNS-verified domain of WorkOS organization ${workOsOrganizationId}: ${candidateIds.join(', ')}`
    );
  }

  return adoptUnboundRoot(directoryId, workOsOrganizationId, {
    id: candidateIds[0],
    domains,
  });
}

/**
 * Bind a WorkOS directory to a parent organization.
 *
 * Matches an existing organization by `external_org_id`, which is how a
 * customer-created organization is adopted by directory sync, then by the
 * WorkOS organization's external identifier, then by a unique DNS-verified
 * domain equal to an unbound root's SSO domain. Otherwise it creates one.
 * Creating with no `userId` means no owner membership is written: a directory
 * has no Kilo actor to credit, and members arrive through
 * `dsync.group.user_added`.
 *
 * The event's captured domains are applied on every path, so an organization
 * that gains a domain later picks it up on the next `dsync.activated` rather
 * than only at creation.
 */
export async function upsertDirectoryOrganization(
  directoryId: string,
  input: DirectoryOrganizationUpsert
): Promise<DirectorySyncUpsertResult> {
  const alreadyBound = await db
    .select(directoryBindingColumns)
    .from(organizations)
    .where(directoryOwner(directoryId))
    .limit(1);

  const bound = alreadyBound.at(0);
  if (bound) {
    await captureDirectoryDomain(bound, directoryId, input.capturedDomains);
    return { id: bound.id, created: false };
  }

  const byExternalId = await db
    .select(directoryBindingColumns)
    .from(organizations)
    .where(and(eq(organizations.external_org_id, input.workOSOrganizationId), liveOrganization))
    .limit(1);

  const existing = byExternalId.at(0);
  // WorkOS names the organization its WorkOS organization belongs to, so read it once before a
  // first-time adoption trusts a local binding: a stale or backfilled `external_org_id` must never
  // adopt another organization's directory. Adoption needs the same read, so it takes this one.
  const workosOrganization =
    existing === undefined || existing.directoryId === null
      ? await findWorkOsOrganization(input.workOSOrganizationId)
      : undefined;
  if (existing) {
    // A binding WorkOS does not know keeps the organization from adopting any directory: the
    // conflict is structural, so it parks instead of returning a missing directory.
    if (existing.directoryId === null && workosOrganization === null)
      throw new DirectorySyncConflictError(
        'directory_organization_binding_conflict',
        `Organization ${existing.id} carries the binding of WorkOS organization ` +
          `${input.workOSOrganizationId}, which WorkOS does not have. An operator must resolve ` +
          'the conflicting binding before the directory can be adopted.'
      );
    const namedExternalId = workosOrganization?.externalId?.toLowerCase();
    if (
      namedExternalId !== undefined &&
      isValidUUID(namedExternalId) &&
      namedExternalId !== existing.id
    ) {
      throw new DirectorySyncConflictError(
        'directory_organization_binding_conflict',
        `Organization ${existing.id} carries the binding of WorkOS organization ` +
          `${input.workOSOrganizationId}, which names organization ${namedExternalId}. An ` +
          'operator must resolve the conflicting binding before the directory can be adopted.'
      );
    }
    await captureDirectoryDomain(existing, directoryId, input.capturedDomains, workosOrganization);
    return { id: existing.id, created: false };
  }

  const adopted = await adoptDirectoryOrganization(
    directoryId,
    input.workOSOrganizationId,
    workosOrganization
  );
  if (adopted) {
    await captureDirectoryDomain(
      { id: adopted.id, directoryId, externalId: input.workOSOrganizationId },
      directoryId,
      input.capturedDomains,
      workosOrganization
    );
    return { id: adopted.id, created: false };
  }

  // `createOrganization` owns its own transaction. Save the unique external id
  // before binding so a failure in the binding transaction leaves a live row
  // that a replay can adopt.
  const created = await createOrganization(input.name, null, false);
  const { rowCount } = await db.transaction(async tx => {
    const updated = await tx
      .update(organizations)
      .set({ external_org_id: input.workOSOrganizationId })
      .where(
        and(
          eq(organizations.id, created.id),
          liveOrganization,
          isNull(organizations.parent_organization_id),
          isNull(organizations.external_org_id),
          isNull(organizations.directory_id)
        )
      );
    if (updated.rowCount === 1) await advanceOrganizationAuthorityVersion(tx, created.id);
    return updated;
  });
  if (rowCount !== 1) throw directoryNotFound(directoryId);
  invalidateOrganizationSsoPolicyCache(created.id);

  await captureDirectoryDomain(
    { id: created.id, directoryId: null, externalId: input.workOSOrganizationId },
    directoryId,
    input.capturedDomains,
    workosOrganization
  );

  return { id: created.id, created: true };
}

/**
 * Filters candidate domains from a `dsync.activated` event to those WorkOS
 * reports as `verified` for the organization.
 *
 * `dsync.activated` carries `{ id, domain, object }` only — no verification
 * state — so accepting its list directly would promote pending or failed
 * domains into `organization_sso_domains` (which `assertDirectoryOwnsEmailDomain`
 * and SSO login trust without calling WorkOS). Must run before entering the
 * writer transaction so no external HTTP call occurs under database locks.
 */
async function resolveVerifiedCandidateDomains(
  organizationId: string,
  externalOrgId: string | null,
  rawCandidates: readonly string[],
  workosOrganization: WorkOsOrganization | null | undefined
): Promise<string[]> {
  if (rawCandidates.length === 0 || externalOrgId === null) return [];

  // `captureDirectoryDomain` only ever fills an empty domain set. Skip the
  // WorkOS read when the organization already holds an SSO domain so replays
  // preserve existing rows without adding network latency or failing during a
  // WorkOS outage; `select` still re-checks under the lock.
  const existing = await db
    .select({ id: organization_sso_domains.id })
    .from(organization_sso_domains)
    .where(eq(organization_sso_domains.organization_id, organizationId))
    .limit(1);
  if (existing.length > 0) return [];

  let verified: string[];
  if (workosOrganization !== undefined) {
    verified = workosOrganization === null ? [] : verifiedDomainsOf(workosOrganization);
  } else {
    try {
      verified = await listVerifiedDomains(externalOrgId);
    } catch (error) {
      if (error instanceof VerifiedDomainOwnerMissingError) return [];
      throw error;
    }
  }

  if (verified.length === 0) return [];
  const verifiedSet = new Set(
    verified.map(domain => normalizeSsoDomain(domain) ?? domain.trim().toLowerCase())
  );
  return rawCandidates.filter(domain => verifiedSet.has(domain));
}

/**
 * Confirms or adopts the directory binding and fills an organization's empty
 * SSO domain set.
 *
 * Candidate domains from `dsync.activated` carry no verification state, so each
 * candidate must first be confirmed as `verified` on the WorkOS organization
 * before it can become SSO authority. Policy Resolution rule 6 also forbids two
 * authorities claiming one domain, and `resolveSsoAuthorityForDomain` fails
 * closed on an ambiguous one, which would break authentication for both
 * organizations. So this takes the first verified candidate no other live
 * organization holds, under the same advisory lock the domain writers use, and
 * leaves the set empty when no verified candidate is free.
 *
 * It only ever fills an empty set. Adding to an existing one would change who
 * must authenticate through SSO and which addresses a takeover may claim, and
 * `data.domains[]` promises no order, so a reordered or extended list would
 * otherwise shift authority between activations.
 *
 * An absent or empty list says nothing about domains rather than clearing one:
 * `dsync.deleted` omits `domains` entirely, and releasing an SSO domain is a
 * deliberate administrative action (`removeSsoDomain`), not a sync side effect.
 *
 * Replaying an unchanged binding does not rewrite or re-audit an existing domain.
 */
type DirectoryAuthorityChoice = {
  capturedDomain: string | null;
  domains: string[];
  captured: boolean;
  directoryId: string | null;
  providerId: string | null;
};

async function captureDirectoryDomain(
  expected: { id: string; directoryId: string | null; externalId: string | null },
  directoryId: string,
  capturedDomains: readonly string[] | undefined,
  workosOrganization?: WorkOsOrganization | null
): Promise<void> {
  const rawCandidates = (capturedDomains ?? [])
    .map(candidate => normalizeSsoDomain(candidate))
    .filter((candidate): candidate is string => candidate !== null);
  const candidates = await resolveVerifiedCandidateDomains(
    expected.id,
    expected.externalId,
    rawCandidates,
    workosOrganization
  );

  const organizationId = expected.id;
  const bindDirectoryId = expected.directoryId !== directoryId ? directoryId : null;
  const select = async (tx: DrizzleTransaction): Promise<DirectoryAuthorityChoice | null> => {
    await lockOrganizationHierarchyMutations(tx, [expected.id]);
    const [organization] = await tx
      .select(directoryBindingColumns)
      .from(organizations)
      .where(
        and(
          eq(organizations.id, expected.id),
          liveOrganization,
          isNull(organizations.parent_organization_id)
        )
      )
      .for('update');
    if (
      !organization ||
      organization.directoryId !== expected.directoryId ||
      organization.externalId !== expected.externalId
    ) {
      throw directoryNotFound(directoryId);
    }

    const existingDomains = (
      await tx
        .select({ domain: organization_sso_domains.domain })
        .from(organization_sso_domains)
        .where(eq(organization_sso_domains.organization_id, organization.id))
        .orderBy(organization_sso_domains.domain)
    ).map(row => row.domain);

    // An unchanged binding that already records a domain writes nothing. It
    // must return before taking any domain key: a default-off activation
    // replay would otherwise contend with unrelated domain writers.
    if (!bindDirectoryId && existingDomains.length > 0) return null;

    await lockSsoDomainAuthorities(tx, [...existingDomains, ...candidates]);

    // An organization that already has a domain keeps it, whether or not the
    // event still lists it. Its recorded domains decide who must sign in
    // through SSO and which addresses a takeover may claim, and the event's
    // order carries no promise — a reordered or extended `data.domains[]` would
    // otherwise move authority between activations. Replacing a domain stays a
    // deliberate administrative action.
    if (existingDomains.length > 0) {
      return bindDirectoryId
        ? {
            capturedDomain: null,
            domains: existingDomains,
            captured: false,
            directoryId: organization.directoryId,
            providerId: organization.externalId,
          }
        : null;
    }

    for (const domain of candidates) {
      const authority = await resolveSsoAuthorityForDomain(domain, tx);
      if (authority.status === 'required' && authority.sourceOrganizationId !== organization.id) {
        continue;
      }
      if (authority.status === 'misconfigured') continue;
      return {
        capturedDomain: domain,
        domains: [domain],
        captured: true,
        directoryId: organization.directoryId,
        providerId: organization.externalId,
      };
    }
    return bindDirectoryId
      ? {
          capturedDomain: null,
          domains: [],
          captured: false,
          directoryId: organization.directoryId,
          providerId: organization.externalId,
        }
      : null;
  };

  const apply = async (tx: DrizzleTransaction, choice: DirectoryAuthorityChoice) => {
    if (bindDirectoryId) {
      await tx
        .update(organizations)
        .set({ directory_id: bindDirectoryId })
        .where(eq(organizations.id, organizationId));
    }
    const { capturedDomain } = choice;
    if (!choice.captured || capturedDomain === null) return;
    const ineligible = await findIneligibleHumanMembersForSsoDomains(tx, {
      organizationId,
      allowedDomains: [capturedDomain],
      includeDirectChildren: true,
    });
    if (ineligible.count > 0) return;
    await tx.insert(organization_sso_domains).values({
      organization_id: organizationId,
      domain: capturedDomain,
    });
    await advanceOrganizationAuthorityVersion(tx, organizationId);

    // The same action a human capture writes, with a null actor, which is how
    // this repo records a system-initiated organization change.
    await createAuditLog({
      action: 'organization.sso.set_domain',
      actor_email: null,
      actor_id: null,
      actor_name: null,
      details: { id: 'sso.domainSet', domain: capturedDomain },
      message: `Added SSO domain ${capturedDomain} from WorkOS directory sync`,
      organization_id: organizationId,
      tx,
    });
  };
  await withWebAuthorityWriter(async tx => {
    const choice = await select(tx);
    if (choice) await apply(tx, choice);
  });
  invalidateOrganizationSsoPolicyCache(organizationId);
}

export type BindDirectorySubOrganizationResult = {
  updated: boolean;
  /** Set when the write moved the child to another parent, after the commit. */
  leftFamily: { organizationId: string; previousRootOrganizationId: string | null } | null;
};

export type BindDirectorySubOrganizationInput = {
  organizationId: string;
  directoryId: string;
  directoryGroupId: string;
  directoryIdpId: string;
  /** Applied on update as well as create: groups get renamed. */
  name?: string;
  /** Refuse the write when the child's parent changed since the caller read it. */
  expectedParentOrganizationId?: string | null;
  /** Refuse the write unless the resolved directory root is this organization. */
  requiredParentOrganizationId?: string;
  /** Mark a pre-existing organization an administrator bound, not one sync created. */
  markAdopted?: boolean;
};

/**
 * Write a directory-group binding onto an existing sub-organization.
 *
 * Shared by the directory group upsert and the administrative binding
 * procedure so both take the same locks and validate the same state.
 *
 * Rebinding changes the child's inherited policy. A child normally records no
 * domain of its own, so fencing only its domains fences nothing: this
 * locks the child with its actual old and new roots in ascending id order,
 * re-reads the live directory root and the child's current parent after those
 * waits, and only then fences the sorted own/old-root/new-root domains before
 * writing.
 *
 * Returns false when the child or its root is no longer live or the caller's
 * expected parent no longer holds. A group already bound to another live
 * organization is a conflict, because the unique index would otherwise reject
 * the write with a driver error.
 */
export async function bindDirectorySubOrganization(
  input: BindDirectorySubOrganizationInput
): Promise<BindDirectorySubOrganizationResult> {
  const result = await db.transaction(async tx => {
    const [before] = await tx
      .select({
        parent_organization_id: organizations.parent_organization_id,
        deleted_at: organizations.deleted_at,
      })
      .from(organizations)
      .where(eq(organizations.id, input.organizationId));
    if (!before || before.deleted_at) return { updated: false, leftFamily: null };

    const candidateRoot = await resolveDirectoryOwner(tx, input.directoryId);
    const candidateOrganizationIds = [
      ...new Set(
        [input.organizationId, before.parent_organization_id, candidateRoot.id].filter(
          (id): id is string => Boolean(id)
        )
      ),
    ].sort();
    await lockOrganizationHierarchyMutations(tx, candidateOrganizationIds);

    const lockedRows = await tx
      .select({
        id: organizations.id,
        parent_organization_id: organizations.parent_organization_id,
        anthropic_user_profile_id: organizations.anthropic_user_profile_id,
        directory_id: organizations.directory_id,
        directory_idp_id: organizations.directory_idp_id,
        deleted_at: organizations.deleted_at,
      })
      .from(organizations)
      .where(inArray(organizations.id, candidateOrganizationIds))
      .orderBy(organizations.id)
      .for('update');
    const lockedById = new Map(lockedRows.map(row => [row.id, row]));

    const child = lockedById.get(input.organizationId);
    if (!child || child.deleted_at) return { updated: false, leftFamily: null };
    if (child.directory_id !== null && child.directory_id !== input.directoryId) {
      throw new DirectorySyncConflictError(
        'sub_organization_bound_to_other_directory',
        `Organization ${child.id} is already bound to directory ${child.directory_id}`
      );
    }

    // Fresh read under the row locks: the root the update binds is the root
    // whose domain it inherits, not the pre-transaction read.
    const directoryRoot = await resolveDirectoryOwner(tx, input.directoryId);
    const newParent = lockedById.get(directoryRoot.id);
    if (!newParent || newParent.deleted_at) {
      throw directoryNotFound(input.directoryId);
    }
    if (
      'expectedParentOrganizationId' in input &&
      child.parent_organization_id !== input.expectedParentOrganizationId
    ) {
      return { updated: false, leftFamily: null };
    }
    if (
      input.requiredParentOrganizationId !== undefined &&
      newParent.id !== input.requiredParentOrganizationId
    ) {
      return { updated: false, leftFamily: null };
    }
    const lockedDomainRows = await tx
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(inArray(organization_sso_domains.organization_id, candidateOrganizationIds));
    await lockSsoDomainAuthorities(
      tx,
      lockedDomainRows.map(row => row.domain)
    );

    const [conflict] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(
        and(
          eq(organizations.directory_group_id, input.directoryGroupId),
          liveOrganization,
          ne(organizations.id, input.organizationId)
        )
      )
      .limit(1);
    if (conflict) {
      throw new DirectorySyncConflictError(
        'directory_group_already_bound',
        `Directory group ${input.directoryGroupId} is already bound to organization ${conflict.id}`
      );
    }

    const { rowCount } = await tx
      .update(organizations)
      .set({
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.markAdopted ? { directory_adopted_at: new Date().toISOString() } : {}),
        directory_id: input.directoryId,
        directory_group_id: input.directoryGroupId,
        directory_idp_id: input.directoryIdpId,
        parent_organization_id: newParent.id,
        anthropic_user_profile_id: newParent.anthropic_user_profile_id,
      })
      .where(eq(organizations.id, input.organizationId));
    let leftFamily: BindDirectorySubOrganizationResult['leftFamily'] = null;
    if (rowCount === 1 && child.parent_organization_id !== newParent.id) {
      // Bump the locked hierarchy, not just the pre-lock candidates: the locked
      // child's parent and the locked directory root are re-read under the locks,
      // so a parent or root that moved after the pre-lock read must still advance.
      const lockedOrganizationIds = [
        ...new Set(
          [
            child.id,
            child.parent_organization_id,
            newParent.id,
            ...lockedRows.map(row => row.id),
          ].filter((id): id is string => Boolean(id))
        ),
      ].sort();
      for (const id of lockedOrganizationIds) await advanceOrganizationAuthorityVersion(tx, id);
      await deleteGitHubReviewRepositoryAssignmentsForLeavingOrganization(input.organizationId, tx);
      leftFamily = {
        organizationId: input.organizationId,
        previousRootOrganizationId: child.parent_organization_id ?? input.organizationId,
      };
    }
    return { updated: rowCount === 1, leftFamily };
  });
  if (result.updated) invalidateOrganizationSsoPolicyCache(input.organizationId);
  return result;
}

/**
 * Remove an administrative directory-group binding from a sub-organization.
 *
 * The organization stays parented and keeps its memberships; only the bindings
 * that make directory sync authoritative for it are cleared. Under rule 19, a
 * sub-organization with no directory group binding is then no longer revoked
 * by directory events, which is the state an administrator asked for.
 */
export async function unbindDirectorySubOrganization(
  organizationId: string
): Promise<{ directoryGroupId: string | null; directoryIdpId: string | null } | null> {
  return db.transaction(async tx => {
    const [before] = await tx
      .select({
        parent_organization_id: organizations.parent_organization_id,
        deleted_at: organizations.deleted_at,
      })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    if (!before || before.deleted_at) return null;

    const candidateOrganizationIds = [
      ...new Set(
        [organizationId, before.parent_organization_id].filter((id): id is string => Boolean(id))
      ),
    ].sort();
    await lockOrganizationHierarchyMutations(tx, candidateOrganizationIds);

    const lockedRows = await tx
      .select({
        id: organizations.id,
        parent_organization_id: organizations.parent_organization_id,
        deleted_at: organizations.deleted_at,
        directory_group_id: organizations.directory_group_id,
        directory_idp_id: organizations.directory_idp_id,
      })
      .from(organizations)
      .where(inArray(organizations.id, candidateOrganizationIds))
      .orderBy(organizations.id)
      .for('update');
    const lockedById = new Map(lockedRows.map(row => [row.id, row]));
    const child = lockedById.get(organizationId);
    if (!child || child.deleted_at) return null;

    const lockedDomainRows = await tx
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(inArray(organization_sso_domains.organization_id, candidateOrganizationIds));
    await lockSsoDomainAuthorities(
      tx,
      lockedDomainRows.map(row => row.domain)
    );

    await tx
      .update(organizations)
      .set({
        directory_id: null,
        directory_group_id: null,
        directory_idp_id: null,
        directory_adopted_at: null,
      })
      .where(eq(organizations.id, organizationId));

    return {
      directoryGroupId: child.directory_group_id,
      directoryIdpId: child.directory_idp_id,
    };
  });
}

/**
 * Bind a WorkOS directory group to a sub-organization under the directory's
 * organization.
 *
 * A directory group maps to a sub-organization, not to Kilo's
 * `organization_groups` table — that holds model-access policies and is
 * unrelated to directory sync.
 *
 * Matching tries three signals in order. First the group id already bound to a
 * live organization, which is the strongest because it is the identifier the
 * directory itself assigned and survives renames. Then a unique live child of
 * the directory's organization, carrying no directory or group binding, whose
 * normalized name equals the group's. Then it creates a sub-organization.
 *
 * The name is the weakest of the three signals: it is not unique, an
 * administrator may have reused it, and a rename in either system breaks it.
 * So only an unbound direct child of the same directory-managed organization
 * can match — never one another directory or group already owns, which would
 * move a tenant's members elsewhere — and two or more candidates are a refusal
 * rather than a guess. An adopted child is marked `directory_adopted_at`, so a
 * later disconnect releases its binding instead of soft-deleting an
 * organization the customer created.
 */
export async function upsertDirectorySubOrganization(
  directoryGroupId: string,
  input: DirectorySubOrganizationUpsert
): Promise<DirectorySyncUpsertResult> {
  const existingRows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.directory_group_id, directoryGroupId), liveOrganization))
    .limit(1);

  const existing = existingRows.at(0);
  if (existing) {
    const [before] = await db
      .select({ parent_organization_id: organizations.parent_organization_id })
      .from(organizations)
      .where(eq(organizations.id, existing.id));

    const { updated, leftFamily } = await bindDirectorySubOrganization({
      organizationId: existing.id,
      directoryId: input.directoryId,
      directoryGroupId,
      directoryIdpId: input.directoryIdpId,
      name: input.name,
      expectedParentOrganizationId: before?.parent_organization_id ?? null,
    });
    if (leftFamily) {
      await disconnectLeavingFamilyReviewLinks(leftFamily);
    }
    if (!updated) {
      throw new DirectorySyncConflictError(
        'sub_organization_not_found',
        `No live sub-organization is bound to directory group ${directoryGroupId}`
      );
    }
    // A rebind can move the child to a different family root; best-effort, the backfill repairs it.
    await syncOrganizationStripeRootMetadata(existing.id);
    return { id: existing.id, created: false };
  }

  const root = await resolveDirectoryOwner(db, input.directoryId);
  const nameCandidates = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      and(
        eq(organizations.parent_organization_id, root.id),
        liveOrganization,
        isNull(organizations.directory_group_id),
        isNull(organizations.directory_id),
        sql`lower(btrim(${organizations.name})) = lower(btrim(${input.name}))`
      )
    )
    .limit(2);

  const nameMatch = nameCandidates.at(0);
  if (nameMatch) {
    if (nameCandidates.length > 1) {
      throw new DirectorySyncConflictError(
        'sub_organization_name_ambiguous',
        `Several unbound sub-organizations of organization ${root.id} match directory group name "${input.name}": ${nameCandidates.map(candidate => candidate.id).join(', ')}`
      );
    }
    const { updated, leftFamily } = await bindDirectorySubOrganization({
      organizationId: nameMatch.id,
      directoryId: input.directoryId,
      directoryGroupId,
      directoryIdpId: input.directoryIdpId,
      expectedParentOrganizationId: root.id,
      markAdopted: true,
    });
    if (leftFamily) {
      await disconnectLeavingFamilyReviewLinks(leftFamily);
    }
    if (!updated) {
      throw new DirectorySyncConflictError(
        'sub_organization_not_found',
        `Sub-organization ${nameMatch.id} changed while binding directory group ${directoryGroupId}`
      );
    }
    logExceptInTest('[scim] Adopted sub-organization by name for directory group', {
      organizationId: nameMatch.id,
      directoryGroupId,
      directoryId: input.directoryId,
    });
    return { id: nameMatch.id, created: false };
  }

  // Created already bound, in one statement. `createChildOrganization` commits
  // its own transaction and then provisions a Stripe customer outside it, so a
  // binding written afterwards would leave a live sub-organization carrying no
  // `directory_group_id` whenever that provisioning failed — invisible to the
  // lookup above, and duplicated by every retry. Passing the binding into the
  // insert means the row is either absent or fully bound, so a retry either
  // finds it above or creates it cleanly.
  const child = await createChildOrganization(input.name, {
    resolveParentId: async tx => (await resolveDirectoryOwner(tx, input.directoryId)).id,
    directoryBinding: {
      directory_id: input.directoryId,
      directory_group_id: directoryGroupId,
      directory_idp_id: input.directoryIdpId,
    },
  });

  return { id: child.id, created: true };
}

/**
 * Bind a WorkOS directory user to a Kilo user.
 *
 * Whether the address matches a pre-existing account (which is then taken over)
 * or binds to a freshly created one, it is accepted only when its domain equals
 * the Effective SSO policy domain of the directory's organization. Domain
 * capture is what establishes the enterprise's claim to the address, and the
 * identity provider has asserted that this person holds it, so a takeover is
 * converted to the SSO authority's WorkOS identity rather than refused or
 * duplicated. A non-matching domain is refused: an unverified domain is not the
 * enterprise's to claim. Every SCIM account is expected to be
 * domain-captured, so a refusal means the directory is pushing an address its
 * organization never proved it owns.
 *
 * Both paths go through `createOrUpdateUser` with `provider: 'workos'` and
 * `autoLinkToExistingUser`, which owns the whole settlement: for an existing
 * address it replaces the account's auth providers with the `workos` row and
 * rotates `web_session_pepper` in one transaction, so the prior holder keeps
 * neither a non-SSO login nor a live browser session (Authentication rules 1,
 * 2, and 7); for a new address it owns the Stripe customer, the
 * normalized-email dedup, the soft-delete fence, and the compensating Stripe
 * delete when any of those reject.
 *
 * See `.specs/organization-sso.md`, Directory Sync rule 13.
 */
export async function upsertDirectoryUser(
  externalId: string,
  input: DirectoryUserUpsert
): Promise<DirectorySyncUpsertResult> {
  const byExternalId = await db
    .select({
      id: kilocode_users.id,
      email: kilocode_users.google_user_email,
      name: kilocode_users.google_user_name,
      displayNameEditedAt: kilocode_users.display_name_edited_at,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.external_id, externalId))
    .limit(1);

  const bound = byExternalId.at(0);
  if (bound) {
    await applyDirectoryUserChanges(bound, externalId, input);
    return { id: bound.id, created: false };
  }

  // `findUserByNormalizedEmail` matches case variants, `+` aliases, and legacy
  // rows whose `normalized_email` is null, so it resolves the mailbox rather
  // than one spelling of it.
  const existing = await findUserByNormalizedEmail(input.email);

  // Domain capture establishes the enterprise's claim to the address, so the
  // gate runs before any binding: refusing it on the takeover path alone would
  // let the same uncaptured address mint a new account instead. An address
  // change cannot reach this point with an unbound account — it went through
  // `applyDirectoryUserChanges` or this gate on its first bind.
  //
  // It runs first among the address rules, before the rebind refusal below, as
  // it already did: the domain assertion is the requirement every address must
  // meet, so it answers before any rule that is scoped to one address.
  const proof = await assertDirectoryOwnsEmailDomain(input.directoryId, input.email);
  const displayName = [input.firstName, input.lastName].filter(Boolean).join(' ').trim();

  if (existing) {
    // One account, one directory user. Overwriting would silently drop the
    // first binding, and events for that identifier would then resolve to no
    // user — which the removal routes now report as converged, so it would fail
    // silently rather than conflict.
    if (existing.external_id !== null && existing.external_id !== externalId) {
      throw new DirectorySyncConflictError(
        'account_bound_to_other_directory_user',
        `A Kilo account for this address is already bound to directory user ${existing.external_id}`
      );
    }
    if (await requiresWebAuthorityHold(existing.id)) throw new WebAuthorityHoldUnavailable();
  }

  // Only resolve the live WorkOS SSO connection when UTS account copy is active on an existing
  // account: with copy off, no `workos-relink` is emitted to UTS and avoiding a network call
  // prevents a WorkOS outage from stalling the shared SCIM cursor.
  const copyEnabled = webAccountCopyEnabled();
  const connectionId =
    existing && copyEnabled
      ? await resolveDirectoryWorkosConnectionId(proof.ownerId, proof.emailDomain)
      : undefined;
  if (existing && copyEnabled && connectionId === undefined) {
    throw new DirectorySyncConflictError(
      'domain_not_captured',
      `Directory ${input.directoryId} has no single active WorkOS SSO connection verified for ${proof.emailDomain}`
    );
  }

  if (existing && proof.externalOrgId !== null) {
    const precomputedHmac = await precomputeDeletionEmailHmac(existing.google_user_email);
    const fastBind = await db.transaction(async tx => {
      const [locked] = await tx
        .select({
          id: kilocode_users.id,
          google_user_email: kilocode_users.google_user_email,
          external_id: kilocode_users.external_id,
          blocked_at: kilocode_users.blocked_at,
          blocked_reason: kilocode_users.blocked_reason,
          account_deletion_requested_at: kilocode_users.account_deletion_requested_at,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, existing.id))
        .for('update');
      if (!locked) return { kind: 'fallthrough' } as const;
      if (locked.external_id !== null && locked.external_id !== externalId) {
        return { kind: 'bound_other', other: locked.external_id } as const;
      }
      const existingProviders = await tx
        .select({
          provider: user_auth_provider.provider,
          uts_import_proof: user_auth_provider.uts_import_proof,
        })
        .from(user_auth_provider)
        .where(eq(user_auth_provider.kilo_user_id, locked.id));

      // Only take the fast path when every sign-in method is already a WorkOS SSO credential
      // proven for THIS organization (and live connection when UTS copy is active). Otherwise
      // fall through to `createOrUpdateUser` so Rule 13 replaces foreign/non-SSO methods.
      const verifiedSameTenantWorkos =
        existingProviders.length > 0 &&
        existingProviders.every(row => {
          if (row.provider !== 'workos') return false;
          const parsed = utsAuthMethodProofSchema.safeParse(row.uts_import_proof);
          if (!parsed.success || parsed.data.provider !== 'workos') return false;
          if (parsed.data.workosOrganizationId !== proof.externalOrgId) return false;
          if (connectionId !== undefined && parsed.data.workosConnectionId !== connectionId) {
            return false;
          }
          return true;
        });
      if (!verifiedSameTenantWorkos) return { kind: 'fallthrough' } as const;

      if (isBlockedAccount(locked)) return { kind: 'refused', reason: 'BLOCKED' } as const;
      const fence = await deletionFenceVerdict({
        email: locked.google_user_email,
        userId: locked.id,
        executor: tx,
        precomputed: precomputedHmac,
      });
      if (fence === 'unavailable')
        return { kind: 'refused', reason: 'SIGNUP-UNAVAILABLE' } as const;
      if (fence === 'active') return { kind: 'refused', reason: 'BLOCKED' } as const;
      const quarantine = await readMailboxProofQuarantine(tx, locked.id);
      if (quarantine?.quarantined) return { kind: 'refused', reason: 'BLOCKED' } as const;

      await tx
        .update(kilocode_users)
        .set({
          external_id: externalId,
          ...(displayName !== ''
            ? {
                google_user_name: sql`CASE WHEN ${kilocode_users.display_name_edited_at} IS NULL THEN ${displayName} ELSE ${kilocode_users.google_user_name} END`,
              }
            : {}),
        })
        .where(
          and(
            eq(kilocode_users.id, locked.id),
            or(isNull(kilocode_users.external_id), eq(kilocode_users.external_id, externalId))
          )
        );
      return { kind: 'bound' } as const;
    });

    if (fastBind.kind === 'bound_other') {
      throw new DirectorySyncConflictError(
        'account_bound_to_other_directory_user',
        `A Kilo account for this address is already bound to directory user ${fastBind.other}`
      );
    }
    if (fastBind.kind === 'refused') {
      if (fastBind.reason === 'SIGNUP-UNAVAILABLE') {
        throw new DirectoryUserProvisioningUnavailableError(
          `Could not provision directory user: ${fastBind.reason}`
        );
      }
      throw new DirectorySyncConflictError(
        'user_provisioning_refused',
        `Could not provision directory user: ${fastBind.reason}`
      );
    }
    if (fastBind.kind === 'bound') {
      return { id: existing.id, created: false };
    }
  }

  // The address is the one the gate resolved, in the spelling the row stores.
  // `createOrUpdateUser` links an existing WorkOS account only on a match that
  // ignores case alone, so passing the event's spelling of an alias would miss
  // the row, fall through to the insert, and either be rejected by the
  // normalized-email dedup or create a second account for the same mailbox.
  const settlementEmail = existing?.google_user_email ?? input.email;

  const result = await createOrUpdateUser(
    {
      google_user_email: settlementEmail,
      google_user_name: displayName === '' ? settlementEmail : displayName,
      google_user_image_url: '',
      hosted_domain: null,
      // Keyed on the WorkOS directory user id, never on `idp_id`.
      //
      // `createOrUpdateUser` resolves an account by `(provider,
      // provider_account_id)` before it looks at the address, so the key has to
      // be unique per person. `idp_id` is assigned by the customer's identity
      // provider and is short and numeric in WorkOS's own examples, so two
      // directories can deliver the same one: keying on it made a second
      // directory user resolve to the first person's account and silently take
      // their `external_id`, before the domain gate or the rebind refusal could
      // run. The directory user id is WorkOS-scoped and is the identifier this
      // route is already keyed on.
      //
      // It is not the id interactive SSO stores either — that is the WorkOS
      // profile id (`prof_…`) from `account.providerAccountId`. Neither is, so
      // this row cannot be the one a sign-in matches. It does not need to be:
      // a verified SSO callback passes `autoLinkToExistingUser`, matches the
      // account by address, and replaces this row with the `prof_…` one
      // (`user/index.ts:571-574`, "WorkOS profile IDs can change when an
      // organization's SSO connection is recreated").
      provider: 'workos',
      provider_account_id: externalId,
      ...(connectionId !== undefined ? { connection_id: connectionId } : {}),
    },
    undefined,
    // The directory asserted this identity, which is the proof that authorizes
    // linking the address to its WorkOS account.
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    // No end user and no client IP: Bouncer admission cannot run here and does
    // not apply. In production the caller sends only an STS `web:scim.sync`
    // token; outside production the receiver also admits the shared secret.
    // An administrator connected the directory.
    { skipSignupAdmission: true }
  );

  if (!result.success) {
    if (result.error === 'SIGNUP-UNAVAILABLE' || result.error === 'SIGNUP-RATE-LIMITED') {
      throw new DirectoryUserProvisioningUnavailableError(
        `Could not provision directory user: ${result.error}`
      );
    }
    // A concurrent signup can insert the address between the lookup above and
    // the dedup check, and the account-copy mirror can lag behind a fresh row.
    // Retrying finds the account and settles it through the takeover path, so
    // this collision stays retryable rather than parking the event.
    if (result.error === 'EMAIL-ALREADY-USED') {
      throw new DirectorySyncConflictError(
        'user_provisioning_failed',
        `Could not provision directory user: ${result.error}`
      );
    }
    throw new DirectorySyncConflictError(
      'user_provisioning_refused',
      `Could not provision directory user: ${result.error}`
    );
  }

  await db
    .update(kilocode_users)
    .set({ external_id: externalId })
    .where(eq(kilocode_users.id, result.user.id));

  return { id: result.user.id, created: result.isNew };
}

/**
 * Applies a `dsync.user.updated` to an already-bound account.
 *
 * Without this the route is a no-op that reports success: a renamed or
 * re-addressed directory user keeps the attributes it was provisioned with,
 * and a stale address desynchronizes the address-based matching that SSO
 * sign-in and the takeover gate both rely on.
 *
 * An address change is a takeover in its own right — it moves the account onto
 * a new mailbox — so it carries the same protections as a first bind:
 *
 * - the organization must have captured the new domain, and no other account
 *   may already hold the address;
 * - `web_session_pepper` is rotated, because the sessions issued before the
 *   move were issued to the previous holder of that mailbox. An identity
 *   provider that recycles an address to a different person would otherwise
 *   leave the previous holder authenticated against the moved account
 *   (`isWebSessionCurrent` compares exactly this column);
 * - `user_auth_provider.email` is moved too. It is a separate source for
 *   address lookups — `getEmailAccountCandidates` matches on it — so leaving it
 *   behind keeps the old address resolving to this account.
 *
 * `normalized_email` is written because `findUserByNormalizedEmail` and the
 * signup dedup read it rather than `google_user_email`, and `email_domain`
 * through `extractEmailDomain`, which is the registrable domain the insert path
 * stores — the full host would skew the abuse grouping that reads the column.
 */
async function applyDirectoryUserChanges(
  bound: {
    id: string;
    email: string;
    name: string | null;
    displayNameEditedAt: string | null;
  },
  externalId: string,
  input: DirectoryUserUpsert
): Promise<void> {
  const displayName = [input.firstName, input.lastName].filter(Boolean).join(' ').trim();
  const nextDisplayName =
    bound.displayNameEditedAt === null && displayName !== '' && displayName !== bound.name
      ? displayName
      : null;
  const mailboxChanges: Partial<typeof kilocode_users.$inferInsert> = {};
  let movedMailbox = false;
  let held = false;
  let proof: DirectoryMailboxProof | undefined;

  // Case-insensitive: the stored spelling is authoritative, so a change that
  // only differs in case is not a move to a different mailbox.
  if (input.email.toLowerCase() !== bound.email.toLowerCase()) {
    held = await requiresWebAuthorityHold(bound.id);
    proof = await assertDirectoryOwnsEmailDomain(input.directoryId, input.email, held);

    movedMailbox = true;
    mailboxChanges.google_user_email = input.email;
    mailboxChanges.normalized_email = normalizeEmail(input.email);
    mailboxChanges.email_domain = extractEmailDomain(input.email);
    mailboxChanges.web_session_pepper = randomUUID();
  }

  if (!movedMailbox && nextDisplayName === null) return;

  const effect = movedMailbox
    ? primaryEmailAuthorityEvent(input.email, 'system:scim-mailbox-move')
    : undefined;
  const endSessions =
    effect && webAccountCopyEnabled()
      ? ({
          kind: 'end-browser-sessions',
          body: { actor: 'system:scim-mailbox-move', reason: 'scim_mailbox_move' },
        } as const)
      : undefined;
  const apply = async (
    tx: DrizzleTransaction,
    capture = true,
    targetDisplayName: string | null = nextDisplayName
  ) => {
    if (!movedMailbox) {
      if (targetDisplayName === null) return false;
      const updated = await tx
        .update(kilocode_users)
        .set({ google_user_name: targetDisplayName })
        .where(and(eq(kilocode_users.id, bound.id), isNull(kilocode_users.display_name_edited_at)));
      return updated.rowCount === 1;
    }

    const updated = await tx
      .update(kilocode_users)
      .set({
        ...mailboxChanges,
        ...(targetDisplayName !== null
          ? {
              google_user_name: sql<string>`case when ${kilocode_users.display_name_edited_at} is null then ${targetDisplayName} else ${kilocode_users.google_user_name} end`,
            }
          : {}),
      })
      .where(eq(kilocode_users.id, bound.id));

    if (effect && updated.rowCount === 1) {
      await tx
        .update(user_auth_provider)
        .set({ email: input.email })
        .where(
          and(
            eq(user_auth_provider.kilo_user_id, bound.id),
            eq(user_auth_provider.provider, 'workos')
          )
        );
      if (capture) await enqueueUserAuthority(tx, bound.id, endSessions, effect);
    }
    return updated.rowCount === 1;
  };
  if (!effect) {
    await db.transaction(apply);
    return;
  }
  if (!held) {
    await withWebAuthorityWriter(async tx => {
      await assertPrimaryMailboxAvailable(tx, bound.id, input.email);
      return apply(tx);
    });
    return;
  }

  const effects = endSessions ? [endSessions, effect] : [effect];
  let heldDisplayName: string | null = null;
  const result = await runHeldWebAuthorityMutation({
    subject: bound.id,
    async plan(tx) {
      const [ownerRow] = await tx
        .select({
          id: organizations.id,
          externalOrgId: organizations.external_org_id,
        })
        .from(organizations)
        .where(directoryOwner(input.directoryId))
        .for('update');
      if (!ownerRow || !proof) throw new WebAuthorityHoldUnavailable();
      const ownerDomains = (
        await tx
          .select({ domain: organization_sso_domains.domain })
          .from(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, ownerRow.id))
          .orderBy(organization_sso_domains.domain)
      ).map(row => row.domain);
      const owner = { ...ownerRow, domain: ownerDomains[0] ?? null };
      await lockSsoDomainAuthorities(tx, [
        ...ownerDomains,
        getLowerDomainFromEmail(bound.email),
        getLowerDomainFromEmail(input.email),
      ]);
      // Bind the owner, provider mapping, domain proof and destination
      // conflict to the plan, so a domain cleared or rebound after the proof
      // was accepted cannot authorize this move.
      await assertDirectoryMailboxProof(tx, proof, owner, bound.id, input.email);
      const [current] = await tx
        .select({
          email: kilocode_users.google_user_email,
          name: kilocode_users.google_user_name,
          displayNameEditedAt: kilocode_users.display_name_edited_at,
        })
        .from(kilocode_users)
        .where(and(eq(kilocode_users.id, bound.id), eq(kilocode_users.external_id, externalId)))
        .for('update');
      if (!current || current.email !== bound.email) throw new WebAuthorityHoldUnavailable();
      const plannedDisplayName =
        current.displayNameEditedAt === null && displayName !== '' && displayName !== current.name
          ? displayName
          : null;
      heldDisplayName = plannedDisplayName;
      return {
        mutation: [
          'scim-mailbox-move',
          owner.id,
          owner.domain,
          owner.externalOrgId,
          proof.authorityDigest ?? null,
          externalId,
          bound.email,
          input.email,
          displayName,
        ],
        effects,
      };
    },
    async apply(tx) {
      const changed = await apply(tx, false, heldDisplayName);
      return { value: changed, effects: changed ? effects : [] };
    },
  });
  if (!result) throw new WebAuthorityHoldUnavailable();
}

/**
 * Refuses unless the directory's organization has proven it owns the
 * address's domain. Ownership is what authorizes binding the address at all:
 * the gate runs whether the address matches a pre-existing account or would
 * create a new one, so a directory can neither take over nor mint an account
 * at a domain it does not own. The refusal names that domain, never the
 * address.
 *
 * Two domains satisfy it. One of the organization's own SSO domains, which
 * decides the Effective SSO policy and is checked first because it needs no
 * network call. Failing that, any domain the WorkOS organization has verified
 * — an enterprise commonly runs several mail domains through one directory,
 * and an organization may claim several of them as SSO domains under Policy
 * Resolution rules 4 and 6, so neither a single policy domain nor the
 * identity provider's verified set alone is enough.
 *
 * A verified domain is the bar: WorkOS marks a domain `verified` whether it
 * was proven by a DNS record or by a dashboard tick. See
 * `directory-verified-domains.ts`.
 *
 * The policy is read from the directory's organization rather than the
 * address: resolving an authority from the domain alone would let any
 * organization that captured a domain take over addresses belonging to a
 * different organization's directory. A misconfigured policy — ambiguous
 * domain, or a child carrying its own — fails closed, under Policy Resolution
 * rule 7.
 *
 * Not every refusal is terminal, and the difference decides whether the event
 * is parked or retried. A directory with no live organization has simply not
 * been activated yet, which is the arrival-order gap `directory_not_found`
 * names everywhere else: since this gate runs on every bind rather than only
 * a takeover, reporting it as `domain_not_captured` would park every
 * `dsync.user.created` that overtook its `dsync.activated`. An unverified
 * domain is a real refusal only an administrator clears. An unreachable
 * WorkOS is neither, and holds the cursor instead.
 */
async function resolveDirectoryWorkosConnectionId(
  ownerId: string,
  emailDomain: string
): Promise<string | undefined> {
  const live = await lookupLiveSso(ownerId, 1);
  if (live.status !== 'ok') return undefined;
  if (live.authority.connectionIds.length !== 1) return undefined;
  const normalizedDomain = normalizeSsoDomain(emailDomain);
  if (normalizedDomain === null) return undefined;
  if (
    !live.authority.verifiedDomains.some(
      domain => (normalizeSsoDomain(domain) ?? domain) === normalizedDomain
    )
  ) {
    return undefined;
  }
  return live.authority.connectionIds[0];
}

async function assertDirectoryOwnsEmailDomain(
  directoryId: string,
  email: string,
  requireStable = false
): Promise<DirectoryMailboxProof> {
  const emailDomain = getLowerDomainFromEmail(email);

  const refuse = (code: DirectorySyncConflictCode, reason: string): never => {
    // The refused bind is the auditable event: it names a directory pushing an
    // address its organization never proved it owns.
    console.warn('[scim] Refused a directory address bind', {
      directoryId,
      emailDomain,
      code,
      reason,
    });
    // The domain, not the address: this message is returned in the 409 body and
    // logged again by `directorySyncErrorResponse`, and the directory id plus
    // the reason are what an operator acts on.
    throw new DirectorySyncConflictError(
      code,
      `Directory ${directoryId} has not verified the domain ${emailDomain}: ${reason}`
    );
  };

  // `getLowerDomainFromEmail` answers null for an address carrying no `@`.
  // The request schema's `.email()` rejects those before this runs, so
  // reaching here means the two disagree — refuse rather than compare a null
  // against the verified set and admit the bind by accident.
  if (emailDomain === null) {
    return refuse('domain_not_captured', 'the address carries no domain');
  }
  const normalizedEmailDomain = normalizeSsoDomain(emailDomain) ?? emailDomain;

  const ownerRows = await db
    .select({ id: organizations.id, externalOrgId: organizations.external_org_id })
    .from(organizations)
    .where(directoryOwner(directoryId))
    .limit(1);

  const owner = ownerRows.at(0);
  if (!owner) {
    // Retryable: `dsync.activated` may still be behind the cursor.
    return refuse(
      'directory_not_found',
      `no live organization is bound to directory ${directoryId}`
    );
  }

  const authorityDigest = requireStable
    ? await organizationAuthorityDigest(db, owner.id, owner.externalOrgId)
    : undefined;
  const policy = await resolveEffectiveOrganizationSsoPolicy(owner.id);
  if (policy.status === 'misconfigured') {
    // Fails closed even though a verified domain might match: an ambiguous
    // or nested policy means we cannot say which authority owns the address.
    return refuse(
      'domain_not_captured',
      `the organization's SSO policy is misconfigured (${policy.reason})`
    );
  }

  // The SSO domain, when there is one, needs no network call.
  if (policy.status === 'required' && policy.domains.includes(normalizedEmailDomain)) {
    return {
      ownerId: owner.id,
      ownerDomain: policy.domains[0] ?? null,
      authorityDigest,
      externalOrgId: owner.externalOrgId,
      verifiedDomains: [],
      emailDomain: normalizedEmailDomain,
    };
  }
  if (requireStable) {
    throw new DirectorySyncConflictError(
      'held_mailbox_requires_captured_domain',
      `Directory ${directoryId} must capture ${emailDomain} before moving an enrolled mailbox`
    );
  }

  // Otherwise the address is allowed only by a verified organization domain,
  // and without `external_org_id` there is nothing to ask WorkOS about.
  //
  // Terminal, not retryable: the organization is already bound to this
  // directory, and `upsertDirectoryOrganization` returns an already-bound
  // owner as-is without repairing a missing `external_org_id`, so no later
  // event supplies one. Reporting `directory_not_found` would borrow the
  // not-yet-activated meaning and make the Worker hold the one shared cursor
  // for its full conflict budget before parking — an hour of every other
  // tenant's events waiting on a condition that cannot clear.
  if (owner.externalOrgId === null) {
    return refuse(
      'domain_not_captured',
      `organization ${owner.id} carries no WorkOS organization id, so no domain can be verified`
    );
  }

  let verified: string[];
  try {
    verified = await listVerifiedDomains(owner.externalOrgId);
  } catch (error) {
    // A WorkOS organization that does not exist is a completed answer, so it
    // refuses terminally and the event parks. Retrying cannot conjure one, and
    // holding instead would stall the single shared cursor for every other
    // directory (rule 7).
    if (error instanceof VerifiedDomainOwnerMissingError) {
      return refuse(
        'domain_not_captured',
        `the organization's WorkOS record ${owner.externalOrgId} no longer exists, so no domain can be verified`
      );
    }

    // Anything else means WorkOS could not be asked, so whether this address
    // is allowed is still unknown. Rethrown so the route answers 500 and the
    // caller holds its cursor, rather than parking a bind that may be valid.
    throw error instanceof VerifiedDomainLookupError
      ? error
      : new VerifiedDomainLookupError(String(error));
  }

  const verifiedDomains = verified.map(
    domain => normalizeSsoDomain(domain) ?? domain.trim().toLowerCase()
  );
  if (verifiedDomains.includes(normalizedEmailDomain)) {
    return {
      ownerId: owner.id,
      ownerDomain: policy.status === 'required' ? (policy.domains[0] ?? null) : null,
      authorityDigest,
      externalOrgId: owner.externalOrgId,
      verifiedDomains,
      emailDomain: normalizedEmailDomain,
    };
  }

  return refuse(
    'domain_not_captured',
    verified.length === 0
      ? 'the organization has no verified domain'
      : `the organization's verified domains are ${verified.join(', ')}`
  );
}

/**
 * The exact evidence a directory mailbox bind was authorized by: the live
 * directory root, the provider mapping, and the domain proof that admitted the
 * address. The held plan revalidates it under the writer locks before applying.
 */
export type DirectoryMailboxProof = {
  ownerId: string;
  ownerDomain: string | null;
  externalOrgId: string | null;
  verifiedDomains: readonly string[];
  /** The SSO facts at proof time, revalidated under the writer locks. */
  authorityDigest?: string;
  emailDomain: string;
};

/**
 * Revalidates a proof against the owner row the plan has locked, and rechecks
 * the destination mailbox conflict under that lock. A domain cleared, rebound,
 * or provider mapping replaced after the proof was accepted refuses the move
 * instead of binding the stale authorization to the new state.
 */
export async function assertDirectoryMailboxProof(
  tx: DrizzleTransaction,
  proof: DirectoryMailboxProof,
  lockedOwner: { id: string; domain: string | null; externalOrgId: string | null },
  subject: string,
  email: string
): Promise<void> {
  const emailDomain = getLowerDomainFromEmail(email);
  const normalizedEmailDomain =
    emailDomain === null ? null : (normalizeSsoDomain(emailDomain) ?? emailDomain);
  const proofEmailDomain = normalizeSsoDomain(proof.emailDomain) ?? proof.emailDomain;
  const proofOwnerDomain =
    proof.ownerDomain === null
      ? null
      : (normalizeSsoDomain(proof.ownerDomain) ?? proof.ownerDomain);
  const lockedOwnerDomain =
    lockedOwner.domain === null
      ? null
      : (normalizeSsoDomain(lockedOwner.domain) ?? lockedOwner.domain);
  if (
    lockedOwner.id !== proof.ownerId ||
    lockedOwnerDomain !== proofOwnerDomain ||
    lockedOwner.externalOrgId !== proof.externalOrgId ||
    normalizedEmailDomain !== proofEmailDomain ||
    !(
      proof.verifiedDomains.some(
        domain => (normalizeSsoDomain(domain) ?? domain) === proofEmailDomain
      ) || proofOwnerDomain === proofEmailDomain
    )
  ) {
    throw new WebAuthorityHoldUnavailable();
  }
  if (proof.authorityDigest !== undefined) {
    const digest = await organizationAuthorityDigest(tx, lockedOwner.id, lockedOwner.externalOrgId);
    if (digest !== proof.authorityDigest) throw new WebAuthorityHoldUnavailable();
  }
  await assertPrimaryMailboxAvailable(tx, subject, email);
}

async function assertPrimaryMailboxAvailable(
  tx: DrizzleTransaction,
  subject: string,
  email: string
) {
  if (await lockAndFindConflictingPrimaryMailbox(tx, email, normalizeEmail(email), subject)) {
    throw new DirectorySyncConflictError(
      'address_held_by_another_account',
      `Cannot move directory user ${subject} to an address another Kilo account already holds`
    );
  }
}

type DirectoryMembershipGroup = {
  id: string;
  parent: string | null;
  directoryId: string | null;
};

/**
 * The live directory-bound sub-organization for a group, after verifying that
 * any parent it names is the live, unparented owner of its directory.
 *
 * A sub-organization can be reparented by an administrator while keeping its
 * directory binding. Trusting `parent_organization_id` alone would let one
 * tenant's directory events write to the unrelated organization that now holds
 * the child, so a mismatched parent is a terminal conflict instead.
 */
async function findDirectoryGroupForMembership(
  directoryGroupId: string
): Promise<DirectoryMembershipGroup | null> {
  const [group] = await db
    .select({
      id: organizations.id,
      parent: organizations.parent_organization_id,
      directoryId: organizations.directory_id,
    })
    .from(organizations)
    .where(and(eq(organizations.directory_group_id, directoryGroupId), liveOrganization))
    .limit(1);
  if (!group) return null;

  if (group.parent !== null) {
    const [parent] =
      group.directoryId === null
        ? []
        : await db
            .select({ id: organizations.id })
            .from(organizations)
            .where(and(eq(organizations.id, group.parent), directoryOwner(group.directoryId)))
            .limit(1);
    if (!parent) {
      throw new DirectorySyncConflictError(
        'sub_organization_bound_to_other_directory',
        `Organization ${group.id} is parented to an organization that does not own its directory`
      );
    }
  }

  return group;
}

/**
 * Add a directory user to the sub-organization its group maps to, and to that
 * sub-organization's parent.
 *
 * Membership in the parent is what grants access to the directory's
 * organization at all; the sub-organization membership is the group itself.
 *
 * A removal tombstone is cleared rather than respected. For a
 * directory-managed organization the identity provider is authoritative, so an
 * earlier Kilo-side removal does not outlive the directory's view. The result
 * reports when this happened, because it reverses a deliberate action.
 */
export async function addDirectoryMembership(
  input: DirectoryMembership
): Promise<DirectoryMembershipResult> {
  const group = await findDirectoryGroupForMembership(input.directoryGroupId);
  if (!group) {
    throw new DirectorySyncConflictError(
      'sub_organization_not_found',
      `No live sub-organization is bound to directory group ${input.directoryGroupId}`
    );
  }

  const userRows = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(eq(kilocode_users.external_id, input.externalId))
    .limit(1);

  const user = userRows.at(0);
  if (!user) {
    throw new DirectorySyncConflictError(
      'user_not_found',
      `No user is bound to directory user ${input.externalId}`
    );
  }

  const targets = group.parent === null ? [group.id] : [group.parent, group.id];

  const cleared = await db
    .delete(organization_membership_removals)
    .where(
      and(
        inArray(organization_membership_removals.organization_id, targets),
        eq(organization_membership_removals.kilo_user_id, user.id)
      )
    );

  let created = false;
  try {
    for (const organizationId of targets) {
      const added = await addUserToOrganization(organizationId, user.id, 'member');
      created = created || added;
    }
  } catch (error) {
    if (
      error instanceof OrganizationSsoDomainMismatchError ||
      error instanceof OrganizationSsoMisconfiguredError
    ) {
      throw new DirectorySyncConflictError('domain_not_captured', error.message);
    }
    throw error;
  }

  return {
    organizationId: group.id,
    parentOrganizationId: group.parent,
    kiloUserId: user.id,
    created,
    clearedRemovalTombstone: (cleared.rowCount ?? 0) > 0,
  };
}

/**
 * Remove a directory user from the sub-organization its group maps to, and from
 * its parent once no directory group under that parent remains.
 *
 * Leaving one of several groups keeps the parent membership: the user may
 * belong to sibling groups, and the parent is what grants access to the
 * enterprise at all. Leaving the *last* one does not. Group membership is the
 * identity provider's statement that the user belongs to the enterprise, so
 * once the identity provider makes no such statement the enterprise membership
 * goes too — otherwise a user removed from every group, or deleted from the
 * directory entirely, keeps access to the organization's seats and data.
 *
 * The parent revocation applies only to a directory-provisioned account, one
 * carrying an `external_id`. A membership an administrator created, or one
 * ordinary SSO sign-in provisioned, is not the directory's to revoke.
 *
 * Converges rather than conflicting. An unknown group or user means there is no
 * membership to revoke, which is the state the event asks for, so it reports
 * `removed: false` instead of throwing. The alternative would be provisioning
 * the group and user first — which creates a Kilo account for a user who is
 * leaving the directory — or holding the Worker's cursor on a 409 waiting for
 * an add that may never arrive.
 *
 * `removeUserFromOrganization` hard-deletes the membership and writes the
 * tombstone, which is the repo's removal protocol, and also cascades away the
 * user's model-access group assignments in that organization.
 */
export async function removeDirectoryMembership(
  input: DirectoryMembership
): Promise<DirectoryMembershipRemovalResult> {
  const group = await findDirectoryGroupForMembership(input.directoryGroupId);
  if (!group) {
    return {
      organizationId: null,
      parentOrganizationId: null,
      kiloUserId: null,
      removed: false,
      revokedParentMembership: false,
    };
  }

  const userRows = await db
    .select({ id: kilocode_users.id, externalId: kilocode_users.external_id })
    .from(kilocode_users)
    .where(eq(kilocode_users.external_id, input.externalId))
    .limit(1);

  const user = userRows.at(0);
  if (!user) {
    return {
      organizationId: group.id,
      parentOrganizationId: group.parent,
      kiloUserId: null,
      removed: false,
      revokedParentMembership: false,
    };
  }

  // `removedBy` is left undefined: the actor is the identity provider, and the
  // column holds a Kilo user id, so there is no honest value. The helper falls
  // back to the removed user's own id for the group-policy revision bump, and
  // the tombstone records `removed_by` as null — which is what "not removed by
  // a Kilo user" should look like.
  let rowCount: number;
  let revokedParentMembership = false;
  try {
    ({ rowCount } = await removeUserFromOrganization(group.id, user.id));
    if (group.parent !== null && group.directoryId !== null) {
      revokedParentMembership = await revokeParentWhenLastGroupLeft(
        group.parent,
        group.directoryId,
        user.id,
        [group.id]
      );
    }
  } catch (error) {
    if (error instanceof OrganizationMembershipRemovalLimitError) {
      throw membershipRemovalLimitConflict();
    }
    throw error;
  }

  return {
    organizationId: group.id,
    parentOrganizationId: group.parent,
    kiloUserId: user.id,
    // A replayed removal finds no membership and reports no change, which is
    // what makes the route idempotent.
    removed: rowCount > 0,
    revokedParentMembership,
  };
}

/**
 * Removes the parent membership when the user holds no remaining directory
 * group under it.
 *
 * Only directory groups count. A sub-organization the customer created under
 * the same parent is not the identity provider's statement about enterprise
 * membership, so a membership there does not keep the parent access alive.
 *
 * Idempotent: with the membership already gone `removeUserFromOrganization`
 * reports no rows and this answers false.
 */
async function revokeParentWhenLastGroupLeft(
  parentOrganizationId: string,
  directoryId: string,
  kiloUserId: string,
  excludeChildOrganizationIds: readonly string[]
): Promise<boolean> {
  const remaining = await db
    .select({ id: organizations.id })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.id)
    )
    .where(
      and(
        eq(organizations.parent_organization_id, parentOrganizationId),
        eq(organizations.directory_id, directoryId),
        isNotNull(organizations.directory_group_id),
        liveOrganization,
        eq(organization_memberships.kilo_user_id, kiloUserId)
      )
    )
    .limit(1);

  if (remaining.length > 0) return false;

  const { rowCount } = await removeUserFromOrganization(
    parentOrganizationId,
    kiloUserId,
    undefined,
    undefined,
    false,
    { excludeChildOrganizationIds }
  );
  return rowCount > 0;
}

const REVOCATION_CLEANUP_CONCURRENCY = 8;

type RemovedDirectoryMembership = {
  organizationId: string;
  destroyedInstances: readonly RemovedMemberInstance[];
  revokedOrganizationIds?: readonly string[];
};

/**
 * Revoke every membership the account bound to a directory user holds under
 * `input.directoryId`.
 *
 * Applied for `dsync.user.deleted` and for a `dsync.user.updated` that reports
 * the user `inactive` — most identity providers soft-delete, so `inactive` is
 * the common offboarding signal and ignoring it would leave a departed user
 * holding the organization's seats and data.
 *
 * The account is never deleted or anonymized (Directory Sync rule 10): the
 * memberships are the directory's to revoke, the account is not.
 * `softDeleteUser` would anonymize it, rotate its credentials, and refuse
 * outright on a live subscription, none of which a directory event authorizes.
 *
 * Only that directory's organizations. An account bound to this directory may
 * also hold a membership under another one — an administrator add, a seat
 * assignment, and an invitation all write a membership without consulting
 * `directory_id`, so nothing stops it — and revoking that would delete another
 * tenant's membership and fence the user out of it with a removal tombstone.
 *
 * Each group membership goes through `removeUserFromOrganization`, so the
 * removal tombstone and the model-access group cascade behave exactly as they
 * do for a single `dsync.group.user_removed`. The deletions share one
 * transaction, so a user in many groups is revoked within the caller's request
 * budget rather than paying a transaction and a session-invalidation round trip
 * per group; the invalidation runs once per organization after commit.
 *
 * The rule-4 parent test then runs over two sets of candidate parents:
 *
 * - the parents of the groups just left, and
 * - this directory's own organization — its live unparented row — when the user
 *   holds a membership in it.
 *
 * The second set is load-bearing, not defensive. A user whose groups were
 * deleted before they were — a disbanded group, or a `dsync.group.deleted`
 * that arrived first — holds no group membership at all, only the parent one.
 * With the first set alone that user would keep their membership in the
 * enterprise organization after being deleted from the directory, which is
 * precisely the access rule 4 exists to revoke.
 *
 * Converges like the single removal: an `externalId` no account is bound to has
 * nothing to revoke, which is the state the event asserts, so it reports a null
 * user rather than conflicting. `revokedOrganizationIds` lists only the
 * organizations a row was actually deleted from, so a replay reports an empty
 * list.
 */
export async function revokeAllDirectoryMemberships(
  externalId: string,
  input: DirectoryUserRevokeAll
): Promise<DirectoryMembershipRevokeAllResult> {
  const userRows = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(eq(kilocode_users.external_id, externalId))
    .limit(1);

  const user = userRows.at(0);
  // No bound account means there is nothing to revoke, which is the state the
  // event asks for. Provisioning one for a departing user would be absurd, and
  // a 409 would hold the cursor for an add that may never arrive.
  if (!user) {
    return { kiloUserId: null, revokedOrganizationIds: [] };
  }

  // Select group memberships from the event's directory. A group's parent is a
  // candidate only while it is the live unparented owner of this directory.
  const readMemberships = (executor: typeof db | DrizzleTransaction) =>
    executor
      .select({
        id: organizations.id,
        parent: organizations.parent_organization_id,
        directoryGroupId: organizations.directory_group_id,
      })
      .from(organizations)
      .innerJoin(
        organization_memberships,
        eq(organization_memberships.organization_id, organizations.id)
      )
      .where(
        and(
          eq(organizations.directory_id, input.directoryId),
          liveOrganization,
          eq(organization_memberships.kilo_user_id, user.id)
        )
      );
  const lockAndRead = async (tx: DrizzleTransaction) => {
    const [bound] = await tx
      .select({ externalId: kilocode_users.external_id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id))
      .for('update');
    if (bound?.externalId !== externalId) return { current: [], groups: [], parents: [] };

    const candidates = await readMemberships(tx);
    const ids = [
      ...new Set(candidates.flatMap(row => (row.parent ? [row.id, row.parent] : [row.id]))),
    ].sort();
    if (ids.length === 0) return { current: [], groups: [], parents: [] };
    await lockOrganizationHierarchyMutations(tx, ids);
    await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(inArray(organizations.id, ids))
      .orderBy(organizations.id)
      .for('update');
    for (const id of ids) await lockOrganizationMembershipMutation(tx, id, user.id);

    const current = await readMemberships(tx);
    const locked = new Set(ids);
    if (current.some(row => !locked.has(row.id) || (row.parent && !locked.has(row.parent)))) {
      throw new WebAuthorityHoldUnavailable();
    }
    const groups = new Set<string>();
    const candidateParents = new Set<string>();
    const groupParentIds = [
      ...new Set(
        current
          .filter(row => row.directoryGroupId !== null && row.parent !== null)
          .map(row => row.parent as string)
      ),
    ];
    const owningGroupParentIds = new Set(
      groupParentIds.length === 0
        ? []
        : (
            await tx
              .select({ id: organizations.id })
              .from(organizations)
              .where(
                and(inArray(organizations.id, groupParentIds), directoryOwner(input.directoryId))
              )
          ).map(row => row.id)
    );
    for (const row of current) {
      if (row.directoryGroupId !== null) {
        groups.add(row.id);
        if (row.parent !== null && owningGroupParentIds.has(row.parent)) {
          candidateParents.add(row.parent);
        }
      }
      if (row.parent === null) candidateParents.add(row.id);
    }

    // Every remaining live directory-bound group in this directory is in
    // `groups` and will be removed. Plan parent effects only for memberships
    // that exist, and never declare the same organization twice.
    const parentIds = [...candidateParents].filter(id => !groups.has(id));
    const parentMemberships = parentIds.length
      ? await tx
          .select({ id: organization_memberships.organization_id })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.kilo_user_id, user.id),
              inArray(organization_memberships.organization_id, parentIds)
            )
          )
      : [];
    return {
      current,
      groups: [...groups].sort(),
      parents: parentMemberships.map(row => row.id).sort(),
    };
  };

  // One transaction for each bounded set of row deletions. Each removal in its
  // own transaction, with no `txn`, also awaits an outbound session-invalidation
  // call apiece, and a user in many groups then exceeds the Worker's 15s
  // request budget — which it reads as `unavailable` and retries, re-walking
  // the groups that remain. Sharing the transaction keeps the network work out
  // of the loop; it runs once per organization after commit.
  const revoke = async (
    txn: DrizzleTransaction,
    { groups, parents }: { groups: readonly string[]; parents: readonly string[] },
    held = false,
    excludeChildOrganizationIds = groups
  ) => {
    const revoked: string[] = [];
    const removedInstances: RemovedDirectoryMembership[] = [];
    const effects: UserAuthorityEvent[] = [];

    for (const organizationId of [...groups, ...parents]) {
      const removal = await removeUserFromOrganization(
        organizationId,
        user.id,
        undefined,
        txn,
        held,
        { excludeChildOrganizationIds }
      );
      if (removal.rowCount > 0) {
        revoked.push(organizationId);
        removedInstances.push({
          organizationId,
          destroyedInstances: removal.destroyedInstances,
          ...(removal.revokedOrganizationIds
            ? { revokedOrganizationIds: removal.revokedOrganizationIds }
            : {}),
        });
      }
      effects.push(...removal.effects);
    }

    return { revoked, removedInstances, effects };
  };
  // Best-effort, after commit: a network call must not run inside the
  // transaction, and `removeUserFromOrganization` skipped it for every removal
  // because a `txn` was passed. A few organizations at a time, so a large
  // revocation does not spend the caller's budget one round trip after another.
  const cleanUpAfterCommit = async (removed: readonly RemovedDirectoryMembership[]) => {
    if (removed.length === 0) return;
    invalidateOpenAiChatGptConnectorCache(user.id);
    invalidateProfileRedirectPathCache(user.id);
    const limitCleanup = pLimit(REVOCATION_CLEANUP_CONCURRENCY);
    await Promise.all(
      removed.map(({ organizationId, destroyedInstances, revokedOrganizationIds: inheritedIds }) =>
        limitCleanup(async () => {
          await invalidateMemberSessionAccess(organizationId, user.id);
          for (const childOrganizationId of inheritedIds ?? []) {
            if (childOrganizationId !== organizationId) {
              await closeMemberCloudAgentOrgStreams(childOrganizationId, user.id);
            }
          }
          await cleanupRemovedMemberInstances(user.id, organizationId, destroyedInstances);
        })
      )
    );
    await runAfterResponse(async () => {
      await cleanupRemovedClaudeProfilesForUser(user.id).catch(() => undefined);
    });
  };
  // Without a hold, each committed chunk is permanent progress: the next chunk, or a
  // retry after a timeout, reads only the memberships that remain. The parents go last,
  // so an interrupted run never leaves a group membership without its parent.
  const revokeInChunks = async () => {
    const total = {
      revoked: new Array<string>(),
      removedInstances: new Array<RemovedDirectoryMembership>(),
    };
    try {
      for (;;) {
        const { revoked, removedInstances, hasMore } = await withWebAuthorityWriter(async tx => {
          const plan = await lockAndRead(tx);
          const hasMore = plan.groups.length > AUTHORITY_HOLD_CHUNK_SIZE;
          const chunk = hasMore
            ? { groups: plan.groups.slice(0, AUTHORITY_HOLD_CHUNK_SIZE), parents: [] }
            : plan;
          // The groups of earlier chunks were reported when they were removed. Without
          // them here, removing the parent would report each one again as inherited access.
          const allGroups = [...total.revoked, ...plan.groups];
          return { ...(await revoke(tx, chunk, false, allGroups)), hasMore };
        });
        total.revoked.push(...revoked);
        total.removedInstances.push(...removedInstances);
        if (!hasMore || revoked.length === 0) return total;
      }
    } catch (error) {
      // A retry no longer finds the memberships the earlier chunks removed, so only
      // this run can clean up after them.
      await cleanUpAfterCommit(total.removedInstances);
      throw error;
    }
  };
  // An enrolled account's removals commit under one prepared hold: one `membership-removed`
  // effect per membership the plan names, in the order `revoke` deletes them.
  let heldPlan: { groups: readonly string[]; parents: readonly string[] } | undefined;
  const revocation = (await requiresWebAuthorityHold(user.id))
    ? ((await runHeldWebAuthorityMutation({
        subject: user.id,
        async plan(tx) {
          const plan = await lockAndRead(tx);
          const ids = [...plan.groups, ...plan.parents];
          if (ids.length === 0) return null;
          if (ids.length > AUTHORITY_HOLD_CHUNK_SIZE) {
            throw membershipRemovalLimitConflict();
          }
          heldPlan = plan;
          const membershipRoles = await tx
            .select({
              organizationId: organization_memberships.organization_id,
              role: organization_memberships.role,
            })
            .from(organization_memberships)
            .where(
              and(
                eq(organization_memberships.kilo_user_id, user.id),
                inArray(organization_memberships.organization_id, ids)
              )
            );
          const roleById = new Map(membershipRoles.map(row => [row.organizationId, row.role]));
          const removals: MembershipRemoval[] = [];
          for (const id of ids) {
            const role = roleById.get(id);
            if (!role) throw new WebAuthorityHoldUnavailable();
            removals.push(organizationMembershipRemoval(id, user.id));
            const inheritedRemovals = await inheritedOrganizationMembershipRemovals(
              tx,
              id,
              user.id,
              role,
              { excludeOrganizationIds: plan.groups }
            );
            for (const inherited of inheritedRemovals) {
              removals.push(
                organizationMembershipRemoval(
                  inherited.organizationId,
                  user.id,
                  undefined,
                  inherited.change
                )
              );
            }
          }
          if (removals.length > AUTHORITY_HOLD_CHUNK_SIZE) {
            throw membershipRemovalLimitConflict();
          }
          const effects: UserAuthorityEvent[] = [];
          for (const removal of removals) {
            effects.push(await membershipRemovedEvent(tx, removal));
          }
          return {
            mutation: [
              'scim-revoke-all',
              externalId,
              input.directoryId,
              ...plan.current
                .toSorted((a, b) => a.id.localeCompare(b.id))
                .flatMap(row => [row.id, row.parent, row.directoryGroupId]),
            ],
            effects,
          };
        },
        async apply(tx) {
          if (!heldPlan) throw new WebAuthorityHoldUnavailable();
          const { revoked, removedInstances, effects } = await revoke(tx, heldPlan, true);
          return { value: { revoked, removedInstances }, effects };
        },
      })) ?? { revoked: [], removedInstances: [] })
    : await revokeInChunks();
  const revokedOrganizationIds = revocation.revoked;
  await cleanUpAfterCommit(revocation.removedInstances);

  return { kiloUserId: user.id, revokedOrganizationIds };
}

/**
 * Soft-delete the organization bound to a directory, and the directory group
 * organizations under it.
 *
 * The match is restricted to the unparented row, through `directoryOwner`: a
 * sub-organization carries its parent's `directory_id` too, so matching on that
 * column alone could soft-delete a group while leaving the organization live.
 *
 * Only children carrying a `directory_group_id` go with it. A sub-organization
 * a customer created under the same parent is not a directory group and is left
 * intact: `markOrganizationAsDeleted` hard-deletes that organization's
 * `cloud_agent_environments` and `provider_oauth_attempts` rows, so including
 * one here would destroy data no reconnect could restore.
 *
 * An organization carrying `directory_adopted_at` predates the directory: the
 * root was adopted by activation, or an administrator bound an existing child.
 * `markOrganizationAsDeleted` would destroy exactly the records that marker
 * exists to protect, so those rows only have their directory bindings released.
 * They stay live with their memberships; an adopted root that was the directory
 * owner becomes an ordinary root again, and a released child stays under it.
 *
 * Such a child stays parented to the soft-deleted organization, which resolves
 * `misconfigured` with reason `deleted_parent` and therefore fails closed for
 * authentication and membership admission (Policy Resolution rule 7). Detaching
 * it would be worse: the parent's SSO domains are the only thing forcing its
 * members through SSO, so a standalone child would silently accept magic-link
 * sign-ins. It is logged instead, because nothing else would tell an operator
 * the disconnect stranded it.
 *
 * Parent and groups are stamped in one transaction, so a failure part-way
 * leaves the organization live and the whole event retryable. Committing the
 * parent first would make the retry find no live unparented row, return
 * `deleted: false`, and never reach the remaining groups — whose `directory_id`
 * keeps matching group events.
 */
export async function deleteDirectoryOrganization(
  directoryId: string
): Promise<DirectorySyncDeleteResult> {
  const first = await retireDirectoryOrganization(directoryId);
  if (first) return first;
  const retry = await retireDirectoryOrganization(directoryId);
  if (retry) return retry;
  throw new DirectorySyncConflictError(
    'directory_not_found',
    'Directory hierarchy changed; retry the disconnect'
  );
}

async function retireDirectoryOrganization(
  directoryId: string
): Promise<DirectorySyncDeleteResult | null> {
  const retiringOrganizationIds: string[] = [];
  const strandedOrganizationIds: string[] = [];
  const retiredOrganizationUserIds: { organizationId: string; userIds: string[] }[] = [];
  let destroyedInstances: DestroyedOrganizationInstance[] = [];
  const result = await withWebAuthorityWriter(async tx => {
    retiringOrganizationIds.length = 0;
    strandedOrganizationIds.length = 0;
    retiredOrganizationUserIds.length = 0;
    destroyedInstances = [];
    const ownerRows = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(directoryOwner(directoryId), liveOrganization))
      .limit(1);

    const owner = ownerRows.at(0);
    // No live row is the idempotent repeat: a replayed deletion is a no-op.
    if (!owner) {
      return { id: '', deleted: false };
    }
    await lockOrganizationHierarchyMutations(tx, [owner.id]);

    const liveChildren = tx
      .select({
        id: organizations.id,
        directoryGroupId: organizations.directory_group_id,
      })
      .from(organizations)
      .where(and(eq(organizations.parent_organization_id, owner.id), liveOrganization));

    const groupIds = (await liveChildren)
      .filter(child => child.directoryGroupId !== null)
      .map(child => child.id);

    const retiring = await tx
      .select({
        id: organizations.id,
        directoryId: organizations.directory_id,
        parentId: organizations.parent_organization_id,
        groupId: organizations.directory_group_id,
        adoptedAt: organizations.directory_adopted_at,
      })
      .from(organizations)
      .where(
        and(
          sql`${organizations.id} = ANY(${sql.param([owner.id, ...groupIds])}::uuid[])`,
          liveOrganization
        )
      )
      .orderBy(organizations.id)
      .for('update');
    const root = retiring.find(organization => organization.id === owner.id);
    if (!root || root.directoryId !== directoryId || root.parentId !== null) {
      return { id: '', deleted: false };
    }

    // Older writers take a different hierarchy key. The final locked rows and fresh roster
    // must agree before retiring anything; a changed roster restarts in ascending lock order.
    const lockedGroups = new Set(
      retiring.filter(row => row.parentId === root.id && row.groupId !== null).map(row => row.id)
    );
    const children = await liveChildren;
    if (
      lockedGroups.size !== groupIds.length ||
      retiring.length !== lockedGroups.size + 1 ||
      children
        .filter(child => child.directoryGroupId !== null)
        .some(child => !lockedGroups.has(child.id))
    ) {
      return null;
    }
    const stranded = children.filter(child => child.directoryGroupId === null);
    retiringOrganizationIds.push(...retiring.map(organization => organization.id));
    if (root.adoptedAt === null) {
      strandedOrganizationIds.push(...stranded.map(child => child.id));
    }

    const retiringDomainRows = await tx
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(
        inArray(
          organization_sso_domains.organization_id,
          retiring.map(row => row.id)
        )
      );
    await lockSsoDomainAuthorities(
      tx,
      retiringDomainRows.map(row => row.domain)
    );
    const releaseBindings = async (organizationId: string, isRoot: boolean) => {
      await tx
        .update(organizations)
        .set({
          directory_id: null,
          directory_group_id: null,
          directory_idp_id: null,
          directory_adopted_at: null,
          ...(isRoot ? { external_org_id: null } : {}),
        })
        .where(eq(organizations.id, organizationId));
      if (isRoot) await advanceOrganizationAuthorityVersion(tx, organizationId);
    };

    // Children first, root last: soft-deleting the root while a group is still
    // live makes `markOrganizationAsDeleted` enqueue that group's members as
    // stranded, and the group's own retirement then enqueues them again.
    for (const organization of retiring) {
      if (organization.id === root.id) continue;
      if (organization.adoptedAt !== null) {
        await releaseBindings(organization.id, false);
      } else {
        const userIds = await markOrganizationAsDeleted(organization.id, tx);
        retiredOrganizationUserIds.push({ organizationId: organization.id, userIds });
      }
    }
    if (root.adoptedAt !== null) {
      await releaseBindings(root.id, true);
    } else {
      const userIds = await markOrganizationAsDeleted(root.id, tx);
      retiredOrganizationUserIds.push({ organizationId: root.id, userIds });
    }

    const inheritedUserIdsByOrganization = await inheritedParentAccessUserIds(
      tx,
      retiredOrganizationUserIds.map(organization => organization.organizationId)
    );
    for (const retired of retiredOrganizationUserIds) {
      const inherited = inheritedUserIdsByOrganization.get(retired.organizationId);
      if (inherited && inherited.length > 0) {
        retired.userIds = [...new Set([...retired.userIds, ...inherited])];
      }
    }

    destroyedInstances = await softDeleteOrganizationKiloClawInstances(
      tx,
      retiredOrganizationUserIds.map(organization => organization.organizationId)
    );

    if (stranded.length > 0) {
      // Left live on purpose, and invisible otherwise.
      console.warn('[scim] Directory disconnect stranded customer-created sub-organizations', {
        directoryId,
        organizationId: owner.id,
        strandedOrganizationIds: stranded.map(child => child.id),
        effect: 'they resolve deleted_parent and fail closed until an administrator reparents them',
      });
    }

    return { id: owner.id, deleted: true };
  });
  if (result?.deleted) {
    const retiredOrganizationIds = retiredOrganizationUserIds.map(
      organization => organization.organizationId
    );
    await runAfterResponse(async () => {
      const invalidateSessions = (async () => {
        const deadline = Date.now() + MEMBER_SESSION_INVALIDATION_BUDGET_MS;
        for (const { organizationId, userIds } of retiredOrganizationUserIds) {
          await invalidateOrganizationSessionAccessForUsers(organizationId, userIds, {
            budgetMs: Math.max(0, deadline - Date.now()),
          });
        }
      })();
      await Promise.all([
        invalidateSessions,
        cleanupDestroyedOrganizationInstances(retiredOrganizationIds, destroyedInstances),
      ]);
    });
    for (const organizationId of retiringOrganizationIds) {
      invalidateOrganizationEntitlementCache(organizationId);
      invalidateOrganizationSsoPolicyCache(organizationId);
    }
    for (const organizationId of [...retiringOrganizationIds, ...strandedOrganizationIds]) {
      try {
        await disconnectLeavingFamilyReviewLinks({
          organizationId,
          previousRootOrganizationId: result.id,
        });
      } catch (error) {
        errorExceptInTest('[scim] Failed to disconnect leaving family review links', {
          organizationId,
          directoryId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return result;
}

/**
 * Retire the sub-organization bound to a directory group.
 *
 * A directory-created child is soft-deleted. A child carrying
 * `directory_adopted_at` was bound by an administrator and predates the
 * directory, so only its directory bindings are released and its memberships
 * are left alone.
 */
export async function deleteDirectorySubOrganization(
  directoryGroupId: string
): Promise<DirectorySyncDeleteResult> {
  const rows = await db
    .select({
      id: organizations.id,
      adoptedAt: organizations.directory_adopted_at,
    })
    .from(organizations)
    .where(and(eq(organizations.directory_group_id, directoryGroupId), liveOrganization))
    .limit(1);

  const target = rows.at(0);
  // No live row is the idempotent repeat: a replayed deletion is a no-op.
  if (!target) {
    return { id: '', deleted: false };
  }

  if (target.adoptedAt !== null) {
    await db
      .update(organizations)
      .set({
        directory_id: null,
        directory_group_id: null,
        directory_idp_id: null,
        directory_adopted_at: null,
      })
      .where(eq(organizations.id, target.id));
    return { id: target.id, deleted: true };
  }

  let affectedUserIds: string[] = [];
  let destroyedInstances: DestroyedOrganizationInstance[] = [];
  let parentOrganizationId: string | null = null;
  const retired = await withWebAuthorityWriter(async tx => {
    const [locked] = await tx
      .select({
        id: organizations.id,
        parentId: organizations.parent_organization_id,
      })
      .from(organizations)
      .where(and(eq(organizations.id, target.id), liveOrganization))
      .limit(1)
      .for('update');
    if (!locked) return false;
    parentOrganizationId = locked.parentId;
    affectedUserIds = await markOrganizationAsDeleted(target.id, tx);
    const inheritedUserIds =
      (await inheritedParentAccessUserIds(tx, [target.id])).get(target.id) ?? [];
    if (inheritedUserIds.length > 0) {
      affectedUserIds = [...new Set([...affectedUserIds, ...inheritedUserIds])];
    }
    destroyedInstances = await softDeleteOrganizationKiloClawInstances(tx, [target.id]);
    return true;
  });
  if (!retired) {
    return { id: '', deleted: false };
  }
  invalidateOrganizationEntitlementCache(target.id);
  invalidateOrganizationSsoPolicyCache(target.id);
  await runAfterResponse(async () => {
    await Promise.all([
      invalidateOrganizationSessionAccessForUsers(target.id, affectedUserIds),
      cleanupDestroyedOrganizationInstances([target.id], destroyedInstances),
    ]);
  });
  try {
    await disconnectLeavingFamilyReviewLinks({
      organizationId: target.id,
      previousRootOrganizationId: parentOrganizationId ?? target.id,
    });
  } catch (error) {
    errorExceptInTest('[scim] Failed to disconnect leaving family review links', {
      organizationId: target.id,
      directoryGroupId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { id: target.id, deleted: true };
}
