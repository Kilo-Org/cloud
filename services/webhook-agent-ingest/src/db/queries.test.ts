import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { kilocode_users, organization_memberships } from '@kilocode/db/schema';
import {
  generateOpenRouterDownstreamSafetyIdentifier,
  generateOpenRouterUpstreamSafetyIdentifier,
  generateVercelDownstreamSafetyIdentifier,
  type BotUserRow,
} from '@kilocode/worker-utils';
import { describe, expect, it, vi } from 'vitest';
import {
  ensureBotUserForOrg,
  findCreatorExecutionAuthorization,
  generateBotUserId,
  type WorkerDb,
} from './queries.js';

type AuthorizationRow = {
  userId: string | null;
  blocked_at: string | null;
  blocked_reason: string | null;
  api_token_pepper: string | null;
  membershipId: string | null;
};

function fakeDb(rows: AuthorizationRow[]) {
  const chain = {
    select: vi.fn(() => chain),
    from: vi.fn(() => chain),
    leftJoin: vi.fn(() => chain),
    where: vi.fn(() => chain),
    limit: vi.fn(async () => rows),
  };
  return { db: chain as unknown as WorkerDb, chain };
}

describe('findCreatorExecutionAuthorization', () => {
  it('resolves organization, user, and direct membership in a single query', async () => {
    const { db, chain } = fakeDb([
      {
        userId: 'user-1',
        blocked_at: null,
        blocked_reason: null,
        api_token_pepper: 'pepper-1',
        membershipId: 'membership-1',
      },
    ]);

    const result = await findCreatorExecutionAuthorization(db, 'org-1', 'user-1');

    expect(result).toEqual({
      user: {
        id: 'user-1',
        blocked_at: null,
        blocked_reason: null,
        api_token_pepper: 'pepper-1',
      },
      isDirectMember: true,
    });
    expect(chain.select).toHaveBeenCalledTimes(1);
    expect(chain.leftJoin).toHaveBeenCalledTimes(2);
    expect(chain.where).toHaveBeenCalledTimes(1);
    expect(chain.limit).toHaveBeenCalledTimes(1);
  });

  it('returns null when the active organization is absent', async () => {
    const { db } = fakeDb([]);

    await expect(findCreatorExecutionAuthorization(db, 'org-1', 'user-1')).resolves.toBeNull();
  });

  it('reports a missing user and non-membership from the organization row', async () => {
    const { db } = fakeDb([
      {
        userId: null,
        blocked_at: null,
        blocked_reason: null,
        api_token_pepper: null,
        membershipId: null,
      },
    ]);

    await expect(findCreatorExecutionAuthorization(db, 'org-1', 'user-1')).resolves.toEqual({
      user: null,
      isDirectMember: false,
    });
  });
});

type ProvisioningOptions = {
  userSelects?: Array<Partial<BotUserRow> | undefined>;
  membershipSelects?: Array<{ role: string } | undefined>;
  insertUserResult?: Partial<BotUserRow> | Error;
  insertedMembershipRows?: Array<{ id?: string }>;
  updatePepperRows?: Array<{ api_token_pepper: string | null }>;
  rereadPepperRow?: { api_token_pepper: string | null } | undefined;
};

function fakeProvisioningDb(options: ProvisioningOptions = {}) {
  let userSelectIndex = 0;
  let membershipSelectIndex = 0;
  let membershipReadIndex = 0;
  let insertedUserValues: Record<string, unknown> | undefined;
  let insertedMembershipValues: Record<string, unknown> | undefined;
  let membershipConflictTarget: unknown;
  let updateSet: Record<string, unknown> | undefined;
  let updateCondition: SQL | undefined;
  let lastMembershipReadIndex = 0;

  const select = vi.fn(() => ({
    from: (table: unknown) => ({
      where: (condition: SQL) => ({
        limit: async () => {
          if (table === kilocode_users) {
            if (updateCondition) {
              const row =
                membershipReadIndex === 0 ? options.rereadPepperRow : options.rereadPepperRow;
              membershipReadIndex++;
              return row ? [row] : [];
            }
            const next = options.userSelects?.[userSelectIndex++];
            return next ? [next] : [];
          }
          if (table === organization_memberships) {
            lastMembershipReadIndex = membershipSelectIndex;
            const next = options.membershipSelects?.[membershipSelectIndex++];
            return next ? [next] : [];
          }
          void condition;
          return [];
        },
      }),
    }),
  }));

  const insert = vi.fn((table: unknown) => {
    let conflict = false;
    return {
      values: (values: Record<string, unknown>) => {
        if (table === kilocode_users) insertedUserValues = values;
        if (table === organization_memberships) insertedMembershipValues = values;
        return {
          returning: async () => {
            if (table === organization_memberships && !conflict) {
              throw new Error('membership insert must use onConflictDoNothing');
            }
            return insertReturning(table);
          },
          onConflictDoNothing: (config: unknown) => {
            conflict = true;
            membershipConflictTarget = config;
            return {
              returning: async () => insertReturning(table),
            };
          },
        };
      },
    };
  });

  function insertReturning(table: unknown): unknown[] {
    if (table === kilocode_users) {
      const result = options.insertUserResult;
      if (result instanceof Error) throw result;
      return result ? [result] : [];
    }
    if (table === organization_memberships) {
      return options.insertedMembershipRows ?? [{ id: 'membership-1' }];
    }
    return [];
  }

  const updateReturning = vi.fn(async () => options.updatePepperRows ?? []);
  const update = vi.fn((table: unknown) => ({
    set: (values: Record<string, unknown>) => {
      if (table === kilocode_users) updateSet = values;
      return {
        where: (condition: SQL) => {
          if (table === kilocode_users) updateCondition = condition;
          return { returning: updateReturning };
        },
      };
    },
  }));

  const db = { select, insert, update } as unknown as WorkerDb;
  return {
    db,
    select,
    insert,
    update,
    insertedUserValues: () => insertedUserValues,
    insertedMembershipValues: () => insertedMembershipValues,
    membershipConflictTarget: () => membershipConflictTarget,
    updateSet: () => updateSet,
    updateCondition: () => updateCondition,
    lastMembershipReadIndex: () => lastMembershipReadIndex,
  };
}

function botUserRow(overrides: Partial<BotUserRow> = {}): Partial<BotUserRow> {
  return {
    id: generateBotUserId('00000000-0000-4000-8000-000000000001'),
    api_token_pepper: 'existing-pepper',
    blocked_at: null,
    blocked_reason: null,
    ...overrides,
  };
}

describe('ensureBotUserForOrg', () => {
  const orgId = '00000000-0000-4000-8000-000000000001';
  const openRouterOrgId = 'synthetic-openrouter-org';

  it('creates a bot with shared safety identifiers and conflict-safe membership', async () => {
    const botId = generateBotUserId(orgId);
    const fake = fakeProvisioningDb({
      userSelects: [undefined],
      insertUserResult: botUserRow({ id: botId, api_token_pepper: 'new-pepper' }),
      membershipSelects: [undefined],
      insertedMembershipRows: [{ id: 'membership-1' }],
    });

    await expect(ensureBotUserForOrg(fake.db, orgId, openRouterOrgId)).resolves.toMatchObject({
      id: botId,
      api_token_pepper: 'new-pepper',
      blocked_at: null,
      blocked_reason: null,
    });

    expect(fake.insertedUserValues()).toMatchObject({
      id: botId,
      email_domain: 'kilocode.internal',
      is_bot: true,
      is_admin: false,
      auto_top_up_enabled: false,
      openrouter_upstream_safety_identifier: generateOpenRouterUpstreamSafetyIdentifier(
        botId,
        openRouterOrgId
      ),
      openrouter_downstream_safety_identifier: generateOpenRouterDownstreamSafetyIdentifier(botId),
      vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(botId),
    });
    expect(fake.insertedMembershipValues()).toEqual({
      organization_id: orgId,
      kilo_user_id: botId,
      role: 'member',
    });
    expect(fake.membershipConflictTarget()).toEqual({
      target: [organization_memberships.organization_id, organization_memberships.kilo_user_id],
    });
    expect(fake.update).not.toHaveBeenCalled();
  });

  it('rejects a blocked bot before writing a membership or pepper', async () => {
    const botId = generateBotUserId(orgId);
    const fake = fakeProvisioningDb({
      userSelects: [
        botUserRow({
          id: botId,
          api_token_pepper: null,
          blocked_at: '2026-01-01T00:00:00.000Z',
        }),
      ],
    });

    await expect(ensureBotUserForOrg(fake.db, orgId, openRouterOrgId)).rejects.toThrow(
      `Cannot use blocked bot user ${botId}`
    );
    expect(fake.insert).not.toHaveBeenCalled();
    expect(fake.update).not.toHaveBeenCalled();
  });

  it('backfills a null pepper conditionally and returns the updated value', async () => {
    const botId = generateBotUserId(orgId);
    const fake = fakeProvisioningDb({
      userSelects: [botUserRow({ id: botId, api_token_pepper: null })],
      membershipSelects: [{ role: 'member' }],
      updatePepperRows: [{ api_token_pepper: 'backfilled-pepper' }],
    });

    await expect(ensureBotUserForOrg(fake.db, orgId, openRouterOrgId)).resolves.toMatchObject({
      id: botId,
      api_token_pepper: 'backfilled-pepper',
    });
    expect(fake.updateSet()).toEqual({ api_token_pepper: expect.any(String) });
    const compiled = new PgDialect().sqlToQuery(fake.updateCondition()!);
    expect(compiled.sql).toContain('"kilocode_users"."is_bot" =');
    expect(compiled.sql).toContain('"kilocode_users"."api_token_pepper" is null');
    expect(compiled.params).toEqual([botId, true]);
  });

  it('recovers the winner of a concurrent bot user insert', async () => {
    const botId = generateBotUserId(orgId);
    const winner = botUserRow({ id: botId, api_token_pepper: 'winner-pepper' });
    const uniqueViolation = new Error('duplicate key', { cause: { code: '23505' } });
    const fake = fakeProvisioningDb({
      userSelects: [undefined, winner],
      insertUserResult: uniqueViolation,
      membershipSelects: [{ role: 'member' }],
    });

    await expect(ensureBotUserForOrg(fake.db, orgId, openRouterOrgId)).resolves.toMatchObject({
      id: botId,
      api_token_pepper: 'winner-pepper',
    });
    expect(fake.select).toHaveBeenCalled();
    expect(fake.lastMembershipReadIndex()).toBe(0);
  });

  it('preserves the winning pepper when a concurrent backfill wins', async () => {
    const botId = generateBotUserId(orgId);
    const fake = fakeProvisioningDb({
      userSelects: [botUserRow({ id: botId, api_token_pepper: null })],
      membershipSelects: [{ role: 'member' }],
      updatePepperRows: [],
      rereadPepperRow: { api_token_pepper: 'winner-pepper' },
    });

    await expect(ensureBotUserForOrg(fake.db, orgId, openRouterOrgId)).resolves.toMatchObject({
      id: botId,
      api_token_pepper: 'winner-pepper',
    });
  });
});
