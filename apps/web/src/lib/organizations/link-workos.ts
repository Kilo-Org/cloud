import { getWorkOsClient } from '@/lib/workos';
import { organizations, uts_web_authority_versions } from '@kilocode/db/schema';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { getOrganizationById } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  enqueueSsoAuthority,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';

const ACTOR = 'system:link-workos';
const ORGANIZATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type LinkWorkosRefusal =
  | 'previous_org_requires_sso'
  | 'authority_hold'
  | 'authority_outbox_disabled'
  | 'target_missing';

export class LinkWorkosRefused extends Error {
  constructor(
    readonly reason: LinkWorkosRefusal,
    message: string
  ) {
    super(message);
    this.name = 'LinkWorkosRefused';
  }
}

type OrganizationRow = { id: string; sso_domain: string | null; deleted_at: string | null };

function organizationColumns() {
  return {
    id: organizations.id,
    sso_domain: organizations.sso_domain,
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
  return row;
}

/**
 * Every organization UTS records as bound to this WorkOS organization, other than the target.
 * A predecessor that was never synced has no row and no UTS binding, so nothing to release.
 */
async function recordedPredecessors(
  connection: DrizzleConnection,
  workosOrgId: string,
  targetId: string
): Promise<string[]> {
  const rows = await connection
    .select({ subject: uts_web_authority_versions.subject })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'organization'),
        eq(uts_web_authority_versions.workos_organization_id, workosOrgId),
        eq(uts_web_authority_versions.deleted, false),
        ne(uts_web_authority_versions.subject, targetId)
      )
    );
  return rows.map(row => row.subject);
}

async function heldOrganization(
  connection: DrizzleConnection,
  subjects: readonly string[]
): Promise<{ subject: string } | undefined> {
  const [held] = await connection
    .select({ subject: uts_web_authority_versions.subject })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'organization'),
        eq(uts_web_authority_versions.hold_required, true),
        eq(uts_web_authority_versions.deleted, false),
        inArray(uts_web_authority_versions.subject, [...subjects])
      )
    )
    .limit(1);
  return held;
}

/** Any organization UTS tracks for this WorkOS organization, whether or not it holds a lock. */
async function trackedOrganization(
  connection: DrizzleConnection,
  subjects: readonly string[]
): Promise<{ subject: string } | undefined> {
  const [tracked] = await connection
    .select({ subject: uts_web_authority_versions.subject })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'organization'),
        eq(uts_web_authority_versions.deleted, false),
        inArray(uts_web_authority_versions.subject, [...subjects])
      )
    )
    .limit(1);
  return tracked;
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
 * A live organization that still requires SSO must keep its WorkOS binding: releasing the binding
 * would let UTS admit non-SSO methods for a domain Web still requires SSO on.
 */
function refuseSsoRequired(livePredecessors: readonly OrganizationRow[]) {
  const requiring = livePredecessors.find(
    row => row.deleted_at === null && row.sso_domain !== null
  );
  if (!requiring) return;
  throw new LinkWorkosRefused(
    'previous_org_requires_sso',
    `Organization ${requiring.id} still requires SSO on ${requiring.sso_domain}. Clear its ` +
      'sso_domain before moving the WorkOS organization away from it.'
  );
}

function refuseHeld(held: { subject: string } | undefined) {
  if (!held) return;
  throw new LinkWorkosRefused(
    'authority_hold',
    `Organization ${held.subject} holds a UTS authority hold. Resolve or clear it before moving a ` +
      'WorkOS organization.'
  );
}

/**
 * The outbox is off but UTS already tracks an organization, so the move would silently strand it.
 */
function refuseOutboxDisabled(tracked: { subject: string } | undefined) {
  if (!tracked || webAuthorityEnabled()) return;
  throw new LinkWorkosRefused(
    'authority_outbox_disabled',
    `Organization ${tracked.subject} holds UTS authority, but the Web authority outbox is off. ` +
      'Enable it before moving a WorkOS organization, or UTS keeps the old binding.'
  );
}

/**
 * Point a WorkOS organization at an app organization, and resync the SSO tie UTS holds.
 *
 * The WorkOS organization's externalId names its app organization, so moving it changes the SSO
 * meaning of the organization that loses it and of the one that gains it. Each affected
 * organization gets the same `sso-organization` event every SSO writer enqueues: every
 * predecessor is released, and the target syncs its own `sso_domain` (optional SSO when it has
 * none).
 *
 * Predecessors come from the provider itself and from the bindings UTS already recorded, so a run
 * whose provider write succeeded and whose transaction failed still finds the real predecessor on
 * its next run without an operator naming it, and can never release an unrelated organization.
 *
 * The provider read, the policy checks, the provider write and the enqueue all run under one
 * advisory lock for this WorkOS organization and under row locks on the affected organizations, so
 * concurrent runs cannot interleave out of provider order and no Web writer can set a predecessor's
 * `sso_domain` mid-move.
 */
export async function linkWorkos(organizationId: string, workosOrgId: string) {
  const target = await getOrganizationById(organizationId);
  if (!target) return null;
  const targetId = target.id.toLowerCase();
  const workos = await getWorkOsClient();

  const previousExternalId = await withWebAuthorityWriter(async tx => {
    await lockWorkosMove(tx, workosOrgId);
    const observed = (await workos.organizations.getOrganization(workosOrgId)).externalId;
    const observedId = observed === null ? null : observed.toLowerCase();
    const predecessorIds = new Set(await recordedPredecessors(tx, workosOrgId, targetId));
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
    refuseHeld(await heldOrganization(tx, ids));
    refuseOutboxDisabled(await trackedOrganization(tx, ids));

    // The provider already points here, so the predecessors come from the recorded bindings only.
    if (observedId !== targetId)
      await workos.organizations.updateOrganization({
        organization: workosOrgId,
        externalId: targetId,
      });

    // Release first: the target's sync lists the connection a predecessor still holds.
    for (const id of [...predecessorIds].sort())
      await enqueueSsoAuthority(tx, id, {
        actor: ACTOR,
        domain: null,
        released: true,
        workosOrganizationId: workosOrgId,
      });
    await enqueueSsoAuthority(tx, targetId, {
      actor: ACTOR,
      domain: lockedTarget.sso_domain ?? null,
      released: false,
      workosOrganizationId: workosOrgId,
    });

    return observedId === targetId ? null : observedId;
  });

  return { id: workosOrgId, previousExternalId };
}
