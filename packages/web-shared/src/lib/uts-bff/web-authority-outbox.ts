import 'server-only';
import { eq, and, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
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
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { z } from 'zod';

const common = { operation_id: true, subject: true, source_version: true } as const;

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
export type UserAuthorityEvent = Exclude<WebAuthorityEvent, { kind: 'sso-organization' }>;
type OrganizationAuthorityEvent = Extract<WebAuthorityEvent, { kind: 'sso-organization' }>;
type UserAuthorityInput = UserAuthorityEvent & { subject: string };
type AuthorityInput = WebAuthorityEvent & { subject: string };

export function webAuthorityEnabled(): boolean {
  return (
    process.env.UTS_WEB_AUTHORITY_SCRUB === 'on' && process.env.UTS_WEB_AUTHORITY_OUTBOX === 'on'
  );
}

/**
 * The sender generation shared by the heartbeat renewal, the outbox enqueue and
 * the hold reservation.
 *
 * A writer takes the lock shared and keeps it to commit; renewal takes it
 * exclusive, so no writer can insert work between the emptiness read and the
 * heartbeat acceptance. A renewal that already returned false cannot undo a
 * later accepted one — it never publishes.
 */
const senderFenceKey = 'web-uts-authority-sender';

export async function acquireWebAuthoritySenderFence(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${senderFenceKey}, 0))`
  );
  // A renewal publishes a durable window before it can leave this process, so a
  // writer still honors the acceptance window when the renewing process died
  // mid-request. The wait is bounded by the window itself.
  await tx.execute(sql`
    SELECT pg_sleep(greatest(0, least(16, extract(epoch FROM held_until - clock_timestamp()))))
    FROM web_uts_authority.uts_web_authority_sender_fences
    WHERE id AND held_until > clock_timestamp()
  `);
}

/**
 * Publishes the acceptance window before the heartbeat request can leave, and
 * returns the renewal that owns it. A later arm replaces the owner; an earlier
 * renewal's clear therefore cannot erase the window a later one published.
 */
export async function armWebAuthoritySenderFence(untilMs: number): Promise<string> {
  const { rows } = await db.execute<{ renewal_id: string }>(sql`
    INSERT INTO web_uts_authority.uts_web_authority_sender_fences (id, held_until, renewal_id)
    VALUES (true, to_timestamp(${untilMs} / 1000.0), gen_random_uuid())
    ON CONFLICT (id) DO UPDATE
    SET held_until = greatest(uts_web_authority_sender_fences.held_until, EXCLUDED.held_until),
        renewal_id = EXCLUDED.renewal_id
    RETURNING renewal_id
  `);
  const renewalId = rows[0]?.renewal_id;
  if (renewalId === undefined) throw new Error('the sender fence arm returned no renewal');
  return renewalId;
}

/** Closes the window inside the renewal transaction, only when this renewal still owns it. */
export async function clearWebAuthoritySenderFence(
  tx: DrizzleTransaction,
  renewalId: string
): Promise<void> {
  await tx.execute(sql`
    DELETE FROM web_uts_authority.uts_web_authority_sender_fences
    WHERE id AND renewal_id = ${renewalId}
  `);
}

export async function lockWebAuthoritySenderFence(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${senderFenceKey}, 0))`);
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

export async function enqueueUserAuthority(
  tx: DrizzleTransaction,
  subject: string,
  ...events: (UserAuthorityEvent | undefined)[]
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  await enqueue(
    tx,
    'user',
    events.flatMap(event => (event ? [{ subject, ...event }] : []))
  );
}

export async function enqueueUserAuthorities(
  tx: DrizzleTransaction,
  events: readonly UserAuthorityInput[]
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  await enqueue(tx, 'user', events);
}

export async function enqueueOrganizationAuthority(
  tx: DrizzleTransaction,
  subject: string,
  event: OrganizationAuthorityEvent
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  await enqueue(tx, 'organization', [{ subject, ...event }]);
}

export async function advanceUserAuthorityVersion(tx: DrizzleTransaction, subject: string) {
  if (!webAuthorityEnabled()) return;
  const updated = await tx.execute(sql`
    INSERT INTO ${uts_web_authority_versions} AS v (stream, subject, source_version)
    SELECT 'user', u.id, 1 + greatest(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
      floor(extract(epoch FROM u.updated_at) * 1000)::bigint)
    FROM ${kilocode_users} u WHERE u.id = ${subject}
    ON CONFLICT (stream, subject) DO UPDATE
      SET source_version = greatest(v.source_version + 1, excluded.source_version)
      WHERE NOT v.deleted AND NOT v.hold_required
    RETURNING subject
  `);
  if (updated.rowCount !== 1) throw new Error('Enrolled authority mutation has no prepared hold');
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
  input: readonly AuthorityInput[]
): Promise<void> {
  if (input.length === 0) return;
  // The version and outbox keys are text; the organization row and every hold
  // key use the canonical lowercase spelling, so an uppercase caller cannot
  // open a second subject beside the enrolled one.
  const events =
    stream === 'organization'
      ? input.map(event => ({ ...event, subject: event.subject.toLowerCase() }))
      : input;
  if (webAuthorityEnabled()) await acquireWebAuthoritySenderFence(tx);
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
      WHERE NOT v.deleted AND NOT v.hold_required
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
  const [held] = await tx
    .select({ subject: uts_web_authority_versions.subject })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, stream),
        eq(uts_web_authority_versions.hold_required, true),
        eq(uts_web_authority_versions.deleted, false),
        inArray(uts_web_authority_versions.subject, [
          ...new Set(events.map(event => event.subject)),
        ])
      )
    )
    .limit(1);
  if (held) throw new Error('Enrolled authority mutation has no prepared hold');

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
