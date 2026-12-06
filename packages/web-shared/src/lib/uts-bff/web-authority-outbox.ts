import 'server-only';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, and, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import type { MembershipRepair, OrgRoleSchema } from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import type { z } from 'zod';
import { webAccountCopyEnabled } from './account-import-config';
import { markUtsAccountCopy, webCopySubject } from './account-import-marker';
import { pushCommittedWebAuthority } from './web-authority-drain';
import {
  invalidatesWebAccountCopy,
  legacyWebAuthorityEnabled,
  type ssoAuthorityIntentSchema,
  webAuthorityEnabled,
  type WebAuthorityEvent,
} from './web-authority-events';

export { webAuthorityEnabled } from './web-authority-events';

export type UserAuthorityEvent = Exclude<WebAuthorityEvent, { kind: 'sso-organization' }> & {
  invalidates?: boolean;
};
type OrganizationAuthorityEvent = Extract<WebAuthorityEvent, { kind: 'sso-organization' }>;
type UserAuthorityInput = UserAuthorityEvent & { subject: string };
type AuthorityInput = UserAuthorityInput | (OrganizationAuthorityEvent & { subject: string });

const copySubject = webCopySubject(sql`u.id`, sql`u.is_bot`);

/**
 * The sender generation shared by the heartbeat renewal, the outbox enqueue and
 * the hold reservation.
 *
 * A writer keeps the shared lock until commit once the fence is open. A renewal
 * holds it exclusively until the durable window commits, before calling UTS.
 * The locks order writer commits against the renewal's settled-state read.
 */
const senderFenceKey = 'web-uts-authority-sender';

const fencedWriters = new WeakSet<DrizzleTransaction>();

async function writerFenceWaitMs(tx: DrizzleTransaction): Promise<number> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${senderFenceKey}, 0))`
  );
  const { rows } = await tx.execute<{ wait_ms: number }>(sql`
    SELECT ceil(greatest(0, extract(epoch FROM max(held_until) - clock_timestamp()) * 1000))::int
      AS wait_ms
    FROM web_uts_authority.uts_web_authority_sender_fences
  `);
  return rows[0].wait_ms;
}

const committedEffects = new WeakMap<DrizzleTransaction, string[]>();

/**
 * An active lease ends the transaction before waiting. Start the entire writer
 * on a new transaction only once the shared fence opens, never replay its work.
 */
export async function withWebAuthorityWriter<T>(
  work: (tx: DrizzleTransaction) => Promise<T>,
  { signal, database = db }: { signal?: AbortSignal; database?: typeof db } = {}
): Promise<T> {
  const legacy = legacyWebAuthorityEnabled();
  const copy = webAccountCopyEnabled();
  if (!legacy && !copy) return database.transaction(work);
  const deadline = signal ?? AbortSignal.timeout(30_000);
  for (;;) {
    deadline.throwIfAborted();
    const attempt = await database.transaction(async tx => {
      if (legacy) {
        const waitMs = await writerFenceWaitMs(tx);
        if (waitMs > 0) return { kind: 'wait' as const, waitMs };
        deadline.throwIfAborted();
        fencedWriters.add(tx);
      }
      const operations: string[] = [];
      if (copy) committedEffects.set(tx, operations);
      return { kind: 'written' as const, value: await work(tx), operations };
    });
    if (attempt.kind === 'written') {
      await pushCommittedWebAuthority(attempt.operations);
      return attempt.value;
    }
    await sleep(attempt.waitMs, undefined, { signal: deadline });
  }
}

export class UnfencedWebAuthorityWriterError extends Error {
  constructor() {
    super('Web authority writes require withWebAuthorityWriter');
    this.name = 'UnfencedWebAuthorityWriterError';
  }
}

function requireWebAuthorityWriter(tx: DrizzleTransaction): void {
  if (!fencedWriters.has(tx)) throw new UnfencedWebAuthorityWriterError();
}

/** Records a renewal window in the transaction holding the exclusive sender lock. */
export async function armWebAuthoritySenderFence(
  tx: DrizzleTransaction,
  renewalId: string,
  untilMs: number
): Promise<void> {
  await tx.execute(sql`
    WITH expired AS (
      DELETE FROM web_uts_authority.uts_web_authority_sender_fences
      WHERE held_until <= clock_timestamp()
    )
    INSERT INTO web_uts_authority.uts_web_authority_sender_fences (renewal_id, held_until)
    VALUES (${renewalId}::uuid, to_timestamp(${untilMs} / 1000.0))
  `);
}

/** Removes a known-unused renewal window by ID. */
export async function clearWebAuthoritySenderFence(renewalId: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM web_uts_authority.uts_web_authority_sender_fences
    WHERE renewal_id = ${renewalId}::uuid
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

export function membershipAuthorityEvent<Role extends z.input<typeof OrgRoleSchema> | null>(
  subject: string,
  organizationId: string,
  role: Role,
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

export async function enqueueReconciledMembershipAuthorities(
  tx: DrizzleTransaction,
  expectedVersion: number | null,
  events: readonly (ReturnType<typeof membershipAuthorityEvent<z.input<typeof OrgRoleSchema>>> & {
    body: { repair: MembershipRepair };
    invalidates: boolean;
  })[]
) {
  if (!webAuthorityEnabled() || events.length === 0) return [];
  return enqueue(tx, 'user', events, expectedVersion);
}

export async function enqueueOrganizationAuthority(
  tx: DrizzleTransaction,
  subject: string,
  event: OrganizationAuthorityEvent
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  await enqueue(tx, 'organization', [{ subject, ...event }]);
}

export async function advanceUserAuthorityVersion(
  tx: DrizzleTransaction,
  subject: string,
  { invalidates = false }: { invalidates?: boolean } = {}
) {
  if (!webAuthorityEnabled()) return;
  const legacy = legacyWebAuthorityEnabled();
  if (legacy) requireWebAuthorityWriter(tx);
  const copy = webAccountCopyEnabled();
  const updated = await tx.execute<{
    subject: string;
    source_version: number;
    deleted: boolean;
    copy_subject: boolean;
  }>(sql`
    WITH source AS (
      SELECT u.id, 1 + greatest(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
        floor(extract(epoch FROM u.updated_at) * 1000)::bigint) AS version,
        (${copySubject}) AS copy_subject
      FROM ${kilocode_users} u WHERE u.id = ${subject}
        AND (${legacy || !copy} OR (${copySubject}))
    ), versions AS (
      INSERT INTO ${uts_web_authority_versions} AS v
        (stream, subject, source_version, last_invalidating_version)
      SELECT 'user', id, version, CASE WHEN ${invalidates} AND copy_subject THEN version END FROM source
      ON CONFLICT (stream, subject) DO UPDATE
        SET source_version = greatest(v.source_version + 1, excluded.source_version),
          last_invalidating_version = CASE WHEN excluded.last_invalidating_version IS NOT NULL
            THEN greatest(v.source_version + 1, excluded.source_version)
            ELSE v.last_invalidating_version END
        WHERE NOT v.deleted AND NOT v.hold_required
      RETURNING subject, source_version, deleted
    )
    SELECT subject, source_version::float8 AS source_version, deleted, copy_subject
    FROM versions JOIN source ON source.id = versions.subject
  `);
  if (updated.rowCount !== 1 && (legacy || (await holdsWebAuthority(tx, subject)))) {
    throw new Error('Enrolled authority mutation has no prepared hold');
  }
  if (copy)
    await markUtsAccountCopy(
      tx,
      updated.rows.filter(row => row.copy_subject)
    );
}

async function holdsWebAuthority(tx: DrizzleTransaction, subject: string) {
  const [version] = await tx
    .select({ held: uts_web_authority_versions.hold_required })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'user'),
        eq(uts_web_authority_versions.subject, subject),
        eq(uts_web_authority_versions.deleted, false)
      )
    );
  return version?.held === true;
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
  input: readonly AuthorityInput[],
  expectedVersion?: number | null
) {
  if (input.length === 0) return [];
  // The version and outbox keys are text; the organization row and every hold
  // key use the canonical lowercase spelling, so an uppercase caller cannot
  // open a second subject beside the enrolled one.
  const events =
    stream === 'organization'
      ? input.map(event => ({ ...event, subject: event.subject.toLowerCase() }))
      : input;
  const legacy = legacyWebAuthorityEnabled();
  if (legacy) requireWebAuthorityWriter(tx);
  const copy = webAccountCopyEnabled() && stream === 'user';
  const rows = events.map(event => ({
    ...event,
    invalidates: copy && invalidatesWebAccountCopy(event),
    terminal:
      (event.kind === 'revoke' && event.body.reason === 'account_deleted') ||
      (event.kind === 'sso-organization' &&
        'organizationDeleted' in event.body &&
        event.body.organizationDeleted === true),
  }));
  // One ordered upsert serializes the committed versions even for same-millisecond writers.
  // The initial floor must exceed snapshots taken by deployments that used updated_at alone.
  const written = await tx.execute<{
    operation_id: string;
    kind: string;
    subject: string;
    source_version: number;
    deleted: boolean;
    copy_subject: boolean;
    organization_id: string | null;
  }>(sql`
    WITH input AS (
      SELECT e->>'subject' AS subject, e->>'kind' AS kind, e->'body' AS body,
        CASE WHEN e->>'kind' = 'email'
          THEN coalesce(e->'body'->'move'->>'kind' = 'unconfirmed', false) END AS mailbox_unconfirmed,
        (e->>'terminal')::boolean AS terminal, (e->>'invalidates')::boolean AS invalidates, ordinal
      FROM jsonb_array_elements(${JSON.stringify(rows)}::jsonb) WITH ORDINALITY AS data(e, ordinal)
    ), batch AS (
      SELECT subject, count(*) AS size, bool_or(terminal) AS terminal,
        bool_or(invalidates) AS invalidates FROM input GROUP BY subject
    ), mailbox AS (
      SELECT DISTINCT ON (subject) subject, mailbox_unconfirmed FROM input
      WHERE mailbox_unconfirmed IS NOT NULL ORDER BY subject, ordinal DESC
    ), seed AS (
      SELECT batch.*, mailbox.mailbox_unconfirmed, batch.size + greatest(
        floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
        coalesce(floor(extract(epoch FROM u.updated_at) * 1000)::bigint, 0)
      ) AS source_version, (${copySubject}) AS copy_subject FROM batch
      LEFT JOIN mailbox ON mailbox.subject = batch.subject
      LEFT JOIN ${kilocode_users} AS u ON ${stream} = 'user' AND u.id = batch.subject
      WHERE ${legacy || !copy} OR (${copySubject})
    ), versions AS (
      INSERT INTO ${uts_web_authority_versions} AS v
        (stream, subject, source_version, deleted, last_invalidating_version, mailbox_unconfirmed)
      SELECT ${stream}, seed.subject, seed.source_version, seed.terminal,
        CASE WHEN seed.invalidates AND seed.copy_subject THEN seed.source_version END,
        coalesce(seed.mailbox_unconfirmed, false)
      FROM seed
      ORDER BY seed.subject
      ON CONFLICT (stream, subject) DO UPDATE SET
        source_version = greatest(v.source_version + (SELECT size FROM seed WHERE seed.subject = excluded.subject), excluded.source_version),
        deleted = excluded.deleted,
        mailbox_unconfirmed = coalesce((SELECT s.mailbox_unconfirmed FROM seed s WHERE s.subject = excluded.subject), v.mailbox_unconfirmed),
        last_invalidating_version = CASE WHEN excluded.last_invalidating_version IS NOT NULL
          THEN greatest(v.source_version + (SELECT size FROM seed WHERE seed.subject = excluded.subject), excluded.source_version)
          ELSE v.last_invalidating_version END
      WHERE NOT v.deleted AND NOT v.hold_required
        AND (${expectedVersion === undefined} OR v.source_version = ${expectedVersion ?? null})
      RETURNING subject, source_version, deleted
    ), ordered AS (
      SELECT *, row_number() OVER (PARTITION BY subject ORDER BY ordinal) AS item FROM input
    ), operations AS (
      INSERT INTO ${uts_web_authority_outbox} (operation_id, stream, subject, source_version, kind, body)
      SELECT gen_random_uuid(), ${stream}, ordered.subject,
        CASE WHEN ordered.terminal THEN versions.source_version ELSE versions.source_version - batch.size + ordered.item END,
        ordered.kind, ordered.body
      FROM ordered JOIN versions USING (subject) JOIN batch USING (subject)
      WHERE NOT batch.terminal OR ordered.terminal
      RETURNING operation_id, subject, kind, body
    )
    SELECT operations.operation_id, operations.kind, versions.subject,
      versions.source_version::float8 AS source_version, versions.deleted, seed.copy_subject,
      operations.body->>'app_organization_id' AS organization_id
    FROM operations JOIN versions USING (subject) JOIN seed USING (subject)
  `);
  if (copy) {
    const copied = written.rows.filter(row => row.copy_subject);
    await markUtsAccountCopy(tx, [...new Map(copied.map(row => [row.subject, row])).values()]);
    const operations = committedEffects.get(tx);
    for (const row of copied) {
      if (row.kind !== 'membership') operations?.push(row.operation_id);
    }
  }
  if (rows.some(row => row.kind === 'membership' && !row.body.repair)) {
    const membershipIds = written.rows
      .filter(row => row.kind === 'membership')
      .map(row => row.operation_id);
    if (membershipIds.length > 0) {
      // An ordinary mutation supersedes a projection repair; a newer receiver row defeats its CAS.
      await tx.execute(sql`
        DELETE FROM ${uts_web_authority_outbox} earlier USING ${uts_web_authority_outbox} later
        WHERE later.operation_id IN (${sql.join(
          membershipIds.map(id => sql`${id}::uuid`),
          sql`, `
        )})
          AND NOT (later.body ? 'repair')
          AND earlier.stream = 'user' AND earlier.subject = later.subject AND earlier.kind = 'membership'
          AND earlier.source_version < later.source_version
          AND lower(earlier.body->>'app_organization_id') = lower(later.body->>'app_organization_id')
          AND (earlier.body ? 'repair' OR (${copy} AND later.body @> '{"role":null}'::jsonb
            AND earlier.attempts = 0 AND earlier.body->>'role' IS NOT NULL))
      `);
    }
  }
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
        AND (q.body ? 'released'
          OR (q.lease_id IS NULL
            AND (q.body @> '{"prewrite_domain_conflict":true}'::jsonb
              OR q.body @> '{"prewrite_connection_conflict":true}'::jsonb)))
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
  return written.rows;
}

/** One subject's stored authority: the row a mirror snapshot takes its version and fences from. */
export type UserAuthorityRecord = {
  deleted: boolean;
  version: number;
  lastInvalidatingVersion: number | null;
  mailboxUnconfirmed: boolean;
};

/**
 * The stored authority records of many subjects from one read. A subject without a row is absent
 * from the map, exactly as the single-subject read answers `undefined` for it.
 */
export async function readUserAuthorityVersions(
  tx: DrizzleTransaction,
  subjects: readonly string[]
): Promise<Map<string, UserAuthorityRecord>> {
  const records = new Map<string, UserAuthorityRecord>();
  if (!webAuthorityEnabled() || subjects.length === 0) return records;
  const rows = await tx
    .select({
      subject: uts_web_authority_versions.subject,
      deleted: uts_web_authority_versions.deleted,
      version: uts_web_authority_versions.source_version,
      lastInvalidatingVersion: uts_web_authority_versions.last_invalidating_version,
      mailboxUnconfirmed: uts_web_authority_versions.mailbox_unconfirmed,
    })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'user'),
        inArray(uts_web_authority_versions.subject, [...subjects])
      )
    );
  for (const { subject, ...record } of rows) records.set(subject, record);
  return records;
}

export async function readUserAuthorityVersion(tx: DrizzleTransaction, subject: string) {
  return (await readUserAuthorityVersions(tx, [subject])).get(subject);
}
