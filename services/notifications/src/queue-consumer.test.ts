import * as dbClient from '@kilocode/db/client';
import type { WorkerDb } from '@kilocode/db/client';
import { DrizzleQueryError } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { TicketTokenPair } from './lib/expo-push';
import { checkPushReceipts } from './lib/expo-push';
import { queue } from './queue-consumer';

vi.mock('./lib/expo-push', () => ({
  checkPushReceipts: vi.fn(),
}));

type ReceiptCheckMessage = {
  ticketTokenPairs: TicketTokenPair[];
};

function fakeEnv(vars: Record<string, unknown> = {}): Env {
  return {
    WORKER_ENV: 'development',
    EXPO_ACCESS_TOKEN: {
      get: vi.fn(async () => 'access-token'),
    },
    HYPERDRIVE: {
      connectionString: 'postgres://test',
    },
    ...vars,
  } as unknown as Env;
}

function fakeBatch(message: ReceiptCheckMessage): {
  batch: MessageBatch<ReceiptCheckMessage>;
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
} {
  const ack = vi.fn();
  const retry = vi.fn();
  return {
    batch: {
      messages: [
        {
          body: message,
          ack,
          retry,
        },
      ],
    } as unknown as MessageBatch<ReceiptCheckMessage>,
    ack,
    retry,
  };
}

describe('receipt queue consumer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('logs non-stale receipt error codes and still acknowledges the queue message', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.mocked(checkPushReceipts).mockResolvedValueOnce({
      staleTokens: [],
      staleRegistrations: [],
      receiptErrors: [
        { ticketId: 'ticket-terminal', errorCode: 'InvalidCredentials' },
        { ticketId: 'ticket-rate-exceeded', errorCode: 'MessageRateExceeded' },
        // An undocumented code is provider text: it is never logged verbatim.
        { ticketId: 'ticket-unknown', errorCode: 'Rejected ExponentPushToken[unknown]' },
        { ticketId: 'ticket-no-code', errorCode: undefined },
      ],
    });
    const { batch, ack, retry } = fakeBatch({
      ticketTokenPairs: [
        { ticketId: 'ticket-terminal', token: 'ExponentPushToken[terminal]' },
        { ticketId: 'ticket-rate-exceeded', token: 'ExponentPushToken[rate-exceeded]' },
        { ticketId: 'ticket-unknown', token: 'ExponentPushToken[unknown]' },
        { ticketId: 'ticket-no-code', token: 'ExponentPushToken[no-code]' },
      ],
    });

    await queue(batch, fakeEnv(), { waitUntil: vi.fn() });

    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith('Receipt check returned non-stale Expo receipt error(s)', {
      errorCount: 4,
      errors: [
        { ticketId: 'ticket-terminal', errorCode: 'InvalidCredentials' },
        { ticketId: 'ticket-rate-exceeded', errorCode: 'MessageRateExceeded' },
        { ticketId: 'ticket-unknown', errorCode: 'other' },
        { ticketId: 'ticket-no-code', errorCode: 'none' },
      ],
    });
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('ExponentPushToken');
  });

  it.each([
    [
      'a rejected access token keeps its Expo code and status',
      { code: 'UNAUTHORIZED', statusCode: 401 },
      'notifications_receipt_check_failed (Error; expo_code=UNAUTHORIZED; status=401)',
    ],
    [
      'a forbidden status without an allowlisted code keeps only the status',
      { code: 'SOMETHING_ELSE', statusCode: 403 },
      'notifications_receipt_check_failed (Error; status=403)',
    ],
    [
      'another request error keeps only its class',
      { code: 'PUSH_TOO_MANY_RECEIPTS', statusCode: 400 },
      'notifications_receipt_check_failed (Error)',
    ],
  ])('retries when %s', async (_label, fields, expected) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(checkPushReceipts).mockRejectedValueOnce(
      Object.assign(new Error('Expo said: bearer secret-access-token rejected'), fields)
    );
    const { batch, ack, retry } = fakeBatch({
      ticketTokenPairs: [{ ticketId: 'ticket-1', token: 'ExponentPushToken[device]' }],
    });

    await queue(batch, fakeEnv(), { waitUntil: vi.fn() });

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith('Receipt check failed, will retry', {
      ticketCount: 1,
      error: expected,
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('secret-access-token');
  });

  it('retries a failed stale token cleanup and logs only a fixed label', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const staleToken = 'ExponentPushToken[stale-secret]';
    vi.mocked(checkPushReceipts).mockResolvedValueOnce({
      staleTokens: [staleToken],
      staleRegistrations: [
        {
          ticketId: 'ticket-stale',
          token: staleToken,
          registrationId: 'registration-1',
          registrationUpdatedAt: '1700000000.5',
        },
      ],
      receiptErrors: [],
    });
    // A database error's message is the SQL plus its params: here, the push token.
    const fakeDb = {
      delete: () => ({
        where: async () => {
          throw new DrizzleQueryError(
            'delete from "user_push_tokens" where "user_push_tokens"."id" = $1',
            ['registration-1'],
            new Error('connection reset')
          );
        },
      }),
    };
    const dbSpy = vi.spyOn(dbClient, 'getWorkerDb').mockReturnValue(fakeDb as unknown as WorkerDb);
    const { batch, ack, retry } = fakeBatch({
      ticketTokenPairs: [
        {
          ticketId: 'ticket-stale',
          token: staleToken,
          registrationId: 'registration-1',
          registrationUpdatedAt: '1700000000.5',
        },
      ],
    });

    await queue(batch, fakeEnv(), { waitUntil: vi.fn() });

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith('Receipt check failed, will retry', {
      ticketCount: 1,
      error: 'notifications_stale_push_token_cleanup_failed (DrizzleQueryError)',
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('stale-secret');
    dbSpy.mockRestore();
  });

  it('retries a failed receipt check without logging the provider message', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(checkPushReceipts).mockRejectedValueOnce(
      new Error('Expo responded for ExponentPushToken[device-secret]')
    );
    const { batch, ack, retry } = fakeBatch({
      ticketTokenPairs: [{ ticketId: 'ticket-1', token: 'ExponentPushToken[device-secret]' }],
    });

    await queue(batch, fakeEnv(), { waitUntil: vi.fn() });

    expect(ack).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith('Receipt check failed, will retry', {
      ticketCount: 1,
      error: 'notifications_receipt_check_failed (Error)',
    });
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('device-secret');
  });

  it('batches receipt checks and stale token cleanup across queue messages', async () => {
    const pairA = {
      ticketId: 'ticket-a',
      token: 'ExponentPushToken[stale-a]',
      registrationId: 'registration-a',
      registrationUpdatedAt: '1700000000.5',
    };
    const pairB = {
      ticketId: 'ticket-b',
      token: 'ExponentPushToken[stale-b]',
      registrationId: 'registration-b',
      registrationUpdatedAt: '1700000000.6',
    };
    vi.mocked(checkPushReceipts).mockResolvedValueOnce({
      staleTokens: [pairA.token, pairB.token],
      staleRegistrations: [
        {
          ticketId: pairA.ticketId,
          token: pairA.token,
          registrationId: pairA.registrationId,
          registrationUpdatedAt: pairA.registrationUpdatedAt,
        },
        {
          ticketId: pairB.ticketId,
          token: pairB.token,
          registrationId: pairB.registrationId,
          registrationUpdatedAt: pairB.registrationUpdatedAt,
        },
      ],
      receiptErrors: [],
    });
    const where = vi.fn(async () => undefined);
    const deleteFn = vi.fn(() => ({ where }));
    const fakeDb = { delete: deleteFn } as unknown as WorkerDb;
    const dbSpy = vi.spyOn(dbClient, 'getWorkerDb').mockReturnValue(fakeDb);
    const readSecret = vi.fn(async () => 'access-token');
    const ackA = vi.fn();
    const retryA = vi.fn();
    const ackB = vi.fn();
    const retryB = vi.fn();
    const batch = {
      messages: [
        { body: { ticketTokenPairs: [pairA] }, ack: ackA, retry: retryA },
        { body: { ticketTokenPairs: [pairB] }, ack: ackB, retry: retryB },
      ],
    } as unknown as MessageBatch<ReceiptCheckMessage>;

    await queue(batch, fakeEnv({ EXPO_ACCESS_TOKEN: { get: readSecret } }), { waitUntil: vi.fn() });

    expect(readSecret).toHaveBeenCalledOnce();
    expect(checkPushReceipts).toHaveBeenCalledOnce();
    expect(checkPushReceipts).toHaveBeenCalledWith([pairA, pairB], 'access-token');
    expect(dbSpy).toHaveBeenCalledOnce();
    expect(deleteFn).toHaveBeenCalledOnce();
    expect(ackA).toHaveBeenCalledOnce();
    expect(ackB).toHaveBeenCalledOnce();
    expect(retryA).not.toHaveBeenCalled();
    expect(retryB).not.toHaveBeenCalled();
    dbSpy.mockRestore();
  });

  it('acknowledges empty messages without reading secrets or checking receipts', async () => {
    vi.mocked(checkPushReceipts).mockClear();
    const readSecret = vi.fn(async () => 'access-token');
    const ack = vi.fn();
    const retry = vi.fn();
    const batch = {
      messages: [{ body: { ticketTokenPairs: [] }, ack, retry }],
    } as unknown as MessageBatch<ReceiptCheckMessage>;

    await queue(batch, fakeEnv({ EXPO_ACCESS_TOKEN: { get: readSecret } }), { waitUntil: vi.fn() });

    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
    expect(checkPushReceipts).not.toHaveBeenCalled();
  });

  it('retries only messages whose stale cleanup failed', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stalePair = {
      ticketId: 'ticket-stale',
      token: 'ExponentPushToken[stale-batch]',
      registrationId: 'registration-stale',
      registrationUpdatedAt: '1700000000.5',
    };
    const healthyPair = { ticketId: 'ticket-healthy', token: 'ExponentPushToken[healthy]' };
    vi.mocked(checkPushReceipts).mockResolvedValueOnce({
      staleTokens: [stalePair.token],
      staleRegistrations: [
        {
          ticketId: stalePair.ticketId,
          token: stalePair.token,
          registrationId: stalePair.registrationId,
          registrationUpdatedAt: stalePair.registrationUpdatedAt,
        },
      ],
      receiptErrors: [],
    });
    const fakeDb = {
      delete: () => ({
        where: async () => {
          throw new DrizzleQueryError('delete from "user_push_tokens"', [], new Error('db down'));
        },
      }),
    };
    const dbSpy = vi.spyOn(dbClient, 'getWorkerDb').mockReturnValue(fakeDb as unknown as WorkerDb);
    const ackStale = vi.fn();
    const retryStale = vi.fn();
    const ackHealthy = vi.fn();
    const retryHealthy = vi.fn();
    const batch = {
      messages: [
        { body: { ticketTokenPairs: [stalePair] }, ack: ackStale, retry: retryStale },
        { body: { ticketTokenPairs: [healthyPair] }, ack: ackHealthy, retry: retryHealthy },
      ],
    } as unknown as MessageBatch<ReceiptCheckMessage>;

    await queue(batch, fakeEnv(), { waitUntil: vi.fn() });

    expect(ackStale).not.toHaveBeenCalled();
    expect(retryStale).toHaveBeenCalledOnce();
    expect(ackHealthy).toHaveBeenCalledOnce();
    expect(retryHealthy).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith('Receipt check failed, will retry', {
      ticketCount: 1,
      error: 'notifications_stale_push_token_cleanup_failed (DrizzleQueryError)',
    });
    dbSpy.mockRestore();
  });
});
