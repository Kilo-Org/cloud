import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const sso = vi.hoisted(() => ({
  admitsInteractiveOrganizationCredential: vi.fn(),
}));
const dbClient = vi.hoisted(() => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('@kilocode/worker-utils/organization-sso', () => ({
  admitsInteractiveOrganizationCredential: sso.admitsInteractiveOrganizationCredential,
}));
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: dbClient.getWorkerDb }));

import { checkLegacyOrganizationSso } from './legacy-organization-sso';

const organizationId = '11111111-1111-4111-8111-111111111111';

function executedSql(query: SQL | undefined) {
  if (query === undefined) throw new Error('missing SQL query');
  return new PgDialect().sqlToQuery(query);
}

describe('checkLegacyOrganizationSso', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('bounds the shared transaction path with a local statement timeout and resets it', async () => {
    const execute = vi.fn(async (_query: SQL) => undefined);
    const select = vi.fn();
    sso.admitsInteractiveOrganizationCredential.mockResolvedValue(true);

    await expect(
      checkLegacyOrganizationSso({
        db: { select, execute } as never,
        legacyInteractive: true,
        kiloUserId: 'usr_test',
        organizationId,
      })
    ).resolves.toBe('admitted');

    expect(executedSql(execute.mock.calls[0]?.[0])).toEqual({
      sql: "SET LOCAL statement_timeout = '2s'",
      params: [],
    });
    expect(executedSql(execute.mock.calls[1]?.[0])).toEqual({
      sql: 'RESET statement_timeout',
      params: [],
    });
    expect(dbClient.getWorkerDb).not.toHaveBeenCalled();
  });

  it('resets the local timeout even when the policy read fails', async () => {
    const execute = vi.fn(async (_query: SQL) => undefined);
    sso.admitsInteractiveOrganizationCredential.mockRejectedValue(new Error('timeout'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      checkLegacyOrganizationSso({
        db: { select: vi.fn(), execute } as never,
        legacyInteractive: true,
        kiloUserId: 'usr_test',
        organizationId,
      })
    ).resolves.toBe('unavailable');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('keeps the connection-string path statement timeout without issuing session commands', async () => {
    const select = vi.fn();
    dbClient.getWorkerDb.mockReturnValue({ select });
    sso.admitsInteractiveOrganizationCredential.mockResolvedValue(true);

    await expect(
      checkLegacyOrganizationSso({
        connectionString: 'test-connection-string',
        legacyInteractive: true,
        kiloUserId: 'usr_test',
        organizationId,
      })
    ).resolves.toBe('admitted');
    expect(dbClient.getWorkerDb).toHaveBeenCalledWith('test-connection-string', {
      statement_timeout: 2_000,
    });
  });
});
