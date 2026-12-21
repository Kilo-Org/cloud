jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/drizzle'),
  isUSRegion: jest.fn(() => true),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage-primary-region', () => ({
  recordEnkryptUsageInPrimaryRegion: jest.fn(async () => true),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/credit-reservation', () => ({
  reconcileEnkryptCreditsDebit: jest.fn(async () => undefined),
}));

import { beforeEach, describe, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  enkrypt_usage_detector,
  enkrypt_usage_guardrail,
  enkrypt_usage_v2,
  kilocode_users,
  organizations,
  usage_model,
  usage_project,
  usage_session,
} from '@kilocode/db/schema';
import {
  EnkryptUsageWriteSchema,
  type EnkryptUsageWrite,
  type EnkryptUsageWriteInput,
} from '@kilocode/usage-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { reconcileEnkryptCreditsDebit } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/credit-reservation';
import {
  MICRODOLLARS_PER_ENKRYPT_CREDIT,
  recordEnkryptUsage,
  recordEnkryptUsageBatchLocally,
  recordEnkryptUsageLocally,
  type EnkryptUsageRecord,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage';
import { recordEnkryptUsageInPrimaryRegion } from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/usage-primary-region';
import {
  enkryptUsageRecordForNewOrganization,
  organizationMicrodollarsUsed,
} from '@kilocode/web-shared/tests/helpers/enkrypt-usage.helper';

const mockedHandoff = jest.mocked(recordEnkryptUsageInPrimaryRegion);
const mockedReconcileCreditsDebit = jest.mocked(reconcileEnkryptCreditsDebit);

beforeEach(() => {
  mockedHandoff.mockClear();
  mockedReconcileCreditsDebit.mockClear();
});

async function writeInputFromGateway(usageRecord: EnkryptUsageRecord) {
  mockedHandoff.mockClear();
  await recordEnkryptUsage(usageRecord);
  expect(mockedHandoff).toHaveBeenCalledTimes(1);
  const [[writeInput]] = mockedHandoff.mock.calls;
  return writeInput;
}

function parseWireCopy(writeInput: EnkryptUsageWriteInput): EnkryptUsageWrite {
  const wireCopy: unknown = JSON.parse(JSON.stringify(writeInput));
  expect(wireCopy).toStrictEqual(writeInput);
  return EnkryptUsageWriteSchema.parse(wireCopy);
}

async function ledgerRows(organizationId: string) {
  const rows = await db
    .select({
      row: enkrypt_usage_v2,
      kiloUserId: kilocode_users.id,
      guardrail: enkrypt_usage_guardrail.guardrail,
      requestedModel: usage_model.usage_model,
      projectId: usage_project.usage_project,
      sessionId: usage_session.session_id,
    })
    .from(enkrypt_usage_v2)
    .innerJoin(
      organizations,
      eq(organizations.organization_numeric_id, enkrypt_usage_v2.organization_numeric_id)
    )
    .innerJoin(kilocode_users, eq(kilocode_users.user_numeric_id, enkrypt_usage_v2.user_numeric_id))
    .innerJoin(
      enkrypt_usage_guardrail,
      eq(enkrypt_usage_guardrail.guardrail_id, enkrypt_usage_v2.guardrail_id)
    )
    .leftJoin(usage_model, eq(usage_model.usage_model_id, enkrypt_usage_v2.requested_model_id))
    .leftJoin(usage_project, eq(usage_project.usage_project_id, enkrypt_usage_v2.project_id))
    .leftJoin(
      usage_session,
      eq(usage_session.session_numeric_id, enkrypt_usage_v2.session_numeric_id)
    )
    .where(eq(organizations.id, organizationId));
  const detectors = await db.select().from(enkrypt_usage_detector);
  const detectorById = new Map(detectors.map(each => [each.detector_id, each.detector]));
  return rows.map(({ row, kiloUserId, guardrail, requestedModel, projectId, sessionId }) => ({
    id: row.id,
    occurredAt: new Date(row.created_at).toISOString(),
    kiloUserId,
    sessionId,
    microdollarUsageId: row.microdollar_usage_id,
    requestedModel,
    projectId,
    creditsCost: row.enkrypt_credits_cost,
    chargedMicrodollars: row.charged_microdollars,
    addedLatencyMs: row.latency_ms,
    guardrail,
    detectorsFired: row.fired_detector_ids?.map(id => detectorById.get(id)) ?? null,
    scannedCharacters: row.scanned_characters,
  }));
}

async function expectWrittenOnceAndReplayedAsDuplicate(usageWrite: EnkryptUsageWrite) {
  const charged = 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT;

  mockedReconcileCreditsDebit.mockClear();
  await expect(recordEnkryptUsageLocally(usageWrite)).resolves.toBe('recorded');
  expect(mockedReconcileCreditsDebit).toHaveBeenCalledTimes(1);
  expect(mockedReconcileCreditsDebit).toHaveBeenCalledWith(usageWrite.organizationId, charged);
  const replay = EnkryptUsageWriteSchema.parse(JSON.parse(JSON.stringify(usageWrite)));
  await expect(recordEnkryptUsageLocally(replay)).resolves.toBe('duplicate');
  expect(mockedReconcileCreditsDebit).toHaveBeenCalledTimes(1);

  expect(await ledgerRows(usageWrite.organizationId)).toStrictEqual([
    {
      id: usageWrite.id,
      occurredAt: usageWrite.occurredAt,
      kiloUserId: usageWrite.kiloUserId,
      sessionId: usageWrite.sessionId,
      microdollarUsageId: usageWrite.microdollarUsageId,
      requestedModel: usageWrite.requestedModel ?? null,
      projectId: usageWrite.projectId ?? null,
      creditsCost: usageWrite.creditsCost,
      chargedMicrodollars: charged,
      addedLatencyMs: usageWrite.addedLatencyMs,
      guardrail: usageWrite.guardrail,
      detectorsFired: usageWrite.detectorsFired ?? null,
      scannedCharacters: usageWrite.scannedCharacters ?? null,
    },
  ]);
  expect(await organizationMicrodollarsUsed(usageWrite.organizationId)).toBe(charged);
}

describe('Enkrypt usage write across gateway, contract and writer', () => {
  test('carries an output guardrail write unchanged into one ledger row and one debit', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      guardrail: 'output',
    });

    const writeInput = await writeInputFromGateway(usageRecord);

    expect(writeInput).toStrictEqual({
      ...usageRecord,
      id: expect.any(String),
      occurredAt: expect.any(String),
    });
    const usageWrite = parseWireCopy(writeInput);
    expect(usageWrite).toStrictEqual(writeInput);

    await expectWrittenOnceAndReplayedAsDuplicate(usageWrite);
  });

  test('carries an input guardrail write, which omits the guardrail, as input', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
    });

    const writeInput = await writeInputFromGateway(usageRecord);

    expect(writeInput).not.toHaveProperty('guardrail');
    const usageWrite = parseWireCopy(writeInput);
    expect(usageWrite).toStrictEqual({ ...writeInput, guardrail: 'input' });

    await expectWrittenOnceAndReplayedAsDuplicate(usageWrite);
  });

  test('carries the detectors of a log-only detection into the ledger row', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      decision: 'allowed',
      detectorsFired: ['pii', 'toxicity'],
    });

    const writeInput = await writeInputFromGateway(usageRecord);

    expect(writeInput).toStrictEqual({
      ...usageRecord,
      id: expect.any(String),
      occurredAt: expect.any(String),
    });
    const usageWrite = parseWireCopy(writeInput);
    expect(usageWrite).toStrictEqual({ ...writeInput, guardrail: 'input' });

    await expectWrittenOnceAndReplayedAsDuplicate(usageWrite);
  });

  test('omits an empty detector list, so an older writer still accepts the write', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      detectorsFired: [],
    });

    const writeInput = await writeInputFromGateway(usageRecord);

    expect(writeInput).not.toHaveProperty('detectorsFired');
    const usageWrite = parseWireCopy(writeInput);

    await expectWrittenOnceAndReplayedAsDuplicate(usageWrite);
  });

  test('carries a write without a session or project into a row with no such dimensions', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      decision: 'allowed',
      sessionId: null,
      projectId: null,
    });

    const writeInput = await writeInputFromGateway(usageRecord);

    expect(writeInput).toStrictEqual({
      ...usageRecord,
      id: expect.any(String),
      occurredAt: expect.any(String),
    });
    const usageWrite = parseWireCopy(writeInput);
    expect(usageWrite).toStrictEqual({ ...writeInput, guardrail: 'input' });

    await expectWrittenOnceAndReplayedAsDuplicate(usageWrite);
  });

  test('accepts a write from a gateway deployed before the requested model, with the obsolete fields', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({ decision: 'allowed' });
    const { requestedModel: _requestedModel, projectId: _projectId, ...olderRecord } = usageRecord;
    const usageWrite = EnkryptUsageWriteSchema.parse({
      ...olderRecord,
      apiKind: 'responses',
      totalCharacters: 10_000,
      guardrail: 'input',
      id: randomUUID(),
      occurredAt: new Date().toISOString(),
    });

    await expectWrittenOnceAndReplayedAsDuplicate(usageWrite);
  });

  test('does not reconcile a zero-charge local write', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      creditsCost: 0,
    });
    const usageWrite = parseWireCopy(await writeInputFromGateway(usageRecord));

    mockedReconcileCreditsDebit.mockClear();
    await expect(recordEnkryptUsageLocally(usageWrite)).resolves.toBe('recorded');

    expect(mockedReconcileCreditsDebit).not.toHaveBeenCalled();
  });

  test('reconciles each organization once with the microdollars a local batch debits', async () => {
    const firstRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      creditsCost: 7,
    });
    const secondRecord = {
      ...firstRecord,
      microdollarUsageId: randomUUID(),
      creditsCost: 5,
    };
    const otherRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      creditsCost: 3,
    });
    const first = parseWireCopy(await writeInputFromGateway(firstRecord));
    const second = parseWireCopy(await writeInputFromGateway(secondRecord));
    const other = parseWireCopy(await writeInputFromGateway(otherRecord));

    mockedReconcileCreditsDebit.mockClear();
    expect(await recordEnkryptUsageBatchLocally([first, second, other])).toEqual([
      'recorded',
      'recorded',
      'recorded',
    ]);

    expect(mockedReconcileCreditsDebit).toHaveBeenCalledTimes(2);
    expect(mockedReconcileCreditsDebit).toHaveBeenCalledWith(
      firstRecord.organizationId,
      12 * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
    expect(mockedReconcileCreditsDebit).toHaveBeenCalledWith(
      otherRecord.organizationId,
      3 * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  test('reconciles only positive recorded rows of a local batch', async () => {
    const existingRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      creditsCost: 4,
    });
    const duplicate = parseWireCopy(await writeInputFromGateway(existingRecord));
    await expect(recordEnkryptUsageLocally(duplicate)).resolves.toBe('recorded');
    const zeroRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      creditsCost: 0,
    });
    const benchmarkRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      creditsCost: 5,
      benchmarkCase: true,
    });
    const positiveRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      creditsCost: 6,
    });
    const zero = parseWireCopy(await writeInputFromGateway(zeroRecord));
    const benchmark = parseWireCopy(await writeInputFromGateway(benchmarkRecord));
    const positive = parseWireCopy(await writeInputFromGateway(positiveRecord));

    mockedReconcileCreditsDebit.mockClear();
    expect(await recordEnkryptUsageBatchLocally([duplicate, zero, benchmark, positive])).toEqual([
      'duplicate',
      'recorded',
      'recorded',
      'recorded',
    ]);

    expect(mockedReconcileCreditsDebit).toHaveBeenCalledTimes(1);
    expect(mockedReconcileCreditsDebit).toHaveBeenCalledWith(
      positiveRecord.organizationId,
      6 * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  test('waits for the credit debit reconciliation to settle before returning', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      creditsCost: 7,
    });
    const usageWrite = parseWireCopy(await writeInputFromGateway(usageRecord));
    let thenCalled = false;
    mockedReconcileCreditsDebit.mockImplementationOnce(() => {
      return {
        then(onFulfilled: (value: undefined) => unknown) {
          thenCalled = true;
          return Promise.resolve(onFulfilled(undefined));
        },
      } as unknown as Promise<void>;
    });

    await expect(recordEnkryptUsageLocally(usageWrite)).resolves.toBe('recorded');
    expect(thenCalled).toBe(true);
  });

  test('waits for the batch credit debit reconciliation to settle before returning', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      microdollarUsageId: randomUUID(),
      creditsCost: 7,
    });
    const usageWrite = parseWireCopy(await writeInputFromGateway(usageRecord));
    let release: (() => void) | undefined;
    mockedReconcileCreditsDebit.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );

    const pending = recordEnkryptUsageBatchLocally([usageWrite]);
    while (mockedReconcileCreditsDebit.mock.calls.length === 0) {
      await new Promise(resolve => setImmediate(resolve));
    }
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(settled).toBe(false);
    release?.();
    await expect(pending).resolves.toEqual(['recorded']);
  });
});
