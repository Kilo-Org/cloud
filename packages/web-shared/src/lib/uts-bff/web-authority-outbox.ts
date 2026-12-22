import 'server-only';
import { setTimeout as sleep } from 'node:timers/promises';
import { waitUntil } from '@vercel/functions';
import { eq, and, asc, inArray, isNull, ne, or, gt, sql } from 'drizzle-orm';
import {
  ensurableInternalBotAccount,
  FixedInternalBotInputSchema,
  GATEWAY_CI_BOT_ACCOUNT_IDS,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  UTS_MEMBERSHIP_NOTIFY_MAX,
} from '@kilocode/uts-contracts';
import {
  internal_read_proxy_revocations,
  kilocode_users,
  organization_memberships,
  organizations,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX } from '@kilocode/db/user-soft-delete-reasons';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { utsProviderIdForWebProvider } from '@kilocode/web-shared/lib/auth/constants';
import { getDeliveredEmailAddress } from '@kilocode/web-shared/lib/email-address';
import { webAccountCopyEnabled } from './account-import-config';
import { bumpBrowserSessionReadEpoch } from './browser-session-config';
import { markUtsAccountCopy, webCopySubject } from './account-import-marker';
import type { UtsImportSubject } from './account-import-key';
import { pushCommittedWebAuthority } from './web-authority-drain';
import {
  fencedWebAuthorityWriters,
  invalidatesWebAccountCopy,
  webAuthorityEnabled,
  WebAuthorityHoldUnavailable,
  webAuthorityPayloads,
  type WebAuthorityEvent,
} from './web-authority-events';

export { webAuthorityEnabled } from './web-authority-events';

export type UserAuthorityEvent = WebAuthorityEvent & { invalidates?: boolean };
type UserAuthorityInput = UserAuthorityEvent & { subject: string };

const copySubject = webCopySubject(sql`u.id`, sql`u.is_bot`);
// Bots provisioned directly in UTS are never mirrored by account copy, but their lifecycle
// revokes must still enter the authority outbox without creating copy markers.
const provisionedInternalBotAccountIds = [
  ...GATEWAY_CI_BOT_ACCOUNT_IDS,
  ...FixedInternalBotInputSchema.shape.bot.options.map(
    bot => ensurableInternalBotAccount(bot).userId
  ),
];
const provisionedInternalBotIds = sql.join(
  provisionedInternalBotAccountIds.map(id => sql`${id}`),
  sql`, `
);
const provisionedInternalBotSubject = sql`u.is_bot AND u.id IN (${provisionedInternalBotIds})`;
const directLifecycleRevokeBotSubject = sql`(
  u.is_bot AND starts_with(u.id, 'bot-internal-')
    AND starts_with(coalesce(u.blocked_reason, ''), ${RETIRED_INTERNAL_BOT_BLOCK_REASON_PREFIX})
) OR ${provisionedInternalBotSubject}`;
const managedSaSubject = sql`u.is_bot AND starts_with(u.id, ${SERVICE_ACCOUNT_USER_ID_PREFIX})`;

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
  {
    signal,
    database = db,
    awaitDelivery = false,
  }: { signal?: AbortSignal; database?: typeof db; awaitDelivery?: boolean } = {}
): Promise<T> {
  const fenced = fencedWebAuthorityWriters();
  const copy = webAccountCopyEnabled();
  if (!fenced && !copy) {
    const value = await database.transaction(work);
    bumpBrowserSessionReadEpoch();
    return value;
  }
  const deadline = signal ?? AbortSignal.timeout(30_000);
  for (;;) {
    deadline.throwIfAborted();
    const attempt = await database.transaction(async tx => {
      if (fenced) {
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
      // Invalidate any in-flight same-request auth reuse at the DB commit boundary.
      bumpBrowserSessionReadEpoch();
      if (attempt.operations.length > 0) {
        if (awaitDelivery) {
          // Callers that immediately follow with a mirror settle (e.g. first-time WorkOS relink)
          // await the bounded 2s push so queued effects clear before `settleMirror` checks
          // `pending_authority`, avoiding a spurious 503 retry on first SSO login.
          await pushCommittedWebAuthority(attempt.operations).catch(error =>
            console.warn('[uts-web-authority] committed effects delivery failed', error)
          );
        } else {
          // The outbox rows are committed and the cron drain backs delivery, so remote UTS latency
          // must not stall this request. Keep a rejection handler so background failures never
          // surface as unhandled rejections.
          waitUntil(
            pushCommittedWebAuthority(attempt.operations).catch(error =>
              console.warn(
                '[uts-web-authority] background committed effects delivery failed',
                error
              )
            )
          );
        }
      }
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

export function credentialResetAuthorityEvent(mailbox: string, actor: string): UserAuthorityEvent {
  return {
    kind: 'credential-reset',
    body: { actor, primary_email: getDeliveredEmailAddress(mailbox) },
  };
}

export function workosRelinkAuthorityEvent(
  identity: {
    providerSubject: string;
    verifiedEmail: string;
    workosConnectionId: string | null;
    deletePasskeys: boolean;
  },
  actor: string
): UserAuthorityEvent {
  return {
    kind: 'workos-relink',
    body: {
      actor,
      provider_subject: identity.providerSubject,
      verified_email: getDeliveredEmailAddress(identity.verifiedEmail),
      workos_connection_id: identity.workosConnectionId,
      delete_passkeys: identity.deletePasskeys,
    },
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
          provider: utsProviderIdForWebProvider(row.provider),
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

export type MembershipRemoval = {
  subject: string;
  organizationId: string;
  change: 'removed' | 'demoted';
  actor: string;
};

/**
 * The `membership-removed` event for a membership change, naming the organization's owners and
 * admins UTS notifies: direct, unblocked, human members other than the subject, of a live
 * organization. Read in the writer's transaction; the subject is never a recipient, so the read
 * names the same accounts before and after the subject's own membership write.
 */
export async function membershipRemovedEvent(
  tx: DrizzleTransaction,
  { subject, organizationId, change, actor }: MembershipRemoval
): Promise<UserAuthorityEvent> {
  const recipients = await tx
    .select({ id: organization_memberships.kilo_user_id })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        inArray(organization_memberships.role, ['owner', 'admin']),
        isNull(kilocode_users.blocked_at),
        isNull(kilocode_users.blocked_reason),
        eq(kilocode_users.is_bot, false),
        ne(kilocode_users.id, subject),
        isNull(organizations.deleted_at)
      )
    )
    .orderBy(asc(organization_memberships.kilo_user_id))
    .limit(UTS_MEMBERSHIP_NOTIFY_MAX);
  return {
    kind: 'membership-removed',
    body: webAuthorityPayloads['membership-removed'].parse({
      actor,
      org_id: organizationId,
      change,
      notify: recipients.map(row => row.id),
    }),
  };
}

/** Enqueues the subject's `membership-removed` event after its membership write committed in `tx`. */
export async function enqueueMembershipRemoved(
  tx: DrizzleTransaction,
  removal: MembershipRemoval
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  await enqueueUserAuthority(tx, removal.subject, await membershipRemovedEvent(tx, removal));
}

export async function enqueueUserAuthority(
  tx: DrizzleTransaction,
  subject: string,
  ...events: (UserAuthorityEvent | undefined)[]
): Promise<void> {
  await enqueueUserAuthorityEvents(tx, subject, events, false);
}

/**
 * Enqueues authority events for a hold-enrolled subject during credential-recovery clear. The
 * subject keeps its hold_required flag; only the recovery clear may advance it without a
 * prepared hold.
 */
export async function enqueueUserAuthorityAllowHeld(
  tx: DrizzleTransaction,
  subject: string,
  ...events: (UserAuthorityEvent | undefined)[]
): Promise<void> {
  await enqueueUserAuthorityEvents(tx, subject, events, true);
}

async function enqueueUserAuthorityEvents(
  tx: DrizzleTransaction,
  subject: string,
  events: (UserAuthorityEvent | undefined)[],
  allowHeld: boolean
): Promise<void> {
  const input = events.flatMap(event => (event ? [{ subject, ...event }] : []));
  // A read-proxy token outlives the UTS feed window, so its revocation never waits for the switch.
  if (webAuthorityEnabled()) await enqueue(tx, input, { allowHeld });
  else await revokeInternalReadProxyOnAuthorityEvents(tx, input);
}

export async function enqueueUserAuthorities(
  tx: DrizzleTransaction,
  events: readonly UserAuthorityInput[]
): Promise<void> {
  if (webAuthorityEnabled()) await enqueue(tx, events);
  else await revokeInternalReadProxyOnAuthorityEvents(tx, events);
}

export async function advanceUserAuthorityVersion(
  tx: DrizzleTransaction,
  subject: string,
  {
    invalidates = false,
    precomputedSubjectKey,
    allowHeld = false,
  }: {
    invalidates?: boolean;
    precomputedSubjectKey?: UtsImportSubject;
    allowHeld?: boolean;
  } = {}
) {
  if (!webAuthorityEnabled()) return;
  if (fencedWebAuthorityWriters()) requireWebAuthorityWriter(tx);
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
        AND (${copySubject})
    ), versions AS (
      INSERT INTO ${uts_web_authority_versions} AS v
        (stream, subject, source_version, last_invalidating_version)
      SELECT 'user', id, version, CASE WHEN ${invalidates} AND copy_subject THEN version END FROM source
      ON CONFLICT (stream, subject) DO UPDATE
        SET source_version = greatest(v.source_version + 1, excluded.source_version),
          last_invalidating_version = CASE WHEN excluded.last_invalidating_version IS NOT NULL
            THEN greatest(v.source_version + 1, excluded.source_version)
            ELSE v.last_invalidating_version END
        ${allowHeld ? sql`WHERE NOT v.deleted` : sql`WHERE NOT v.deleted AND NOT v.hold_required`}
      RETURNING subject, source_version, deleted
    )
    SELECT subject, source_version::float8 AS source_version, deleted, copy_subject
    FROM versions JOIN source ON source.id = versions.subject
  `);
  if (updated.rowCount !== 1 && !allowHeld && (await holdsWebAuthority(tx, subject))) {
    throw new Error('Enrolled authority mutation has no prepared hold');
  }
  if (copy)
    await markUtsAccountCopy(
      tx,
      updated.rows.filter(row => row.copy_subject),
      precomputedSubjectKey === undefined ? undefined : [precomputedSubjectKey]
    );
}
/**
 * The canonical organization id the version row is keyed by: Postgres accepts the hyphenated,
 * hyphenless, and braced spellings of a UUID in any case, so every spelling must normalize to
 * the lowercase hyphenated form Postgres stores. A caller holding any other spelling must
 * advance or read that same row, never a second case-variant row a canonical read cannot fence.
 */
export function canonicalOrganizationUuid(organizationId: string): string {
  const trimmed = organizationId.trim();
  const unbraced =
    trimmed.startsWith('{') && trimmed.endsWith('}') ? trimmed.slice(1, -1).trim() : trimmed;
  const lower = unbraced.toLowerCase();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(lower)) return lower;
  if (/^[0-9a-f]{32}$/.test(lower)) {
    return `${lower.slice(0, 8)}-${lower.slice(8, 12)}-${lower.slice(12, 16)}-${lower.slice(16, 20)}-${lower.slice(20)}`;
  }
  throw new Error('advanceOrganizationAuthorityVersion requires a canonical organization UUID');
}

/**
 * Advances one organization's authority version in the writer's transaction, under the same
 * monotonic rule as the user stream: `greatest(now_ms, previous + 1)`. Every write that can move
 * an organization's SSO policy answer (its claimed domains, its WorkOS binding, or its parent)
 * calls this in the same transaction, so a versioned live read can fence the policy snapshot it
 * returns. The organization stream enqueues nothing and marks no account copy, so the advance is
 * unconditional: the row must exist before any consumer starts enforcing on it.
 */
export async function advanceOrganizationAuthorityVersion(
  tx: DrizzleTransaction,
  organizationId: string
): Promise<number> {
  const subject = canonicalOrganizationUuid(organizationId);
  const updated = await tx.execute<{ source_version: number }>(sql`
    INSERT INTO ${uts_web_authority_versions} AS v (stream, subject, source_version)
    VALUES ('organization', ${subject},
      floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)
    ON CONFLICT (stream, subject) DO UPDATE
      SET source_version = greatest(v.source_version + 1, excluded.source_version)
    RETURNING source_version::float8 AS source_version
  `);
  return updated.rows[0].source_version;
}

/**
 * One subject's stored authority version on one stream, read in the caller's transaction: `0`
 * when the subject has no row. Unlike {@link readUserAuthorityVersions} this read is not gated
 * on the authority feed, because a versioned live answer must report the row its own snapshot
 * holds whether or not the outbox drain is enabled.
 */
export async function readAuthoritySourceVersion(
  tx: DrizzleTransaction,
  stream: 'user' | 'organization',
  subject: string
): Promise<number> {
  // Organization rows are keyed by the canonical lowercase hyphenated id, the
  // form Postgres stores. An uppercase, padded, braced, or hyphenless organization
  // id must read that same row, never miss it and report 0.
  const canonicalSubject = stream === 'organization' ? canonicalOrganizationUuid(subject) : subject;
  const [row] = await tx
    .select({ source_version: uts_web_authority_versions.source_version })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, stream),
        eq(uts_web_authority_versions.subject, canonicalSubject)
      )
    );
  return row?.source_version ?? 0;
}

/**
 * Whether the subject's authority row is enrolled in an operator-held mutation. Such a row belongs
 * to its prepared hold, so an ordinary authority mutation must not advance or enqueue for it.
 */
export async function holdsWebAuthority(tx: DrizzleTransaction, subject: string): Promise<boolean> {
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

async function hasUnresolvedAuthorityIntent(tx: DrizzleTransaction, subject: string) {
  const [intent] = await tx
    .select({ subject: uts_web_authority_intents.subject })
    .from(uts_web_authority_intents)
    .where(eq(uts_web_authority_intents.subject, subject))
    .for('update');
  return intent !== undefined;
}

async function hasLifecycleAuthorityState(tx: DrizzleTransaction, subject: string) {
  const result = await tx.execute<{ present: boolean }>(sql`
    SELECT (
      EXISTS (
        SELECT 1 FROM ${uts_web_authority_versions}
        WHERE stream = 'user' AND subject = ${subject}
      ) OR EXISTS (
        SELECT 1 FROM ${uts_web_authority_outbox}
        WHERE stream = 'user' AND subject = ${subject}
      )
    ) AS present
  `);
  return result.rows[0]?.present === true;
}

export async function captureDeletedUserAuthority(
  tx: DrizzleTransaction,
  subject: string,
  actor: string
) {
  const event = { kind: 'revoke', subject, body: { actor, reason: 'account_deleted' } } as const;
  if (!webAuthorityEnabled()) {
    const [version] = await tx
      .select({
        holdRequired: uts_web_authority_versions.hold_required,
        deleted: uts_web_authority_versions.deleted,
      })
      .from(uts_web_authority_versions)
      .where(
        and(
          eq(uts_web_authority_versions.stream, 'user'),
          eq(uts_web_authority_versions.subject, subject)
        )
      )
      .for('update');
    if (version?.holdRequired && !version.deleted) {
      if (await hasUnresolvedAuthorityIntent(tx, subject)) {
        throw new WebAuthorityHoldUnavailable('Unresolved Web authority intent blocks deletion');
      }
      throw new WebAuthorityHoldUnavailable(
        'Hold-enrolled authority deletion requires active copy transport'
      );
    }
    if (!(await hasLifecycleAuthorityState(tx, subject))) {
      await revokeInternalReadProxyOnAuthorityEvents(tx, [event]);
      return;
    }
  }
  await enqueue(tx, [event]);
}

/**
 * Atomically advances `internal_read_proxy_generation` and enqueues durable revocation rows ONLY
 * for accounts that hold (or previously held) read-proxy access (`can_use_internal_read_proxy` or
 * `internal_read_proxy_generation > 1`). Safe for 1,000-user bulk blocks (zero work for non-proxy users).
 */
const readProxyRevokedInTx = new WeakMap<object, Set<string>>();

export async function revokeInternalReadProxyForSubjects(
  tx: DrizzleTransaction,
  subjects: readonly string[],
  reason: 'account_blocked' | 'account_deleted' | 'permission_revoked' | 'admin_demoted',
  options?: { unconditional?: boolean }
): Promise<Array<{ userId: string; generation: number; operationId: string }>> {
  if (subjects.length === 0) return [];
  const existing = readProxyRevokedInTx.get(tx);
  const pending =
    options?.unconditional || !existing ? [...subjects] : subjects.filter(s => !existing.has(s));
  if (pending.length === 0) return [];
  const bumped = await tx
    .update(kilocode_users)
    .set({
      internal_read_proxy_generation: sql`${kilocode_users.internal_read_proxy_generation} + 1`,
    })
    .where(
      options?.unconditional
        ? inArray(kilocode_users.id, pending)
        : and(
            inArray(kilocode_users.id, pending),
            or(
              eq(kilocode_users.can_use_internal_read_proxy, true),
              gt(kilocode_users.internal_read_proxy_generation, 1)
            )
          )
    )
    .returning({
      id: kilocode_users.id,
      generation: kilocode_users.internal_read_proxy_generation,
    });
  const result =
    bumped.length > 0
      ? await tx
          .insert(internal_read_proxy_revocations)
          .values(
            bumped.map(row => ({
              user_id: row.id,
              target_generation: row.generation,
              reason,
            }))
          )
          .returning({
            userId: internal_read_proxy_revocations.user_id,
            generation: internal_read_proxy_revocations.target_generation,
            operationId: internal_read_proxy_revocations.id,
          })
      : [];
  if (bumped.length > 0) {
    const seen = existing ?? new Set<string>();
    if (!existing) readProxyRevokedInTx.set(tx, seen);
    for (const row of bumped) {
      seen.add(row.id);
    }
  }
  return result;
}

/**
 * Atomically advances `internal_read_proxy_generation` and enqueues durable revocation rows
 * whenever any UTS subject-wide revocation, credential removal (provider unlink / passkey delete),
 * or primary mailbox move is committed for a user who holds (or previously held) read-proxy access.
 * This guarantees dormant 7d/30d proxy tokens stay revoked past the 70-minute UTS feed window.
 */
export async function revokeInternalReadProxyOnAuthorityEvents(
  tx: DrizzleTransaction,
  events: readonly UserAuthorityInput[]
): Promise<void> {
  const byReason = new Map<
    'account_blocked' | 'account_deleted' | 'permission_revoked',
    Set<string>
  >();
  const seenReason = new Map<
    string,
    'account_blocked' | 'account_deleted' | 'permission_revoked'
  >();
  for (const ev of events) {
    // A staff API-credential reset is a permission revocation for read-proxy
    // purposes in both branches: the generation advances with the event, not
    // only when the legacy pepper path runs.
    if (
      ev.kind !== 'revoke' &&
      ev.kind !== 'credential-removal' &&
      ev.kind !== 'credential-reset' &&
      ev.kind !== 'workos-relink' &&
      ev.kind !== 'email' &&
      ev.kind !== 'revoke-api-credentials'
    )
      continue;
    const reason =
      ev.kind === 'revoke' && ev.body.reason === 'account_deleted'
        ? 'account_deleted'
        : ev.kind === 'revoke' && ev.body.reason === 'access_block'
          ? 'account_blocked'
          : 'permission_revoked';
    const prev = seenReason.get(ev.subject);
    if (prev === undefined || reason === 'account_deleted') {
      seenReason.set(ev.subject, reason);
    }
  }
  for (const [subject, reason] of seenReason) {
    const set = byReason.get(reason) ?? new Set<string>();
    set.add(subject);
    byReason.set(reason, set);
  }
  for (const [reason, subjectSet] of byReason) {
    await revokeInternalReadProxyForSubjects(tx, [...subjectSet], reason);
  }
}

async function enqueue(
  tx: DrizzleTransaction,
  input: readonly UserAuthorityInput[],
  { allowHeld = false }: { allowHeld?: boolean } = {}
) {
  if (input.length === 0) return [];
  await revokeInternalReadProxyOnAuthorityEvents(tx, input);
  const events = input;
  if (fencedWebAuthorityWriters()) requireWebAuthorityWriter(tx);
  const copy = webAccountCopyEnabled();
  const rows = events.map(event => ({
    ...event,
    invalidates: copy && invalidatesWebAccountCopy(event),
    terminal: event.kind === 'revoke' && event.body.reason === 'account_deleted',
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
    direct_lifecycle_op: boolean;
  }>(sql`
    WITH input AS (
      SELECT e->>'subject' AS subject, e->>'kind' AS kind, e->'body' AS body,
        CASE WHEN e->>'kind' = 'email'
          THEN coalesce(e->'body'->'move'->>'kind' = 'unconfirmed', false) END AS mailbox_unconfirmed,
        (e->>'terminal')::boolean AS terminal, (e->>'invalidates')::boolean AS invalidates, ordinal
      FROM jsonb_array_elements(${JSON.stringify(rows)}::jsonb) WITH ORDINALITY AS data(e, ordinal)
    ), batch AS (
      SELECT subject, count(*) AS size, bool_or(terminal) AS terminal,
        bool_or(invalidates) AS invalidates,
        bool_and(kind = 'revoke') AS lifecycle_revoke_allowed,
        bool_and(kind = 'membership-removed') AS membership_removal_only,
        -- A batch that unblocks reserves one further version for the mirror snapshot the copy
        -- mark below queues: the snapshot carries versions.source_version, so the explicit
        -- unblock subject operation always lands strictly before the blocked-to-active
        -- snapshot it authorizes (unblock.source_version < snapshot.source_version).
        count(*) + CASE WHEN bool_or(kind = 'unblock') THEN 1 ELSE 0 END AS span
      FROM input GROUP BY subject
    ), mailbox AS (
      SELECT DISTINCT ON (subject) subject, mailbox_unconfirmed FROM input
      WHERE mailbox_unconfirmed IS NOT NULL ORDER BY subject, ordinal DESC
    ), seed AS (
      SELECT batch.*, mailbox.mailbox_unconfirmed, batch.span + greatest(
        floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
        coalesce(floor(extract(epoch FROM u.updated_at) * 1000)::bigint, 0)
      ) AS source_version, (${copySubject}) AS copy_subject,
        ((${directLifecycleRevokeBotSubject}) AND batch.lifecycle_revoke_allowed
          OR batch.terminal AND (
            EXISTS (
              SELECT 1 FROM ${uts_web_authority_versions} v
              WHERE v.stream = 'user' AND v.subject = batch.subject
            ) OR EXISTS (
              SELECT 1 FROM ${uts_web_authority_outbox} o
              WHERE o.stream = 'user' AND o.subject = batch.subject
            )
          )
          OR ((${managedSaSubject}) AND batch.membership_removal_only)) AS direct_lifecycle_op
      FROM batch
      LEFT JOIN mailbox ON mailbox.subject = batch.subject
      LEFT JOIN ${kilocode_users} AS u ON u.id = batch.subject
      WHERE (${copySubject})
        OR ((${directLifecycleRevokeBotSubject}) AND batch.lifecycle_revoke_allowed
          OR batch.terminal AND (
            EXISTS (
              SELECT 1 FROM ${uts_web_authority_versions} v
              WHERE v.stream = 'user' AND v.subject = batch.subject
            ) OR EXISTS (
              SELECT 1 FROM ${uts_web_authority_outbox} o
              WHERE o.stream = 'user' AND o.subject = batch.subject
            )
          )
          OR ((${managedSaSubject}) AND batch.membership_removal_only))
    ), seed_lookup AS (
      -- Index seed once by subject so conflict updates are lookups instead of rescanning the
      -- materialized seed CTE for every conflicting row.
      SELECT jsonb_object_agg(
        subject,
        jsonb_build_object('span', span, 'mailbox_unconfirmed', mailbox_unconfirmed)
      ) AS entries
      FROM seed
    ), versions AS (
      INSERT INTO ${uts_web_authority_versions} AS v
        (stream, subject, source_version, deleted, last_invalidating_version, mailbox_unconfirmed)
      SELECT 'user', seed.subject, seed.source_version, seed.terminal,
        CASE WHEN seed.invalidates AND seed.copy_subject THEN seed.source_version END,
        coalesce(seed.mailbox_unconfirmed, false)
      FROM seed
      ORDER BY seed.subject
      ON CONFLICT (stream, subject) DO UPDATE SET
        source_version = greatest(v.source_version + (SELECT (entries -> excluded.subject ->> 'span')::bigint FROM seed_lookup), excluded.source_version),
        deleted = excluded.deleted,
        mailbox_unconfirmed = coalesce((SELECT (entries -> excluded.subject ->> 'mailbox_unconfirmed')::boolean FROM seed_lookup), v.mailbox_unconfirmed),
        last_invalidating_version = CASE WHEN excluded.last_invalidating_version IS NOT NULL
          THEN greatest(v.source_version + (SELECT (entries -> excluded.subject ->> 'span')::bigint FROM seed_lookup), excluded.source_version)
          ELSE v.last_invalidating_version END
      ${allowHeld ? sql`WHERE NOT v.deleted` : sql`WHERE NOT v.deleted AND NOT v.hold_required`}
      RETURNING subject, source_version, deleted
    ), ordered AS (
      SELECT *, row_number() OVER (PARTITION BY subject ORDER BY ordinal) AS item FROM input
    ), operations AS (
      INSERT INTO ${uts_web_authority_outbox} (operation_id, stream, subject, source_version, kind, body)
      SELECT gen_random_uuid(), 'user', ordered.subject,
        CASE WHEN ordered.terminal THEN versions.source_version ELSE versions.source_version - batch.span + ordered.item END,
        ordered.kind, ordered.body
      FROM ordered JOIN versions USING (subject) JOIN batch USING (subject)
      WHERE NOT batch.terminal OR ordered.terminal
      RETURNING operation_id, subject, kind, body
    )
    SELECT operations.operation_id, operations.kind, versions.subject,
      versions.source_version::float8 AS source_version, versions.deleted,
      seed.copy_subject, seed.direct_lifecycle_op
    FROM operations JOIN versions USING (subject) JOIN seed USING (subject)
  `);
  if (copy) {
    const copied = written.rows.filter(row => row.copy_subject);
    await markUtsAccountCopy(tx, [...new Map(copied.map(row => [row.subject, row])).values()]);
    const operations = committedEffects.get(tx);
    for (const row of written.rows) {
      if (row.copy_subject || row.direct_lifecycle_op) operations?.push(row.operation_id);
    }
  }
  if (!allowHeld) {
    const [held] = await tx
      .select({ subject: uts_web_authority_versions.subject })
      .from(uts_web_authority_versions)
      .where(
        and(
          eq(uts_web_authority_versions.stream, 'user'),
          eq(uts_web_authority_versions.hold_required, true),
          eq(uts_web_authority_versions.deleted, false),
          inArray(uts_web_authority_versions.subject, [
            ...new Set(events.map(event => event.subject)),
          ])
        )
      )
      .limit(1);
    if (held) throw new Error('Enrolled authority mutation has no prepared hold');
  }

  const terminalSubjects = rows.filter(row => row.terminal).map(row => row.subject);
  if (terminalSubjects.length > 0) {
    // Deletion subsumes all prior operations and removes any queued email or credential data.
    await tx.execute(sql`
      DELETE FROM ${uts_web_authority_outbox} q USING ${uts_web_authority_versions} v
      WHERE q.stream = 'user' AND v.stream = q.stream AND v.subject = q.subject
        AND q.subject IN (${sql.join(
          terminalSubjects.map(subject => sql`${subject}`),
          sql`, `
        )})
        AND q.source_version < v.source_version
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
