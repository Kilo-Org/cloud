import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '@kilocode/db/client';
import { getWorkerDb, type WorkerDb } from '@kilocode/db/client';
import { buildPersonalCommitSigningMembershipQuery } from '@kilocode/worker-utils/personal-commit-signing';
import { isPersonalCommitSigningEnabledForUser } from './github-personal-commit-signing.js';

const clientMocks = vi.hoisted(() => ({ getWorkerDb: vi.fn() }));

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    getWorkerDb: (connectionString: string, options?: unknown) => {
      if (connectionString === 'postgres://query-builder') {
        return actual.getWorkerDb(connectionString);
      }
      return clientMocks.getWorkerDb(connectionString, options);
    },
  };
});

const KILO_USER_ID = 'user-1';
const ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333';

function membershipDatabase(outcome: 'member' | 'none' | 'error') {
  const limit = vi.fn(async () => {
    if (outcome === 'error') throw new Error('membership query failed');
    return outcome === 'member' ? [{ id: 'membership-1' }] : [];
  });
  const where = vi.fn(() => ({ limit }));
  const innerJoin = vi.fn(() => ({ where }));
  const from = vi.fn(() => ({ innerJoin }));
  const select = vi.fn(() => ({ from }));
  return {
    db: { select } as unknown as Pick<WorkerDb, 'select'>,
    select,
  };
}

function allowlistEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: 'another-user',
    GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: ORGANIZATION_ID,
    ...overrides,
  };
}

beforeEach(() => {
  clientMocks.getWorkerDb.mockReset();
});

describe('isPersonalCommitSigningEnabledForUser', () => {
  it('enables a listed user id without opening a database connection', async () => {
    await expect(
      isPersonalCommitSigningEnabledForUser(
        allowlistEnv({ GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_USER_IDS: KILO_USER_ID }),
        KILO_USER_ID
      )
    ).resolves.toBe(true);
    expect(clientMocks.getWorkerDb).not.toHaveBeenCalled();
  });

  it('disables everyone when no valid organization is enrolled', async () => {
    await expect(
      isPersonalCommitSigningEnabledForUser(
        allowlistEnv({ GITHUB_PERSONAL_COMMIT_SIGNING_ENABLED_ORG_IDS: '*, not-a-uuid' }),
        KILO_USER_ID
      )
    ).resolves.toBe(false);
    expect(clientMocks.getWorkerDb).not.toHaveBeenCalled();
  });

  it('reads membership through the connection the caller already opened', async () => {
    const { db, select } = membershipDatabase('member');
    await expect(
      isPersonalCommitSigningEnabledForUser(allowlistEnv(), KILO_USER_ID, db)
    ).resolves.toBe(true);
    expect(select).toHaveBeenCalledTimes(1);
    expect(clientMocks.getWorkerDb).not.toHaveBeenCalled();
  });

  it('denies an account with no membership row', async () => {
    const { db } = membershipDatabase('none');
    await expect(
      isPersonalCommitSigningEnabledForUser(allowlistEnv(), KILO_USER_ID, db)
    ).resolves.toBe(false);
  });

  it('requires allowlisted organizations to be non-deleted', () => {
    const query = buildPersonalCommitSigningMembershipQuery(
      getWorkerDb('postgres://query-builder'),
      KILO_USER_ID,
      [ORGANIZATION_ID]
    ).toSQL();

    expect(query.sql).toContain('inner join "organizations"');
    expect(query.sql).toContain('"organizations"."deleted_at" is null');
    expect(query.params).toContain(KILO_USER_ID);
    expect(query.params).toContain(ORGANIZATION_ID);
  });

  it('fails closed and logs one structured warning when the read fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { db } = membershipDatabase('error');
    await expect(
      isPersonalCommitSigningEnabledForUser(allowlistEnv(), KILO_USER_ID, db)
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0][0]);
    expect(JSON.parse(logged)).toEqual({
      event: 'github_personal_commit_signing_allowlist_unavailable',
      reason: 'membership_lookup_failed',
    });
    expect(logged).not.toContain(KILO_USER_ID);
    warn.mockRestore();
  });

  it('fails closed and logs one structured warning without a database binding', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(isPersonalCommitSigningEnabledForUser(allowlistEnv(), KILO_USER_ID)).resolves.toBe(
      false
    );
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0][0]);
    expect(JSON.parse(logged)).toEqual({
      event: 'github_personal_commit_signing_allowlist_unavailable',
      reason: 'database_not_configured',
    });
    expect(logged).not.toContain(KILO_USER_ID);
    warn.mockRestore();
  });
});
