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
import { cleanupRemovedClaudeProfilesForUser } from '@/lib/claude-billing/delete';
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
  jest.mocked(db.transaction).mockImplementation(runTransaction as never);
  jest.mocked(createClaudeUserProfile).mockResolvedValue('uprof_new');
  jest.mocked(insertClaudeBillingProfile).mockResolvedValue({
    user_profile_id: 'uprof_new',
    updated_at: '2026-01-01T00:00:00.000Z',
  } as never);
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
