import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { and, eq, gt, inArray, lte, ne, sql } from 'drizzle-orm';
import {
  uts_web_authority_outbox,
  uts_web_authority_versions,
  uts_web_organization_authority_intents as intents,
} from '@kilocode/db/schema';
import {
  OrganizationAuthorityHoldAnswerSchema,
  OrganizationAuthorityHoldCancelAnswerSchema,
  OrganizationAuthorityHoldRequestSchema,
  OrganizationAuthorityEffectSchema,
  type OrganizationAuthorityEffect,
  type OrganizationAuthorityHoldAnswer,
  type OrganizationAuthorityHoldCancelRequest,
  type OrganizationAuthorityHoldCancelAnswer,
  type OrganizationAuthorityHoldRequest,
  UTS_AUTHORITY_SCOPE,
  UTS_ENDPOINTS,
  UTS_INTERNAL_AUDIENCE,
  UTS_ORGANIZATION_AUTHORITY_HOLD_PATH,
} from '@kilocode/uts-contracts';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { withWebAuthorityReadiness } from './web-authority-readiness';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { webAuthorityEnabled, acquireWebAuthoritySenderFence } from './web-authority-outbox';

export type { OrganizationAuthorityEffect } from '@kilocode/uts-contracts';
type Plan = {
  domains: string[];
  effect: OrganizationAuthorityEffect;
  mutation: readonly (string | number | boolean | null)[];
};
export type OrganizationAuthorityMutation<Result> = {
  organizationId: string;
  plan: (tx: DrizzleTransaction) => Promise<Plan | null>;
  beforeApply?: () => Promise<void>;
  apply: (tx: DrizzleTransaction) => Promise<{
    value: Result;
    effect: OrganizationAuthorityEffect;
    workosOrganizationId: string;
  }>;
};

type Transport = (
  request: OrganizationAuthorityHoldRequest | OrganizationAuthorityHoldCancelRequest
) => Promise<OrganizationAuthorityHoldAnswer | OrganizationAuthorityHoldCancelAnswer | null>;
const lease = sql<string>`clock_timestamp() + interval '75 seconds'`;
const isCurrent = gt(intents.due_at, sql<string>`clock_timestamp()`);
const changed = sql<string>`clock_timestamp()`;
const retry = sql<string>`clock_timestamp() + interval '30 seconds'`;

export class WebOrganizationAuthorityHoldUnavailable extends Error {
  constructor() {
    super("SSO changes are paused while your organization's sign-in is migrated; try again later");
    this.name = 'WebOrganizationAuthorityHoldUnavailable';
  }
}

/**
 * The version and intent keys are text while the organization row is a UUID, so
 * the same organization has two spellings on the wire and one in Postgres. Every
 * hold key is the canonical lowercase form; otherwise an uppercase caller misses
 * the enrollment row and enqueues under a second key.
 */
export function canonicalOrganizationId(id: string): string {
  return id.toLowerCase();
}

function orgVersion(id: string) {
  return and(
    eq(uts_web_authority_versions.stream, 'organization'),
    eq(uts_web_authority_versions.subject, canonicalOrganizationId(id)),
    eq(uts_web_authority_versions.deleted, false)
  );
}

function enabled() {
  return (
    webAuthorityEnabled() &&
    process.env.UTS_WEB_AUTHORITY_HOLD === 'on' &&
    process.env.UTS_WEB_ORGANIZATION_AUTHORITY_HOLD === 'on'
  );
}

export async function requiresWebOrganizationAuthorityHold(id: string): Promise<boolean> {
  if (!webAuthorityEnabled()) return false;
  const [version] = await db
    .select({ held: uts_web_authority_versions.hold_required })
    .from(uts_web_authority_versions)
    .where(orgVersion(id));
  return version?.held === true;
}

/**
 * The durable provider binding an organization's authority was last settled
 * against. SSO writes read it before contacting WorkOS so a provider that was
 * deleted or recreated cannot be observed as the predecessor of a newer source
 * version.
 */
export async function readOrganizationAuthorityBinding(id: string) {
  const [row] = await db
    .select({
      sourceVersion: uts_web_authority_versions.source_version,
      workosOrganizationId: uts_web_authority_versions.workos_organization_id,
    })
    .from(uts_web_authority_versions)
    .where(orgVersion(id));
  return row ?? null;
}

/** The same binding read under its row lock, for a final transaction. */
export async function lockOrganizationAuthorityBinding(tx: DrizzleTransaction, id: string) {
  const [row] = await tx
    .select({
      sourceVersion: uts_web_authority_versions.source_version,
      workosOrganizationId: uts_web_authority_versions.workos_organization_id,
    })
    .from(uts_web_authority_versions)
    .where(orgVersion(id))
    .for('update');
  return row ?? null;
}

/**
 * Refuses a hierarchy or binding write that would move an enrolled
 * organization, or a domain inherited from an enrolled old/new root, while UTS
 * still advertises the previous authority. Enrolled hierarchy changes need a
 * prepared hold; #13514's writers take the canonical locks but do not reserve
 * one, so they refuse instead.
 */
export async function assertNoHeldOrganizationAuthority(
  tx: DrizzleTransaction,
  organizationIds: readonly (string | null | undefined)[]
): Promise<void> {
  if (!webAuthorityEnabled()) return;
  const subjects = [
    ...new Set(
      organizationIds.filter((id): id is string => Boolean(id)).map(canonicalOrganizationId)
    ),
  ].sort();
  if (subjects.length === 0) return;
  const [held] = await tx
    .select({ subject: uts_web_authority_versions.subject })
    .from(uts_web_authority_versions)
    .where(
      and(
        eq(uts_web_authority_versions.stream, 'organization'),
        eq(uts_web_authority_versions.hold_required, true),
        eq(uts_web_authority_versions.deleted, false),
        inArray(uts_web_authority_versions.subject, subjects)
      )
    )
    .limit(1);
  if (held) throw new WebOrganizationAuthorityHoldUnavailable();
}

export function createOrganizationAuthorityHoldTransport(
  issuer: string,
  mint: () => Promise<string>
): Transport {
  const url = new URL(UTS_ORGANIZATION_AUTHORITY_HOLD_PATH, issuer);
  return async request => {
    try {
      const signal = AbortSignal.timeout(8000);
      const token = await mint();
      signal.throwIfAborted();
      const response = await fetch(url, {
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
      const schema =
        request.action === 'cancel'
          ? OrganizationAuthorityHoldCancelAnswerSchema
          : OrganizationAuthorityHoldAnswerSchema;
      const answer = schema.safeParse(await response.json()).data;
      return answer && (response.status === 409) === (answer.outcome === 'refused') ? answer : null;
    } catch {
      return null;
    }
  };
}

const production = createOrganizationAuthorityHoldTransport(UTS_ENDPOINTS.production.issuer, () =>
  stsServiceToken('production', { audience: UTS_INTERNAL_AUDIENCE, scope: UTS_AUTHORITY_SCOPE })
);
const isProduction = () =>
  process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production';

function bindPlan(plan: Plan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

function matches(
  answer: OrganizationAuthorityHoldAnswer | OrganizationAuthorityHoldCancelAnswer | null,
  request: OrganizationAuthorityHoldRequest
) {
  return answer?.outcome !== 'refused' &&
    answer?.outcome !== 'canceled' &&
    answer?.intent_id === request.intent_id &&
    answer.app_organization_id === request.app_organization_id
    ? answer
    : null;
}

export async function runHeldWebOrganizationAuthorityMutation<Result>(
  mutation: OrganizationAuthorityMutation<Result>,
  send = production
): Promise<Result | null> {
  if (!enabled() || (send === production && !isProduction()))
    throw new WebOrganizationAuthorityHoldUnavailable();
  const leaseId = randomUUID();
  const organizationId = canonicalOrganizationId(mutation.organizationId);
  const request = await db.transaction(async tx => {
    await acquireWebAuthoritySenderFence(tx);
    const plan = await mutation.plan(tx);
    if (plan === null) return null;
    const [version] = await tx
      .select()
      .from(uts_web_authority_versions)
      .where(orgVersion(organizationId))
      .for('update');
    if (!version?.hold_required || version.deleted)
      throw new WebOrganizationAuthorityHoldUnavailable();
    const [older] = await tx
      .select({ operation: uts_web_authority_outbox.operation_id })
      .from(uts_web_authority_outbox)
      .where(
        and(
          eq(uts_web_authority_outbox.stream, 'organization'),
          eq(uts_web_authority_outbox.subject, organizationId)
        )
      )
      .limit(1);
    if (older) throw new WebOrganizationAuthorityHoldUnavailable();
    const request = OrganizationAuthorityHoldRequestSchema.parse({
      action: 'prepare',
      intent_id: randomUUID(),
      app_organization_id: organizationId,
      predecessor_version: version.source_version,
      domains: plan.domains,
      effect: plan.effect,
      mutation_digest: bindPlan(plan),
    });
    if (request.action !== 'prepare') throw new WebOrganizationAuthorityHoldUnavailable();
    const result = await tx
      .insert(intents)
      .values({
        organization_id: organizationId,
        intent_id: request.intent_id,
        phase: 'reserved',
        request,
        due_at: lease,
        lease_id: leaseId,
      })
      .onConflictDoNothing();
    if (result.rowCount !== 1) throw new WebOrganizationAuthorityHoldUnavailable();
    return request;
  });
  if (!request) return null;
  const answer =
    send === production
      ? await withWebAuthorityReadiness(AbortSignal.timeout(30_000), () => send(request), {
          stream: 'organization',
          intentId: request.intent_id,
        })
      : await send(request);
  const owned = and(eq(intents.intent_id, request.intent_id), eq(intents.lease_id, leaseId));
  if (
    answer?.outcome === 'refused' &&
    (answer.error === 'heartbeat_stale' ||
      answer.error === 'version_conflict' ||
      answer.error === 'scope_conflict' ||
      answer.error === 'domain_conflict' ||
      answer.error === 'policy_conflict')
  ) {
    await db.delete(intents).where(and(owned, eq(intents.phase, 'reserved'), isCurrent));
  }
  const prepared = answer?.outcome === 'prepared' ? matches(answer, request) : null;
  if (prepared?.outcome !== 'prepared') throw new WebOrganizationAuthorityHoldUnavailable();
  const phase = mutation.beforeApply ? 'external_pending' : 'prepared';
  const saved = await db
    .update(intents)
    .set({ phase, batch_digest: prepared.batch_digest })
    .where(and(owned, eq(intents.phase, 'reserved'), isCurrent));
  if (saved.rowCount !== 1) throw new WebOrganizationAuthorityHoldUnavailable();
  // A lost response or interrupted external change is not proof nothing happened.
  if (mutation.beforeApply) {
    try {
      await mutation.beforeApply();
    } catch {
      console.warn('[uts-web-org-authority] external reconciliation required', {
        organizationId: mutation.organizationId,
        intentId: request.intent_id,
      });
      throw new WebOrganizationAuthorityHoldUnavailable();
    }
  }
  return db.transaction(async tx => {
    const actual = await mutation.plan(tx);
    if (!actual || bindPlan(actual) !== request.mutation_digest)
      throw new WebOrganizationAuthorityHoldUnavailable();
    const [version] = await tx
      .select()
      .from(uts_web_authority_versions)
      .where(orgVersion(organizationId))
      .for('update');
    if (
      !version?.hold_required ||
      version.deleted ||
      version.source_version !== request.predecessor_version
    ) {
      throw new WebOrganizationAuthorityHoldUnavailable();
    }
    const [current] = await tx
      .select({ id: intents.intent_id })
      .from(intents)
      .where(and(owned, eq(intents.phase, phase), isCurrent))
      .for('update');
    if (!current) throw new WebOrganizationAuthorityHoldUnavailable();
    const result = await mutation.apply(tx);
    if (
      JSON.stringify(OrganizationAuthorityEffectSchema.parse(result.effect)) !==
        JSON.stringify(request.effect) ||
      (request.effect.kind === 'sync' &&
        request.effect.workos_organization_id !== result.workosOrganizationId)
    ) {
      throw new WebOrganizationAuthorityHoldUnavailable();
    }
    const effect = request.effect;
    const nextVersion = version.source_version + 1;
    await tx
      .update(uts_web_authority_versions)
      .set({
        source_version: nextVersion,
        workos_organization_id: result.workosOrganizationId,
        settled_sso:
          effect.kind === 'bootstrap'
            ? [organizationId, nextVersion, null, 'optional', [], []]
            : [
                organizationId,
                nextVersion,
                effect.workos_connection_ids.length > 0 ? effect.workos_organization_id : null,
                effect.enforcement,
                effect.workos_connection_ids.sort(),
                effect.verified_domains.sort(),
              ],
      })
      .where(orgVersion(organizationId));
    await tx.update(intents).set({ phase: 'committed', due_at: changed }).where(owned);
    return result.value;
  });
}

export async function drainWebOrganizationAuthorityHold(send = production) {
  if (!enabled() || (send === production && !isProduction())) return 'disabled';
  const row = await db.transaction(async tx => {
    const [next] = await tx
      .select()
      .from(intents)
      .where(
        and(
          lte(intents.due_at, sql<string>`clock_timestamp()`),
          ne(intents.phase, 'external_pending')
        )
      )
      .orderBy(intents.due_at, intents.organization_id)
      .limit(1)
      .for('update', { skipLocked: true });
    if (!next) return null;
    const leaseId = randomUUID();
    const phase = next.phase === 'committed' ? 'committed' : 'aborted';
    await tx
      .update(intents)
      .set({ phase, lease_id: leaseId, due_at: lease })
      .where(eq(intents.intent_id, next.intent_id));
    return { ...next, phase, lease_id: leaseId };
  });
  if (!row) {
    const [pending] = await db
      .select({ organizationId: intents.organization_id, intentId: intents.intent_id })
      .from(intents)
      .where(and(eq(intents.phase, 'external_pending'), lte(intents.due_at, changed)))
      .orderBy(intents.due_at)
      .limit(1);
    if (!pending) return 'idle';
    console.warn('[uts-web-org-authority] external reconciliation required', pending);
    return 'external_reconciliation_required';
  }
  const owned = and(eq(intents.intent_id, row.intent_id), eq(intents.lease_id, row.lease_id));
  const prepared = OrganizationAuthorityHoldRequestSchema.safeParse(row.request).data;
  if (
    prepared?.action !== 'prepare' ||
    prepared.intent_id !== row.intent_id ||
    prepared.app_organization_id !== row.organization_id
  )
    return 'failed';
  const ref = { intent_id: row.intent_id, app_organization_id: row.organization_id };
  if (!row.batch_digest && row.phase === 'aborted') {
    const answer = await send({ ...ref, action: 'cancel' });
    if (
      (answer?.outcome === 'canceled' || answer?.outcome === 'aborted') &&
      answer.intent_id === ref.intent_id &&
      answer.app_organization_id === ref.app_organization_id
    ) {
      const removed = await db.delete(intents).where(owned);
      return removed.rowCount === 1 ? 'aborted' : 'lost_lease';
    }
    await db.update(intents).set({ due_at: retry }).where(owned);
    return 'failed';
  }
  const statusRequest = { ...ref, action: 'status' } as const;
  let status = matches(await send(statusRequest), statusRequest);
  if (status && (!row.batch_digest || status.batch_digest === row.batch_digest)) {
    if (status.outcome === 'prepared') {
      const request = OrganizationAuthorityHoldRequestSchema.safeParse(
        row.phase === 'committed'
          ? { ...ref, action: 'commit', batch_digest: status.batch_digest }
          : { ...ref, action: 'abort', batch_digest: status.batch_digest }
      ).data;
      if (request) {
        const answer = matches(await send(request), request);
        if (answer?.batch_digest === status.batch_digest) status = answer;
      }
    }
    if (status.outcome === row.phase) {
      const removed = await db.delete(intents).where(owned);
      return removed.rowCount === 1 ? row.phase : 'lost_lease';
    }
  }
  await db.update(intents).set({ due_at: retry }).where(owned);
  return 'failed';
}
