import { getWorkOsClient } from '@/lib/workos';
import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  advanceOrganizationAuthorityVersion,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { invalidateAllSsoDiscoveryWorkosFallback } from '@/lib/auth/sso-discovery-workos-fallback';
import { invalidateAllOrganizationSsoStatus } from '@/lib/organizations/sso-status';
import { invalidateOrganizationSsoPolicyCache } from '@kilocode/web-shared/lib/organizations/organization-sso-policy-cache';

const ORGANIZATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The provider calls run inside the move's transaction, so each one gets a short budget. */
export const WORKOS_LINK_BUDGET = { timeout: 5_000, maxRetries: 0 } as const;

export type LinkWorkosRefusal =
  | 'previous_org_requires_sso'
  | 'target_missing'
  | 'binding_conflict'
  | 'directory_bound';

export class LinkWorkosRefused extends Error {
  constructor(
    readonly reason: LinkWorkosRefusal,
    message: string
  ) {
    super(message);
    this.name = 'LinkWorkosRefused';
  }
}

type OrganizationRow = {
  id: string;
  domains: string[];
  deleted_at: string | null;
  external_org_id: string | null;
  directory_id: string | null;
};

function organizationColumns() {
  return {
    id: organizations.id,
    external_org_id: organizations.external_org_id,
    directory_id: organizations.directory_id,
    deleted_at: organizations.deleted_at,
  };
}

/** One row under its lock; a lock read cannot use `IN`, which would not fix the order. */
async function lockOrganizationRow(
  tx: DrizzleTransaction,
  id: string
): Promise<OrganizationRow | undefined> {
  if (!ORGANIZATION_ID.test(id)) return undefined;
  const [row] = await tx
    .select(organizationColumns())
    .from(organizations)
    .where(eq(organizations.id, id))
    .for('update');
  if (!row) return undefined;
  const domains = (
    await tx
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, id))
      .orderBy(organization_sso_domains.domain)
  ).map(domainRow => domainRow.domain);
  return { ...row, domains };
}

/**
 * One operation at a time per WorkOS organization. Two runs A→B and B→A must not interleave
 * between the provider read and the provider write, and a local delete that must prove the
 * provider no longer names its organization takes the same lock.
 */
export async function lockOrganizationWorkosLink(
  tx: DrizzleTransaction,
  workosOrgId: string
): Promise<void> {
  // A provider call inside these locks must never pin them for the SDK's default budget.
  await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`link-workos:${workosOrgId}`}, 0))`
  );
}

/**
 * A live organization that still requires SSO must keep its WorkOS binding: moving the WorkOS
 * organization away would leave the organization's SSO policy without the provider it enforces.
 */
function refuseSsoRequired(livePredecessors: readonly OrganizationRow[]) {
  const requiring = livePredecessors.find(row => row.deleted_at === null && row.domains.length > 0);
  if (!requiring) return;
  throw new LinkWorkosRefused(
    'previous_org_requires_sso',
    `Organization ${requiring.id} still requires SSO on ${requiring.domains.join(', ')}. Clear ` +
      'its SSO domains before moving the WorkOS organization away from it.'
  );
}

/**
 * The binding is unique over live organizations, so only the target and the organization this move
 * empties can hold it. A live holder that also keeps SSO domains already refused above; any other
 * holder would either collide with the target or lose a binding it still needs.
 */
function refuseForeignBinding(staleHolderIds: readonly string[], workosOrgId: string) {
  const foreign = staleHolderIds[0];
  if (foreign === undefined) return;
  throw new LinkWorkosRefused(
    'binding_conflict',
    `Organization ${foreign} already holds WorkOS organization ${workosOrgId}. Clear its ` +
      'binding before moving the WorkOS organization to another organization.'
  );
}

/**
 * Point a WorkOS organization at an app organization.
 *
 * The WorkOS organization's externalId names its app organization, so moving it changes the SSO
 * meaning of the organization that loses it and of the one that gains it.
 *
 * The provider read, the policy checks and the provider write all run under one advisory lock for
 * this WorkOS organization and under row locks on the affected organizations, so concurrent runs
 * cannot interleave out of provider order and no Web writer can set a predecessor's SSO domains
 * mid-move.
 */
export async function linkWorkos(organizationId: string, workosOrgId: string) {
  const target = await getOrganizationById(organizationId);
  if (!target) return null;
  const targetId = target.id.toLowerCase();
  const workos = await getWorkOsClient(WORKOS_LINK_BUDGET);
  let workosUpdateAttempted = false;
  const affectedOrganizationIds = new Set<string>();

  try {
    const previousExternalId = await withWebAuthorityWriter(async tx => {
      await lockOrganizationWorkosLink(tx, workosOrgId);
      const observed = (await workos.organizations.getOrganization(workosOrgId)).externalId;
      const observedId = observed === null ? null : observed.toLowerCase();
      // WorkOS can name a subject that is not one of our organizations. It owns no binding here, so
      // it never reaches a UUID comparison or query.
      const predecessorId =
        observedId !== null && observedId !== targetId && ORGANIZATION_ID.test(observedId)
          ? observedId
          : null;
      // WorkOS already naming the target means an earlier attempt moved the provider and its local
      // transaction rolled back, so one live holder may still carry the binding this run settles.
      const retrying = observedId === targetId;

      const holders = (
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(
            and(eq(organizations.external_org_id, workosOrgId), isNull(organizations.deleted_at))
          )
      ).map(holder => holder.id);

      // Lock every affected organization in one sorted order so concurrent runs cannot deadlock.
      const ids = [
        ...new Set([targetId, ...(predecessorId === null ? [] : [predecessorId]), ...holders]),
      ].sort();
      const locked: OrganizationRow[] = [];
      for (const id of ids) {
        const row = await lockOrganizationRow(tx, id);
        if (row) locked.push(row);
      }
      const lockedTarget = locked.find(row => row.id === targetId);
      if (!lockedTarget || lockedTarget.deleted_at !== null)
        throw new LinkWorkosRefused(
          'target_missing',
          `Organization ${targetId} no longer exists, so WorkOS organization ${workosOrgId} was not ` +
            'resynced. Restore the target organization and rerun.'
        );
      refuseSsoRequired(locked.filter(row => row.id !== targetId));

      if (lockedTarget.external_org_id !== null && lockedTarget.external_org_id !== workosOrgId) {
        throw new LinkWorkosRefused(
          'binding_conflict',
          `Organization ${targetId} is already linked to WorkOS organization ` +
            `${lockedTarget.external_org_id}. Clear its binding before moving another one onto it.`
        );
      }

      const staleHolders = holders.filter(id => id !== targetId && id !== predecessorId);
      if (retrying && staleHolders.length > 1)
        throw new LinkWorkosRefused(
          'binding_conflict',
          `WorkOS organization ${workosOrgId} is still linked to ${staleHolders.join(', ')}. Clear ` +
            'those bindings before rerunning.'
        );
      if (!retrying) refuseForeignBinding(staleHolders, workosOrgId);
      const clearedIds = retrying ? staleHolders : predecessorId === null ? [] : [predecessorId];
      for (const id of clearedIds) affectedOrganizationIds.add(id);
      affectedOrganizationIds.add(targetId);

      // A directory keeps its WorkOS binding: clearing it would leave the directory attached to an
      // organization no WorkOS organization names.
      for (const id of clearedIds) {
        const row = locked.find(candidate => candidate.id === id);
        if (
          row &&
          row.deleted_at === null &&
          row.directory_id !== null &&
          row.external_org_id === workosOrgId
        )
          throw new LinkWorkosRefused(
            'directory_bound',
            `Organization ${id} still has a directory attached. Detach its directory before ` +
              'moving the WorkOS organization away from it.'
          );
      }

      // The binding is one live row per WorkOS organization: empty the holder before the target
      // takes it, so a backfilled legacy binding never trips the unique index. Naming the WorkOS
      // organization means an unrelated binding on the same row is never cleared.
      for (const id of clearedIds)
        await tx
          .update(organizations)
          .set({ external_org_id: null })
          .where(and(eq(organizations.id, id), eq(organizations.external_org_id, workosOrgId)));
      await tx
        .update(organizations)
        .set({ external_org_id: workosOrgId })
        .where(eq(organizations.id, targetId));
      // The move changes the SSO authority of every organization it empties and of the target, so
      // each one's organization authority version advances in this same transaction.
      for (const id of [...new Set([...clearedIds, targetId])])
        await advanceOrganizationAuthorityVersion(tx, id);

      // Exact equality: an uppercase externalId is repaired to the canonical id.
      if (observed !== targetId) {
        workosUpdateAttempted = true;
        await workos.organizations.updateOrganization({
          organization: workosOrgId,
          externalId: targetId,
        });
      }

      return observedId === targetId ? null : observedId;
    });
    invalidateAllOrganizationSsoStatus();
    for (const id of affectedOrganizationIds) {
      invalidateOrganizationSsoPolicyCache(id);
    }
    invalidateAllSsoDiscoveryWorkosFallback();

    return { id: workosOrgId, previousExternalId };
  } catch (error) {
    // A failed provider write or a rolled-back local transaction may already have
    // moved the provider, so any cache primed during the attempt is stale.
    if (workosUpdateAttempted) {
      invalidateAllOrganizationSsoStatus();
      for (const id of affectedOrganizationIds) {
        invalidateOrganizationSsoPolicyCache(id);
      }
      invalidateAllSsoDiscoveryWorkosFallback();
    }
    throw error;
  }
}
