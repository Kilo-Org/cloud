import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, eq, gt, sql, type SQL } from 'drizzle-orm';
import {
  uts_account_import_outbox,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import {
  AuthorityAnswerSchema,
  OperationActorSchema,
  SourceVersionSchema,
  SsoOrganizationSyncRequestSchema,
  SubjectOperationAnswerSchema,
  SubjectSchema,
  UTS_AUTHORITY_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
  UTS_SUBJECT_OPERATIONS,
  UTS_SUBJECT_OPERATIONS_PATH_PREFIX,
  UTS_UNCONFIRMED_MAILBOX_PATH,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { webAuthorityTransportConfig } from './web-authority-transport';
import { webAccountCopyEnabled, utsAccountImportDrain } from './account-import-config';
import {
  isSubjectOperation,
  webAuthorityEnabled,
  webAuthorityPayloads,
  ssoAuthorityIntentSchema,
} from './web-authority-events';
import { z } from 'zod';

export const WEB_AUTHORITY_BATCH_SIZE = 16;
const claimedRow = z.object({
  operation_id: z.uuid(),
  subject: z.string(),
  source_version: z.string().transform(Number),
  kind: z.string(),
  body: z.unknown(),
  attempts: z.number().int().positive(),
});
type ClaimedRow = z.output<typeof claimedRow>;
type Delivery =
  | { state: 'done' }
  | { state: 'dead'; reason: string }
  | {
      state: 'retry';
      retryAfter?: number;
      confirmedSsoDomainConflict?: true;
      confirmedSsoConnectionConflict?: true;
      confirmedMailboxConflict?: true;
    };
type WebAuthoritySender = (row: ClaimedRow, signal?: AbortSignal) => Promise<Delivery>;
export type WebAuthorityScope =
  | typeof UTS_AUTHORITY_SCOPE
  | (typeof UTS_SUBJECT_OPERATIONS)[keyof typeof UTS_SUBJECT_OPERATIONS]['scope'];
type WorkosAuthority = { id: string; connectionIds: string[]; verifiedDomains: string[] };
export type SsoLookup = (organization: string) => Promise<WorkosAuthority | null>;
const ssoBody = SsoOrganizationSyncRequestSchema.omit({
  operation_id: true,
  source_version: true,
  app_organization_id: true,
});

function knownKind(kind: string): kind is keyof typeof webAuthorityPayloads {
  return Object.hasOwn(webAuthorityPayloads, kind);
}

export function createWebAuthoritySender({
  issuer,
  mint,
}: {
  issuer: string;
  mint: (scope: WebAuthorityScope) => Promise<string>;
}): WebAuthoritySender {
  return async (row, signal) => {
    const { kind, operation_id, source_version } = row;
    if (
      !knownKind(kind) ||
      !SourceVersionSchema.safeParse(source_version).success ||
      !(kind === 'sso-organization' ? z.uuid() : SubjectSchema).safeParse(row.subject).success
    ) {
      return { state: 'dead', reason: 'invalid_event' };
    }
    const payload = (kind === 'sso-organization' ? ssoBody : webAuthorityPayloads[kind]).safeParse(
      row.body
    );
    if (!payload.success || !OperationActorSchema.safeParse(payload.data.actor).success) {
      return { state: 'dead', reason: 'invalid_event' };
    }
    const unconfirmedMove =
      kind === 'email' && 'move' in payload.data && payload.data.move?.kind === 'unconfirmed';
    const target =
      kind === 'sso-organization' ? { app_organization_id: row.subject } : { subject: row.subject };
    const path = unconfirmedMove
      ? UTS_UNCONFIRMED_MAILBOX_PATH
      : (isSubjectOperation(kind)
          ? UTS_SUBJECT_OPERATIONS_PATH_PREFIX
          : UTS_AUTHORITY_PATH_PREFIX) + kind;
    const scope = isSubjectOperation(kind)
      ? UTS_SUBJECT_OPERATIONS[kind].scope
      : UTS_AUTHORITY_SCOPE;
    try {
      const token = await mint(scope);
      signal?.throwIfAborted();
      const response = await fetch(new URL(path, issuer), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload.data, ...target, operation_id, source_version }),
        redirect: 'error',
        signal: signal ?? AbortSignal.timeout(8_000),
      });
      const retryHeader = response.headers.get('retry-after');
      const retryAfter =
        retryHeader && /^\d{1,6}$/.test(retryHeader) ? Number(retryHeader) : undefined;
      // A deployment or grant mismatch can be repaired without discarding committed mutations.
      if ([401, 403, 404, 408, 429].includes(response.status) || response.status >= 500) {
        await response.body?.cancel();
        return { state: 'retry', retryAfter };
      }
      const body: unknown = await response.json().catch(() => null);
      const answer = (
        isSubjectOperation(kind) ? SubjectOperationAnswerSchema : AuthorityAnswerSchema
      ).safeParse(body).data;
      if (answer && 'operation_id' in answer && answer.operation_id !== operation_id)
        return { state: 'retry' };
      // Only the protected path can acknowledge an explicit move, including a stale or absent subject.
      if (
        unconfirmedMove &&
        (response.status === 200 ||
          response.status === 400 ||
          (answer?.outcome === 'refused' && answer.error === 'credential_recovery_required')) &&
        (!answer || !('mailbox_move' in answer) || answer.mailbox_move !== 'unconfirmed')
      )
        return { state: 'retry' };
      if (
        response.status === 200 &&
        answer &&
        answer.outcome !== 'retry_later' &&
        answer.outcome !== 'refused'
      ) {
        return kind === 'membership' && answer.outcome === 'no_subject'
          ? { state: 'dead', reason: 'membership_reconciliation_required' }
          : { state: 'done' };
      }
      if (response.status === 409 && answer?.outcome === 'retry_later') {
        if (
          kind === 'sso-organization' &&
          (answer.error === 'domain_conflict' || answer.error === 'connection_conflict') &&
          answer.operation_id === operation_id
        ) {
          // Both conflicts write nothing, so a newer event may replace the frozen operation.
          return answer.error === 'domain_conflict'
            ? { state: 'retry', retryAfter, confirmedSsoDomainConflict: true }
            : { state: 'retry', retryAfter, confirmedSsoConnectionConflict: true };
        }
        if (
          unconfirmedMove &&
          answer.error === 'email_taken' &&
          answer.operation_id === operation_id
        )
          return { state: 'retry', retryAfter, confirmedMailboxConflict: true };
        return { state: 'retry', retryAfter };
      }
      if (
        response.status === 409 &&
        answer?.outcome === 'refused' &&
        answer.error === 'account_deleted'
      )
        return { state: 'done' };
      if (
        response.status === 409 &&
        (kind === 'credential-removal' || kind === 'email') &&
        answer?.outcome === 'refused' &&
        answer.error === 'credential_recovery_required'
      ) {
        return { state: 'dead', reason: 'credential_recovery_required' };
      }
      if (response.status === 400 || (response.status === 409 && answer?.outcome === 'refused')) {
        return { state: 'dead', reason: 'invalid_event' };
      }
      return { state: 'retry' };
    } catch {
      return { state: 'retry' };
    }
  };
}

async function materializeSso(
  row: ClaimedRow,
  leaseId: string,
  lookup: SsoLookup
): Promise<ClaimedRow | Delivery> {
  if (row.kind !== 'sso-organization' || ssoBody.safeParse(row.body).success) return row;
  const intent = ssoAuthorityIntentSchema.safeParse(row.body).data;
  if (!intent) return { state: 'dead', reason: 'invalid_event' };
  const versionWhere = and(
    eq(uts_web_authority_versions.stream, 'organization'),
    eq(uts_web_authority_versions.subject, row.subject)
  );
  const [source] = await db
    .select({ workosId: uts_web_authority_versions.workos_organization_id })
    .from(uts_web_authority_versions)
    .where(versionWhere);
  let workos: WorkosAuthority | null;
  try {
    workos = intent.released && intent.workosOrganizationId ? null : await lookup(row.subject);
  } catch {
    return { state: 'retry' };
  }
  const hasDomains = intent.domains.length > 0;
  const released = intent.released || (!hasDomains && !workos);
  const workosId = released
    ? (intent.workosOrganizationId ?? source?.workosId ?? workos?.id)
    : workos?.id;
  if (released && !workosId && !hasDomains) return { state: 'done' };
  const body = ssoBody.safeParse({
    actor: intent.actor,
    workos_organization_id: workosId,
    workos_connection_ids: released ? [] : workos?.connectionIds,
    verified_domains: released || !hasDomains ? [] : intent.domains,
    enforcement: released ? 'off' : hasDomains ? 'required' : 'optional',
  });
  if (
    !body.success ||
    (!released &&
      hasDomains &&
      !intent.domains.every(domain => workos?.verifiedDomains.includes(domain)))
  ) {
    return { state: 'retry' };
  }
  // A live binding is recorded at the freeze, so a later move releases it. A release keeps the
  // recorded binding until UTS acknowledges it: a deletion that supersedes the unacknowledged
  // release must still name the connection UTS holds.
  const frozen = await db.transaction(async tx => {
    const [version] = await tx
      .select({ id: uts_web_authority_versions.subject })
      .from(uts_web_authority_versions)
      .where(versionWhere)
      .for('update');
    if (!version) return false;
    const updated = await tx
      .update(uts_web_authority_outbox)
      .set({ body: body.data })
      .where(
        and(
          eq(uts_web_authority_outbox.operation_id, row.operation_id),
          eq(uts_web_authority_outbox.lease_id, leaseId)
        )
      );
    if (updated.rowCount !== 1) return false;
    if (body.data.enforcement !== 'off')
      await tx
        .update(uts_web_authority_versions)
        .set({ workos_organization_id: body.data.workos_organization_id })
        .where(versionWhere);
    return true;
  });
  return frozen ? { ...row, body: body.data } : { state: 'retry' };
}

/** The WorkOS organization a frozen release detaches, or undefined for any other operation. */
function releasedWorkosBinding(row: ClaimedRow): string | undefined {
  if (row.kind !== 'sso-organization') return undefined;
  const body = ssoBody.safeParse(row.body).data;
  // A release is the only frozen payload that enforces nothing.
  if (!body || body.enforcement !== 'off') return undefined;
  return body.workos_organization_id;
}

/** Deletes an acknowledged operation; an acknowledged release also forgets its binding. */
async function settleAcknowledgement(row: ClaimedRow, leaseId: string) {
  const where = and(
    eq(uts_web_authority_outbox.operation_id, row.operation_id),
    eq(uts_web_authority_outbox.lease_id, leaseId)
  );
  const released = releasedWorkosBinding(row);
  if (released === undefined) return db.delete(uts_web_authority_outbox).where(where);
  return db.transaction(async tx => {
    // Use the same version → outbox lock order as source enqueue and SSO materialization.
    const versionWhere = and(
      eq(uts_web_authority_versions.stream, 'organization'),
      eq(uts_web_authority_versions.subject, row.subject)
    );
    const [version] = await tx
      .select({
        sourceVersion: uts_web_authority_versions.source_version,
        workosId: uts_web_authority_versions.workos_organization_id,
      })
      .from(uts_web_authority_versions)
      .where(versionWhere)
      .for('update');
    const deleted = await tx.delete(uts_web_authority_outbox).where(where);
    // Only the binding this release delivered, and only while no newer event owns the version.
    if (
      deleted.rowCount === 1 &&
      version &&
      version.sourceVersion === row.source_version &&
      version.workosId === released
    )
      await tx
        .update(uts_web_authority_versions)
        .set({ workos_organization_id: null })
        .where(versionWhere);
    return deleted;
  });
}

/** Records the receiver's no-write conflict proof so a newer event can replace this operation. */
async function settleSsoConflict(
  row: ClaimedRow,
  leaseId: string,
  retryDelay: number,
  proof: 'prewrite_domain_conflict' | 'prewrite_connection_conflict'
) {
  return db.transaction(async tx => {
    // Use the same version → outbox lock order as source enqueue and SSO materialization.
    const [version] = await tx
      .select({ sourceVersion: uts_web_authority_versions.source_version })
      .from(uts_web_authority_versions)
      .where(
        and(
          eq(uts_web_authority_versions.stream, 'organization'),
          eq(uts_web_authority_versions.subject, row.subject)
        )
      )
      .for('update');
    const owns = and(
      eq(uts_web_authority_outbox.stream, 'organization'),
      eq(uts_web_authority_outbox.operation_id, row.operation_id),
      eq(uts_web_authority_outbox.lease_id, leaseId),
      gt(uts_web_authority_outbox.due_at, sql`clock_timestamp()`)
    );
    if (version && version.sourceVersion > row.source_version) {
      const deleted = await tx.delete(uts_web_authority_outbox).where(owns);
      return deleted.rowCount === 1 ? 'done' : 'expired';
    }
    const updated = await tx
      .update(uts_web_authority_outbox)
      .set({
        body: sql`${uts_web_authority_outbox.body} || ${JSON.stringify({ [proof]: true })}::jsonb`,
        due_at: sql`now() + ${retryDelay} * interval '1 second'`,
        lease_id: null,
      })
      .where(owns);
    return updated.rowCount === 1 ? 'retry' : 'expired';
  });
}

async function settleMailboxConflict(row: ClaimedRow, leaseId: string, retryDelay: number) {
  return db.transaction(async tx => {
    // A writer that enqueues a correction either wins this lock first or sees our recorded proof.
    await tx.execute(sql`
      SELECT 1 FROM ${uts_web_authority_versions}
      WHERE stream = 'user' AND subject = ${row.subject} FOR UPDATE
    `);
    const deleted = await tx.execute(sql`
      DELETE FROM ${uts_web_authority_outbox} q
      WHERE q.stream = 'user' AND q.kind = 'email' AND q.subject = ${row.subject}
        AND q.operation_id = ${row.operation_id} AND q.lease_id = ${leaseId}
        AND q.due_at > clock_timestamp() AND NOT (q.body ? 'mailbox_replay_only')
        AND EXISTS (
          SELECT 1 FROM ${uts_web_authority_outbox} later
          WHERE later.stream = q.stream AND later.subject = q.subject AND later.source_version > q.source_version
            AND later.kind = 'email' AND later.body #>> '{move,kind}' = 'unconfirmed'
            AND later.body->>'primary_email' <> q.body->>'primary_email' AND later.dead_reason IS NULL
        )
    `);
    if (deleted.rowCount === 1) return 'done';
    const updated = await tx.execute(sql`
      UPDATE ${uts_web_authority_outbox} q SET lease_id = NULL,
        due_at = now() + ${retryDelay} * interval '1 second',
        body = CASE WHEN q.body ? 'mailbox_replay_only' THEN q.body
          ELSE q.body || '{"prewrite_mailbox_conflict":true}'::jsonb END
      WHERE q.stream = 'user' AND q.kind = 'email' AND q.subject = ${row.subject}
        AND q.operation_id = ${row.operation_id} AND q.lease_id = ${leaseId}
        AND q.due_at > clock_timestamp()
    `);
    return updated.rowCount === 1 ? 'retry' : 'expired';
  });
}

function authorityCandidates(subjects: SQL) {
  // Only a configured drain, and only its own subjects, can deliver the snapshot this removal
  // waits for. An off drain or another account's canary releases the removal instead of wedging it.
  const importScope = utsAccountImportDrain(process.env);
  const importCoversSubject =
    importScope === null
      ? sql`false`
      : importScope.mode === 'all'
        ? sql`true`
        : sql`q.subject = ${importScope.userId}`;
  return sql`
    SELECT DISTINCT ON (q.stream, q.subject) q.stream, q.subject, q.operation_id, q.due_at,
      lane.urgent
    FROM ${uts_web_authority_outbox} q
    CROSS JOIN LATERAL (SELECT
      q.kind = 'revoke' AND coalesce(q.body->>'reason' IN ('account_deleted', 'access_block'), false) AS urgent,
      q.stream = 'user' AND (
        (q.kind = 'revoke' AND coalesce(q.body->>'reason' IN ('account_recovery', 'account_reset'), false))
        OR q.kind IN ('credential-removal', 'end-browser-sessions', 'end-device-sessions', 'revoke-api-credentials')
        OR (q.kind = 'membership' AND q.body @> '{"role":null}'::jsonb)
      ) AS security_effect
    ) lane
    WHERE ${subjects} AND q.dead_reason IS NULL
      -- A copy-mode membership or credential removal must land after the snapshot that carries its
      -- replacement, or UTS sees the removal first and contains the account. A terminal import
      -- (refused, conflict, deleted) never delivers a replacement, so it holds nothing back.
      AND (NOT ${webAccountCopyEnabled()} OR NOT (
        (q.kind = 'membership' AND NOT (q.body @> '{"role":null}'::jsonb)
          AND EXISTS (
            SELECT 1 FROM ${uts_account_import_outbox} imported
            WHERE imported.user_id = q.subject AND imported.status <> 'completed'
          ))
        OR (q.kind = 'credential-removal'
          AND ${importCoversSubject}
          AND EXISTS (
            SELECT 1 FROM ${uts_account_import_outbox} imported
            WHERE imported.user_id = q.subject AND imported.status = 'pending'
              -- Fresh (its first snapshot never ran) or claimed for a first attempt still inside the
              -- claim window. A row that settled into a retry backoff must not hold this for days.
              AND (imported.attempts = 0 OR imported.claim_id IS NOT NULL)
          )
          -- Any other live effect blocks the import's own claim, so holding this removal here would
          -- deadlock both drains. Release it and let the effect that comes first settle.
          AND NOT EXISTS (
            SELECT 1 FROM ${uts_web_authority_outbox} other
            WHERE other.stream = 'user' AND other.subject = q.subject
              AND other.kind NOT IN ('membership', 'credential-removal')
              AND other.dead_reason IS NULL
          ))
      ))
      AND (q.due_at <= now() OR (lane.security_effect AND q.lease_id IS NOT NULL))
      AND NOT EXISTS (
        SELECT 1 FROM ${uts_web_authority_outbox} previous
        WHERE previous.stream = q.stream AND previous.subject = q.subject
          AND previous.source_version < q.source_version
          AND NOT (${webAccountCopyEnabled()} AND q.kind <> 'membership'
            AND previous.kind = 'membership' AND previous.body->>'role' IS NOT NULL
            AND previous.lease_id IS NULL)
          AND (previous.dead_reason IS NULL OR (${webAccountCopyEnabled()} AND q.kind = 'unblock'
            AND previous.kind = 'revoke' AND previous.body->>'reason' = 'access_block'))
          AND CASE WHEN lane.urgent THEN
            previous.kind = 'revoke' AND previous.body->>'reason' IN ('account_deleted', 'access_block')
          WHEN lane.security_effect THEN NOT (
            previous.kind = 'email' AND previous.body @> '{"move":{"kind":"unconfirmed"}}'::jsonb
            AND previous.attempts > 0 AND previous.lease_id IS NULL
          ) ELSE true END
      )
    -- An in-flight security effect reserves this lane until it settles or is reclaimed.
    ORDER BY q.stream, q.subject, lane.urgent DESC, lane.security_effect DESC, q.source_version
  `;
}

async function claim(leaseId: string, operationIds?: readonly string[]): Promise<ClaimedRow[]> {
  const targetIds = operationIds
    ? sql.join(
        operationIds.map(id => sql`${id}::uuid`),
        sql`, `
      )
    : undefined;
  const targets = targetIds ? sql`AND candidate.operation_id IN (${targetIds})` : sql``;
  const subjects = targetIds
    ? sql`(q.stream, q.subject) IN (SELECT stream, subject FROM ${uts_web_authority_outbox}
        WHERE operation_id IN (${targetIds}))`
    : sql`true`;
  return db.transaction(async tx => {
    // Two invocations can otherwise choose different rows of one subject using different snapshots.
    // Hold the version rows before rechecking eligibility in a fresh statement and taking leases.
    const locked = await tx.execute<{ operation_id: string }>(sql`
      SELECT candidate.operation_id FROM (${authorityCandidates(subjects)}) candidate
      JOIN ${uts_web_authority_versions} v USING (stream, subject)
      WHERE candidate.due_at <= now()
      ${targets}
      ORDER BY candidate.urgent DESC, candidate.due_at, candidate.operation_id
      LIMIT ${WEB_AUTHORITY_BATCH_SIZE} FOR UPDATE OF v SKIP LOCKED
    `);
    if (locked.rows.length === 0) return [];
    const ids = sql.join(
      locked.rows.map(row => sql`${row.operation_id}::uuid`),
      sql`, `
    );
    const result = await tx.execute(sql`
      WITH locked_subjects AS (
        SELECT stream, subject FROM ${uts_web_authority_outbox} WHERE operation_id IN (${ids})
      ), due AS (
        SELECT q.operation_id FROM (${authorityCandidates(sql`
          (q.stream, q.subject) IN (SELECT stream, subject FROM locked_subjects)
        `)}) candidate JOIN ${uts_web_authority_outbox} q USING (operation_id)
        WHERE q.due_at <= now() AND q.dead_reason IS NULL
        ${targets}
        FOR UPDATE OF q SKIP LOCKED
      )
      -- A claim consumes the previous no-write proof. A reclaim or a retry without that proof
      -- makes the operation replay-only: a later collision does not resolve the earlier attempt.
      UPDATE ${uts_web_authority_outbox} q SET lease_id = ${leaseId},
        due_at = now() + interval '60 seconds', attempts = q.attempts + 1,
        body = CASE WHEN q.stream = 'organization'
          THEN q.body - 'prewrite_domain_conflict' - 'prewrite_connection_conflict'
          WHEN q.kind = 'email' AND q.body @> '{"move":{"kind":"unconfirmed"}}'::jsonb THEN
            (q.body - 'prewrite_mailbox_conflict') || CASE
              WHEN q.attempts > 0 AND (q.lease_id IS NOT NULL OR NOT (q.body ? 'prewrite_mailbox_conflict'))
              THEN '{"mailbox_replay_only":true}'::jsonb ELSE '{}'::jsonb END
          ELSE q.body END
      FROM due WHERE q.operation_id = due.operation_id
      RETURNING q.operation_id, q.subject, q.source_version, q.kind, q.attempts,
        CASE WHEN q.kind = 'email' AND q.body ? 'mailbox_replay_only'
          THEN q.body - 'mailbox_replay_only' ELSE q.body END AS body
    `);
    return z.array(claimedRow).parse(result.rows);
  });
}

function configuredSender() {
  const config = webAuthorityTransportConfig();
  return config === null ? null : createWebAuthoritySender(config);
}

/** Attempts only committed effects; failures retain the same leased rows for the cron. */
export async function pushCommittedWebAuthority(
  operationIds: readonly string[],
  {
    sender: suppliedSender,
    signal: deadline,
  }: {
    sender?: WebAuthoritySender;
    signal?: AbortSignal;
  } = {}
): Promise<void> {
  if (operationIds.length === 0 || !webAuthorityEnabled()) return;
  const sender = suppliedSender ?? configuredSender();
  if (!sender || deadline?.aborted) return;
  const signal = deadline ?? AbortSignal.timeout(2_000);
  const { promise: expired, resolve } = Promise.withResolvers<void>();
  signal.addEventListener('abort', () => resolve(), { once: true });
  const send = async (row: ClaimedRow) => sender(row, signal);
  await Promise.race([
    expired,
    (async () => {
      while (!signal.aborted) {
        const counts = await deliverAuthorityBatch(send, row => row, operationIds);
        if (counts.claimed === 0) return;
      }
    })().catch(() => console.warn('[uts-web-authority] committed effects await retry')),
  ]);
}

export async function drainWebAuthority({
  lookupSso,
  send,
}: {
  lookupSso: SsoLookup;
  send?: WebAuthoritySender;
}) {
  if (!webAuthorityEnabled()) return { enabled: false } as const;
  const sender = send ?? configuredSender();
  if (!sender) return { enabled: false } as const;
  return deliverAuthorityBatch(sender, (row, leaseId) => materializeSso(row, leaseId, lookupSso));
}

async function deliverAuthorityBatch(
  send: WebAuthoritySender,
  prepare: (
    row: ClaimedRow,
    leaseId: string
  ) => ClaimedRow | Delivery | Promise<ClaimedRow | Delivery>,
  operationIds?: readonly string[]
) {
  const leaseId = randomUUID();
  const rows = await claim(leaseId, operationIds);
  const counts = { enabled: true, claimed: rows.length, done: 0, dead: 0, retry: 0, expired: 0 };
  await Promise.all(
    rows.map(async row => {
      const prepared = await prepare(row, leaseId);
      const result = 'state' in prepared ? prepared : await send(prepared);
      const retryDelay =
        result.state === 'retry'
          ? Math.max(
              result.retryAfter ?? 0,
              Math.min(15 * 2 ** Math.min(row.attempts - 1, 8), 3_600)
            )
          : 0;
      if (
        result.state === 'retry' &&
        (result.confirmedSsoDomainConflict || result.confirmedSsoConnectionConflict)
      ) {
        counts[
          await settleSsoConflict(
            row,
            leaseId,
            retryDelay,
            result.confirmedSsoDomainConflict
              ? 'prewrite_domain_conflict'
              : 'prewrite_connection_conflict'
          )
        ]++;
        return;
      }
      if (result.state === 'retry' && result.confirmedMailboxConflict) {
        counts[await settleMailboxConflict(row, leaseId, retryDelay)]++;
        return;
      }
      const where = and(
        eq(uts_web_authority_outbox.operation_id, row.operation_id),
        eq(uts_web_authority_outbox.lease_id, leaseId)
      );
      const settled =
        result.state === 'done'
          ? await settleAcknowledgement('state' in prepared ? row : prepared, leaseId)
          : await db
              .update(uts_web_authority_outbox)
              .set(
                result.state === 'dead'
                  ? { dead_reason: result.reason, lease_id: null }
                  : {
                      due_at: sql`now() + ${retryDelay} * interval '1 second'`,
                      lease_id: null,
                    }
              )
              .where(where);
      if (settled.rowCount === 1) {
        counts[result.state]++;
        if (result.state === 'dead') {
          console.warn('[uts-web-authority] operation dead-lettered', {
            operationId: row.operation_id,
            kind: knownKind(row.kind) ? row.kind : 'unknown',
            deadReason: result.reason,
            attempts: row.attempts,
          });
        }
      } else counts.expired++;
    })
  );
  return counts;
}
