import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, gt, lte, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import {
  AUTHORITY_HOLD_CHUNK_SIZE,
  AuthorityHoldCancelAnswerSchema,
  AuthorityHoldAnswerSchema,
  AuthorityHoldPrepareSchema,
  UTS_AUTHORITY_HOLD_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  type AuthorityHoldCancelAnswer,
  type AuthorityHoldCancelRequest,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
} from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { readBoundedAuthorityJson, webAuthorityTransportConfig } from './web-authority-transport';
import { webAccountCopyEnabled } from './account-import-config';
import { bumpBrowserSessionReadEpoch } from './browser-session-config';
import { markUtsAccountCopy } from './account-import-marker';
import {
  invalidatesWebAccountCopy,
  webAuthorityEnabled,
  webAuthorityHoldEnabled,
  WebAuthorityHoldUnavailable,
} from './web-authority-events';
export { WebAuthorityHoldUnavailable };
import { createUtsImportReadiness } from './account-import-readiness';
import { createWebAuthoritySender, type WebAuthorityScope } from './web-authority-drain';
import {
  revokeInternalReadProxyOnAuthorityEvents,
  withWebAuthorityWriter,
  type UserAuthorityEvent,
} from './web-authority-outbox';
import { withWebAuthorityReadiness } from './web-authority-readiness';

type Effect = AuthorityHoldPrepare['effects'][number];
const HoldPlanSchema = AuthorityHoldPrepareSchema;
/** The durable effect cursor the drain keeps beside the plan it publishes. */
const HoldProgressSchema = z
  .strictObject({
    prepare: HoldPlanSchema,
    acknowledged: z.number().int().nonnegative(),
  })
  .refine(progress => progress.acknowledged <= progress.prepare.effects.length);
export type WebAuthorityHoldTransport = {
  ready: () => Promise<boolean>;
  command: (
    action: AuthorityHoldAction,
    request: AuthorityHoldPrepare | AuthorityHoldReference,
    deadline?: AbortSignal
  ) => Promise<AuthorityHoldAnswer | null>;
  cancel: (request: AuthorityHoldCancelRequest) => Promise<AuthorityHoldCancelAnswer | null>;
  effect: (effect: Effect) => Promise<boolean>;
};
type SourcePlan = {
  mutation: readonly (string | number | boolean | null)[];
  effects: readonly UserAuthorityEvent[];
};
type SourceMutation<Result> = {
  subject: string;
  beforeApply?: () => Promise<void>;
  plan: (tx: DrizzleTransaction) => Promise<SourcePlan | null>;
  apply: (
    tx: DrizzleTransaction
  ) => Promise<{ value: Result; effects: readonly UserAuthorityEvent[] }>;
};
const foregroundLease = sql<string>`clock_timestamp() + interval '75 seconds'`;
const nextAttempt = sql<string>`clock_timestamp() + interval '30 seconds'`;
const leaseIsCurrent = gt(uts_web_authority_intents.due_at, sql<string>`clock_timestamp()`);
/**
 * A row the previous release wrote for a retired stream or kind is never a predecessor. The cron
 * drain discards such stragglers, so one must not hold the foreground writer back either.
 */
const activeOutboxRow = sql`(${uts_web_authority_outbox.stream} <> 'organization' AND ${uts_web_authority_outbox.kind} NOT IN ('membership', 'sso-organization'))`;

function subjectVersion(subject: string) {
  return and(
    eq(uts_web_authority_versions.stream, 'user'),
    eq(uts_web_authority_versions.subject, subject)
  );
}

/**
 * Whether the authority versions table exists for this executor. Uses `to_regclass` so a
 * copy-off deployment without the table leaves a caller-owned transaction usable instead of
 * aborting it with a missing-relation error.
 */
export async function authorityHoldTablePresent(
  fromDb: typeof db | DrizzleTransaction = db
): Promise<boolean> {
  if (webAuthorityEnabled()) return true;
  const result = await fromDb.execute<{ present: boolean }>(sql`
    SELECT to_regclass('web_uts_authority.uts_web_authority_versions') IS NOT NULL AS present
  `);
  return result.rows[0]?.present === true;
}

export async function requiresWebAuthorityHold(
  subject: string,
  fromDb: typeof db | DrizzleTransaction = db
) {
  if (!(await authorityHoldTablePresent(fromDb))) return false;
  const [row] = await fromDb
    .select({
      held: uts_web_authority_versions.hold_required,
      deleted: uts_web_authority_versions.deleted,
    })
    .from(uts_web_authority_versions)
    .where(subjectVersion(subject));
  return row?.held === true && !row.deleted;
}

export function createWebAuthorityHoldTransport({
  issuer,
  mint,
}: {
  issuer: string;
  mint: (scope: WebAuthorityScope) => Promise<string>;
}): WebAuthorityHoldTransport {
  const send = createWebAuthoritySender({ issuer, mint });
  const check = createUtsImportReadiness(issuer, ({ scope }) => mint(scope));
  async function post<Answer extends { outcome: string }>(
    action: AuthorityHoldAction | 'cancel',
    request: object,
    answerSchema: z.ZodType<Answer>,
    deadline?: AbortSignal
  ): Promise<Answer | null> {
    try {
      deadline?.throwIfAborted();
      const token = await mint(UTS_AUTHORITY_SCOPE);
      const timeout = AbortSignal.timeout(8000);
      const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
      signal.throwIfAborted();
      const response = await fetch(new URL(UTS_AUTHORITY_HOLD_PATH_PREFIX + action, issuer), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        redirect: 'error',
        signal,
      });
      if (response.status !== 200 && response.status !== 409) {
        await response.body?.cancel();
        return null;
      }
      const answer = answerSchema.safeParse(await readBoundedAuthorityJson(response)).data;
      return answer && (response.status === 409) === (answer.outcome === 'refused') ? answer : null;
    } catch {
      return null;
    }
  }
  return {
    ready: () => check(AbortSignal.timeout(8000)),
    command: (action, request, deadline) =>
      post(action, request, AuthorityHoldAnswerSchema, deadline),
    cancel: request => post('cancel', request, AuthorityHoldCancelAnswerSchema),
    async effect({ kind, body }) {
      const { operation_id, subject, source_version, ...payload } = body;
      const result = await send({
        kind,
        operation_id,
        subject,
        source_version,
        body: payload,
        attempts: 1,
      });
      // UTS applied a removal that left the account in credential recovery: the effect landed,
      // and resending it can only repeat that answer.
      return (
        result.state === 'done' ||
        (result.state === 'dead' && result.reason === 'credential_recovery_required')
      );
    },
  };
}

/**
 * Sends the prepare. `not_sent` means it never left Web: readiness refused or could not be
 * evaluated, so UTS holds nothing for this intent and the reservation may be released.
 */
async function prepareHold(
  transport: WebAuthorityHoldTransport,
  requireReadiness: boolean,
  request: AuthorityHoldPrepare
): Promise<AuthorityHoldAnswer | null | 'not_sent'> {
  // Invalidate cached browser-session reads before the external prepare:
  // from this point the issuer may mask the account, and a warm or racing
  // read must not outlive the hold on this isolate's grace.
  bumpBrowserSessionReadEpoch();
  const signal = AbortSignal.timeout(45_000);
  const call = (deadline: AbortSignal) => transport.command('prepare', request, deadline);
  if (!requireReadiness) return call(signal);
  try {
    // `guarded` never answers undefined, so undefined means the prepare was never sent.
    const answer = await withWebAuthorityReadiness(signal, call, {
      intentId: request.intent_id,
      subject: request.subject,
    });
    return answer === undefined ? 'not_sent' : answer;
  } catch {
    // The configured transport answers every failure as null, so a throw precedes the send.
    return 'not_sent';
  }
}

function configuredTransport() {
  const config = webAuthorityTransportConfig();
  return config === null ? null : createWebAuthorityHoldTransport(config);
}

function mutationDigest(plan: SourcePlan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

function intentOwner(intent: string, lease: string) {
  return and(
    eq(uts_web_authority_intents.intent_id, intent),
    eq(uts_web_authority_intents.lease_id, lease)
  );
}

function matchesReceipt(
  answer: AuthorityHoldAnswer | null,
  reference: AuthorityHoldReference,
  outcome: 'prepared' | 'committed' | 'aborted',
  count: number
) {
  return (
    answer?.outcome === outcome &&
    answer.intent_id === reference.intent_id &&
    answer.batch_digest === reference.batch_digest &&
    answer.applied_count === count
  );
}

export async function runHeldWebAuthorityMutation<Result>(
  mutation: SourceMutation<Result>,
  suppliedTransport?: WebAuthorityHoldTransport
): Promise<Result | null> {
  const lease = randomUUID();
  const reservation = await withWebAuthorityWriter(async tx => {
    const plan = await mutation.plan(tx);
    if (!plan) return null;
    if (!webAuthorityHoldEnabled()) throw new WebAuthorityHoldUnavailable();
    const transport = suppliedTransport ?? configuredTransport();
    if (!transport) throw new WebAuthorityHoldUnavailable();
    const [version] = await tx
      .select({
        hold_required: uts_web_authority_versions.hold_required,
        deleted: uts_web_authority_versions.deleted,
        source_version: uts_web_authority_versions.source_version,
      })
      .from(uts_web_authority_versions)
      .where(subjectVersion(mutation.subject))
      .for('update');
    if (!version?.hold_required || version.deleted)
      throw new Error('Web authority subject is not enrolled');
    const [older] = await tx
      .select({ id: uts_web_authority_outbox.operation_id })
      .from(uts_web_authority_outbox)
      .where(
        and(
          eq(uts_web_authority_outbox.stream, 'user'),
          eq(uts_web_authority_outbox.subject, mutation.subject),
          activeOutboxRow
        )
      )
      .limit(1);
    if (older) throw new WebAuthorityHoldUnavailable();
    const [existing] = await tx
      .select()
      .from(uts_web_authority_intents)
      .where(eq(uts_web_authority_intents.subject, mutation.subject))
      .for('update');
    const digest = mutationDigest(plan);
    if (existing) {
      const progress = HoldProgressSchema.safeParse(existing.request).data;
      const previous = progress?.prepare ?? HoldPlanSchema.safeParse(existing.request).data;
      const custody =
        existing.phase === 'prepared' && existing.recovery_required && mutation.beforeApply;
      if (
        !custody ||
        !previous ||
        previous.subject !== mutation.subject ||
        previous.intent_id !== existing.intent_id ||
        previous.mutation_digest !== digest ||
        previous.predecessor_version !== version.source_version ||
        !existing.batch_digest
      ) {
        throw new WebAuthorityHoldUnavailable();
      }
      const reclaimed = await tx
        .update(uts_web_authority_intents)
        .set({ lease_id: lease, due_at: foregroundLease })
        .where(
          and(
            eq(uts_web_authority_intents.intent_id, existing.intent_id),
            lte(uts_web_authority_intents.due_at, sql<string>`clock_timestamp()`)
          )
        );
      if (reclaimed.rowCount !== 1) throw new WebAuthorityHoldUnavailable();
      return { request: previous, batchDigest: existing.batch_digest, transport };
    }
    const planned = HoldPlanSchema.safeParse({
      intent_id: randomUUID(),
      subject: mutation.subject,
      predecessor_version: version.source_version,
      mutation_digest: digest,
      effects: plan.effects.map(({ kind, body }, index) => ({
        kind,
        body: {
          ...body,
          subject: mutation.subject,
          operation_id: randomUUID(),
          source_version: version.source_version + index + 1,
        },
      })),
    }).data;
    if (!planned) throw new WebAuthorityHoldUnavailable();
    const reserved = await tx
      .insert(uts_web_authority_intents)
      .values({
        subject: mutation.subject,
        intent_id: planned.intent_id,
        phase: 'reserved',
        request: planned,
        lease_id: lease,
        due_at: foregroundLease,
      })
      .onConflictDoNothing();
    if (reserved.rowCount !== 1) throw new WebAuthorityHoldUnavailable();
    return { request: planned, batchDigest: null, transport };
  });
  if (!reservation) return null;
  const { request, batchDigest, transport } = reservation;
  const owns = intentOwner(request.intent_id, lease);
  if (suppliedTransport && !(await transport.ready())) {
    if (!batchDigest) {
      await db
        .delete(uts_web_authority_intents)
        .where(and(owns, leaseIsCurrent, eq(uts_web_authority_intents.phase, 'reserved')));
    }
    throw new WebAuthorityHoldUnavailable();
  }
  const prepared = batchDigest
    ? await transport.command('status', {
        intent_id: request.intent_id,
        subject: request.subject,
        batch_digest: batchDigest,
      })
    : await prepareHold(transport, !suppliedTransport, request);
  if (
    prepared === 'not_sent' ||
    (!batchDigest &&
      prepared?.outcome === 'refused' &&
      (prepared.error === 'heartbeat_stale' ||
        prepared.error === 'version_conflict' ||
        prepared.error === 'intent_conflict'))
  ) {
    await db
      .delete(uts_web_authority_intents)
      .where(and(owns, leaseIsCurrent, eq(uts_web_authority_intents.phase, 'reserved')));
  }
  if (
    prepared === 'not_sent' ||
    prepared?.outcome !== 'prepared' ||
    prepared.intent_id !== request.intent_id ||
    prepared.applied_count !== 0 ||
    (batchDigest !== null && prepared.batch_digest !== batchDigest)
  ) {
    throw new WebAuthorityHoldUnavailable();
  }
  if (!batchDigest) {
    const acknowledged = await db
      .update(uts_web_authority_intents)
      .set({ phase: 'prepared', batch_digest: prepared.batch_digest })
      .where(and(owns, leaseIsCurrent, eq(uts_web_authority_intents.phase, 'reserved')));
    if (acknowledged.rowCount !== 1) throw new WebAuthorityHoldUnavailable();
  }
  if (mutation.beforeApply) {
    // The provider write is irreversible and happens outside the source
    // transaction. Record custody first, so a failed or ambiguous call can
    // never be claimed as "nothing happened" and aborted by recovery.
    const fenced = await db
      .update(uts_web_authority_intents)
      .set({ recovery_required: true })
      .where(and(owns, leaseIsCurrent, eq(uts_web_authority_intents.phase, 'prepared')));
    if (fenced.rowCount !== 1) throw new WebAuthorityHoldUnavailable();
    try {
      await mutation.beforeApply();
    } catch {
      console.warn('[uts-web-authority] external reconciliation required', {
        subject: mutation.subject,
        intentId: request.intent_id,
      });
      throw new WebAuthorityHoldUnavailable();
    }
  }
  const committed = await db.transaction(async tx => {
    const actual = await mutation.plan(tx);
    if (!actual || mutationDigest(actual) !== request.mutation_digest)
      throw new WebAuthorityHoldUnavailable();
    const [version] = await tx
      .select({
        hold_required: uts_web_authority_versions.hold_required,
        deleted: uts_web_authority_versions.deleted,
        source_version: uts_web_authority_versions.source_version,
      })
      .from(uts_web_authority_versions)
      .where(subjectVersion(mutation.subject))
      .for('update');
    if (
      !version?.hold_required ||
      version.deleted ||
      version.source_version !== request.predecessor_version
    ) {
      throw new WebAuthorityHoldUnavailable();
    }
    const [intent] = await tx
      .select()
      .from(uts_web_authority_intents)
      .where(
        and(
          owns,
          leaseIsCurrent,
          eq(uts_web_authority_intents.phase, 'prepared'),
          eq(uts_web_authority_intents.batch_digest, prepared.batch_digest)
        )
      )
      .for('update');
    if (!intent) throw new WebAuthorityHoldUnavailable();
    const result = await mutation.apply(tx);
    if (
      mutationDigest({ mutation: actual.mutation, effects: result.effects }) !==
      request.mutation_digest
    ) {
      throw new Error('Actual Web authority effects do not match the prepared hold');
    }
    const deleted = actual.effects.some(
      event => event.kind === 'revoke' && event.body.reason === 'account_deleted'
    );
    const sourceVersion = request.predecessor_version + request.effects.length;
    const mailbox = actual.effects.findLast(effect => effect.kind === 'email');
    const copy = webAccountCopyEnabled();
    await tx
      .update(uts_web_authority_versions)
      .set({
        source_version: sourceVersion,
        ...(mailbox?.kind === 'email'
          ? { mailbox_unconfirmed: mailbox.body.move?.kind === 'unconfirmed' }
          : {}),
        ...(copy && actual.effects.some(invalidatesWebAccountCopy)
          ? { last_invalidating_version: sourceVersion }
          : {}),
        deleted,
      })
      .where(subjectVersion(mutation.subject));
    if (copy) {
      await markUtsAccountCopy(tx, [
        {
          subject: mutation.subject,
          source_version: sourceVersion,
          deleted,
        },
      ]);
    }
    await revokeInternalReadProxyOnAuthorityEvents(
      tx,
      actual.effects.map(effect => ({ subject: mutation.subject, ...effect }))
    );
    await tx
      .update(uts_web_authority_intents)
      .set({ phase: 'committed', due_at: sql`clock_timestamp()`, recovery_required: false })
      .where(owns);
    return result.value;
  });
  bumpBrowserSessionReadEpoch();
  return committed;
}

type HoldIntent = typeof uts_web_authority_intents.$inferSelect;
type ClaimIntentResult =
  | (Pick<
      HoldIntent,
      'subject' | 'phase' | 'intent_id' | 'request' | 'batch_digest' | 'lease_id'
    > & {
      recovery_required: false;
    })
  | (Pick<HoldIntent, 'subject' | 'phase'> & { recovery_required: true; due: boolean });

async function claimIntent() {
  return db.transaction(async tx => {
    // A multipart reservation the previous release staged for SCIM memberships is retired: nothing
    // here publishes those effects any more, and `claimIntent` never takes a reserved multipart
    // row, so it would pin readiness and the subject's holds forever. Its local mutation never
    // applied, so discarding the row discards the reservation.
    await tx.execute(sql`
      DELETE FROM ${uts_web_authority_intents} i
      WHERE i.phase = 'reserved' AND i.request ? 'multipart'
        AND i.due_at <= clock_timestamp()
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(i.request->'prepare'->'effects') AS effect
          WHERE effect->>'kind' <> 'membership'
        )
    `);
    // A foreground writer must prove this same lease and prepared phase in its transaction.
    // Acquiring the row after its lease expires gives a durable, mutually exclusive abort decision.
    const lease = randomUUID();
    const { rows } = await tx.execute<ClaimIntentResult>(sql`
      WITH claimed AS (
        UPDATE ${uts_web_authority_intents} i
        SET phase = CASE WHEN i.phase = 'committed' THEN 'committed' ELSE 'aborted' END,
            lease_id = ${lease},
            due_at = ${foregroundLease}
        WHERE i.intent_id = (
          SELECT intent_id
          FROM ${uts_web_authority_intents}
          WHERE due_at <= clock_timestamp()
            AND recovery_required = false
            AND NOT (phase = 'reserved' AND request ? 'multipart')
          ORDER BY due_at, subject
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING subject, phase, intent_id, request, batch_digest, lease_id
      ), custody AS (
        SELECT subject, phase, due_at <= clock_timestamp() AS due
        FROM ${uts_web_authority_intents}
        WHERE NOT EXISTS (SELECT 1 FROM claimed) AND recovery_required = true
        ORDER BY due_at
        LIMIT 1
      )
      SELECT subject, phase, intent_id, request, batch_digest, lease_id,
        false AS recovery_required, NULL::boolean AS due
      FROM claimed
      UNION ALL
      SELECT subject, phase, NULL, NULL, NULL, NULL, true, due
      FROM custody
    `);
    return rows[0] ?? null;
  });
}

export async function drainWebAuthorityHold(
  suppliedTransport?: WebAuthorityHoldTransport,
  reconcileDeletion?: (subject: string) => Promise<void>
) {
  if (!webAuthorityHoldEnabled()) return 'disabled';
  const transport = suppliedTransport ?? configuredTransport();
  if (!transport) return 'disabled';
  const row = await claimIntent();
  if (!row) return 'idle';
  if (row.recovery_required) {
    // Every non-progressing custody outcome advances the row's deadline, so
    // one quarantined subject cannot beat unrelated actionable work forever.
    const deferCustody = () =>
      db
        .update(uts_web_authority_intents)
        .set({ due_at: nextAttempt })
        .where(
          and(
            eq(uts_web_authority_intents.subject, row.subject),
            eq(uts_web_authority_intents.phase, row.phase),
            eq(uts_web_authority_intents.recovery_required, true)
          )
        );
    if (row.phase === 'committed') {
      await deferCustody();
      return 'recovery_required';
    }
    if (row.phase === 'prepared' && row.due && reconcileDeletion) {
      try {
        await reconcileDeletion(row.subject);
        return 'pending';
      } catch {
        await deferCustody();
        return 'external_reconciliation_required';
      }
    }
    console.warn('[uts-web-authority] external reconciliation required', {
      subject: row.subject,
    });
    await deferCustody();
    return 'external_reconciliation_required';
  }
  const owns = intentOwner(row.intent_id, row.lease_id);
  const markRecoveryRequired = async () => {
    const settled = await db
      .update(uts_web_authority_intents)
      .set({ recovery_required: true })
      .where(owns);
    return settled.rowCount === 1 ? 'recovery_required' : 'lost_lease';
  };
  const progress = HoldProgressSchema.safeParse(row.request).data;
  const request = progress?.prepare ?? HoldPlanSchema.safeParse(row.request).data;
  let acknowledged = progress?.acknowledged ?? 0;
  if (!request || request.intent_id !== row.intent_id || request.subject !== row.subject) {
    await db.update(uts_web_authority_intents).set({ due_at: nextAttempt }).where(owns);
    return 'failed';
  }
  const terminal = row.phase === 'committed' ? 'committed' : 'aborted';
  const expectedCount = terminal === 'committed' ? request.effects.length : 0;
  const digest = row.batch_digest;
  if (!digest && terminal === 'aborted') {
    const answer = await transport.cancel({ intent_id: row.intent_id, subject: row.subject });
    if (
      answer?.outcome !== 'refused' &&
      answer?.intent_id === row.intent_id &&
      answer.subject === row.subject &&
      (answer.outcome === 'canceled' ||
        (answer.outcome === 'aborted' && answer.applied_count === 0))
    ) {
      const removed = await db.delete(uts_web_authority_intents).where(owns);
      return removed.rowCount === 1 ? 'aborted' : 'lost_lease';
    }
  }
  if (digest) {
    const reference = { intent_id: row.intent_id, subject: row.subject, batch_digest: digest };
    const status = await transport.command('status', reference);
    if (
      terminal === 'committed' &&
      status?.outcome === 'refused' &&
      status.error === 'credential_recovery_required'
    ) {
      return await markRecoveryRequired();
    }
    if (matchesReceipt(status, reference, terminal, expectedCount)) {
      const removed = await db.delete(uts_web_authority_intents).where(owns);
      return removed.rowCount === 1 ? terminal : 'lost_lease';
    }
    if (
      status?.outcome === 'prepared' &&
      status.intent_id === reference.intent_id &&
      status.batch_digest === digest &&
      status.applied_count >= acknowledged &&
      status.applied_count <= expectedCount
    ) {
      let sent = true;
      if (terminal === 'committed') {
        // The receiver advances its applied counter before publishing to the
        // revocation feed. Only an endpoint acknowledgement advances our cursor.
        const start = acknowledged;
        const limit = Math.min(start + AUTHORITY_HOLD_CHUNK_SIZE, request.effects.length);
        const deadline = AbortSignal.timeout(45_000);
        while (acknowledged < limit && !deadline.aborted) {
          if (!(await transport.effect(request.effects[acknowledged]))) {
            sent = false;
            break;
          }
          acknowledged++;
        }
        if (acknowledged !== start) {
          const saved = await db
            .update(uts_web_authority_intents)
            .set({ request: { prepare: request, acknowledged } })
            .where(owns);
          if (saved.rowCount !== 1) return 'lost_lease';
        }
        if (sent && acknowledged < request.effects.length) {
          const yielded = await db
            .update(uts_web_authority_intents)
            .set({ due_at: sql`clock_timestamp()` })
            .where(owns);
          return yielded.rowCount === 1 ? 'pending' : 'lost_lease';
        }
      }
      if (sent) {
        const answer = await transport.command(
          terminal === 'committed' ? 'commit' : 'abort',
          reference
        );
        if (matchesReceipt(answer, reference, terminal, expectedCount)) {
          const removed = await db.delete(uts_web_authority_intents).where(owns);
          return removed.rowCount === 1 ? terminal : 'lost_lease';
        }
        if (
          terminal === 'committed' &&
          answer?.outcome === 'refused' &&
          answer.error === 'credential_recovery_required'
        ) {
          return await markRecoveryRequired();
        }
      }
    }
  }
  await db.update(uts_web_authority_intents).set({ due_at: nextAttempt }).where(owns);
  return 'failed';
}
