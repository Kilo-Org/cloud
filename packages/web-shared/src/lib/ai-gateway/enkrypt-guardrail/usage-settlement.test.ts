jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: jest.fn(() => null),
}));

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'crypto';
import type { EnkryptUsageWrite } from '@kilocode/usage-contracts';
import type { db } from '@kilocode/web-shared/lib/drizzle';
import {
  createEnkryptCreditBudget,
  ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
  resetEnkryptCreditLedgers,
} from './credit-budget';
import {
  MICRODOLLARS_PER_ENKRYPT_CREDIT,
  recordEnkryptUsageBatchLocally,
  recordEnkryptUsageLocally,
} from './usage';

function buildUsageWrite(overrides: Partial<EnkryptUsageWrite> = {}): EnkryptUsageWrite {
  return {
    id: randomUUID(),
    occurredAt: new Date().toISOString(),
    guardrail: 'input',
    organizationId: randomUUID(),
    kiloUserId: randomUUID(),
    sessionId: null,
    microdollarUsageId: randomUUID(),
    requestedModel: 'anthropic/claude-sonnet-4.5',
    projectId: null,
    decision: 'allowed',
    detectorsFired: [],
    scannedCharacters: 100,
    addedLatencyMs: 5,
    creditsCost: null,
    ...overrides,
  };
}

function createMockDb(options: {
  transactionResult: unknown;
  watermarkRows?: Array<{ id?: string; microdollarsUsed: number }>;
  watermarkError?: Error;
}) {
  const where = options.watermarkError
    ? jest.fn(async () => {
        throw options.watermarkError;
      })
    : jest.fn(async () => options.watermarkRows ?? []);
  const from = jest.fn(() => ({ where }));
  const select = jest.fn(() => ({ from }));
  const transaction = jest.fn(async () => options.transactionResult);
  return {
    db: { transaction, select } as unknown as typeof db,
    select,
    transaction,
  };
}

describe('Enkrypt usage local credit settlement', () => {
  afterEach(() => {
    resetEnkryptCreditLedgers();
    jest.restoreAllMocks();
  });

  it('keeps the conservative reservation intact when creditsCost is null (single write)', async () => {
    const organizationId = randomUUID();
    const payer = {
      totalMicrodollarsAcquired: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      microdollarsUsed: 0,
    };
    const budget = createEnkryptCreditBudget(organizationId, payer);
    expect(await budget.reserveInitial()).toEqual({ ok: true });

    const reservation = await budget.reserveCall();
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) throw new Error('expected reservation');
    await budget.reconcileCall(reservation.reservationId, reservation.reservedMicrodollars, null);

    const mock = createMockDb({
      transactionResult: { status: 'recorded' as const, organizationUsage: null },
    });

    const status = await recordEnkryptUsageLocally(
      buildUsageWrite({
        id: reservation.reservationId,
        organizationId,
        creditsCost: null,
      }),
      mock.db
    );

    expect(status).toBe('recorded');
    expect(mock.select).not.toHaveBeenCalled();

    const followUp = createEnkryptCreditBudget(organizationId, payer);
    expect(await followUp.reserveInitial()).toEqual({ ok: false, availableMicrodollars: 0 });
  });

  it('releases the reservation for a non-billable benchmark write without a reported cost', async () => {
    const organizationId = randomUUID();
    const payer = {
      totalMicrodollarsAcquired: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      microdollarsUsed: 0,
    };
    const budget = createEnkryptCreditBudget(organizationId, payer);
    expect(await budget.reserveInitial()).toEqual({ ok: true });

    const reservation = await budget.reserveCall();
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) throw new Error('expected reservation');
    await budget.reconcileCall(reservation.reservationId, reservation.reservedMicrodollars, null);

    const mock = createMockDb({
      transactionResult: { status: 'recorded' as const, organizationUsage: null },
    });

    const status = await recordEnkryptUsageLocally(
      buildUsageWrite({
        id: reservation.reservationId,
        organizationId,
        creditsCost: null,
        benchmarkCase: true,
      }),
      mock.db
    );

    expect(status).toBe('recorded');
    expect(mock.select).not.toHaveBeenCalled();

    const followUp = createEnkryptCreditBudget(organizationId, payer);
    expect(await followUp.reserveInitial()).toEqual({ ok: true });
    await followUp.releaseInitial();
  });

  it('releases the reservation for a non-billable benchmark batch write without a reported cost', async () => {
    const organizationId = randomUUID();
    const payer = {
      totalMicrodollarsAcquired: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      microdollarsUsed: 0,
    };
    const budget = createEnkryptCreditBudget(organizationId, payer);
    expect(await budget.reserveInitial()).toEqual({ ok: true });

    const reservation = await budget.reserveCall();
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) throw new Error('expected reservation');
    await budget.reconcileCall(reservation.reservationId, reservation.reservedMicrodollars, null);

    const mock = createMockDb({
      transactionResult: { statuses: ['recorded' as const], organizationUsages: new Map() },
    });

    const statuses = await recordEnkryptUsageBatchLocally(
      [
        buildUsageWrite({
          id: reservation.reservationId,
          organizationId,
          creditsCost: null,
          benchmarkCase: true,
        }),
      ],
      mock.db
    );

    expect(statuses).toEqual(['recorded']);
    expect(mock.select).not.toHaveBeenCalled();

    const followUp = createEnkryptCreditBudget(organizationId, payer);
    expect(await followUp.reserveInitial()).toEqual({ ok: true });
    await followUp.releaseInitial();
  });

  it('keeps the conservative reservation intact when creditsCost is null (batch write)', async () => {
    const organizationId = randomUUID();
    const payer = {
      totalMicrodollarsAcquired: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      microdollarsUsed: 0,
    };
    const budget = createEnkryptCreditBudget(organizationId, payer);
    expect(await budget.reserveInitial()).toEqual({ ok: true });

    const reservation = await budget.reserveCall();
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) throw new Error('expected reservation');
    await budget.reconcileCall(reservation.reservationId, reservation.reservedMicrodollars, null);

    const mock = createMockDb({
      transactionResult: { statuses: ['recorded' as const], organizationUsages: new Map() },
    });

    const statuses = await recordEnkryptUsageBatchLocally(
      [
        buildUsageWrite({
          id: reservation.reservationId,
          organizationId,
          creditsCost: null,
        }),
      ],
      mock.db
    );

    expect(statuses).toEqual(['recorded']);
    expect(mock.select).not.toHaveBeenCalled();

    const followUp = createEnkryptCreditBudget(organizationId, payer);
    expect(await followUp.reserveInitial()).toEqual({ ok: false, availableMicrodollars: 0 });
  });

  it('releases the reservation when creditsCost is explicitly 0', async () => {
    const organizationId = randomUUID();
    const payer = {
      totalMicrodollarsAcquired: ENKRYPT_CALL_RESERVATION_MICRODOLLARS,
      microdollarsUsed: 0,
    };
    const budget = createEnkryptCreditBudget(organizationId, payer);
    expect(await budget.reserveInitial()).toEqual({ ok: true });

    const reservation = await budget.reserveCall();
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) throw new Error('expected reservation');

    const mock = createMockDb({
      transactionResult: { status: 'recorded' as const, organizationUsage: null },
    });

    const status = await recordEnkryptUsageLocally(
      buildUsageWrite({
        id: reservation.reservationId,
        organizationId,
        creditsCost: 0,
      }),
      mock.db
    );

    expect(status).toBe('recorded');
    expect(mock.select).not.toHaveBeenCalled();

    const followUp = createEnkryptCreditBudget(organizationId, payer);
    expect(await followUp.reserveInitial()).toEqual({ ok: true });
    await followUp.releaseInitial();
  });

  it('settles charged usage against the organization watermark without double-counting', async () => {
    const organizationId = randomUUID();
    const chargedCredits = 5;
    const chargedMicrodollars = chargedCredits * MICRODOLLARS_PER_ENKRYPT_CREDIT;
    const initialPayer = {
      totalMicrodollarsAcquired: ENKRYPT_CALL_RESERVATION_MICRODOLLARS + chargedMicrodollars,
      microdollarsUsed: 0,
    };
    const budget = createEnkryptCreditBudget(organizationId, initialPayer);
    expect(await budget.reserveInitial()).toEqual({ ok: true });

    const reservation = await budget.reserveCall();
    expect(reservation.ok).toBe(true);
    if (!reservation.ok) throw new Error('expected reservation');
    await budget.reconcileCall(
      reservation.reservationId,
      reservation.reservedMicrodollars,
      chargedMicrodollars
    );

    const mock = createMockDb({
      transactionResult: { status: 'recorded' as const, organizationUsage: null },
      watermarkRows: [{ microdollarsUsed: chargedMicrodollars }],
    });

    const status = await recordEnkryptUsageLocally(
      buildUsageWrite({
        id: reservation.reservationId,
        organizationId,
        creditsCost: chargedCredits,
      }),
      mock.db
    );

    expect(status).toBe('recorded');
    expect(mock.select).toHaveBeenCalledTimes(1);

    const followUp = createEnkryptCreditBudget(organizationId, {
      totalMicrodollarsAcquired: initialPayer.totalMicrodollarsAcquired,
      microdollarsUsed: chargedMicrodollars,
    });
    expect(await followUp.reserveInitial()).toEqual({ ok: true });
    await followUp.releaseInitial();
  });

  it('does not throw when the post-commit watermark lookup fails (single and batch)', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const organizationId = randomUUID();

    const singleMock = createMockDb({
      transactionResult: { status: 'recorded' as const, organizationUsage: null },
      watermarkError: new Error('replica unavailable'),
    });
    const singleStatus = await recordEnkryptUsageLocally(
      buildUsageWrite({ organizationId, creditsCost: 3 }),
      singleMock.db
    );
    expect(singleStatus).toBe('recorded');

    const batchMock = createMockDb({
      transactionResult: { statuses: ['recorded' as const], organizationUsages: new Map() },
      watermarkError: new Error('replica unavailable'),
    });
    const batchStatuses = await recordEnkryptUsageBatchLocally(
      [buildUsageWrite({ organizationId, creditsCost: 3 })],
      batchMock.db
    );
    expect(batchStatuses).toEqual(['recorded']);
    expect(errorSpy).toHaveBeenCalledTimes(2);
  });
});
