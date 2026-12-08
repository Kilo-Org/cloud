import { getWorkOsClient } from '@/lib/workos';
import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import { withWebAuthorityWriter } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

const ORGANIZATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The provider calls run inside the move's transaction, so each one gets a short budget. */
const WORKOS_BUDGET = { timeout: 5_000, maxRetries: 0 } as const;

export type LinkWorkosRefusal = 'previous_org_requires_sso' | 'target_missing';

export class LinkWorkosRefused extends Error {
  constructor(
    readonly reason: LinkWorkosRefusal,
    message: string
  ) {
    super(message);
    this.name = 'LinkWorkosRefused';
  }
}

type OrganizationRow = { id: string; domains: string[]; deleted_at: string | null };

function organizationColumns() {
  return {
    id: organizations.id,
    domains: sql<
      string[]
    >`COALESCE((SELECT array_agg(${organization_sso_domains.domain}) FROM ${organization_sso_domains} WHERE ${organization_sso_domains.organization_id} = ${organizations.id}), '{}'::text[])`,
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
 * One move at a time per WorkOS organization: two runs A→B and B→A must not interleave between the
 * provider read and the provider write.
 */
function lockWorkosMove(tx: DrizzleTransaction, workosOrgId: string) {
  return tx.execute(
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
  const workos = await getWorkOsClient(WORKOS_BUDGET);

  const previousExternalId = await withWebAuthorityWriter(async tx => {
    // A provider call inside these locks must never pin them for the SDK's default budget.
    await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
    await lockWorkosMove(tx, workosOrgId);
    const observed = (await workos.organizations.getOrganization(workosOrgId)).externalId;
    const observedId = observed === null ? null : observed.toLowerCase();
    const predecessorIds = new Set<string>();
    if (observedId !== null && observedId !== targetId) predecessorIds.add(observedId);

    // Lock every affected organization in one sorted order so concurrent runs cannot deadlock.
    const ids = [...new Set([targetId, ...predecessorIds])].sort();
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

    // Exact equality: an uppercase externalId is repaired to the canonical id.
    if (observed !== targetId)
      await workos.organizations.updateOrganization({
        organization: workosOrgId,
        externalId: targetId,
      });

    return observedId === targetId ? null : observedId;
  });

  return { id: workosOrgId, previousExternalId };
}
