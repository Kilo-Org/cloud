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
  AUTHORITY_HOLD_MAX_EFFECTS,
  authorityHoldPlanDigest,
  AuthorityHoldCancelAnswerSchema,
  AuthorityHoldChunkAnswerSchema,
  AuthorityHoldAnswerSchema,
  AuthorityHoldPrepareSchema,
  UTS_AUTHORITY_HOLD_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  type AuthorityHoldCancelAnswer,
  type AuthorityHoldCancelRequest,
  type AuthorityHoldChunkAnswer,
  type AuthorityHoldChunkRequest,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
} from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { webAuthorityTransportConfig } from './web-authority-transport';
import { webAccountCopyEnabled } from './account-import-config';
import { markUtsAccountCopy } from './account-import-marker';
import { invalidatesWebAccountCopy } from './web-authority-events';
import { createUtsImportReadiness } from './account-import-readiness';
import { createWebAuthoritySender, type WebAuthorityScope } from './web-authority-drain';
import {
  webAuthorityEnabled,
  withWebAuthorityWriter,
  type UserAuthorityEvent,
} from './web-authority-outbox';
import { withWebAuthorityReadiness } from './web-authority-readiness';

type Effect = AuthorityHoldPrepare['effects'][number];
const HoldPlanSchema = AuthorityHoldPrepareSchema.safeExtend({
  effects: z
    .array(AuthorityHoldPrepareSchema.shape.effects.element)
    .min(1)
    .max(AUTHORITY_HOLD_MAX_EFFECTS),
}).refine(
  plan =>
    plan.effects.length <= AUTHORITY_HOLD_CHUNK_SIZE ||
    plan.effects.every(effect => effect.kind === 'membership' && effect.body.role === null)
);
const MultipartSchema = z.strictObject({
  parts: z.array(z.string()).min(2),
  nextOffset: z.number().int().nonnegative(),
});
type Multipart = z.infer<typeof MultipartSchema>;
const HoldProgressSchema = z
  .strictObject({
    prepare: HoldPlanSchema,
    acknowledged: z.number().int().nonnegative(),
    multipart: MultipartSchema.optional(),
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
  prepareChunk: (
    request: AuthorityHoldChunkRequest,
    deadline?: AbortSignal
  ) => Promise<AuthorityHoldChunkAnswer | null>;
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

export function webAuthorityHoldEnabled() {
  return webAuthorityEnabled() && process.env.UTS_WEB_AUTHORITY_HOLD === 'on';
}

function subjectVersion(subject: string) {
  return and(
    eq(uts_web_authority_versions.stream, 'user'),
    eq(uts_web_authority_versions.subject, subject)
  );
}

export async function requiresWebAuthorityHold(
  subject: string,
  fromDb: typeof db | DrizzleTransaction = db
) {
  if (!webAuthorityEnabled()) return false;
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
  const send = createWebAuthoritySender({ issuer, mint }, { replayHeldEffects: true });
  const check = createUtsImportReadiness(issuer, ({ scope }) => mint(scope));
  async function post<Answer extends { outcome: string }>(
    action: AuthorityHoldAction | 'cancel' | 'prepare-chunk',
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
      const answer = answerSchema.safeParse(await response.json()).data;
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
    prepareChunk: (request, deadline) =>
      post('prepare-chunk', request, AuthorityHoldChunkAnswerSchema, deadline),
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
      return result.state === 'done';
    },
  };
}

async function prepareHold(
  transport: WebAuthorityHoldTransport,
  requireReadiness: boolean,
  request: AuthorityHoldPrepare,
  multipart: Multipart | undefined,
  stage: (nextOffset: number) => Promise<boolean>
): Promise<AuthorityHoldAnswer | null> {
  const { effects, ...reference } = request;
  const signal = AbortSignal.timeout(45_000);
  const send = async <T>(call: (deadline: AbortSignal) => Promise<T>) =>
    requireReadiness
      ? ((await withWebAuthorityReadiness(signal, call, {
          intentId: request.intent_id,
        })) ?? null)
      : call(signal);
  if (!multipart) return send(deadline => transport.command('prepare', request, deadline));
  const plan_digest = await authorityHoldPlanDigest(multipart.parts);
  let offset = multipart.nextOffset;
  while (offset < effects.length && !signal.aborted) {
    const effects_json = multipart.parts[offset / AUTHORITY_HOLD_CHUNK_SIZE];
    if (effects_json === undefined) return null;
    const answer = await send(deadline =>
      transport.prepareChunk(
        {
          ...reference,
          offset,
          total_effects: effects.length,
          plan_digest,
          effects_json,
        },
        deadline
      )
    );
    if (answer?.outcome !== 'staged') return answer;
    if (
      answer.intent_id !== request.intent_id ||
      answer.subject !== request.subject ||
      answer.plan_digest !== plan_digest ||
      answer.next_offset < offset + AUTHORITY_HOLD_CHUNK_SIZE ||
      answer.next_offset % AUTHORITY_HOLD_CHUNK_SIZE !== 0 ||
      answer.next_offset >= effects.length
    )
      return null;
    offset = answer.next_offset;
    if (!(await stage(offset))) return null;
  }
  return null;
}

function configuredTransport() {
  const config = webAuthorityTransportConfig();
  return config === null ? null : createWebAuthorityHoldTransport(config);
}

export class WebAuthorityHoldUnavailable extends Error {
  constructor() {
    super('Could not confirm the authority change. Try again shortly.');
    this.name = 'WebAuthorityHoldUnavailable';
  }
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
  if (!webAuthorityHoldEnabled()) throw new WebAuthorityHoldUnavailable();
  const transport = suppliedTransport ?? configuredTransport();
  if (!transport) throw new WebAuthorityHoldUnavailable();
  if (suppliedTransport && !(await transport.ready())) throw new WebAuthorityHoldUnavailable();
  const lease = randomUUID();
  const reservation = await withWebAuthorityWriter(async tx => {
    const plan = await mutation.plan(tx);
    if (!plan) return null;
    const [version] = await tx
      .select()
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
      const staged = existing.phase === 'reserved' && progress?.multipart;
      if (
        (!custody && !staged) ||
        !previous ||
        previous.subject !== mutation.subject ||
        previous.intent_id !== existing.intent_id ||
        previous.mutation_digest !== digest ||
        previous.predecessor_version !== version.source_version ||
        (custody && !existing.batch_digest)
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
      return {
        request: previous,
        multipart: progress?.multipart,
        batchDigest: existing.batch_digest,
      };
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
    const parts: string[] = [];
    if (planned.effects.length > AUTHORITY_HOLD_CHUNK_SIZE) {
      for (let offset = 0; offset < planned.effects.length; offset += AUTHORITY_HOLD_CHUNK_SIZE) {
        parts.push(
          JSON.stringify(planned.effects.slice(offset, offset + AUTHORITY_HOLD_CHUNK_SIZE))
        );
      }
    }
    const multipart = parts.length ? { parts, nextOffset: 0 } : undefined;
    const reserved = await tx
      .insert(uts_web_authority_intents)
      .values({
        subject: mutation.subject,
        intent_id: planned.intent_id,
        phase: 'reserved',
        request: multipart ? { prepare: planned, acknowledged: 0, multipart } : planned,
        lease_id: lease,
        due_at: foregroundLease,
      })
      .onConflictDoNothing();
    if (reserved.rowCount !== 1) throw new WebAuthorityHoldUnavailable();
    return { request: planned, multipart, batchDigest: null };
  });
  if (!reservation) return null;
  const { request, multipart, batchDigest } = reservation;
  const owns = intentOwner(request.intent_id, lease);
  const prepared = batchDigest
    ? await transport.command('status', {
        intent_id: request.intent_id,
        subject: request.subject,
        batch_digest: batchDigest,
      })
    : await prepareHold(transport, !suppliedTransport, request, multipart, async nextOffset => {
        if (!multipart) return false;
        const saved = await db
          .update(uts_web_authority_intents)
          .set({
            request: {
              prepare: request,
              acknowledged: 0,
              multipart: { parts: multipart.parts, nextOffset },
            },
          })
          .where(and(owns, leaseIsCurrent));
        return saved.rowCount === 1;
      });
  if (
    !multipart &&
    !batchDigest &&
    prepared?.outcome === 'refused' &&
    (prepared.error === 'heartbeat_stale' ||
      prepared.error === 'membership_not_ready' ||
      prepared.error === 'version_conflict')
  ) {
    await db
      .delete(uts_web_authority_intents)
      .where(and(owns, leaseIsCurrent, eq(uts_web_authority_intents.phase, 'reserved')));
  }
  if (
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
  return db.transaction(async tx => {
    const actual = await mutation.plan(tx);
    if (!actual || mutationDigest(actual) !== request.mutation_digest)
      throw new WebAuthorityHoldUnavailable();
    const [version] = await tx
      .select()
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
    await tx
      .update(uts_web_authority_intents)
      .set({ phase: 'committed', due_at: sql`clock_timestamp()`, recovery_required: false })
      .where(owns);
    return result.value;
  });
}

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
    const [row] = await tx
      .select()
      .from(uts_web_authority_intents)
      .where(
        and(
          lte(uts_web_authority_intents.due_at, sql<string>`clock_timestamp()`),
          eq(uts_web_authority_intents.recovery_required, false),
          sql`NOT (${uts_web_authority_intents.phase} = 'reserved' AND ${uts_web_authority_intents.request} ? 'multipart')`
        )
      )
      .orderBy(uts_web_authority_intents.due_at, uts_web_authority_intents.subject)
      .limit(1)
      .for('update', { skipLocked: true });
    if (!row) return null;
    // A foreground writer must prove this same lease and prepared phase in its transaction.
    // Acquiring the row after its lease expires gives a durable, mutually exclusive abort decision.
    const phase = row.phase === 'committed' ? 'committed' : 'aborted';
    const lease = randomUUID();
    await tx
      .update(uts_web_authority_intents)
      .set({ phase, lease_id: lease, due_at: foregroundLease })
      .where(eq(uts_web_authority_intents.intent_id, row.intent_id));
    return { ...row, phase, lease_id: lease };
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
  if (!row) {
    const [custody] = await db
      .select({
        subject: uts_web_authority_intents.subject,
        phase: uts_web_authority_intents.phase,
        due: sql<boolean>`${uts_web_authority_intents.due_at} <= clock_timestamp()`,
      })
      .from(uts_web_authority_intents)
      .where(eq(uts_web_authority_intents.recovery_required, true))
      .orderBy(uts_web_authority_intents.due_at)
      .limit(1);
    if (!custody) return 'idle';
    if (custody.phase === 'committed') return 'recovery_required';
    if (custody.phase === 'prepared' && custody.due && reconcileDeletion) {
      try {
        await reconcileDeletion(custody.subject);
        return 'pending';
      } catch {
        return 'external_reconciliation_required';
      }
    }
    console.warn('[uts-web-authority] external reconciliation required', {
      subject: custody.subject,
    });
    return 'external_reconciliation_required';
  }
  const owns = intentOwner(row.intent_id, row.lease_id);
  const progress = HoldProgressSchema.safeParse(row.request).data;
  const request = progress?.prepare ?? HoldPlanSchema.safeParse(row.request).data;
  let acknowledged = progress?.acknowledged ?? 0;
  if (!request || request.intent_id !== row.intent_id || request.subject !== row.subject)
    return 'failed';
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
        if (answer?.outcome === 'refused' && answer.error === 'credential_recovery_required') {
          const settled = await db
            .update(uts_web_authority_intents)
            .set({ recovery_required: true })
            .where(owns);
          return settled.rowCount === 1 ? 'recovery_required' : 'lost_lease';
        }
      }
    }
  }
  await db.update(uts_web_authority_intents).set({ due_at: nextAttempt }).where(owns);
  return 'failed';
}
