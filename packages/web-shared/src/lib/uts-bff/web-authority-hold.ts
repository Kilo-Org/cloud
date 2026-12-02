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
  AuthorityHoldAnswerSchema,
  AuthorityHoldPrepareSchema,
  UTS_AUTHORITY_HOLD_PATH_PREFIX,
  UTS_AUTHORITY_SCOPE,
  UTS_ENDPOINTS,
  UTS_INTERNAL_AUDIENCE,
  type AuthorityHoldAction,
  type AuthorityHoldAnswer,
  type AuthorityHoldPrepare,
  type AuthorityHoldReference,
} from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { createUtsImportReadiness } from './account-import-readiness';
import { createWebAuthoritySender, type WebAuthorityScope } from './web-authority-drain';
import {
  webAuthorityEnabled,
  acquireWebAuthoritySenderFence,
  type UserAuthorityEvent,
} from './web-authority-outbox';
import {
  runHeldWebOrganizationAuthorityMutation,
  type OrganizationAuthorityMutation,
} from './web-organization-authority-hold';

type Effect = AuthorityHoldPrepare['effects'][number];
const HoldProgressSchema = z
  .strictObject({
    prepare: AuthorityHoldPrepareSchema,
    acknowledged: z.number().int().nonnegative(),
  })
  .refine(progress => progress.acknowledged <= progress.prepare.effects.length);
export type WebAuthorityHoldTransport = {
  ready: () => Promise<boolean>;
  command: (
    action: AuthorityHoldAction,
    request: AuthorityHoldPrepare | AuthorityHoldReference
  ) => Promise<AuthorityHoldAnswer | null>;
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
  const send = createWebAuthoritySender({ issuer, mint });
  const check = createUtsImportReadiness(issuer, ({ scope }) => mint(scope));
  return {
    ready: () => check(AbortSignal.timeout(8000)),
    async command(action, request) {
      try {
        const token = await mint(UTS_AUTHORITY_SCOPE);
        const response = await fetch(new URL(UTS_AUTHORITY_HOLD_PATH_PREFIX + action, issuer), {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        if (response.status !== 200 && response.status !== 409) {
          await response.body?.cancel();
          return null;
        }
        const answer = AuthorityHoldAnswerSchema.safeParse(await response.json()).data;
        if (!answer || (response.status === 409) !== (answer.outcome === 'refused')) return null;
        return answer;
      } catch {
        return null;
      }
    },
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

const production = createWebAuthorityHoldTransport({
  issuer: UTS_ENDPOINTS.production.issuer,
  mint: scope => stsServiceToken('production', { audience: UTS_INTERNAL_AUDIENCE, scope }),
});
const isProduction = () =>
  process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production';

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
  mutation: SourceMutation<Result> | OrganizationAuthorityMutation<Result>,
  transport = production
): Promise<Result | null> {
  if ('organizationId' in mutation) return runHeldWebOrganizationAuthorityMutation(mutation);
  if (!webAuthorityHoldEnabled() || (transport === production && !isProduction())) {
    throw new WebAuthorityHoldUnavailable();
  }
  if (!(await transport.ready())) throw new WebAuthorityHoldUnavailable();
  const lease = randomUUID();
  const request = await db.transaction(async tx => {
    await acquireWebAuthoritySenderFence(tx);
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
          eq(uts_web_authority_outbox.subject, mutation.subject)
        )
      )
      .limit(1);
    if (older) throw new WebAuthorityHoldUnavailable();
    const planned = AuthorityHoldPrepareSchema.parse({
      intent_id: randomUUID(),
      subject: mutation.subject,
      predecessor_version: version.source_version,
      mutation_digest: mutationDigest(plan),
      effects: plan.effects.map(({ kind, body }, index) => ({
        kind,
        body: {
          ...body,
          subject: mutation.subject,
          operation_id: randomUUID(),
          source_version: version.source_version + index + 1,
        },
      })),
    });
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
    return planned;
  });
  if (!request) return null;
  const prepared = await transport.command('prepare', request);
  const owns = intentOwner(request.intent_id, lease);
  if (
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
    prepared.applied_count !== 0
  ) {
    throw new WebAuthorityHoldUnavailable();
  }
  const acknowledged = await db
    .update(uts_web_authority_intents)
    .set({ phase: 'prepared', batch_digest: prepared.batch_digest })
    .where(and(owns, leaseIsCurrent, eq(uts_web_authority_intents.phase, 'reserved')));
  if (acknowledged.rowCount !== 1) throw new WebAuthorityHoldUnavailable();
  if (mutation.beforeApply) {
    // The provider write is irreversible and happens outside the source
    // transaction. Record custody first, so a failed or ambiguous call can
    // never be claimed as "nothing happened" and aborted by recovery.
    const fenced = await db
      .update(uts_web_authority_intents)
      .set({ recovery_required: true })
      .where(
        and(
          owns,
          leaseIsCurrent,
          eq(uts_web_authority_intents.phase, 'prepared'),
          eq(uts_web_authority_intents.recovery_required, false)
        )
      );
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
    await tx
      .update(uts_web_authority_versions)
      .set({
        source_version: request.predecessor_version + request.effects.length,
        deleted,
      })
      .where(subjectVersion(mutation.subject));
    await tx
      .update(uts_web_authority_intents)
      .set({ phase: 'committed', due_at: sql`clock_timestamp()`, recovery_required: false })
      .where(owns);
    return result.value;
  });
}

async function claimIntent() {
  return db.transaction(async tx => {
    const [row] = await tx
      .select()
      .from(uts_web_authority_intents)
      .where(
        and(
          lte(uts_web_authority_intents.due_at, sql<string>`clock_timestamp()`),
          eq(uts_web_authority_intents.recovery_required, false)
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

export async function drainWebAuthorityHold(transport = production) {
  if (!webAuthorityHoldEnabled() || (transport === production && !isProduction()))
    return 'disabled';
  const row = await claimIntent();
  if (!row) {
    const [custody] = await db
      .select({ subject: uts_web_authority_intents.subject })
      .from(uts_web_authority_intents)
      .where(eq(uts_web_authority_intents.recovery_required, true))
      .limit(1);
    if (!custody) return 'idle';
    console.warn('[uts-web-authority] external reconciliation required', {
      subject: custody.subject,
    });
    return 'external_reconciliation_required';
  }
  const owns = intentOwner(row.intent_id, row.lease_id);
  const progress = HoldProgressSchema.safeParse(row.request).data;
  const request = progress?.prepare ?? AuthorityHoldPrepareSchema.safeParse(row.request).data;
  let acknowledged = progress?.acknowledged ?? 0;
  if (!request || request.intent_id !== row.intent_id || request.subject !== row.subject)
    return 'failed';
  const terminal = row.phase === 'committed' ? 'committed' : 'aborted';
  const expectedCount = terminal === 'committed' ? request.effects.length : 0;
  let digest = row.batch_digest;
  if (!digest && terminal === 'aborted') {
    const prepared = await transport.command('prepare', request);
    if (
      (prepared?.outcome === 'prepared' || prepared?.outcome === 'aborted') &&
      prepared.intent_id === row.intent_id &&
      prepared.applied_count === 0
    ) {
      digest = prepared.batch_digest;
      await db.update(uts_web_authority_intents).set({ batch_digest: digest }).where(owns);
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
      status.applied_count <= expectedCount
    ) {
      let sent = true;
      if (terminal === 'committed') {
        // The receiver advances its applied counter before publishing to the
        // revocation feed. Only an endpoint acknowledgement advances our cursor.
        while (acknowledged < request.effects.length) {
          if (!(await transport.effect(request.effects[acknowledged]))) {
            sent = false;
            break;
          }
          acknowledged++;
          const saved = await db
            .update(uts_web_authority_intents)
            .set({ request: { prepare: request, acknowledged } })
            .where(owns);
          if (saved.rowCount !== 1) return 'lost_lease';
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
