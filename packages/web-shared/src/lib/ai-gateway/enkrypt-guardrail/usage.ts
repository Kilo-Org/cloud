import 'server-only';

import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { after } from 'next/server';
import { eq, inArray, sql } from 'drizzle-orm';
import {
  ENKRYPT_USAGE_NO_DIMENSION_ID,
  enkrypt_usage_decision,
  enkrypt_usage_detector,
  enkrypt_usage_guardrail,
  enkrypt_usage_v2,
  kilocode_users,
  organizations,
  usage_model,
  usage_project,
  usage_session,
} from '@kilocode/db/schema';
import type {
  EnkryptDetectorId,
  EnkryptGuardrailDecision,
  EnkryptGuardrailDirection,
} from '@kilocode/db/schema-types';
import { db, isUSRegion, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { recordOrganizationConsumption } from '@kilocode/web-shared/lib/kilo-pass-org/consumption';
import {
  scheduleOrganizationLowBalanceAlert,
  scheduleOrganizationUsageAutoTopUp,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import { recordEnkryptUsageInPrimaryRegion } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage-primary-region';
import { enqueueEnkryptUsage } from '@kilocode/web-shared/lib/ai-gateway/usage-publisher';
import {
  unexpectedRejection,
  type PublicationOutcome,
} from '@kilocode/web-shared/lib/ai-gateway/usage-publication-outcome';
import {
  ENKRYPT_REQUESTED_MODEL_MAX_LENGTH,
  type EnkryptUsageWrite,
  type EnkryptUsageWriteInput,
  type EnkryptUsageWriteResponse,
} from '@kilocode/usage-contracts';

/**
 * PLACEHOLDER: Enkrypt documents Guardrails credits only as a monthly plan allowance, with no price
 * per credit, so Kilo's rate is not known yet. Replace this before the guardrail is enabled for any
 * organization that is not an internal test organization.
 */
export const MICRODOLLARS_PER_ENKRYPT_CREDIT = 100;

export type EnkryptGuardrailCall = {
  organizationId: string;
  kiloUserId: string;
  sessionId: string | null;
  microdollarUsageId: string;
  /** The model id the client requested, lowercased. */
  requestedModel: string;
  projectId: string | null;
  /** A benchmark case: its guardrail spend must never trigger an automatic top-up. */
  benchmarkCase?: boolean;
  decision: EnkryptGuardrailDecision;
  /** Enkrypt's `X-Enkrypt-Credits-Cost` header, or null when the call returned none. */
  creditsCost: number | null;
  /**
   * The detectors that fired on this call, blocking or log-only. A log-only detection is an
   * `allowed` call with detectors here.
   */
  detectorsFired?: EnkryptDetectorId[];
  /** The text this call sent to Enkrypt, in UTF-16 code units; see the ledger column. */
  scannedCharacters: number;
  /** How long this Enkrypt call took, in milliseconds; see the ledger column. */
  addedLatencyMs: number;
};

export type EnkryptUsageRecord = EnkryptGuardrailCall & {
  /** Defaults to the input guardrail. */
  guardrail?: EnkryptGuardrailDirection;
};

export function enkryptCreditsToMicrodollars(creditsCost: number | null): number {
  if (creditsCost === null || !Number.isFinite(creditsCost) || creditsCost <= 0) return 0;
  return Math.round(creditsCost * MICRODOLLARS_PER_ENKRYPT_CREDIT);
}

/**
 * The write goes only to the usage queue, in every region, like queued LLM accounting: it is
 * written directly only when nothing was sent, and is dropped after a failed send because the
 * queue may already hold it.
 *
 * When nothing was sent — a missing/unparseable publisher configuration, a failed request-
 * lifetime registration, or `not_sent` (no STS token before any request) — the write takes the
 * direct path: in a US region it is handed to Frankfurt, next to the primary, so its transaction
 * neither pays cross-region round trips nor holds a primary pool connection for them. A failed
 * handoff falls back to a local write; the usage id makes a repeated delivery a no-op. Gateway
 * callers must defer it with `after()`.
 */
export async function recordEnkryptUsage(usageRecord: EnkryptUsageRecord): Promise<void> {
  const { guardrail = 'input', detectorsFired = [], requestedModel, ...call } = usageRecord;
  const [firstDetector, ...otherDetectors] = detectorsFired;
  const model = boundedRequestedModel(requestedModel);
  const usageWrite: EnkryptUsageWriteInput = {
    ...call,
    ...(model ? { requestedModel: model } : {}),
    // Input calls and calls without a detection omit these fields, so a web app deployed before
    // them still accepts the write.
    ...(guardrail === 'output' ? { guardrail } : {}),
    ...(firstDetector ? { detectorsFired: [firstDetector, ...otherDetectors] } : {}),
    id: createUsageId(),
    occurredAt: new Date().toISOString(),
  };
  const outcome = await enqueueWithinRequestLifetime(usageWrite);
  if (outcome.kind === 'accepted') return;
  if (outcome.kind !== 'not_sent' && !NOTHING_SENT_REASONS.has(outcome.reason)) {
    console.error('[enkrypt-guardrail] usage queue publication failed; record dropped', {
      usage_id: usageWrite.id,
      reason: outcome.reason,
      ...('errorName' in outcome && { error_name: outcome.errorName }),
    });
    return;
  }
  if (isUSRegion() && (await recordEnkryptUsageInPrimaryRegion(usageWrite))) return;
  await recordEnkryptUsageLocally({ ...usageWrite, guardrail });
}

/**
 * The client's model id, taken from the request body before the model is validated, so it can be
 * arbitrarily long or hold NUL bytes, which PostgreSQL text rejects. Bounding it before publishing
 * keeps the write under the usage ingress size limit.
 */
function boundedRequestedModel(requestedModel: string): string | undefined {
  return (
    requestedModel.replaceAll('\0', '').slice(0, ENKRYPT_REQUESTED_MODEL_MAX_LENGTH) || undefined
  );
}

const NOTHING_SENT_REASONS: ReadonlySet<string> = new Set([
  'publisher_not_configured',
  'registration_failed',
]);

/** Without a request lifetime the publication would not be kept alive, so it is never started. */
async function enqueueWithinRequestLifetime(
  usageWrite: EnkryptUsageWriteInput
): Promise<PublicationOutcome> {
  const registered = Promise.withResolvers<void>();
  const publication = registered.promise
    .then(() => enqueueEnkryptUsage(usageWrite))
    .catch(unexpectedRejection);
  try {
    after(publication);
  } catch (error) {
    console.warn('[enkrypt-guardrail] usage queue has no request lifetime; writing directly', {
      usage_id: usageWrite.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return { kind: 'unavailable', reason: 'registration_failed' };
  }
  registered.resolve();
  return publication;
}

/**
 * The id of a lookup value, inserting it when it is new. A concurrent insert of the same value
 * makes the insert return nothing, so the value is read again.
 */
async function lookupId(
  select: () => Promise<{ id: number }[]>,
  insert: () => Promise<{ id: number }[]>
): Promise<number> {
  const [row] = await select();
  if (row) return row.id;
  const [inserted] = await insert();
  if (inserted) return inserted.id;
  const [concurrent] = await select();
  if (!concurrent) throw new Error('Enkrypt usage lookup resolution failed');
  return concurrent.id;
}

/**
 * The lookup ids of the detectors, in their order, inserting the new ones. An insert that conflicts
 * with a concurrent one waits for it, so reading again afterwards finds every detector. New
 * detectors are inserted sorted, so concurrent inserts of the same detectors cannot deadlock.
 */
async function detectorIds(
  tx: DrizzleTransaction,
  detectors: readonly EnkryptDetectorId[]
): Promise<number[]> {
  const select = () =>
    tx
      .select({ id: enkrypt_usage_detector.detector_id, detector: enkrypt_usage_detector.detector })
      .from(enkrypt_usage_detector)
      .where(inArray(enkrypt_usage_detector.detector, [...detectors]));
  const distinct = [...new Set(detectors)].sort();
  let rows = await select();
  if (rows.length < distinct.length) {
    await tx
      .insert(enkrypt_usage_detector)
      .values(distinct.map(detector => ({ detector })))
      .onConflictDoNothing({ target: enkrypt_usage_detector.detector });
    rows = await select();
  }
  const ids = new Map(rows.map(row => [row.detector, row.id]));
  return detectors.map(detector => {
    const id = ids.get(detector);
    if (id === undefined) throw new Error('Enkrypt usage detector lookup resolution failed');
    return id;
  });
}

/** `usage_model` and `usage_project` values are capped like the `usage_hourly` rollup caps them. */
const USAGE_DIMENSION_MAX_LENGTH = ENKRYPT_REQUESTED_MODEL_MAX_LENGTH;
/** Session ids come from a header capped at `GATEWAY_HEADER_VALUE_MAX_LENGTH`. */
const USAGE_SESSION_MAX_LENGTH = 500;

type UsageDimensions = {
  requestedModel: string | null;
  projectId: string | null;
  sessionId: string | null;
};

function usageDimensions(usageWrite: EnkryptUsageWrite): UsageDimensions {
  return {
    requestedModel: usageWrite.requestedModel?.slice(0, USAGE_DIMENSION_MAX_LENGTH) || null,
    projectId: usageWrite.projectId?.slice(0, USAGE_DIMENSION_MAX_LENGTH) || null,
    sessionId: usageWrite.sessionId?.slice(0, USAGE_SESSION_MAX_LENGTH) || null,
  };
}

type UsageDictionaryIds = {
  organizationNumericId: number;
  userNumericId: number;
  decisionId: number;
  guardrailId: number;
  requestedModelId: number;
  projectId: number;
  sessionNumericId: number;
};

/**
 * The numeric ids of the organization and user, and the dictionary ids of one write. A warm write
 * resolves all of them in one parameterized statement; a missing dictionary value keeps the
 * ordered insert-if-absent and fresh read after a lost concurrent insert, as `lookupId`
 * documents. New values are inserted in a fixed order (decision, guardrail, model, project,
 * session), the order the `enkrypt_usage_v2` migration also uses, so concurrent writers cannot
 * deadlock on them. A missing dimension is `ENKRYPT_USAGE_NO_DIMENSION_ID`.
 */
async function usageDictionaryIds(
  tx: DrizzleTransaction,
  usageWrite: EnkryptUsageWrite,
  dimensions: UsageDimensions
): Promise<UsageDictionaryIds> {
  const { requestedModel, projectId, sessionId } = dimensions;
  const [warm] = await tx
    .select({
      organizationNumericId: sql<
        number | null
      >`(select ${organizations.organization_numeric_id} from ${organizations} where ${organizations.id} = ${usageWrite.organizationId})`,
      userNumericId: sql<
        number | null
      >`(select ${kilocode_users.user_numeric_id} from ${kilocode_users} where ${kilocode_users.id} = ${usageWrite.kiloUserId})`,
      decisionId: sql<
        number | null
      >`(select ${enkrypt_usage_decision.decision_id} from ${enkrypt_usage_decision} where ${enkrypt_usage_decision.decision} = ${usageWrite.decision})`,
      guardrailId: sql<
        number | null
      >`(select ${enkrypt_usage_guardrail.guardrail_id} from ${enkrypt_usage_guardrail} where ${enkrypt_usage_guardrail.guardrail} = ${usageWrite.guardrail})`,
      requestedModelId: sql<
        number | null
      >`(select ${usage_model.usage_model_id} from ${usage_model} where ${usage_model.usage_model} = ${requestedModel})`,
      projectId: sql<
        number | null
      >`(select ${usage_project.usage_project_id} from ${usage_project} where ${usage_project.usage_project} = ${projectId})`,
      sessionNumericId: sql<
        string | number | null
      >`(select ${usage_session.session_numeric_id} from ${usage_session} where ${usage_session.session_id} = ${sessionId})`,
    })
    .from(sql`(select 1) as usage_dictionary`);
  // A ledger row without its organization or user could never be attributed, so the write fails
  // and the sender retries it.
  if (warm?.organizationNumericId == null || warm.userNumericId == null) {
    throw new Error('Enkrypt usage organization or user not found');
  }
  const decisionId =
    warm.decisionId ??
    (await lookupId(
      () =>
        tx
          .select({ id: enkrypt_usage_decision.decision_id })
          .from(enkrypt_usage_decision)
          .where(eq(enkrypt_usage_decision.decision, usageWrite.decision)),
      () =>
        tx
          .insert(enkrypt_usage_decision)
          .values({ decision: usageWrite.decision })
          .onConflictDoNothing({ target: enkrypt_usage_decision.decision })
          .returning({ id: enkrypt_usage_decision.decision_id })
    ));
  const guardrailId =
    warm.guardrailId ??
    (await lookupId(
      () =>
        tx
          .select({ id: enkrypt_usage_guardrail.guardrail_id })
          .from(enkrypt_usage_guardrail)
          .where(eq(enkrypt_usage_guardrail.guardrail, usageWrite.guardrail)),
      () =>
        tx
          .insert(enkrypt_usage_guardrail)
          .values({ guardrail: usageWrite.guardrail })
          .onConflictDoNothing({ target: enkrypt_usage_guardrail.guardrail })
          .returning({ id: enkrypt_usage_guardrail.guardrail_id })
    ));
  const requestedModelId =
    requestedModel === null
      ? ENKRYPT_USAGE_NO_DIMENSION_ID
      : (warm.requestedModelId ??
        (await lookupId(
          () =>
            tx
              .select({ id: usage_model.usage_model_id })
              .from(usage_model)
              .where(eq(usage_model.usage_model, requestedModel)),
          () =>
            tx
              .insert(usage_model)
              .values({ usage_model: requestedModel })
              .onConflictDoNothing({ target: usage_model.usage_model })
              .returning({ id: usage_model.usage_model_id })
        )));
  const projectLookupId =
    projectId === null
      ? ENKRYPT_USAGE_NO_DIMENSION_ID
      : (warm.projectId ??
        (await lookupId(
          () =>
            tx
              .select({ id: usage_project.usage_project_id })
              .from(usage_project)
              .where(eq(usage_project.usage_project, projectId)),
          () =>
            tx
              .insert(usage_project)
              .values({ usage_project: projectId })
              .onConflictDoNothing({ target: usage_project.usage_project })
              .returning({ id: usage_project.usage_project_id })
        )));
  const sessionNumericId =
    sessionId === null
      ? ENKRYPT_USAGE_NO_DIMENSION_ID
      : warm.sessionNumericId !== null
        ? Number(warm.sessionNumericId)
        : await lookupId(
            () =>
              tx
                .select({ id: usage_session.session_numeric_id })
                .from(usage_session)
                .where(eq(usage_session.session_id, sessionId)),
            () =>
              tx
                .insert(usage_session)
                .values({ session_id: sessionId })
                .onConflictDoNothing({ target: usage_session.session_id })
                .returning({ id: usage_session.session_numeric_id })
          );
  return {
    organizationNumericId: warm.organizationNumericId,
    userNumericId: warm.userNumericId,
    decisionId,
    guardrailId,
    requestedModelId,
    projectId: projectLookupId,
    sessionNumericId,
  };
}

/**
 * Writes the ledger row and debits the organization in one transaction, apart from inference
 * usage accounting. The debit is an atomic increment, so concurrent debits cannot lose updates,
 * and the ledger row's id is the consumption source id that makes a Kilo Pass debit idempotent.
 * A ledger row that already exists means this record was delivered before, so nothing is debited.
 * Runs on the primary; gateway code calls `recordEnkryptUsage` instead.
 */
export async function recordEnkryptUsageLocally(
  usageWrite: EnkryptUsageWrite,
  fromDb: typeof db = db
): Promise<EnkryptUsageWriteResponse['status']> {
  const { id, occurredAt } = usageWrite;
  // A benchmark case's policy scans run before the signed permit callback, so the payer is not
  // yet admitted and may never be the one that pays this request. Kilo bears that policy-check
  // overhead: the guardrail still scans, blocks and records telemetry and credits, but the write
  // is non-billable, so no payer is debited and no top-up can start. Ordinary calls are unchanged.
  const chargedMicrodollars = usageWrite.benchmarkCase
    ? 0
    : enkryptCreditsToMicrodollars(usageWrite.creditsCost);

  const outcome = await fromDb.transaction(async tx => {
    const ids = await usageDictionaryIds(tx, usageWrite, usageDimensions(usageWrite));
    const firedDetectorIds = usageWrite.detectorsFired?.length
      ? await detectorIds(tx, usageWrite.detectorsFired)
      : [];

    const [inserted] = await tx
      .insert(enkrypt_usage_v2)
      .values({
        id,
        organization_numeric_id: ids.organizationNumericId,
        user_numeric_id: ids.userNumericId,
        requested_model_id: ids.requestedModelId,
        project_id: ids.projectId,
        session_numeric_id: ids.sessionNumericId,
        microdollar_usage_id: usageWrite.microdollarUsageId,
        decision_id: ids.decisionId,
        enkrypt_credits_cost: usageWrite.creditsCost ?? 0,
        charged_microdollars: chargedMicrodollars,
        latency_ms: usageWrite.addedLatencyMs ?? 0,
        guardrail_id: ids.guardrailId,
        fired_detector_ids: firedDetectorIds,
        scanned_characters: usageWrite.scannedCharacters ?? 0,
        created_at: occurredAt,
      })
      .onConflictDoNothing({ target: [enkrypt_usage_v2.id, enkrypt_usage_v2.created_at] })
      .returning({ id: enkrypt_usage_v2.id });
    if (!inserted) return { status: 'duplicate' as const, organizationUsage: null };
    if (chargedMicrodollars === 0) return { status: 'recorded' as const, organizationUsage: null };
    const consumption = await recordOrganizationConsumption(tx, {
      organizationId: usageWrite.organizationId,
      kiloUserId: usageWrite.kiloUserId,
      amountMicrodollars: chargedMicrodollars,
      occurredAt,
      source: 'enkrypt-guardrail',
      sourceId: id,
    });
    return { status: 'recorded' as const, organizationUsage: consumption.organizationUsage };
  });

  if (outcome.organizationUsage) {
    scheduleOrganizationLowBalanceAlert(usageWrite.organizationId, outcome.organizationUsage);
    scheduleOrganizationUsageAutoTopUp(outcome.organizationUsage);
  }
  return outcome.status;
}
