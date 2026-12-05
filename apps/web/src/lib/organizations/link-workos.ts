import { getWorkOsClient } from '@/lib/workos';
import { organizations, uts_web_authority_versions } from '@kilocode/db/schema';
import { and, eq, inArray } from 'drizzle-orm';
import {
  db,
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

async function organizationRows(
  connection: DrizzleConnection,
  ids: readonly string[]
): Promise<OrganizationRow[]> {
  const organizationIds = ids.filter(id => ORGANIZATION_ID.test(id));
  if (organizationIds.length === 0) return [];
  return connection
    .select(organizationColumns())
    .from(organizations)
    .where(inArray(organizations.id, organizationIds));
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

async function heldOrganization(
  connection: DrizzleConnection,
  subjects: readonly string[]
): Promise<{ subject: string }[]> {
  return connection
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
}

/**
 * A live organization that still requires SSO must keep its WorkOS binding: releasing the binding
 * would let UTS admit non-SSO methods for a domain Web still requires SSO on.
 */
function refuseSsoRequired(previous: OrganizationRow | undefined, moved: boolean) {
  if (!previous || previous.deleted_at !== null || previous.sso_domain === null) return;
  throw new LinkWorkosRefused(
    'previous_org_requires_sso',
    `Organization ${previous.id} still requires SSO on ${previous.sso_domain}. Clear its sso_domain ` +
      'before moving the WorkOS organization away from it.' +
      (moved
        ? ` The WorkOS organization already moved, so rerun with previousOrganizationId ${previous.id} once cleared.`
        : '')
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
 * The outbox is off but UTS already tracks the organization, so the move would silently strand it.
 */
async function refuseOutboxDisabled(subjects: readonly string[]) {
  if (webAuthorityEnabled()) return;
  const [enrolled] = await db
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
  if (enrolled)
    throw new LinkWorkosRefused(
      'authority_outbox_disabled',
      `Organization ${enrolled.subject} holds UTS authority, but the Web authority outbox is off. ` +
        'Enable it before moving a WorkOS organization, or UTS keeps the old binding.'
    );
}

/**
 * Point a WorkOS organization at an app organization, and resync the SSO tie UTS holds.
 *
 * The WorkOS organization's externalId names its app organization, so moving it changes the SSO
 * meaning of the organization that loses it and of the one that gains it. Each affected
 * organization gets the same `sso-organization` event every SSO writer enqueues: the previous
 * holder is released, and the target syncs its own `sso_domain` (optional SSO when it has none).
 *
 * Everything that can refuse the move runs before the WorkOS call, and both organizations are read
 * again under row locks in the transaction that enqueues. If the WorkOS move succeeds while that
 * transaction fails, rerun with `previousOrganizationId` so the released organization is not lost.
 */
export async function linkWorkos(
  organizationId: string,
  workosOrgId: string,
  previousOrganizationId?: string | null
) {
  const target = await getOrganizationById(organizationId);
  if (!target) return null;
  const targetId = target.id.toLowerCase();
  const workos = await getWorkOsClient();
  const observed = (await workos.organizations.getOrganization(workosOrgId)).externalId;
  const observedId = observed === null ? null : observed.toLowerCase();
  const previousId =
    previousOrganizationId?.trim().toLowerCase() ||
    (observedId !== null && observedId !== targetId ? observedId : null);
  const ids = previousId === null ? [targetId] : [targetId, previousId];

  // Refuse before the provider moves: a refusal afterwards cannot restore the old externalId.
  const preflight = await organizationRows(db, ids);
  refuseSsoRequired(
    preflight.find(row => row.id === previousId),
    false
  );
  refuseHeld((await heldOrganization(db, ids))[0]);
  await refuseOutboxDisabled(ids);

  await workos.organizations.updateOrganization({
    organization: workosOrgId,
    externalId: targetId,
  });

  await withWebAuthorityWriter(async tx => {
    // Lock in one sorted order so concurrent linkers cannot deadlock.
    const locked: OrganizationRow[] = [];
    for (const id of [...ids].sort()) {
      const row = await lockOrganizationRow(tx, id);
      if (row) locked.push(row);
    }
    const lockedTarget = locked.find(row => row.id === targetId);
    if (!lockedTarget || lockedTarget.deleted_at !== null)
      throw new LinkWorkosRefused(
        'target_missing',
        `Organization ${targetId} no longer exists, so the WorkOS organization ${workosOrgId} was ` +
          'not resynced. Rerun once the target organization is restored.'
      );
    refuseSsoRequired(
      locked.find(row => row.id === previousId),
      true
    );
    refuseHeld((await heldOrganization(tx, ids))[0]);
    // Release first: the target's sync lists the connection the previous organization still holds.
    if (previousId !== null && previousId !== targetId)
      await enqueueSsoAuthority(tx, previousId, {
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
  });

  return { id: workosOrgId, previousExternalId: previousId };
}
