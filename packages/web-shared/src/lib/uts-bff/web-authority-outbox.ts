import 'server-only';
import { eq, and, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import {
  ORGANIZATION_PARENT_ACCESS_ROLES,
  ORGANIZATION_ROLE_PRIORITY,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import {
  CredentialRemovalRequestSchema,
  EmailSyncRequestSchema,
  MembershipSyncRequestSchema,
  type OrgRoleSchema,
  OperationActorSchema,
  SsoOrganizationSyncRequestSchema,
  SubjectOperationRequestSchema,
  UTS_SUBJECT_OPERATIONS,
  type SubjectOperation,
} from '@kilocode/uts-contracts';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { z } from 'zod';

const common = { operation_id: true, subject: true, source_version: true } as const;

/** The parent-organization alias read by the inherited-membership projection. */
const parentOrgs = alias(organizations, 'authority_parent_organizations');

export const ssoAuthorityIntentSchema = z.strictObject({
  actor: OperationActorSchema,
  domain: z.string().nullable(),
  released: z.boolean(),
  organizationDeleted: z.literal(true).optional(),
  workosOrganizationId: z.string().optional(),
});

export const webAuthorityPayloads = {
  revoke: SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS.revoke.reasons),
  }),
  unblock: SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS.unblock.reasons),
  }),
  'end-browser-sessions': SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS['end-browser-sessions'].reasons),
  }),
  'end-device-sessions': SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS['end-device-sessions'].reasons),
  }),
  'revoke-api-credentials': SubjectOperationRequestSchema.omit(common).extend({
    reason: z.enum(UTS_SUBJECT_OPERATIONS['revoke-api-credentials'].reasons),
  }),
  email: EmailSyncRequestSchema.omit(common),
  membership: MembershipSyncRequestSchema.omit(common),
  'credential-removal': CredentialRemovalRequestSchema.omit(common),
  'sso-organization': z.union([
    SsoOrganizationSyncRequestSchema.omit({
      operation_id: true,
      source_version: true,
      app_organization_id: true,
    }),
    ssoAuthorityIntentSchema,
  ]),
};

type WebAuthorityKind = keyof typeof webAuthorityPayloads;
type WebAuthorityEvent = {
  [Kind in WebAuthorityKind]: { kind: Kind; body: z.input<(typeof webAuthorityPayloads)[Kind]> };
}[WebAuthorityKind];
type UserAuthorityEvent = Exclude<WebAuthorityEvent, { kind: 'sso-organization' }>;
type OrganizationAuthorityEvent = Extract<WebAuthorityEvent, { kind: 'sso-organization' }>;
type UserAuthorityInput = UserAuthorityEvent & { subject: string };
type AuthorityInput = WebAuthorityEvent & { subject: string };

export function webAuthorityEnabled(): boolean {
  return (
    process.env.UTS_WEB_AUTHORITY_SCRUB === 'on' && process.env.UTS_WEB_AUTHORITY_OUTBOX === 'on'
  );
}

export function userAuthorityActor(id: string | null | undefined, fallback: string): string {
  return id ? `user:${id}` : `system:${fallback}`;
}

export function credentialRemovalAuthorityEvent(
  credential: Extract<UserAuthorityEvent, { kind: 'credential-removal' }>['body']['credential'],
  actor: string
): UserAuthorityEvent {
  return {
    kind: 'credential-removal',
    body: { actor, credential, assurance: { kind: 'not_attested' } },
  };
}

export function providerRemovalEvent(
  row: { provider: string; provider_account_id: string },
  actor: string
): UserAuthorityEvent | undefined {
  switch (row.provider) {
    case 'google':
    case 'github':
    case 'gitlab':
    case 'discord':
    case 'apple':
    case 'openai':
    case 'claude':
    case 'anaconda':
    case 'linkedin':
    case 'workos':
    case 'email':
      return credentialRemovalAuthorityEvent(
        {
          kind: 'identity',
          provider: row.provider === 'claude' ? 'anthropic' : row.provider,
          provider_subject:
            row.provider === 'email'
              ? getDeliveredEmailAddress(row.provider_account_id)
              : row.provider_account_id,
        },
        actor
      );
    default:
      return undefined;
  }
}

export function primaryEmailAuthorityEvent(email: string, actor: string): UserAuthorityEvent {
  return {
    kind: 'email',
    body: { actor, primary_email: getDeliveredEmailAddress(email), move: { kind: 'unconfirmed' } },
  };
}

export function membershipAuthorityEvent(
  subject: string,
  organizationId: string,
  role: z.input<typeof OrgRoleSchema> | null,
  actor: string
) {
  return {
    kind: 'membership' as const,
    subject,
    body: { actor, app_organization_id: organizationId, role },
  };
}

export function enqueueSsoAuthority(
  tx: DrizzleTransaction,
  subject: string,
  intent: z.input<typeof ssoAuthorityIntentSchema>
) {
  return enqueueOrganizationAuthority(tx, subject, { kind: 'sso-organization', body: intent });
}

export async function enqueueOrganizationAuthority(
  tx: DrizzleTransaction,
  subject: string,
  event: OrganizationAuthorityEvent
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  await enqueue(tx, 'organization', [{ subject, ...event }]);
}

const AUTHORITY_LOCK_PREFIX = 'uts_web_authority:user:';

/**
 * Serializes every writer of one subject's authority: the projection reads and the version
 * allocation run under the same transaction-scoped advisory lock, so a newer event cannot read a
 * pre-demotion role and then publish it at a higher version. Subjects are locked in sorted order.
 */
async function lockUserAuthorities(tx: DrizzleTransaction, subjects: readonly string[]) {
  const unique = [...new Set(subjects)].sort();
  if (unique.length === 0) return;
  await tx.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended(${AUTHORITY_LOCK_PREFIX} || locked.subject, 0))
    FROM (VALUES ${sql.join(
      unique.map(subject => sql`(${subject})`),
      sql`, `
    )}) AS locked(subject)
    ORDER BY locked.subject
  `);
}

/**
 * Web's effective membership is a direct row in the organization, or — for owner, admin and
 * billing_manager — the account's row in a live parent. UTS stores one row per (organization,
 * account) and checks it directly, so the outbox materializes the effective role for the event's
 * organization and each live direct child whose inherited role can change. Removing or demoting a
 * parent role therefore removes or lowers the child rows unless a direct child row remains.
 */
function highestRole(roles: readonly (OrganizationRole | null)[]): OrganizationRole | null {
  return ORGANIZATION_ROLE_PRIORITY.find(role => roles.includes(role)) ?? null;
}

function inheritable(role: OrganizationRole | null): OrganizationRole | null {
  return role !== null && ORGANIZATION_PARENT_ACCESS_ROLES.some(allowed => allowed === role)
    ? role
    : null;
}

async function effectiveMembershipEvents(
  tx: DrizzleTransaction,
  event: Extract<UserAuthorityInput, { kind: 'membership' }>
): Promise<UserAuthorityInput[]> {
  const organizationId = event.body.app_organization_id;
  // A deletion path states the removals it wants (the full effective roster, including stranded
  // children); recomputing from the rows still present would keep access it revokes.
  if (event.body.actor === 'system:organization-deleted') return [event];
  const [target] = await tx
    .select({
      id: organizations.id,
      deletedAt: organizations.deleted_at,
      parentId: organizations.parent_organization_id,
      directRole: organization_memberships.role,
    })
    .from(organizations)
    .leftJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(organization_memberships.kilo_user_id, event.subject)
      )
    )
    .where(eq(organizations.id, organizationId));

  // An organization the event names but that has no row keeps the event as sent.
  if (target === undefined || target.deletedAt !== null) return [event];

  let inheritedRole: OrganizationRole | null = null;
  if (target.parentId !== null) {
    const [parent] = await tx
      .select({ role: organization_memberships.role })
      .from(organizations)
      .innerJoin(
        organization_memberships,
        and(
          eq(organization_memberships.organization_id, organizations.id),
          eq(organization_memberships.kilo_user_id, event.subject)
        )
      )
      .where(and(eq(organizations.id, target.parentId), isNull(organizations.deleted_at)));
    inheritedRole = inheritable(parent?.role ?? null);
  }

  const postRole = highestRole([target.directRole, inheritedRole]);
  const eventRole = event.body.role ?? null;
  const actor = event.body.actor;
  // Ordinary additions of a role that never confers inheritance cannot change a child's access.
  // Role changes, removals and explicit reconciliation always can.
  const fanOut =
    actor !== 'system:membership-added' ||
    eventRole === null ||
    inheritable(eventRole) !== null ||
    inheritable(postRole) !== null;
  if (!fanOut) {
    return [{ ...event, body: { ...event.body, app_organization_id: target.id, role: postRole } }];
  }

  const children = await tx
    .select({ id: organizations.id, directRole: organization_memberships.role })
    .from(organizations)
    .leftJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(organization_memberships.kilo_user_id, event.subject)
      )
    )
    .where(
      and(
        eq(organizations.parent_organization_id, organizationId),
        isNull(organizations.deleted_at)
      )
    );

  const inheritedFromTarget = inheritable(postRole);
  return [
    { ...event, body: { ...event.body, app_organization_id: target.id, role: postRole } },
    ...children.map(child => ({
      ...event,
      body: {
        ...event.body,
        app_organization_id: child.id,
        role: highestRole([child.directRole, inheritedFromTarget]),
      },
    })),
  ];
}

async function materializeMembershipEvents(
  tx: DrizzleTransaction,
  events: readonly UserAuthorityInput[]
): Promise<UserAuthorityInput[]> {
  const expanded: UserAuthorityInput[] = [];
  for (const event of events) {
    if (event.kind !== 'membership') {
      expanded.push(event);
      continue;
    }
    expanded.push(...(await effectiveMembershipEvents(tx, event)));
  }
  return expanded;
}

export async function enqueueUserAuthority(
  tx: DrizzleTransaction,
  subject: string,
  ...events: (UserAuthorityEvent | undefined)[]
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  await lockUserAuthorities(tx, [subject]);
  await enqueue(
    tx,
    'user',
    await materializeMembershipEvents(
      tx,
      events.flatMap(event => (event ? [{ subject, ...event }] : []))
    )
  );
}

export async function enqueueUserAuthorities(
  tx: DrizzleTransaction,
  events: readonly UserAuthorityInput[]
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  await lockUserAuthorities(
    tx,
    events.map(event => event.subject)
  );
  await enqueue(tx, 'user', await materializeMembershipEvents(tx, events));
}

/**
 * Enqueues the effective membership of every account a reparent or a new child can affect: the
 * child's direct members and the accounts holding a parent-access role in its current and previous
 * parents. Refuses a deleted child or a stranded child (its live parent is gone): those removals
 * belong to the deletion path, and reconciliation must never restore authority it revoked. Roles
 * are computed in one read and enqueued in one batch.
 */
export async function enqueueInheritedMembershipReconciliation(
  tx: DrizzleTransaction,
  childOrganizationId: string,
  previousParentOrganizationId: string | null = null
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  const [child] = await tx
    .select({ parentId: organizations.parent_organization_id, deletedAt: organizations.deleted_at })
    .from(organizations)
    .where(eq(organizations.id, childOrganizationId));
  if (child === undefined || child.deletedAt !== null) return;
  if (child.parentId !== null) {
    const [parent] = await tx
      .select({ deletedAt: organizations.deleted_at })
      .from(organizations)
      .where(eq(organizations.id, child.parentId));
    if (parent === undefined || parent.deletedAt !== null) return;
  }
  const parentIds = [child.parentId, previousParentOrganizationId].filter(
    (id): id is string => id !== null
  );
  const orgIds = [childOrganizationId, ...parentIds];
  const subjects = await tx
    .selectDistinct({ subject: organization_memberships.kilo_user_id })
    .from(organization_memberships)
    .where(inArray(organization_memberships.organization_id, orgIds));
  if (subjects.length === 0) return;
  await lockUserAuthorities(
    tx,
    subjects.map(row => row.subject)
  );
  const rows = await tx
    .select({
      subject: organization_memberships.kilo_user_id,
      orgId: organization_memberships.organization_id,
      role: organization_memberships.role,
    })
    .from(organization_memberships)
    .where(
      and(
        inArray(organization_memberships.organization_id, orgIds),
        inArray(
          organization_memberships.kilo_user_id,
          subjects.map(row => row.subject)
        )
      )
    );
  const rolesBySubject = new Map<
    string,
    { direct: OrganizationRole | null; parent: OrganizationRole | null }
  >();
  for (const row of rows) {
    const entry = rolesBySubject.get(row.subject) ?? { direct: null, parent: null };
    if (row.orgId === childOrganizationId) entry.direct = row.role;
    else if (inheritable(row.role) !== null) entry.parent = row.role;
    rolesBySubject.set(row.subject, entry);
  }
  const events: UserAuthorityInput[] = [...rolesBySubject].map(([subject, roles]) => ({
    subject,
    kind: 'membership',
    body: {
      actor: 'system:inheritance',
      app_organization_id: childOrganizationId,
      role: highestRole([roles.direct, roles.parent]),
    },
  }));
  await enqueueUserAuthorities(tx, events);
}

/**
 * Re-enqueues the current effective membership for one imported subject: every live organization
 * it belongs to and every live child that inherits from one. Used for subjects whose membership
 * event dead-lettered before their account existed at the receiver.
 */
export async function enqueueSubjectMembershipReconciliation(
  tx: DrizzleTransaction,
  subject: string
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  const direct = await tx
    .selectDistinct({ orgId: organization_memberships.organization_id })
    .from(organization_memberships)
    .where(eq(organization_memberships.kilo_user_id, subject));
  const childOrgs = await tx
    .selectDistinct({ orgId: organizations.id })
    .from(organizations)
    .innerJoin(parentOrgs, eq(parentOrgs.id, organizations.parent_organization_id))
    .where(
      and(
        isNull(organizations.deleted_at),
        isNull(parentOrgs.deleted_at),
        inArray(
          organizations.parent_organization_id,
          direct.map(row => row.orgId)
        )
      )
    );
  const orgIds = [...new Set([...direct, ...childOrgs].map(row => row.orgId))];
  if (orgIds.length === 0) return;
  await enqueueUserAuthorities(
    tx,
    orgIds.map(orgId => ({
      subject,
      kind: 'membership',
      body: { actor: 'system:inheritance', app_organization_id: orgId, role: null },
    }))
  );
}

/**
 * The one-time operator backfill for live child organizations under a live parent that predate
 * the effective-membership materialization. Idempotent; never runs automatically.
 */
export async function enqueueInheritedMembershipBackfill(tx: DrizzleTransaction): Promise<number> {
  if (!webAuthorityEnabled()) return 0;
  const children = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .innerJoin(parentOrgs, eq(parentOrgs.id, organizations.parent_organization_id))
    .where(and(isNull(organizations.deleted_at), isNull(parentOrgs.deleted_at)))
    .orderBy(organizations.id);
  for (const child of children) {
    await enqueueInheritedMembershipReconciliation(tx, child.id);
  }
  return children.length;
}

export async function advanceUserAuthorityVersion(tx: DrizzleTransaction, subject: string) {
  if (!webAuthorityEnabled()) return;
  await tx.execute(sql`
    INSERT INTO ${uts_web_authority_versions} AS v (stream, subject, source_version)
    SELECT 'user', u.id, 1 + greatest(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
      floor(extract(epoch FROM u.updated_at) * 1000)::bigint)
    FROM ${kilocode_users} u WHERE u.id = ${subject}
    ON CONFLICT (stream, subject) DO UPDATE
      SET source_version = greatest(v.source_version + 1, excluded.source_version)
      WHERE NOT v.deleted
  `);
}

export async function captureDeletedUserAuthority(
  tx: DrizzleTransaction,
  subject: string,
  actor: string
) {
  const event = { kind: 'revoke', subject, body: { actor, reason: 'account_deleted' } } as const;
  if (webAuthorityEnabled()) {
    await enqueue(tx, 'user', [event]);
    return;
  }
  if (process.env.UTS_WEB_AUTHORITY_SCRUB !== 'on') return;
  try {
    await tx.transaction(savepoint => enqueue(savepoint, 'user', [event]));
  } catch (error) {
    const cause = error instanceof Error && error.cause ? error.cause : error;
    if (typeof cause !== 'object' || cause === null || !('code' in cause) || cause.code !== '42P01')
      throw error;
    const { rows } = await tx.execute(sql`
      SELECT to_regclass('web_uts_authority.uts_web_authority_versions') IS NULL
        AND to_regclass('web_uts_authority.uts_web_authority_outbox') IS NULL AS absent
    `);
    if (rows[0]?.absent !== true) throw error;
  }
}

async function enqueue(
  tx: DrizzleTransaction,
  stream: 'user' | 'organization',
  events: readonly AuthorityInput[]
): Promise<void> {
  if (events.length === 0) return;
  // The same lock the projection reads under: a version can never be allocated ahead of a read
  // that did not see the change it supersedes.
  if (stream === 'user') {
    await lockUserAuthorities(
      tx,
      events.map(event => event.subject)
    );
  }
  const rows = events.map(event => ({
    ...event,
    terminal:
      (event.kind === 'revoke' && event.body.reason === 'account_deleted') ||
      (event.kind === 'sso-organization' &&
        'organizationDeleted' in event.body &&
        event.body.organizationDeleted === true),
  }));
  // One ordered upsert serializes the committed versions even for same-millisecond writers.
  // The initial floor must exceed snapshots taken by deployments that used updated_at alone.
  await tx.execute(sql`
    WITH input AS (
      SELECT e->>'subject' AS subject, e->>'kind' AS kind, e->'body' AS body,
        (e->>'terminal')::boolean AS terminal, ordinal
      FROM jsonb_array_elements(${JSON.stringify(rows)}::jsonb) WITH ORDINALITY AS data(e, ordinal)
    ), batch AS (
      SELECT subject, count(*) AS size, bool_or(terminal) AS terminal FROM input GROUP BY subject
    ), versions AS (
      INSERT INTO ${uts_web_authority_versions} AS v (stream, subject, source_version, deleted)
      SELECT ${stream}, batch.subject, batch.size + greatest(
        floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
        coalesce(floor(extract(epoch FROM u.updated_at) * 1000)::bigint, 0)
      ), batch.terminal FROM batch
      LEFT JOIN ${kilocode_users} AS u ON ${stream} = 'user' AND u.id = batch.subject
      ORDER BY batch.subject
      ON CONFLICT (stream, subject) DO UPDATE SET
        source_version = greatest(v.source_version + (SELECT size FROM batch WHERE batch.subject = excluded.subject), excluded.source_version),
        deleted = excluded.deleted
      WHERE NOT v.deleted
      RETURNING subject, source_version
    ), ordered AS (
      SELECT *, row_number() OVER (PARTITION BY subject ORDER BY ordinal) AS item FROM input
    )
    INSERT INTO ${uts_web_authority_outbox} (operation_id, stream, subject, source_version, kind, body)
    SELECT gen_random_uuid(), ${stream}, ordered.subject,
      CASE WHEN ordered.terminal THEN versions.source_version ELSE versions.source_version - batch.size + ordered.item END,
      ordered.kind, ordered.body
    FROM ordered JOIN versions USING (subject) JOIN batch USING (subject)
    WHERE NOT batch.terminal OR ordered.terminal
  `);
  const terminalSubjects = rows.filter(row => row.terminal).map(row => row.subject);
  if (terminalSubjects.length > 0) {
    // Deletion subsumes all prior operations and removes any queued email or credential data.
    await tx.execute(sql`
      DELETE FROM ${uts_web_authority_outbox} q USING ${uts_web_authority_versions} v
      WHERE q.stream = ${stream} AND v.stream = q.stream AND v.subject = q.subject
        AND q.subject IN (${sql.join(
          terminalSubjects.map(subject => sql`${subject}`),
          sql`, `
        )})
        AND q.source_version < v.source_version
    `);
  } else if (stream === 'organization') {
    // A frozen operation is replaceable only after the receiver confirms it wrote nothing.
    await tx.execute(sql`
      DELETE FROM ${uts_web_authority_outbox} q USING ${uts_web_authority_versions} v
      WHERE q.stream = 'organization' AND v.stream = q.stream AND v.subject = q.subject
        AND q.subject IN (${sql.join(
          rows.map(row => sql`${row.subject}`),
          sql`, `
        )})
        AND q.source_version < v.source_version
        AND (q.body ? 'released' OR (q.lease_id IS NULL AND q.body @> '{"prewrite_domain_conflict":true}'::jsonb))
        AND NOT v.deleted
    `);
  } else if (rows.some(row => row.kind === 'email')) {
    // The version upsert above serializes with receipt settlement. Only a real successor in this
    // mailbox stream can replace an acknowledged no-write operation, never an unrelated bump.
    await tx.execute(sql`
      DELETE FROM ${uts_web_authority_outbox} q
      WHERE q.stream = 'user' AND q.kind = 'email' AND q.lease_id IS NULL
        AND q.body @> '{"prewrite_mailbox_conflict":true}'::jsonb
        AND q.subject IN (${sql.join(
          rows.map(row => sql`${row.subject}`),
          sql`, `
        )})
        AND EXISTS (
          SELECT 1 FROM ${uts_web_authority_outbox} later
          WHERE later.stream = q.stream AND later.subject = q.subject AND later.source_version > q.source_version
            AND later.kind = 'email' AND later.body #>> '{move,kind}' = 'unconfirmed'
            AND later.body->>'primary_email' <> q.body->>'primary_email' AND later.dead_reason IS NULL
        )
    `);
  }
}

export async function readUserAuthorityVersion(tx: DrizzleTransaction, subject: string) {
  if (!webAuthorityEnabled()) return undefined;
  const [version] = await tx
    .select({
      deleted: uts_web_authority_versions.deleted,
      version: uts_web_authority_versions.source_version,
    })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'user'),
        eq(uts_web_authority_versions.subject, subject)
      )
    );
  return version;
}

export function isSubjectOperation(kind: WebAuthorityKind): kind is SubjectOperation {
  return Object.hasOwn(UTS_SUBJECT_OPERATIONS, kind);
}
