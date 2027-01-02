jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { transaction: jest.fn() },
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/operator', () => ({
  createClaudeUserProfile: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/connector', () => ({
  resolveConnectionConnector: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/store', () => ({
  claudeBillingOwnerKey: jest.fn(() => 'owner-key'),
  getGrantedClaudeBillingConnection: jest.fn(),
  insertClaudeBillingProfile: jest.fn(),
}));
jest.mock('@/lib/claude-billing/delete', () => ({
  cleanupRemovedClaudeProfilesForUser: jest.fn(),
  deleteUnlinkedClaudeUserProfile: jest.fn(),
}));
jest.mock('@/lib/after-response', () => ({
  runAfterResponse: jest.fn(async (work: () => Promise<void>) => {
    await work();
  }),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/payer-state-invalidation', () => ({
  scheduleClaudeBillingPayerStateInvalidation: jest.fn(),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { createClaudeUserProfile } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import {
  getGrantedClaudeBillingConnection,
  insertClaudeBillingProfile,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { resolveConnectionConnector } from '@kilocode/web-shared/lib/ai-gateway/connector';
import {
  cleanupRemovedClaudeProfilesForUser,
  deleteUnlinkedClaudeUserProfile,
} from '@/lib/claude-billing/delete';
import { runAfterResponse } from '@/lib/after-response';
import { scheduleClaudeBillingPayerStateInvalidation } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/payer-state-invalidation';
import {
  claudeBillingPayerStateCacheGeneration,
  claudeBillingPayerStateOwnerKey,
  readClaudeBillingPayerStateCache,
  resetClaudeBillingPayerStateCacheForTest,
  writeClaudeBillingPayerStateCache,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/payer-state-cache';
import { claudeBillingConnectionState, ensureClaudeBillingProfile } from './profile';

const OWNER = { kind: 'personal', kiloUserId: 'user-1' } as const;
const ORGANIZATION = { kind: 'organization', organizationId: 'org-1' } as const;
const USER_ID = 'user-1';

const tx = { execute: jest.fn(async () => undefined) };

async function runTransaction<T>(callback: (transaction: typeof tx) => Promise<T>): Promise<T> {
  return callback(tx);
}

beforeEach(() => {
  jest.clearAllMocks();
  resetClaudeBillingPayerStateCacheForTest();
  tx.execute.mockImplementation(async () => undefined);
  jest.mocked(db.transaction).mockImplementation(runTransaction as never);
  jest.mocked(createClaudeUserProfile).mockResolvedValue('uprof_new');
  jest.mocked(insertClaudeBillingProfile).mockResolvedValue({
    user_profile_id: 'uprof_new',
    updated_at: '2026-01-01T00:00:00.000Z',
  } as never);
  jest.mocked(deleteUnlinkedClaudeUserProfile).mockResolvedValue(undefined);
  jest.mocked(runAfterResponse).mockImplementation(async work => {
    await work();
  });
});

describe('ensureClaudeBillingProfile', () => {
  it('reuses an active profile without invoking removed-profile cleanup', async () => {
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue({
      connection: {
        status: ClaudeBillingConnectionStatus.Connected,
        user_profile_id: 'uprof_existing',
        updated_at: '2026-01-02T00:00:00.000Z',
      },
    } as never);

    await expect(ensureClaudeBillingProfile(OWNER, USER_ID)).resolves.toEqual({
      userProfileId: 'uprof_existing',
      connectionVersion: '2026-01-02T00:00:00.000Z',
    });
    expect(cleanupRemovedClaudeProfilesForUser).not.toHaveBeenCalled();
    expect(createClaudeUserProfile).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
    expect(tx.execute).not.toHaveBeenCalled();
    expect(runAfterResponse).not.toHaveBeenCalled();
  });

  it('creates a new profile under the advisory lock without invoking cleanup', async () => {
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue(null);

    await expect(ensureClaudeBillingProfile(OWNER, USER_ID)).resolves.toEqual({
      userProfileId: 'uprof_new',
      connectionVersion: '2026-01-01T00:00:00.000Z',
    });
    expect(cleanupRemovedClaudeProfilesForUser).not.toHaveBeenCalled();
    expect(createClaudeUserProfile).toHaveBeenCalledTimes(1);
    expect(insertClaudeBillingProfile).toHaveBeenCalledWith(
      OWNER,
      'uprof_new',
      USER_ID,
      expect.anything()
    );
    expect(tx.execute).toHaveBeenCalledTimes(1);
    expect(runAfterResponse).not.toHaveBeenCalled();
  });

  it('creates the Anthropic profile outside the database transaction and advisory lock', async () => {
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue(null);
    let inTransaction = false;
    let lockAcquired = false;
    jest.mocked(db.transaction).mockImplementation((async (callback: never) => {
      inTransaction = true;
      try {
        return await (callback as (transaction: typeof tx) => Promise<unknown>)(tx);
      } finally {
        inTransaction = false;
      }
    }) as never);
    tx.execute.mockImplementation(async () => {
      lockAcquired = true;
    });
    jest.mocked(createClaudeUserProfile).mockImplementation(async () => {
      expect(inTransaction).toBe(false);
      expect(lockAcquired).toBe(false);
      return 'uprof_new';
    });

    await ensureClaudeBillingProfile(OWNER, USER_ID);

    expect(createClaudeUserProfile).toHaveBeenCalledTimes(1);
    expect(tx.execute).toHaveBeenCalledTimes(1);
    expect(lockAcquired).toBe(true);
  });

  it('invalidates cached payer state after the profile transaction commits', async () => {
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue(null);
    const ownerKey = claudeBillingPayerStateOwnerKey(OWNER);
    let recachedBeforeCommit = false;
    jest.mocked(db.transaction).mockImplementation((async (callback: never) => {
      const result = await (callback as (transaction: typeof tx) => Promise<unknown>)(tx);
      // Simulate another read re-caching the pre-commit state before commit.
      writeClaudeBillingPayerStateCache(
        ownerKey,
        {
          status: 'removed',
          user_profile_id: 'uprof_old',
          connected_at: null,
          kilo_user_id: USER_ID,
          organization_id: null,
          created_by: USER_ID,
          has_refusal: false,
        },
        claudeBillingPayerStateCacheGeneration()
      );
      recachedBeforeCommit = true;
      return result;
    }) as never);

    await ensureClaudeBillingProfile(OWNER, USER_ID);

    expect(recachedBeforeCommit).toBe(true);
    expect(readClaudeBillingPayerStateCache(ownerKey)).toEqual({ hit: false });
    expect(scheduleClaudeBillingPayerStateInvalidation).toHaveBeenCalledWith([ownerKey]);
  });

  it('cleans up the new profile when a concurrent attempt wins the race', async () => {
    jest
      .mocked(getGrantedClaudeBillingConnection)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        connection: {
          status: ClaudeBillingConnectionStatus.Connected,
          user_profile_id: 'uprof_winner',
          updated_at: '2026-01-03T00:00:00.000Z',
        },
      } as never);

    await expect(ensureClaudeBillingProfile(OWNER, USER_ID)).resolves.toEqual({
      userProfileId: 'uprof_winner',
      connectionVersion: '2026-01-03T00:00:00.000Z',
    });
    expect(insertClaudeBillingProfile).not.toHaveBeenCalled();
    expect(runAfterResponse).toHaveBeenCalledTimes(1);
    expect(deleteUnlinkedClaudeUserProfile).toHaveBeenCalledWith('uprof_new');
  });

  it('cleans up the new profile when persisting the connection fails', async () => {
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue(null);
    jest.mocked(insertClaudeBillingProfile).mockRejectedValue(new Error('database unavailable'));

    await expect(ensureClaudeBillingProfile(OWNER, USER_ID)).rejects.toThrow(
      'database unavailable'
    );
    expect(runAfterResponse).toHaveBeenCalledTimes(1);
    expect(deleteUnlinkedClaudeUserProfile).toHaveBeenCalledWith('uprof_new');
  });

  it('propagates upstream profile creation failures without opening a transaction or scheduling cleanup', async () => {
    jest.mocked(getGrantedClaudeBillingConnection).mockResolvedValue(null);
    jest.mocked(createClaudeUserProfile).mockRejectedValue(new Error('anthropic unavailable'));

    await expect(ensureClaudeBillingProfile(OWNER, USER_ID)).rejects.toThrow(
      'anthropic unavailable'
    );
    expect(db.transaction).not.toHaveBeenCalled();
    expect(tx.execute).not.toHaveBeenCalled();
    expect(runAfterResponse).not.toHaveBeenCalled();
    expect(deleteUnlinkedClaudeUserProfile).not.toHaveBeenCalled();
  });
});

describe('claudeBillingConnectionState', () => {
  const connectedRow = {
    status: ClaudeBillingConnectionStatus.Connected,
    created_by: 'connector-1',
  } as never;

  it('reuses a preloaded gone connector without resolving it again', async () => {
    await expect(
      claudeBillingConnectionState(ORGANIZATION, connectedRow, { kind: 'gone' })
    ).resolves.toBe('reconnect_required');
    expect(resolveConnectionConnector).not.toHaveBeenCalled();
  });

  it('reuses a preloaded live connector without resolving it again', async () => {
    await expect(
      claudeBillingConnectionState(ORGANIZATION, connectedRow, { kind: 'present' })
    ).resolves.toBe('connected');
    expect(resolveConnectionConnector).not.toHaveBeenCalled();
  });

  it('resolves the connector when none is preloaded', async () => {
    jest.mocked(resolveConnectionConnector).mockResolvedValue({ kind: 'gone' });

    await expect(claudeBillingConnectionState(ORGANIZATION, connectedRow)).resolves.toBe(
      'reconnect_required'
    );
    const [createdBy, fromDb] = jest.mocked(resolveConnectionConnector).mock.calls[0];
    expect(createdBy).toBe('connector-1');
    expect(fromDb).toBe(db);
  });
});
