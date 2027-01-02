import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { ExternalSideEffectOutboxRow } from '@kilocode/db/schema';
import type * as OutboxModule from '@kilocode/db/external-side-effect-outbox';
import type * as BotIdentityModule from '@/lib/bot-identity';
import type * as DispatcherModule from './identity-purge-outbox';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn(() => ({})) }));
jest.mock('@/lib/bot-identity', () => {
  const actual = jest.requireActual<typeof BotIdentityModule>('@/lib/bot-identity');
  return {
    BotIdentityPurgeError: actual.BotIdentityPurgeError,
    purgeKiloUserLinksForUsers: jest.fn(),
  };
});
jest.mock('@kilocode/db/external-side-effect-outbox', () => ({
  ...jest.requireActual<typeof OutboxModule>('@kilocode/db/external-side-effect-outbox'),
  claimDueBotIdentityLinkPurges: jest.fn(),
  deleteBotIdentityLinkPurge: jest.fn(),
  markInviteEmailFailed: jest.fn(),
  markInviteEmailRetry: jest.fn(),
  reclaimStaleBotIdentityLinkPurges: jest.fn(),
  rearmFailedBotIdentityLinkPurges: jest.fn(),
  releaseBotIdentityLinkPurgeClaim: jest.fn(),
}));

const { BOT_IDENTITY_PURGE_MALFORMED_ERROR } = jest.requireMock<typeof OutboxModule>(
  '@kilocode/db/external-side-effect-outbox'
);
const {
  claimDueBotIdentityLinkPurges,
  deleteBotIdentityLinkPurge,
  markInviteEmailFailed,
  markInviteEmailRetry,
  reclaimStaleBotIdentityLinkPurges,
  rearmFailedBotIdentityLinkPurges,
  releaseBotIdentityLinkPurgeClaim,
} = jest.requireMock<typeof OutboxModule>('@kilocode/db/external-side-effect-outbox');
const { BotIdentityPurgeError, purgeKiloUserLinksForUsers } =
  jest.requireMock<typeof BotIdentityModule>('@/lib/bot-identity');
const { dispatchQueuedBotIdentityLinkPurges } =
  jest.requireActual<typeof DispatcherModule>('./identity-purge-outbox');

const claim = jest.mocked(claimDueBotIdentityLinkPurges);
const deleteMarker = jest.mocked(deleteBotIdentityLinkPurge);
const markFailed = jest.mocked(markInviteEmailFailed);
const markRetry = jest.mocked(markInviteEmailRetry);
const reclaim = jest.mocked(reclaimStaleBotIdentityLinkPurges);
const rearm = jest.mocked(rearmFailedBotIdentityLinkPurges);
const releaseClaim = jest.mocked(releaseBotIdentityLinkPurgeClaim);
const purge = jest.mocked(purgeKiloUserLinksForUsers);

function makeRow(index: number): ExternalSideEffectOutboxRow {
  const userId = `synthetic-user-${index}`;
  return {
    id: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    operation: 'purge_bot_identity_links',
    invitation_id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    payload: { userId },
    status: 'sending',
    attempts: 1,
    next_attempt_at: null,
    claimed_at: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    created_at: '2026-01-01T00:00:00.000Z',
    delivered_at: null,
    last_error: null,
  } as ExternalSideEffectOutboxRow;
}

describe('dispatchQueuedBotIdentityLinkPurges', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    reclaim.mockResolvedValue([]);
    rearm.mockResolvedValue([]);
    claim.mockResolvedValue([]);
    deleteMarker.mockResolvedValue(undefined);
    markFailed.mockResolvedValue(null);
    markRetry.mockResolvedValue({ outcome: 'retried', row: makeRow(1) });
    releaseClaim.mockResolvedValue(null);
  });

  test('purges a claimed batch once and removes the completed markers', async () => {
    const rows = [makeRow(1), makeRow(2)];
    claim.mockResolvedValueOnce(rows);
    purge.mockResolvedValue(2);

    await expect(dispatchQueuedBotIdentityLinkPurges({ limit: 10 })).resolves.toEqual({
      reclaimed: 0,
      claimed: 2,
      delivered: 2,
      retried: 0,
      failed: 0,
    });

    expect(purge).toHaveBeenCalledWith(
      expect.anything(),
      ['synthetic-user-1', 'synthetic-user-2'],
      { deadlineMs: expect.any(Number) }
    );
    expect(deleteMarker).toHaveBeenCalledTimes(2);
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-1');
    expect(deleteMarker).toHaveBeenCalledWith(expect.anything(), 'synthetic-user-2');
  });

  test('marks the whole claimed batch for retry when Redis cleanup fails', async () => {
    const row = makeRow(1);
    claim.mockResolvedValueOnce([row]);
    purge.mockRejectedValue(new Error('synthetic redis failure'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchQueuedBotIdentityLinkPurges({ limit: 1 })).resolves.toEqual({
        reclaimed: 0,
        claimed: 1,
        delivered: 0,
        retried: 1,
        failed: 0,
      });
    } finally {
      warn.mockRestore();
    }

    expect(markRetry).toHaveBeenCalledWith(expect.anything(), {
      id: row.id,
      claimedAt: row.claimed_at!,
      error: 'bot_identity_purge_failed',
    });
    expect(deleteMarker).not.toHaveBeenCalled();
  });

  test('releases a deadline-expired claim without consuming an attempt', async () => {
    const row = makeRow(1);
    claim.mockResolvedValueOnce([row]);
    purge.mockRejectedValue(new BotIdentityPurgeError('deadline'));
    releaseClaim.mockResolvedValueOnce(row);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(dispatchQueuedBotIdentityLinkPurges({ limit: 1 })).resolves.toEqual({
        reclaimed: 0,
        claimed: 1,
        delivered: 0,
        retried: 1,
        failed: 0,
      });
    } finally {
      warn.mockRestore();
    }

    expect(releaseClaim).toHaveBeenCalledWith(expect.anything(), {
      id: row.id,
      claimedAt: row.claimed_at!,
    });
    expect(markRetry).not.toHaveBeenCalled();
    expect(deleteMarker).not.toHaveBeenCalled();
  });

  test.each([
    ['null', null],
    ['a primitive', 'synthetic-payload'],
    ['a missing userId', {}],
    ['a non-string userId', { userId: 42 }],
    ['an empty userId', { userId: '' }],
  ])(
    'marks a marker with %s payload failed without calling the cleanup',
    async (_label, payload) => {
      const row = makeRow(1);
      row.payload = payload as unknown as ExternalSideEffectOutboxRow['payload'];
      claim.mockResolvedValueOnce([row]);
      markFailed.mockResolvedValueOnce(row);

      await expect(dispatchQueuedBotIdentityLinkPurges({ limit: 1 })).resolves.toEqual({
        reclaimed: 0,
        claimed: 1,
        delivered: 0,
        retried: 0,
        failed: 1,
      });

      expect(markFailed).toHaveBeenCalledWith(expect.anything(), {
        id: row.id,
        claimedAt: row.claimed_at!,
        error: BOT_IDENTITY_PURGE_MALFORMED_ERROR,
      });
      expect(purge).not.toHaveBeenCalled();
    }
  );

  test('re-arms terminal failed purge rows before claiming work', async () => {
    rearm.mockResolvedValueOnce([makeRow(1)]);
    await expect(dispatchQueuedBotIdentityLinkPurges({ limit: 1 })).resolves.toEqual({
      reclaimed: 1,
      claimed: 0,
      delivered: 0,
      retried: 0,
      failed: 0,
    });
    expect(rearm).toHaveBeenCalledTimes(1);
  });
});
