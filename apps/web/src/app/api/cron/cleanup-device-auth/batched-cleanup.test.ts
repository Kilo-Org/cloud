import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core/dialect';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    execute: jest.fn(),
    delete: jest.fn(),
    transaction: jest.fn(),
  },
}));

jest.mock('@/lib/auth/uts-account-import', () => ({
  settleExpiredUtsAuthHandoffs: jest.fn(async () => {}),
  recordAcceptedUtsAccountImport: jest.fn(),
}));

import { db } from '@kilocode/web-shared/lib/drizzle';
import { cleanupExpiredDeviceAuthRequests } from '@/lib/device-auth/device-auth';
import { cleanupExpiredDeviceRefreshTokens } from '@/lib/auth/device-sessions';
import { cleanupExpiredPasskeyRows } from '@/lib/auth/passkey';
import { deleteExpiredPasskeyManagementAuthorizations } from '@/lib/auth/passkey-management';
import { cleanupExpiredPendingAuthLinks } from '@/lib/auth/pending-link';
import { cleanupExpiredInstallStates } from '@/lib/integrations/github/install-state';
import { cleanupExpiredAppShellHandoffTokens } from '@/lib/app-shell/handoff-token';
import { cleanupExpiredSessionStepUpRows } from '@kilocode/web-shared/lib/admin/step-up-store';
import { cleanupExpiredWebSessionRevocations } from '@kilocode/web-shared/lib/web-session-revocation';
import { cleanupExpiredBrowserAuthorityRows } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const mockExecute = jest.mocked(db.execute);
// eslint-disable-next-line drizzle/enforce-delete-with-where
const mockDelete = jest.mocked(db.delete);
const BATCH_SIZE = 5_000;
const MAX_BATCHES = 10;

function renderedQuery(callIndex: number) {
  const query = mockExecute.mock.calls[callIndex]?.[0] as unknown as SQL;
  return new PgDialect().sqlToQuery(query);
}

function expectBatchedDelete(callIndex: number, table: string) {
  const { sql, params } = renderedQuery(callIndex);
  expect(sql).toContain(`DELETE FROM "${table}"`);
  expect(sql).toContain('FOR UPDATE SKIP LOCKED');
  expect(sql).toContain('LIMIT');
  expect(sql).not.toContain('RETURNING');
  expect(params).toContain(BATCH_SIZE);
  expect(mockDelete).not.toHaveBeenCalled();
}

describe('batched auth cleanup helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('batches expired device auth requests and stops on a partial batch', async () => {
    mockExecute
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 7 } as never);

    await expect(cleanupExpiredDeviceAuthRequests()).resolves.toBe(BATCH_SIZE + 7);
    expect(mockExecute).toHaveBeenCalledTimes(2);
    expectBatchedDelete(0, 'device_auth_requests');
    expectBatchedDelete(1, 'device_auth_requests');
  });

  it('caps full batches at the maximum batch count', async () => {
    mockExecute.mockResolvedValue({ rowCount: BATCH_SIZE } as never);

    await expect(cleanupExpiredDeviceAuthRequests()).resolves.toBe(BATCH_SIZE * MAX_BATCHES);
    expect(mockExecute).toHaveBeenCalledTimes(MAX_BATCHES);
  });

  it('batches expired device refresh tokens', async () => {
    mockExecute
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 3 } as never);

    await expect(cleanupExpiredDeviceRefreshTokens()).resolves.toBe(BATCH_SIZE + 3);
    expect(mockExecute).toHaveBeenCalledTimes(2);
    expectBatchedDelete(0, 'device_refresh_tokens');
  });

  it('batches passkey challenges, sign-in tickets, and management authorizations', async () => {
    mockExecute
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 1 } as never)
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 2 } as never)
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 3 } as never);

    await expect(cleanupExpiredPasskeyRows()).resolves.toEqual({
      challenges: BATCH_SIZE + 1,
      tickets: BATCH_SIZE + 2,
      managementAuthorizations: BATCH_SIZE + 3,
    });
    expect(mockExecute).toHaveBeenCalledTimes(6);
    expectBatchedDelete(0, 'passkey_challenges');
    expectBatchedDelete(2, 'passkey_sign_in_tickets');
    expectBatchedDelete(4, 'passkey_management_authorizations');
  });

  it('batches expired passkey management authorizations directly', async () => {
    mockExecute.mockResolvedValueOnce({ rowCount: 4 } as never);

    await expect(
      deleteExpiredPasskeyManagementAuthorizations('2020-01-01T00:00:00.000Z')
    ).resolves.toBe(4);
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expectBatchedDelete(0, 'passkey_management_authorizations');
  });

  it('batches expired pending auth links before settling handoffs', async () => {
    mockExecute
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 1 } as never)
      .mockResolvedValueOnce({ rowCount: 0 } as never)
      .mockResolvedValueOnce({ rowCount: 0 } as never);

    await expect(cleanupExpiredPendingAuthLinks()).resolves.toBe(BATCH_SIZE + 1);
    expect(mockExecute).toHaveBeenCalledTimes(4);
    expectBatchedDelete(0, 'pending_auth_links');
    expectBatchedDelete(1, 'pending_auth_links');
  });

  it('batches expired GitHub install states', async () => {
    mockExecute.mockResolvedValueOnce({ rowCount: 6 } as never);

    await expect(cleanupExpiredInstallStates()).resolves.toBe(6);
    expect(mockExecute).toHaveBeenCalledTimes(1);
    expectBatchedDelete(0, 'github_install_states');
  });

  it('batches expired or consumed app-shell hand-off tokens', async () => {
    mockExecute
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 2 } as never);

    await expect(cleanupExpiredAppShellHandoffTokens()).resolves.toBe(BATCH_SIZE + 2);
    expect(mockExecute).toHaveBeenCalledTimes(2);
    expectBatchedDelete(0, 'app_shell_handoff_tokens');
  });

  it('batches expired step-up challenges and proofs', async () => {
    mockExecute
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 0 } as never)
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 0 } as never);

    await expect(cleanupExpiredSessionStepUpRows()).resolves.toEqual({
      challenges: BATCH_SIZE,
      proofs: BATCH_SIZE,
    });
    expect(mockExecute).toHaveBeenCalledTimes(4);
    expectBatchedDelete(0, 'session_step_up_challenges');
    expectBatchedDelete(2, 'session_step_up_proofs');
  });

  it('batches expired web session revocations', async () => {
    mockExecute
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 4 } as never);

    await expect(cleanupExpiredWebSessionRevocations()).resolves.toBe(BATCH_SIZE + 4);
    expect(mockExecute).toHaveBeenCalledTimes(2);
    expectBatchedDelete(0, 'web_session_revoked_sessions');
  });

  it('batches expired browser authorities and continuations without a transaction', async () => {
    mockExecute
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 0 } as never)
      .mockResolvedValueOnce({ rowCount: BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 0 } as never);

    await expect(cleanupExpiredBrowserAuthorityRows(new Date())).resolves.toBeUndefined();
    expect(mockExecute).toHaveBeenCalledTimes(4);
    expectBatchedDelete(0, 'web_browser_authorities');
    expectBatchedDelete(2, 'web_browser_continuations');
    expect(db.transaction).not.toHaveBeenCalled();
  });
});
