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

const OPEN_GATES: [string, { WORKER_ENV: string; NOTIFICATIONS_PUSH_ENABLED: string }][] = [
  ['staging, switch true', { WORKER_ENV: 'staging', NOTIFICATIONS_PUSH_ENABLED: 'true' }],
  ['development, switch false', { WORKER_ENV: 'development', NOTIFICATIONS_PUSH_ENABLED: 'false' }],
];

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

  it.each([
    ['absent', {}],
    ['false', { NOTIFICATIONS_PUSH_ENABLED: 'false' }],
  ])('acks staging receipt work unread when the switch is %s', async (_label, vars) => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const getBundle = vi.fn();
    const env = fakeEnv({ WORKER_ENV: 'staging', STS: { getBundle }, ...vars });
    const { batch, ack, retry } = fakeBatch({
      ticketTokenPairs: [{ ticketId: 'ticket-1', token: 'ExponentPushToken[staging]' }],
    });

    await queue(batch, env, { waitUntil: vi.fn() });

    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
    expect(env.EXPO_ACCESS_TOKEN?.get).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expect(checkPushReceipts).not.toHaveBeenCalled();
  });

  it.each(OPEN_GATES)('checks receipts in %s', async (_label, vars) => {
    vi.mocked(checkPushReceipts).mockResolvedValueOnce({
      staleTokens: [],
      staleRegistrations: [],
      receiptErrors: [],
    });
    const env = fakeEnv(vars);
    const pairs = [{ ticketId: 'ticket-1', token: 'ExponentPushToken[device]' }];
    const { batch, ack, retry } = fakeBatch({ ticketTokenPairs: pairs });

    await queue(batch, env, { waitUntil: vi.fn() });

    expect(env.EXPO_ACCESS_TOKEN?.get).toHaveBeenCalledOnce();
    expect(checkPushReceipts).toHaveBeenCalledWith(pairs, 'access-token');
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });
});
