import 'server-only';
import { randomUUID } from 'node:crypto';
import { and, eq, gt, sql } from 'drizzle-orm';
import { uts_web_authority_outbox, uts_web_authority_versions } from '@kilocode/db/schema';
import {
  AuthorityAnswerSchema,
  OperationActorSchema,
  SourceVersionSchema,
  SsoOrganizationSyncRequestSchema,
  SubjectOperationAnswerSchema,
  SubjectSchema,
  UTS_AUTHORITY_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
  UTS_ENDPOINTS,
  UTS_INTERNAL_AUDIENCE,
  UTS_SUBJECT_OPERATIONS,
  UTS_SUBJECT_OPERATIONS_PATH_PREFIX,
  UTS_UNCONFIRMED_MAILBOX_PATH,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  isSubjectOperation,
  webAuthorityEnabled,
  webAuthorityPayloads,
  ssoAuthorityIntentSchema,
} from './web-authority-outbox';
import { z } from 'zod';

const batchSize = 16;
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
  | { state: 'retry'; retryAfter?: number; confirmedSsoDomainConflict?: true };
type Scope =
  | typeof UTS_AUTHORITY_SCOPE
  | (typeof UTS_SUBJECT_OPERATIONS)[keyof typeof UTS_SUBJECT_OPERATIONS]['scope'];
type WorkosAuthority = { id: string; connectionIds: string[]; verifiedDomains: string[] };
type SsoLookup = (organization: string) => Promise<WorkosAuthority | null>;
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
  mint: (scope: Scope) => Promise<string>;
}): (row: ClaimedRow) => Promise<Delivery> {
  return async row => {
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
      const response = await fetch(new URL(path, issuer), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload.data, ...target, operation_id, source_version }),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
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
          answer.error === 'domain_conflict' &&
          answer.operation_id === operation_id
        ) {
          return { state: 'retry', retryAfter, confirmedSsoDomainConflict: true };
        }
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
  const released = intent.released || (intent.domain === null && !workos);
  const workosId = released
    ? (intent.workosOrganizationId ?? source?.workosId ?? workos?.id)
    : workos?.id;
  if (released && !workosId && intent.domain === null) return { state: 'done' };
  const body = ssoBody.safeParse({
    actor: intent.actor,
    workos_organization_id: workosId,
    workos_connection_ids: released ? [] : workos?.connectionIds,
    verified_domains: intent.domain === null || released ? [] : [intent.domain],
    enforcement: released ? 'off' : intent.domain ? 'required' : 'optional',
  });
  if (
    !body.success ||
    (!released && intent.domain !== null && !workos?.verifiedDomains.includes(intent.domain))
  ) {
    return { state: 'retry' };
  }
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
    await tx
      .update(uts_web_authority_versions)
      .set({ workos_organization_id: body.data.workos_organization_id })
      .where(versionWhere);
    return true;
  });
  return frozen ? { ...row, body: body.data } : { state: 'retry' };
}

async function settleSsoDomainConflict(row: ClaimedRow, leaseId: string, retryDelay: number) {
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
        body: sql`${uts_web_authority_outbox.body} || '{"prewrite_domain_conflict":true}'::jsonb`,
        due_at: sql`now() + ${retryDelay} * interval '1 second'`,
        lease_id: null,
      })
      .where(owns);
    return updated.rowCount === 1 ? 'retry' : 'expired';
  });
}

async function claim(leaseId: string): Promise<ClaimedRow[]> {
  const result = await db.execute(sql`
    WITH due AS (
      SELECT q.operation_id FROM ${uts_web_authority_outbox} q
      CROSS JOIN LATERAL (SELECT q.kind = 'revoke' AND q.body->>'reason' IN ('account_deleted', 'access_block') AS containment) lane
      WHERE q.dead_reason IS NULL AND q.due_at <= now()
      AND NOT EXISTS (
        SELECT 1 FROM ${uts_web_authority_outbox} previous
        WHERE previous.stream = q.stream AND previous.subject = q.subject
          AND previous.source_version < q.source_version
          AND previous.dead_reason IS NULL
          AND (NOT lane.containment OR (previous.kind = 'revoke' AND previous.body->>'reason' IN ('account_deleted', 'access_block')))
      )
      AND (lane.containment OR NOT EXISTS (
        SELECT 1 FROM ${uts_web_authority_outbox} urgent
        WHERE urgent.stream = q.stream AND urgent.subject = q.subject
          AND urgent.kind = 'revoke' AND urgent.body->>'reason' IN ('account_deleted', 'access_block')
          AND urgent.dead_reason IS NULL AND urgent.due_at <= now()
          AND NOT EXISTS (
            SELECT 1 FROM ${uts_web_authority_outbox} pending
            WHERE pending.stream = urgent.stream AND pending.subject = urgent.subject
              AND pending.source_version < urgent.source_version
              AND pending.kind = 'revoke' AND pending.body->>'reason' IN ('account_deleted', 'access_block')
              AND pending.dead_reason IS NULL
          )
      ))
      ORDER BY lane.containment DESC, q.due_at, q.operation_id
      LIMIT ${batchSize} FOR UPDATE OF q SKIP LOCKED
    )
    -- A retry is no longer known not to have written once it has been leased again.
    UPDATE ${uts_web_authority_outbox} q SET lease_id = ${leaseId},
      due_at = now() + interval '60 seconds', attempts = q.attempts + 1,
      body = CASE WHEN q.stream = 'organization' THEN q.body - 'prewrite_domain_conflict' ELSE q.body END
    FROM due WHERE q.operation_id = due.operation_id
    RETURNING q.operation_id, q.subject, q.source_version, q.kind, q.body, q.attempts
  `);
  return z.array(claimedRow).parse(result.rows);
}

const sendProduction = createWebAuthoritySender({
  issuer: UTS_ENDPOINTS.production.issuer,
  mint: scope => stsServiceToken('production', { audience: UTS_INTERNAL_AUDIENCE, scope }),
});

export async function drainWebAuthority({
  lookupSso,
  send = sendProduction,
}: {
  lookupSso: SsoLookup;
  send?: typeof sendProduction;
}) {
  if (!webAuthorityEnabled()) return { enabled: false } as const;
  if (
    send === sendProduction &&
    (process.env.VERCEL_ENV !== 'production' || process.env.VERCEL_TARGET_ENV !== 'production')
  ) {
    return { enabled: false } as const;
  }
  const leaseId = randomUUID();
  const rows = await claim(leaseId);
  const counts = { enabled: true, claimed: rows.length, done: 0, dead: 0, retry: 0, expired: 0 };
  await Promise.all(
    rows.map(async row => {
      const prepared = await materializeSso(row, leaseId, lookupSso);
      const result = 'state' in prepared ? prepared : await send(prepared);
      const retryDelay =
        result.state === 'retry'
          ? Math.max(
              result.retryAfter ?? 0,
              Math.min(15 * 2 ** Math.min(row.attempts - 1, 8), 3_600)
            )
          : 0;
      if (result.state === 'retry' && result.confirmedSsoDomainConflict) {
        counts[await settleSsoDomainConflict(row, leaseId, retryDelay)]++;
        return;
      }
      const where = and(
        eq(uts_web_authority_outbox.operation_id, row.operation_id),
        eq(uts_web_authority_outbox.lease_id, leaseId)
      );
      const settled =
        result.state === 'done'
          ? await db.delete(uts_web_authority_outbox).where(where)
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
      if (settled.rowCount === 1) counts[result.state]++;
      else counts.expired++;
    })
  );
  return counts;
}
