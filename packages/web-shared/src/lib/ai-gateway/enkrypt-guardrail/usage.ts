import 'server-only';

import { createUsageId } from '@kilocode/worker-utils/usage-id';
import { after } from 'next/server';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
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
import {
  recordEnkryptUsageBatchInPrimaryRegion,
  recordEnkryptUsageInPrimaryRegion,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage-primary-region';
import {
  enqueueEnkryptUsage,
  enqueueEnkryptUsageBatch,
} from '@kilocode/web-shared/lib/ai-gateway/usage-publisher';
import {
  isNothingSentOutcome,
  registrationFailedOutcome,
  unexpectedRejection,
  type PublicationOutcome,
} from '@kilocode/web-shared/lib/ai-gateway/usage-publication-outcome';
import { GATEWAY_HEADER_VALUE_MAX_LENGTH } from '@kilocode/auto-routing-contracts';
import {
  MAX_ENKRYPT_USAGE_BATCH_SIZE,
  USAGE_DIMENSION_MAX_LENGTH,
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

function buildUsageWrite(usageRecord: EnkryptUsageRecord): {
  usageWrite: EnkryptUsageWriteInput;
  guardrail: EnkryptGuardrailDirection;
} {
  const { guardrail = 'input', detectorsFired = [], requestedModel, ...call } = usageRecord;
  const [firstDetector, ...otherDetectors] = detectorsFired;
  const model = boundedRequestedModel(requestedModel);
  return {
    guardrail,
    usageWrite: {
      ...call,
      ...(model ? { requestedModel: model } : {}),
      // Input calls and calls without a detection omit these fields, so a web app deployed before
      // them still accepts the write.
      ...(guardrail === 'output' ? { guardrail } : {}),
      ...(firstDetector ? { detectorsFired: [firstDetector, ...otherDetectors] } : {}),
      id: createUsageId(),
      occurredAt: new Date().toISOString(),
    },
  };
}

/**
 * Defer with `after()`. Enkrypt attempts publication in every environment, independently
 * of LLM transport selection. The same no-send rule governs direct fallback; see
 * packages/web-shared/AGENTS.md, “Usage transport”.
 */
export async function recordEnkryptUsage(usageRecord: EnkryptUsageRecord): Promise<void> {
  const { usageWrite, guardrail } = buildUsageWrite(usageRecord);
  await recordUsageWrite(usageWrite, guardrail);
}

/**
 * Records one already-built write through the single-write path, keeping its id and occurredAt
 * so a retry or a batch fallback remains idempotent on the writer.
 */
async function recordUsageWrite(
  usageWrite: EnkryptUsageWriteInput,
  guardrail: EnkryptGuardrailDirection
): Promise<void> {
  const outcome = await enqueueWithinRequestLifetime(
    () => enqueueEnkryptUsage(usageWrite),
    usageWrite.id
  );
  if (outcome.kind === 'accepted') return;
  if (!isNothingSentOutcome(outcome)) {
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
 * Records several Enkrypt calls made by one request. A single record keeps the existing bare wire
 * path; a multi-record request chunks to the bounded batch size and publishes, hands off, and
 * writes each chunk together.
 */
export async function recordEnkryptUsageBatch(usageRecords: EnkryptUsageRecord[]): Promise<void> {
  if (usageRecords.length === 0) return;
  if (usageRecords.length === 1) {
    await recordEnkryptUsage(usageRecords[0]);
    return;
  }
  for (let start = 0; start < usageRecords.length; start += MAX_ENKRYPT_USAGE_BATCH_SIZE) {
    await recordEnkryptUsageBatchChunk(
      usageRecords.slice(start, start + MAX_ENKRYPT_USAGE_BATCH_SIZE)
    );
  }
}

async function recordEnkryptUsageBatchChunk(usageRecords: EnkryptUsageRecord[]): Promise<void> {
  const built = usageRecords.map(buildUsageWrite);
  const usageWrites = built.map(each => each.usageWrite);
  const recordSingles = () =>
    Promise.all(built.map(({ usageWrite, guardrail }) => recordUsageWrite(usageWrite, guardrail)));
  const outcome = await enqueueWithinRequestLifetime(
    () => enqueueEnkryptUsageBatch(usageWrites),
    usageWrites[0].id
  );
  if (outcome.kind === 'accepted') return;
  if (isPreBatchIngressRejection(outcome)) {
    // An ingress deployed before batches rejected the body without enqueueing anything; an older
    // ingress's 8 KiB body cap answers 413, and the existing ids keep any ambiguous retry
    // idempotent on the writer.
    await recordSingles();
    return;
  }
  if (!isNothingSentOutcome(outcome)) {
    console.error('[enkrypt-guardrail] usage batch queue publication failed; records dropped', {
      usage_id: usageWrites[0].id,
      record_count: usageWrites.length,
      reason: outcome.reason,
      ...('errorName' in outcome && { error_name: outcome.errorName }),
    });
    return;
  }
  if (isUSRegion()) {
    const handoff = await recordEnkryptUsageBatchInPrimaryRegion(usageWrites);
    if (handoff === 'recorded') return;
    if (handoff === 'http_400') {
      // A primary-region writer deployed before batches rejected the body without writing.
      await recordSingles();
      return;
    }
  }
  await recordEnkryptUsageBatchLocally(
    built.map(({ usageWrite, guardrail }) => ({ ...usageWrite, guardrail }))
  );
}

/**
 * The client's model id, taken from the request body before the model is validated, so it can be
 * arbitrarily long or hold NUL bytes, which PostgreSQL text rejects. Bounding it before publishing
 * keeps the write under the usage ingress size limit.
 */
function boundedRequestedModel(requestedModel: string): string | undefined {
  return requestedModel.replaceAll('\0', '').slice(0, USAGE_DIMENSION_MAX_LENGTH) || undefined;
}

/**
 * A body rejected before enqueue by an ingress deployed before batches: 400 for the unknown batch
 * shape, or 413 from its old 8,192-byte cap. Neither queued anything, so single writes are safe.
 */
function isPreBatchIngressRejection(outcome: PublicationOutcome): boolean {
  return (
    outcome.kind === 'unavailable' &&
    (outcome.reason === 'http_400' || outcome.reason === 'http_413')
  );
}

/** Without a request lifetime the publication would not be kept alive, so it is never started. */
async function enqueueWithinRequestLifetime(
  enqueue: () => Promise<PublicationOutcome>,
  usageId: string
): Promise<PublicationOutcome> {
  const registered = Promise.withResolvers<void>();
  const publication = registered.promise.then(enqueue).catch(unexpectedRejection);
  try {
    after(publication);
  } catch (error) {
    console.warn('[enkrypt-guardrail] usage queue has no request lifetime; writing directly', {
      usage_id: usageId,
      error: error instanceof Error ? error.message : String(error),
    });
    return registrationFailedOutcome();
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
  const [inserted] = await insert();
  if (inserted) return inserted.id;
  const [concurrent] = await select();
  if (!concurrent) throw new Error('Enkrypt usage lookup resolution failed');
  return concurrent.id;
}

/**
 * The lookup ids of the detectors, in their order, inserting only the missing ones. An insert that
 * conflicts with a concurrent one waits for it, so the still-missing detectors are read again.
 * New detectors are inserted sorted, so concurrent inserts of the same detectors cannot deadlock.
 */
async function detectorIds(
  tx: DrizzleTransaction,
  detectors: readonly EnkryptDetectorId[]
): Promise<number[]> {
  const distinct = [...new Set(detectors)].sort();
  const select = (keys: readonly EnkryptDetectorId[]) =>
    tx
      .select({ id: enkrypt_usage_detector.detector_id, detector: enkrypt_usage_detector.detector })
      .from(enkrypt_usage_detector)
      .where(inArray(enkrypt_usage_detector.detector, [...keys]));
  const ids = new Map((await select(distinct)).map(row => [row.detector, row.id] as const));
  const missing = distinct.filter(detector => !ids.has(detector));
  if (missing.length > 0) {
    const inserted = await tx
      .insert(enkrypt_usage_detector)
      .values(missing.map(detector => ({ detector })))
      .onConflictDoNothing({ target: enkrypt_usage_detector.detector })
      .returning({
        id: enkrypt_usage_detector.detector_id,
        detector: enkrypt_usage_detector.detector,
      });
    for (const row of inserted) ids.set(row.detector, row.id);
    const unresolved = missing.filter(detector => !ids.has(detector));
    if (unresolved.length > 0) {
      for (const row of await select(unresolved)) ids.set(row.detector, row.id);
    }
  }
  return detectors.map(detector => {
    const id = ids.get(detector);
    if (id === undefined) throw new Error('Enkrypt usage detector lookup resolution failed');
    return id;
  });
}

/** Session ids come from a header capped at `GATEWAY_HEADER_VALUE_MAX_LENGTH`. */
const USAGE_SESSION_MAX_LENGTH = GATEWAY_HEADER_VALUE_MAX_LENGTH;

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
  requestedModelId: number | null;
  projectId: number | null;
  sessionNumericId: number | null;
};

/**
 * The numeric ids of the organization and user, and the dictionary ids of one write. A warm write
 * resolves all of them in one parameterized statement; a missing dictionary value keeps the
 * ordered insert-if-absent and fresh read after a lost concurrent insert, as `lookupId`
 * documents. New values are inserted in a fixed order (decision, guardrail, model, project,
 * session), the order the `enkrypt_usage_v2` migration also uses, so concurrent writers cannot
 * deadlock on them. A missing dimension is null.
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
      ? null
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
      ? null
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
      ? null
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
  const organizationId = usageWrite.organizationId.toLowerCase();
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
      : null;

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
        enkrypt_credits_cost: usageWrite.creditsCost,
        charged_microdollars: chargedMicrodollars,
        latency_ms: usageWrite.addedLatencyMs,
        guardrail_id: ids.guardrailId,
        fired_detector_ids: firedDetectorIds,
        scanned_characters: usageWrite.scannedCharacters ?? null,
        created_at: occurredAt,
      })
      .onConflictDoNothing({ target: [enkrypt_usage_v2.id, enkrypt_usage_v2.created_at] })
      .returning({ id: enkrypt_usage_v2.id });
    if (!inserted) return { status: 'duplicate' as const, organizationUsage: null };
    if (chargedMicrodollars === 0) return { status: 'recorded' as const, organizationUsage: null };
    const consumption = await recordOrganizationConsumption(tx, {
      organizationId,
      kiloUserId: usageWrite.kiloUserId,
      amountMicrodollars: chargedMicrodollars,
      occurredAt,
      source: 'enkrypt-guardrail',
      sourceId: id,
    });
    return { status: 'recorded' as const, organizationUsage: consumption.organizationUsage };
  });

  if (outcome.organizationUsage) {
    scheduleOrganizationLowBalanceAlert(organizationId, outcome.organizationUsage);
    scheduleOrganizationUsageAutoTopUp(outcome.organizationUsage);
  }
  return outcome.status;
}

type LookupRow<K extends string> = { key: K; id: number };

type OrganizationUsageResult = NonNullable<
  Awaited<ReturnType<typeof recordOrganizationConsumption>>['organizationUsage']
>;

/**
 * Canonicalizes a wire ISO timestamp and a PostgreSQL timestamptz value to the same six-digit
 * UTC representation, so a batch's conflict key matches the returned row exactly.
 */
function canonicalUsageTimestamp(value: string | Date): string {
  if (value instanceof Date) return `${value.toISOString().slice(0, 23)}000Z`;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/i.exec(
      value
    );
  if (!match) return value;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const zoneMatch = /^([+-])(\d{2})(?::?(\d{2}))?$/.exec(zone);
  const offsetMinutes = zoneMatch
    ? (zoneMatch[1] === '-' ? -1 : 1) * (Number(zoneMatch[2]) * 60 + Number(zoneMatch[3] ?? '0'))
    : 0;
  let epochMs = Date.UTC(+year, +month - 1, +day, +hour, +minute, +second) - offsetMinutes * 60_000;
  if (Number.isNaN(epochMs)) return value;
  let micros = Number((fraction ?? '').padEnd(6, '0').slice(0, 6));
  if (fraction && fraction.length > 6 && fraction[6] >= '5') {
    micros += 1;
    if (micros === 1_000_000) {
      micros = 0;
      epochMs += 1_000;
    }
  }
  return `${new Date(epochMs).toISOString().slice(0, 19)}.${String(micros).padStart(6, '0')}Z`;
}

function usageConflictKey(id: string, createdAt: string | Date): string {
  return `${id.toLowerCase()}\0${canonicalUsageTimestamp(createdAt)}`;
}

/**
 * Combines the results of several debits for one organization: a crossing alert is never lost by
 * a later non-crossing debit, and the latest auto-top-up snapshot wins.
 */
function mergeOrganizationUsage(
  previous: OrganizationUsageResult,
  next: OrganizationUsageResult
): OrganizationUsageResult {
  const crossing = previous.crossedMinimumBalance ? previous : next;
  const autoTopUpOrganization = next.autoTopUpOrganization ?? previous.autoTopUpOrganization;
  return {
    crossedMinimumBalance: previous.crossedMinimumBalance || next.crossedMinimumBalance,
    recipients: crossing.recipients,
    minimumBalanceMicrodollars: crossing.minimumBalanceMicrodollars,
    ...(autoTopUpOrganization ? { autoTopUpOrganization } : {}),
  };
}

/**
 * Resolves the ids of a set of dictionary values, inserting only the missing values in sorted
 * order. A concurrent insert waits on the unique index, so the still-missing values are read
 * again.
 */
async function lookupIds<K extends string>(
  keys: readonly K[],
  select: (keys: K[]) => Promise<LookupRow<K>[]>,
  insert: (keys: K[]) => Promise<LookupRow<K>[]>,
  existing?: ReadonlyMap<string, number>
): Promise<Map<K, number>> {
  const distinct = [...new Set(keys)].sort();
  const ids = new Map<K, number>();
  if (existing) {
    for (const key of distinct) {
      const id = existing.get(key);
      if (id !== undefined) ids.set(key, id);
    }
  }
  if (distinct.length === 0) return ids;
  if (!existing) {
    for (const row of await select(distinct)) ids.set(row.key, row.id);
  }
  const missing = distinct.filter(key => !ids.has(key));
  if (missing.length > 0) {
    for (const row of await insert(missing)) ids.set(row.key, row.id);
    const unresolved = missing.filter(key => !ids.has(key));
    if (unresolved.length > 0) {
      for (const row of await select(unresolved)) ids.set(row.key, row.id);
    }
  }
  for (const key of distinct) {
    if (!ids.has(key)) throw new Error('Enkrypt usage lookup resolution failed');
  }
  return ids;
}

function resolved<K, V>(map: Map<K, V>, key: K, name: string): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`Enkrypt usage ${name} lookup resolution failed`);
  return value;
}

/**
 * Writes Enkrypt usage rows for one (organization, user) pair in one transaction, so each
 * transaction locks at most one organization row and one organization_user_usage row. Dictionary
 * values are inserted in the same deadlock-free table order as a single write (decision,
 * guardrail, model, project, session, detector), sorted within each table. Only rows returned by
 * the idempotent insert are marked recorded and debited, with at most one aggregated debit.
 */
async function recordEnkryptUsagePairLocally(
  usageWrites: EnkryptUsageWrite[],
  fromDb: typeof db
): Promise<{
  statuses: EnkryptUsageWriteResponse['status'][];
  organizationUsage: OrganizationUsageResult | null;
}> {
  const chargedMicrodollars = usageWrites.map(usageWrite =>
    usageWrite.benchmarkCase ? 0 : enkryptCreditsToMicrodollars(usageWrite.creditsCost)
  );
  const dimensions = usageWrites.map(usageDimensions);

  return fromDb.transaction(async tx => {
    const organizationId = usageWrites[0].organizationId.toLowerCase();
    const organizationIds = [organizationId];
    const userIds = [...new Set(usageWrites.map(write => write.kiloUserId))];
    const requestedModelKeys = [
      ...new Set(
        dimensions.flatMap(each => (each.requestedModel === null ? [] : [each.requestedModel]))
      ),
    ];
    const projectKeys = [
      ...new Set(dimensions.flatMap(each => (each.projectId === null ? [] : [each.projectId]))),
    ];
    const sessionKeys = [
      ...new Set(dimensions.flatMap(each => (each.sessionId === null ? [] : [each.sessionId]))),
    ];
    const detectorKeys = [...new Set(usageWrites.flatMap(write => write.detectorsFired ?? []))];

    // One UNION ALL resolves the organizations, users, and present dictionaries together, so a
    // warm batch holds its transaction across a single lookup round trip instead of up to eight.
    const lookupBranches: SQL[] = [
      sql`select 'organization' as lookup_kind, ${organizations.id}::text as lookup_key, ${organizations.organization_numeric_id}::text as lookup_id from ${organizations} where ${organizations.id} = ANY(${sql.param(organizationIds)}::uuid[])`,
      sql`select 'user' as lookup_kind, ${kilocode_users.id}::text as lookup_key, ${kilocode_users.user_numeric_id}::text as lookup_id from ${kilocode_users} where ${kilocode_users.id} = ANY(${sql.param(userIds)}::text[])`,
      sql`select 'decision' as lookup_kind, ${enkrypt_usage_decision.decision}::text as lookup_key, ${enkrypt_usage_decision.decision_id}::text as lookup_id from ${enkrypt_usage_decision} where ${enkrypt_usage_decision.decision} = ANY(${sql.param([...new Set(usageWrites.map(write => write.decision))])}::text[])`,
      sql`select 'guardrail' as lookup_kind, ${enkrypt_usage_guardrail.guardrail}::text as lookup_key, ${enkrypt_usage_guardrail.guardrail_id}::text as lookup_id from ${enkrypt_usage_guardrail} where ${enkrypt_usage_guardrail.guardrail} = ANY(${sql.param([...new Set(usageWrites.map(write => write.guardrail))])}::text[])`,
    ];
    if (requestedModelKeys.length > 0) {
      lookupBranches.push(
        sql`select 'model' as lookup_kind, ${usage_model.usage_model}::text as lookup_key, ${usage_model.usage_model_id}::text as lookup_id from ${usage_model} where ${usage_model.usage_model} = ANY(${sql.param(requestedModelKeys)}::text[])`
      );
    }
    if (projectKeys.length > 0) {
      lookupBranches.push(
        sql`select 'project' as lookup_kind, ${usage_project.usage_project}::text as lookup_key, ${usage_project.usage_project_id}::text as lookup_id from ${usage_project} where ${usage_project.usage_project} = ANY(${sql.param(projectKeys)}::text[])`
      );
    }
    if (sessionKeys.length > 0) {
      lookupBranches.push(
        sql`select 'session' as lookup_kind, ${usage_session.session_id}::text as lookup_key, ${usage_session.session_numeric_id}::text as lookup_id from ${usage_session} where ${usage_session.session_id} = ANY(${sql.param(sessionKeys)}::text[])`
      );
    }
    if (detectorKeys.length > 0) {
      lookupBranches.push(
        sql`select 'detector' as lookup_kind, ${enkrypt_usage_detector.detector}::text as lookup_key, ${enkrypt_usage_detector.detector_id}::text as lookup_id from ${enkrypt_usage_detector} where ${enkrypt_usage_detector.detector} = ANY(${sql.param(detectorKeys)}::text[])`
      );
    }

    const warmRows = await tx
      .select({
        kind: sql<string>`lookup.lookup_kind`,
        key: sql<string>`lookup.lookup_key`,
        id: sql<string>`lookup.lookup_id`,
      })
      .from(sql`(${sql.join(lookupBranches, sql` union all `)}) as lookup`);
    const warmOrganizationIds = new Map<string, number>();
    const warmUserIds = new Map<string, number>();
    const warmDecisionIds = new Map<string, number>();
    const warmGuardrailIds = new Map<string, number>();
    const warmModelIds = new Map<string, number>();
    const warmProjectIds = new Map<string, number>();
    const warmSessionIds = new Map<string, number>();
    const warmDetectorIds = new Map<string, number>();
    for (const row of warmRows) {
      const id = Number(row.id);
      switch (row.kind) {
        case 'organization':
          warmOrganizationIds.set(row.key.toLowerCase(), id);
          break;
        case 'user':
          warmUserIds.set(row.key, id);
          break;
        case 'decision':
          warmDecisionIds.set(row.key, id);
          break;
        case 'guardrail':
          warmGuardrailIds.set(row.key, id);
          break;
        case 'model':
          warmModelIds.set(row.key, id);
          break;
        case 'project':
          warmProjectIds.set(row.key, id);
          break;
        case 'session':
          warmSessionIds.set(row.key, id);
          break;
        case 'detector':
          warmDetectorIds.set(row.key, id);
          break;
      }
    }
    if (
      !warmOrganizationIds.has(organizationId) ||
      usageWrites.some(write => !warmUserIds.has(write.kiloUserId))
    ) {
      throw new Error('Enkrypt usage organization or user not found');
    }

    const decisions = await lookupIds(
      usageWrites.map(write => write.decision),
      async keys =>
        tx
          .select({ key: enkrypt_usage_decision.decision, id: enkrypt_usage_decision.decision_id })
          .from(enkrypt_usage_decision)
          .where(inArray(enkrypt_usage_decision.decision, keys)),
      async keys =>
        tx
          .insert(enkrypt_usage_decision)
          .values(keys.map(decision => ({ decision })))
          .onConflictDoNothing({ target: enkrypt_usage_decision.decision })
          .returning({
            key: enkrypt_usage_decision.decision,
            id: enkrypt_usage_decision.decision_id,
          }),
      warmDecisionIds
    );
    const guardrails = await lookupIds(
      usageWrites.map(write => write.guardrail),
      async keys =>
        tx
          .select({
            key: enkrypt_usage_guardrail.guardrail,
            id: enkrypt_usage_guardrail.guardrail_id,
          })
          .from(enkrypt_usage_guardrail)
          .where(inArray(enkrypt_usage_guardrail.guardrail, keys)),
      async keys =>
        tx
          .insert(enkrypt_usage_guardrail)
          .values(keys.map(guardrail => ({ guardrail })))
          .onConflictDoNothing({ target: enkrypt_usage_guardrail.guardrail })
          .returning({
            key: enkrypt_usage_guardrail.guardrail,
            id: enkrypt_usage_guardrail.guardrail_id,
          }),
      warmGuardrailIds
    );
    const requestedModels = await lookupIds(
      requestedModelKeys,
      async keys =>
        tx
          .select({ key: usage_model.usage_model, id: usage_model.usage_model_id })
          .from(usage_model)
          .where(inArray(usage_model.usage_model, keys)),
      async keys =>
        tx
          .insert(usage_model)
          .values(keys.map(requestedModel => ({ usage_model: requestedModel })))
          .onConflictDoNothing({ target: usage_model.usage_model })
          .returning({ key: usage_model.usage_model, id: usage_model.usage_model_id }),
      warmModelIds
    );
    const projects = await lookupIds(
      projectKeys,
      async keys =>
        tx
          .select({ key: usage_project.usage_project, id: usage_project.usage_project_id })
          .from(usage_project)
          .where(inArray(usage_project.usage_project, keys)),
      async keys =>
        tx
          .insert(usage_project)
          .values(keys.map(projectId => ({ usage_project: projectId })))
          .onConflictDoNothing({ target: usage_project.usage_project })
          .returning({ key: usage_project.usage_project, id: usage_project.usage_project_id }),
      warmProjectIds
    );
    const sessions = await lookupIds(
      sessionKeys,
      async keys =>
        tx
          .select({
            key: usage_session.session_id,
            id: usage_session.session_numeric_id,
          })
          .from(usage_session)
          .where(inArray(usage_session.session_id, keys))
          .then(rows => rows.map(row => ({ key: row.key, id: Number(row.id) }))),
      async keys =>
        tx
          .insert(usage_session)
          .values(keys.map(sessionId => ({ session_id: sessionId })))
          .onConflictDoNothing({ target: usage_session.session_id })
          .returning({ key: usage_session.session_id, id: usage_session.session_numeric_id })
          .then(rows => rows.map(row => ({ key: row.key, id: Number(row.id) }))),
      warmSessionIds
    );
    const detectors = await lookupIds(
      detectorKeys,
      async keys =>
        tx
          .select({ key: enkrypt_usage_detector.detector, id: enkrypt_usage_detector.detector_id })
          .from(enkrypt_usage_detector)
          .where(inArray(enkrypt_usage_detector.detector, keys)),
      async keys =>
        tx
          .insert(enkrypt_usage_detector)
          .values(keys.map(detector => ({ detector })))
          .onConflictDoNothing({ target: enkrypt_usage_detector.detector })
          .returning({
            key: enkrypt_usage_detector.detector,
            id: enkrypt_usage_detector.detector_id,
          }),
      warmDetectorIds
    );

    const rows = usageWrites.map((usageWrite, index) => {
      const dims = dimensions[index];
      return {
        id: usageWrite.id,
        organization_numeric_id: resolved(warmOrganizationIds, organizationId, 'organization'),
        user_numeric_id: resolved(warmUserIds, usageWrite.kiloUserId, 'user'),
        requested_model_id:
          dims.requestedModel === null
            ? null
            : resolved(requestedModels, dims.requestedModel, 'model'),
        project_id: dims.projectId === null ? null : resolved(projects, dims.projectId, 'project'),
        session_numeric_id:
          dims.sessionId === null ? null : resolved(sessions, dims.sessionId, 'session'),
        microdollar_usage_id: usageWrite.microdollarUsageId,
        decision_id: resolved(decisions, usageWrite.decision, 'decision'),
        enkrypt_credits_cost: usageWrite.creditsCost,
        charged_microdollars: chargedMicrodollars[index],
        latency_ms: usageWrite.addedLatencyMs,
        guardrail_id: resolved(guardrails, usageWrite.guardrail, 'guardrail'),
        fired_detector_ids: usageWrite.detectorsFired?.length
          ? usageWrite.detectorsFired.map(detector => resolved(detectors, detector, 'detector'))
          : null,
        scanned_characters: usageWrite.scannedCharacters ?? null,
        created_at: usageWrite.occurredAt,
      };
    });

    const inserted = await tx
      .insert(enkrypt_usage_v2)
      .values(rows)
      .onConflictDoNothing({ target: [enkrypt_usage_v2.id, enkrypt_usage_v2.created_at] })
      .returning({
        id: enkrypt_usage_v2.id,
        createdAt: enkrypt_usage_v2.created_at,
      });
    const insertedCounts = new Map<string, number>();
    for (const row of inserted) {
      const key = usageConflictKey(row.id, row.createdAt);
      insertedCounts.set(key, (insertedCounts.get(key) ?? 0) + 1);
    }
    const statuses = rows.map(row => {
      const key = usageConflictKey(row.id, row.created_at);
      const remaining = insertedCounts.get(key) ?? 0;
      if (remaining === 0) return 'duplicate' as const;
      insertedCounts.set(key, remaining - 1);
      return 'recorded' as const;
    });

    const firstChargedIndex = usageWrites.findIndex(
      (_, index) => statuses[index] === 'recorded' && chargedMicrodollars[index] !== 0
    );
    const debitWrite = firstChargedIndex < 0 ? null : usageWrites[firstChargedIndex];
    const amountMicrodollars = usageWrites.reduce(
      (total, _, index) =>
        statuses[index] === 'recorded' ? total + chargedMicrodollars[index] : total,
      0
    );

    let organizationUsage: OrganizationUsageResult | null = null;
    if (debitWrite !== null && amountMicrodollars > 0) {
      const consumption = await recordOrganizationConsumption(tx, {
        organizationId,
        kiloUserId: debitWrite.kiloUserId,
        amountMicrodollars,
        occurredAt: debitWrite.occurredAt,
        source: 'enkrypt-guardrail',
        sourceId: debitWrite.id,
      });
      organizationUsage = consumption.organizationUsage ?? null;
    }
    return { statuses, organizationUsage };
  });
}

/**
 * Writes a bounded batch by running one transaction per (organization, user) pair, sequentially
 * in order of first appearance, so a transaction never locks two organization_user_usage rows
 * against the organizations row in opposite orders. Repeated conflict keys within the batch are
 * duplicates. Per-organization usage results merge across pairs, and alerts and auto-top-ups are
 * scheduled once per organization for every pair that committed, even if a later pair throws.
 */
export async function recordEnkryptUsageBatchLocally(
  writes: EnkryptUsageWrite[],
  fromDb: typeof db = db
): Promise<EnkryptUsageWriteResponse['status'][]> {
  if (writes.length === 0) return [];
  const results = new Array<EnkryptUsageWriteResponse['status']>(writes.length);
  const seenConflictKeys = new Set<string>();
  const groups = new Map<string, { organizationId: string; indices: number[] }>();
  writes.forEach((write, index) => {
    const conflictKey = usageConflictKey(write.id, write.occurredAt);
    if (seenConflictKeys.has(conflictKey)) {
      results[index] = 'duplicate';
      return;
    }
    seenConflictKeys.add(conflictKey);
    const organizationId = write.organizationId.toLowerCase();
    const key = `${organizationId}\0${write.kiloUserId}`;
    const group = groups.get(key);
    if (group) group.indices.push(index);
    else groups.set(key, { organizationId, indices: [index] });
  });

  const organizationUsages = new Map<string, OrganizationUsageResult>();
  try {
    for (const group of groups.values()) {
      const outcome = await recordEnkryptUsagePairLocally(
        group.indices.map(index => writes[index]),
        fromDb
      );
      outcome.statuses.forEach((status, offset) => {
        results[group.indices[offset]] = status;
      });
      if (outcome.organizationUsage === null) continue;
      const previous = organizationUsages.get(group.organizationId);
      organizationUsages.set(
        group.organizationId,
        previous
          ? mergeOrganizationUsage(previous, outcome.organizationUsage)
          : outcome.organizationUsage
      );
    }
  } finally {
    for (const [organizationId, organizationUsage] of organizationUsages) {
      try {
        scheduleOrganizationLowBalanceAlert(organizationId, organizationUsage);
      } catch {
        console.warn('enkrypt usage low-balance alert unavailable', { organizationId });
      }
      try {
        scheduleOrganizationUsageAutoTopUp(organizationUsage);
      } catch {
        console.warn('enkrypt usage auto-top-up unavailable', { organizationId });
      }
    }
  }
  return results;
}
