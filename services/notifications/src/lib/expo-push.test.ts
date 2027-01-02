import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExpoPushMessage } from 'expo-server-sdk';

type PushTicket =
  | { status: 'ok'; id: string }
  | { status: 'error'; message: string; details?: { error: string } };
type PushReceipt =
  | { status: 'ok' }
  | { status: 'error'; message: string; details?: { error: string } };

const chunkPushNotifications = vi.fn<(messages: ExpoPushMessage[]) => ExpoPushMessage[][]>();
const sendPushNotificationsAsync = vi.fn<(chunk: ExpoPushMessage[]) => Promise<PushTicket[]>>();
const chunkPushNotificationReceiptIds = vi.fn<(ticketIds: string[]) => string[][]>();
const getPushNotificationReceiptsAsync =
  vi.fn<(chunk: string[]) => Promise<Record<string, PushReceipt>>>();

vi.mock('expo-server-sdk', () => ({
  default: vi.fn(function Expo() {
    return {
      chunkPushNotifications,
      sendPushNotificationsAsync,
      chunkPushNotificationReceiptIds,
      getPushNotificationReceiptsAsync,
    };
  }),
}));

import { deliverableRows, pairKey } from './delivery-grants';
import { checkPushReceipts, sendPushNotifications } from './expo-push';

const message: ExpoPushMessage = {
  to: 'ExponentPushToken[token-1]',
  title: 'Title',
  body: 'Body',
};

describe('sendPushNotifications', () => {
  beforeEach(() => {
    chunkPushNotifications.mockReset();
    sendPushNotificationsAsync.mockReset();
    chunkPushNotificationReceiptIds.mockReset();
    getPushNotificationReceiptsAsync.mockReset();
    chunkPushNotifications.mockImplementation(messages => [messages]);
    chunkPushNotificationReceiptIds.mockImplementation(ticketIds => [ticketIds]);
  });

  it('retries transient Expo chunk send failures', async () => {
    sendPushNotificationsAsync
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce([{ status: 'ok', id: 'ticket-1' }]);

    const result = await sendPushNotifications([message], 'access-token');

    expect(sendPushNotificationsAsync).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      ticketTokenPairs: [{ ticketId: 'ticket-1', token: 'ExponentPushToken[token-1]' }],
      staleTokens: [],
      ticketErrors: [],
    });
  });

  it('stops remaining chunks when the refresh loses ownership', async () => {
    const nextMessage: ExpoPushMessage = { ...message, to: 'ExponentPushToken[token-2]' };
    chunkPushNotifications.mockReturnValue([[message], [nextMessage]]);
    let current = true;
    const delivered: ExpoPushMessage[] = [];
    sendPushNotificationsAsync.mockImplementation(async chunk => {
      delivered.push(...chunk);
      current = false;
      return [{ status: 'ok', id: 'ticket-1' }];
    });

    const result = await sendPushNotifications(
      [message, nextMessage],
      'access-token',
      async () => current
    );

    expect(delivered).toEqual([message]);
    expect(result).toEqual({
      ticketTokenPairs: [{ ticketId: 'ticket-1', token: 'ExponentPushToken[token-1]' }],
      staleTokens: [],
      ticketErrors: [],
    });
  });

  it.each(['transport', 'ticket'] as const)(
    'stops a superseded retry after a %s failure',
    async failure => {
      let current = true;
      const delivered: ExpoPushMessage[] = [];
      sendPushNotificationsAsync
        .mockImplementationOnce(async () => {
          current = false;
          if (failure === 'transport') throw new Error('network timeout');
          return [
            {
              status: 'error',
              message: 'Rate exceeded',
              details: { error: 'MessageRateExceeded' },
            },
          ];
        })
        .mockImplementation(async chunk => {
          delivered.push(...chunk);
          return [{ status: 'ok', id: 'stale-ticket' }];
        });

      const result = await sendPushNotifications([message], 'access-token', async () => current);

      expect(delivered).toEqual([]);
      expect(result).toEqual({ ticketTokenPairs: [], staleTokens: [], ticketErrors: [] });
    }
  );

  it('does not retry permanent stale-token ticket failures', async () => {
    sendPushNotificationsAsync.mockResolvedValueOnce([
      {
        status: 'error',
        message: 'Device not registered',
        details: { error: 'DeviceNotRegistered' },
      },
    ]);

    const result = await sendPushNotifications([message], 'access-token');

    expect(sendPushNotificationsAsync).toHaveBeenCalledOnce();
    expect(result).toEqual({
      ticketTokenPairs: [],
      staleTokens: ['ExponentPushToken[token-1]'],
      ticketErrors: [],
    });
  });

  it('retries retryable ticket errors without resending accepted tokens', async () => {
    const rateLimitedMessage: ExpoPushMessage = {
      to: 'ExponentPushToken[token-2]',
      title: 'Title',
      body: 'Body',
    };
    sendPushNotificationsAsync
      .mockResolvedValueOnce([
        { status: 'ok', id: 'ticket-1' },
        {
          status: 'error',
          message: 'Rate exceeded',
          details: { error: 'MessageRateExceeded' },
        },
      ])
      .mockResolvedValueOnce([{ status: 'ok', id: 'ticket-2' }]);

    const result = await sendPushNotifications([message, rateLimitedMessage], 'access-token');

    expect(sendPushNotificationsAsync).toHaveBeenCalledTimes(2);
    expect(sendPushNotificationsAsync).toHaveBeenNthCalledWith(1, [message, rateLimitedMessage]);
    expect(sendPushNotificationsAsync).toHaveBeenNthCalledWith(2, [rateLimitedMessage]);
    expect(result).toEqual({
      ticketTokenPairs: [
        { ticketId: 'ticket-1', token: 'ExponentPushToken[token-1]' },
        { ticketId: 'ticket-2', token: 'ExponentPushToken[token-2]' },
      ],
      staleTokens: [],
      ticketErrors: [],
    });
  });

  it('readmits a ticket retry and matches its tickets to the messages it actually sent', async () => {
    const revoked: ExpoPushMessage = { to: 'ExponentPushToken[revoked]', title: 'T', body: 'B' };
    const kept: ExpoPushMessage = { to: 'ExponentPushToken[kept]', title: 'T', body: 'B' };
    const rateLimited = {
      status: 'error' as const,
      message: 'Rate exceeded',
      details: { error: 'MessageRateExceeded' },
    };
    sendPushNotificationsAsync
      .mockResolvedValueOnce([rateLimited, rateLimited])
      .mockResolvedValueOnce([
        { status: 'error', message: 'Gone', details: { error: 'DeviceNotRegistered' } },
      ]);
    // Both are admitted for the first submission; the revoked one is gone by the retry.
    const admit = vi
      .fn(async (retried: ExpoPushMessage[]) =>
        retried.filter(candidate => candidate.to !== revoked.to)
      )
      .mockImplementationOnce(async submitted => submitted);

    const result = await sendPushNotifications([revoked, kept], 'access-token', undefined, admit);

    expect(admit).toHaveBeenCalledTimes(2);
    expect(sendPushNotificationsAsync).toHaveBeenNthCalledWith(1, [revoked, kept]);
    expect(sendPushNotificationsAsync).toHaveBeenNthCalledWith(2, [kept]);
    // The retry's one ticket belongs to the message it sent, not to the first of the earlier chunk.
    expect(result.staleTokens).toEqual(['ExponentPushToken[kept]']);
  });

  it('readmits a transport retry and sends nothing once nothing is admitted', async () => {
    sendPushNotificationsAsync.mockRejectedValueOnce(new Error('network'));
    const admit = vi
      .fn(async (_retried: ExpoPushMessage[]): Promise<ExpoPushMessage[]> => [])
      .mockImplementationOnce(async submitted => submitted);

    const result = await sendPushNotifications([message], 'access-token', undefined, admit);

    expect(sendPushNotificationsAsync).toHaveBeenCalledOnce();
    expect(admit).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ ticketTokenPairs: [], staleTokens: [], ticketErrors: [] });
  });

  it('admits every chunk right before its first submission, so a logout after chunk 1 stops chunk 2', async () => {
    const to = (name: string) => `ExponentPushToken[${name}]`;
    const legacyA: ExpoPushMessage = { to: to('legacy-a'), title: 'T', body: 'B' };
    const stampedA: ExpoPushMessage = { to: to('stamped-a'), title: 'T', body: 'B' };
    const legacyB: ExpoPushMessage = { to: to('legacy-b'), title: 'T', body: 'B' };
    const stampedB: ExpoPushMessage = { to: to('stamped-b'), title: 'T', body: 'B' };
    chunkPushNotifications.mockReturnValue([
      [legacyA, stampedA],
      [legacyB, stampedB],
    ]);
    let loggedOut = false;
    sendPushNotificationsAsync
      .mockImplementationOnce(async () => {
        // The grant's account signs out once chunk 1 is with Expo.
        loggedOut = true;
        return [
          { status: 'ok', id: 'ticket-legacy-a' },
          { status: 'ok', id: 'ticket-stamped-a' },
        ];
      })
      .mockResolvedValueOnce([{ status: 'ok', id: 'ticket-legacy-b' }]);
    // The real admission: a stamped row sends only while its exact grant answers live.
    const grantSid = '7d0f3c9e-8a51-4c62-9e1b-2f4a6b8c0d1e';
    const stamped = new Set([to('stamped-a'), to('stamped-b')]);
    const admit = vi.fn(async (chunk: ExpoPushMessage[]) =>
      (
        await deliverableRows(
          chunk.map(candidate => ({
            candidate,
            userId: 'user-1',
            utsSid: stamped.has(String(candidate.to)) ? grantSid : null,
          })),
          async pairs => ({
            live: new Set(loggedOut ? [] : pairs.map(pair => pairKey(pair.user_id, pair.sid))),
            held: new Set(),
            heldReported: true,
          })
        )
      ).rows.map(row => row.candidate)
    );

    const result = await sendPushNotifications(
      [legacyA, stampedA, legacyB, stampedB],
      'access-token',
      undefined,
      admit
    );

    expect(admit).toHaveBeenCalledTimes(2);
    expect(sendPushNotificationsAsync).toHaveBeenNthCalledWith(1, [legacyA, stampedA]);
    expect(sendPushNotificationsAsync).toHaveBeenNthCalledWith(2, [legacyB]);
    expect(result).toEqual({
      ticketTokenPairs: [
        { ticketId: 'ticket-legacy-a', token: to('legacy-a') },
        { ticketId: 'ticket-stamped-a', token: to('stamped-a') },
        { ticketId: 'ticket-legacy-b', token: to('legacy-b') },
      ],
      staleTokens: [],
      ticketErrors: [],
    });
  });

  it('surfaces retryable ticket errors after the bounded retry budget', async () => {
    sendPushNotificationsAsync.mockResolvedValue([
      {
        status: 'error',
        message: 'Rate exceeded',
        details: { error: 'MessageRateExceeded' },
      },
    ]);

    const result = await sendPushNotifications([message], 'access-token');

    expect(sendPushNotificationsAsync).toHaveBeenCalledTimes(3);
    expect(result).toEqual({
      ticketTokenPairs: [],
      staleTokens: [],
      ticketErrors: [
        {
          errorCode: 'MessageRateExceeded',
          message: 'Rate exceeded',
          retryable: true,
        },
      ],
    });
  });

  it('surfaces non-stale ticket errors', async () => {
    sendPushNotificationsAsync.mockResolvedValueOnce([
      {
        status: 'error',
        message: 'Message is too big',
        details: { error: 'MessageTooBig' },
      },
    ]);

    const result = await sendPushNotifications([message], 'access-token');

    expect(result).toEqual({
      ticketTokenPairs: [],
      staleTokens: [],
      ticketErrors: [
        {
          errorCode: 'MessageTooBig',
          message: 'Message is too big',
          retryable: false,
        },
      ],
    });
  });

  it('reports opt-in per-message outcomes for repeated device tokens with mixed tickets', async () => {
    const first: ExpoPushMessage = {
      to: 'ExponentPushToken[shared]',
      data: { sessionId: 'ses_first' },
    };
    const second: ExpoPushMessage = {
      to: 'ExponentPushToken[shared]',
      data: { sessionId: 'ses_second' },
    };
    sendPushNotificationsAsync.mockResolvedValueOnce([
      { status: 'ok', id: 'ticket-first' },
      {
        status: 'error',
        message: 'Device not registered',
        details: { error: 'DeviceNotRegistered' },
      },
    ]);
    const outcomes: Array<[ExpoPushMessage, string]> = [];

    const result = await sendPushNotifications(
      [first, second],
      'access-token',
      undefined,
      undefined,
      {
        onMessageOutcome: (message, outcome) => outcomes.push([message, outcome.status]),
      }
    );

    expect(outcomes).toEqual([
      [first, 'accepted'],
      [second, 'stale'],
    ]);
    expect(result).toEqual({
      ticketTokenPairs: [{ ticketId: 'ticket-first', token: 'ExponentPushToken[shared]' }],
      staleTokens: ['ExponentPushToken[shared]'],
      ticketErrors: [],
    });
  });

  it('correlates a retried ticket only to the message its narrowed admission submitted', async () => {
    const revoked: ExpoPushMessage = { to: 'ExponentPushToken[revoked]', data: { id: 'revoked' } };
    const kept: ExpoPushMessage = { to: 'ExponentPushToken[kept]', data: { id: 'kept' } };
    const rateLimited = {
      status: 'error' as const,
      message: 'Rate exceeded',
      details: { error: 'MessageRateExceeded' },
    };
    sendPushNotificationsAsync
      .mockResolvedValueOnce([rateLimited, rateLimited])
      .mockResolvedValueOnce([{ status: 'ok', id: 'ticket-kept' }]);
    const admit = vi
      .fn(async (messages: ExpoPushMessage[]) => messages)
      .mockImplementationOnce(async submitted => submitted)
      .mockImplementationOnce(async submitted => submitted.filter(item => item !== revoked));
    const outcomes: Array<[ExpoPushMessage, string]> = [];

    const result = await sendPushNotifications([revoked, kept], 'access-token', undefined, admit, {
      onMessageOutcome: (message, outcome) => outcomes.push([message, outcome.status]),
    });

    expect(admit).toHaveBeenCalledTimes(2);
    expect(outcomes).toEqual([[kept, 'accepted']]);
    expect(result).toEqual({
      ticketTokenPairs: [{ ticketId: 'ticket-kept', token: 'ExponentPushToken[kept]' }],
      staleTokens: [],
      ticketErrors: [],
    });
  });

  it('continues independent chunks and reports per-message failures when opted in', async () => {
    const first: ExpoPushMessage = { to: 'ExponentPushToken[first]', data: { id: 'first' } };
    const second: ExpoPushMessage = { to: 'ExponentPushToken[second]', data: { id: 'second' } };
    const third: ExpoPushMessage = { to: 'ExponentPushToken[third]', data: { id: 'third' } };
    chunkPushNotifications.mockReturnValue([[first], [second], [third]]);
    sendPushNotificationsAsync.mockImplementation(async chunk => {
      if (chunk[0] === second) throw new Error('chunk two unavailable');
      return chunk.map(item => ({
        status: 'ok' as const,
        id: `ticket-${String(item.to)}`,
      }));
    });
    const outcomes = new Map<ExpoPushMessage, string>();

    const result = await sendPushNotifications(
      [first, second, third],
      'access-token',
      undefined,
      undefined,
      {
        continueOnChunkError: true,
        onMessageOutcome: (message, outcome) => outcomes.set(message, outcome.status),
      }
    );

    expect(sendPushNotificationsAsync).toHaveBeenCalledTimes(5);
    expect(outcomes.get(first)).toBe('accepted');
    expect(outcomes.get(second)).toBe('failed');
    expect(outcomes.get(third)).toBe('accepted');
    expect(result.ticketTokenPairs).toEqual([
      { ticketId: 'ticket-ExponentPushToken[first]', token: 'ExponentPushToken[first]' },
      { ticketId: 'ticket-ExponentPushToken[third]', token: 'ExponentPushToken[third]' },
    ]);
    expect(result.staleTokens).toEqual([]);
    expect(result.ticketErrors).toEqual([]);
  });

  it('reports no outcome for a superseded retry', async () => {
    let current = true;
    sendPushNotificationsAsync.mockImplementationOnce(async () => {
      current = false;
      throw new Error('network timeout');
    });
    const outcomes: string[] = [];

    const result = await sendPushNotifications(
      [message],
      'access-token',
      async () => current,
      undefined,
      {
        continueOnChunkError: true,
        onMessageOutcome: (_message, outcome) => outcomes.push(outcome.status),
      }
    );

    expect(outcomes).toEqual([]);
    expect(result).toEqual({ ticketTokenPairs: [], staleTokens: [], ticketErrors: [] });
  });
});

describe('checkPushReceipts', () => {
  beforeEach(() => {
    chunkPushNotifications.mockReset();
    sendPushNotificationsAsync.mockReset();
    chunkPushNotificationReceiptIds.mockReset();
    getPushNotificationReceiptsAsync.mockReset();
    chunkPushNotificationReceiptIds.mockImplementation(ticketIds => [ticketIds]);
  });

  it('surfaces non-stale receipt errors without token details', async () => {
    getPushNotificationReceiptsAsync.mockResolvedValueOnce({
      'ticket-stale': {
        status: 'error',
        message: 'Device not registered',
        details: { error: 'DeviceNotRegistered' },
      },
      'ticket-terminal': {
        status: 'error',
        message: 'Invalid credentials',
        details: { error: 'InvalidCredentials' },
      },
      'ticket-retryable': {
        status: 'error',
        message: 'Rate exceeded',
        details: { error: 'MessageRateExceeded' },
      },
    });

    const result = await checkPushReceipts(
      [
        { ticketId: 'ticket-stale', token: 'ExponentPushToken[stale]' },
        { ticketId: 'ticket-terminal', token: 'ExponentPushToken[terminal]' },
        { ticketId: 'ticket-retryable', token: 'ExponentPushToken[retryable]' },
      ],
      'access-token'
    );

    expect(result).toEqual({
      staleTokens: ['ExponentPushToken[stale]'],
      staleRegistrations: [{ ticketId: 'ticket-stale', token: 'ExponentPushToken[stale]' }],
      receiptErrors: [
        { ticketId: 'ticket-terminal', errorCode: 'InvalidCredentials' },
        { ticketId: 'ticket-retryable', errorCode: 'MessageRateExceeded' },
      ],
    });
    expect(JSON.stringify(result.receiptErrors)).not.toContain('ExponentPushToken');
  });
});
