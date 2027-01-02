import { kilocode_users, organization_memberships, organizations } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  generateBotUserSafetyIdentifiers,
  PEPPER_WHITESPACE_ESCAPES,
} from '@kilocode/worker-utils/account-access';
import { describe, expect, it, vi } from 'vitest';
import {
  ensureBotUserForOrg,
  findBotUserForOrgState,
  findCreatorExecutionAuthorization,
  generateBotUserEmail,
  generateBotUserId,
  isDirectOrgMember,
  organizationExists,
  type WorkerDb,
} from './queries.js';

type AuthorizationRow = {
  userId: string | null;
  blocked_at: string | null;
  blocked_reason: string | null;
  api_token_pepper: string | null;
  membershipId: string | null;
};

function fakeDb<T = AuthorizationRow>(rows: T[]) {
  const chain = {
    select: vi.fn((..._args: unknown[]) => chain),
    from: vi.fn((..._args: unknown[]) => chain),
    leftJoin: vi.fn((..._args: unknown[]) => chain),
    innerJoin: vi.fn((..._args: unknown[]) => chain),
    where: vi.fn((..._args: unknown[]) => chain),
    limit: vi.fn(async (..._args: unknown[]) => rows),
  };
  return { db: chain as unknown as WorkerDb, chain };
}

function renderSql(condition: unknown): string {
  return new PgDialect().sqlToQuery(condition as SQL).sql;
}

const LIVE_ORGANIZATION_SQL = '"organizations"."deleted_at" is null';

function expectActiveServiceAccountExclusion(sql: string): void {
  expect(sql).toContain('NOT EXISTS (');
  expect(sql).toContain('"organization_service_accounts"."kilo_user_id" =');
  expect(sql).toContain(`"organization_service_accounts"."status" <> 'active'`);
  expect(sql).toContain('"organization_service_accounts"."deleted_at" IS NOT NULL');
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

  it('filters on live organization and active service account predicates', async () => {
    const { db, chain } = fakeDb([]);

    await findCreatorExecutionAuthorization(db, 'org-1', 'user-1');

    const joinCondition = renderSql(chain.leftJoin.mock.calls[1]?.[1]);
    expectActiveServiceAccountExclusion(joinCondition);
    expect(renderSql(chain.where.mock.calls[0]?.[0])).toContain(LIVE_ORGANIZATION_SQL);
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

describe('organizationExists', () => {
  it('filters out soft-deleted organizations', async () => {
    const { db, chain } = fakeDb([{ id: 'org-1' }]);

    await expect(organizationExists(db, 'org-1')).resolves.toBe(true);
    expect(renderSql(chain.where.mock.calls[0]?.[0])).toContain(LIVE_ORGANIZATION_SQL);
  });
});

describe('isDirectOrgMember', () => {
  it('requires a live organization and active service accounts', async () => {
    const { db, chain } = fakeDb([{ id: 'membership-1' }]);

    await expect(isDirectOrgMember(db, 'org-1', 'user-1')).resolves.toBe(true);

    expect(chain.innerJoin).toHaveBeenCalledTimes(1);
    expect(renderSql(chain.innerJoin.mock.calls[0]?.[1])).toContain(LIVE_ORGANIZATION_SQL);
    expectActiveServiceAccountExclusion(renderSql(chain.where.mock.calls[0]?.[0]));
  });
});

type ProvisioningSelectCall = { table: unknown };
type ProvisioningInsertCall = {
  table: unknown;
  values: Record<string, unknown>;
  onConflict?: { target?: { name?: string }[] };
};
type ProvisioningUpdateCall = {
  table: unknown;
  set?: Record<string, unknown>;
  where?: unknown;
};

function fakeProvisioningDb(handlers: {
  select?: (call: ProvisioningSelectCall, index: number) => unknown[];
  insert?: (call: ProvisioningInsertCall, index: number) => unknown[];
  update?: (call: ProvisioningUpdateCall, index: number) => unknown[];
}) {
  const calls = {
    select: [] as ProvisioningSelectCall[],
    insert: [] as ProvisioningInsertCall[],
    update: [] as ProvisioningUpdateCall[],
  };
  let selectIndex = 0;
  let insertIndex = 0;
  let updateIndex = 0;

  const db = {
    select() {
      const builder = {
        table: undefined as unknown,
        from(table: unknown) {
          builder.table = table;
          return builder;
        },
        leftJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        limit() {
          const call = { table: builder.table };
          calls.select.push(call);
          return Promise.resolve(handlers.select?.(call, selectIndex++) ?? []);
        },
      };
      return builder;
    },
    insert(table: unknown) {
      const call: ProvisioningInsertCall = { table, values: {} };
      const builder = {
        values(values: Record<string, unknown>) {
          call.values = values;
          return builder;
        },
        onConflictDoNothing(config?: { target?: { name?: string }[] }) {
          call.onConflict = config;
          return builder;
        },
        returning() {
          calls.insert.push(call);
          return Promise.resolve(handlers.insert?.(call, insertIndex++) ?? []);
        },
      };
      return builder;
    },
    update(table: unknown) {
      const call: ProvisioningUpdateCall = { table };
      const builder = {
        set(set: Record<string, unknown>) {
          call.set = set;
          return builder;
        },
        where(where: unknown) {
          call.where = where;
          return builder;
        },
        returning() {
          calls.update.push(call);
          return Promise.resolve(handlers.update?.(call, updateIndex++) ?? []);
        },
      };
      return builder;
    },
  } as unknown as WorkerDb;

  return { db, calls };
}

const ORG_ID = '00000000-0000-4000-8000-000000000001';

type JoinedBotStateRow = {
  userId: string | null;
  api_token_pepper: string | null;
  blocked_at: string | null;
  blocked_reason: string | null;
  membershipId: string | null;
};

function joinedBotState(overrides: Partial<JoinedBotStateRow> = {}): JoinedBotStateRow {
  return {
    userId: null,
    api_token_pepper: null,
    blocked_at: null,
    blocked_reason: null,
    membershipId: null,
    ...overrides,
  };
}

function persistedBot(values: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  return {
    id: values.id,
    google_user_email: values.google_user_email,
    normalized_email: values.normalized_email,
    email_domain: values.email_domain,
    google_user_name: values.google_user_name,
    google_user_image_url: values.google_user_image_url,
    stripe_customer_id: values.stripe_customer_id,
    is_bot: true,
    api_token_pepper: values.api_token_pepper,
    is_admin: values.is_admin,
    auto_top_up_enabled: values.auto_top_up_enabled,
    blocked_at: null,
    blocked_reason: null,
    openrouter_upstream_safety_identifier: values.openrouter_upstream_safety_identifier,
    openrouter_downstream_safety_identifier: values.openrouter_downstream_safety_identifier,
    vercel_downstream_safety_identifier: values.vercel_downstream_safety_identifier,
    ...overrides,
  };
}

describe('findBotUserForOrgState', () => {
  it('resolves organization, bot user, and membership in a single query', async () => {
    const botId = generateBotUserId(ORG_ID);
    const { db, chain } = fakeDb([
      {
        userId: botId,
        api_token_pepper: 'pepper-1',
        blocked_at: null,
        blocked_reason: null,
        membershipId: 'membership-1',
      },
    ]);

    await expect(findBotUserForOrgState(db, ORG_ID)).resolves.toEqual({
      user: {
        id: botId,
        api_token_pepper: 'pepper-1',
        blocked_at: null,
        blocked_reason: null,
      },
      isMember: true,
    });
    expect(chain.select).toHaveBeenCalledTimes(1);
    expect(chain.leftJoin).toHaveBeenCalledTimes(2);
    expect(chain.where).toHaveBeenCalledTimes(1);
    expect(chain.limit).toHaveBeenCalledTimes(1);
  });

  it('filters the bot user join on id and is_bot and the live organization', async () => {
    const botId = generateBotUserId(ORG_ID);
    const { db, chain } = fakeDb([]);

    await findBotUserForOrgState(db, ORG_ID);

    const userJoin = new PgDialect().sqlToQuery(chain.leftJoin.mock.calls[0]?.[1] as SQL);
    expect(userJoin.sql).toContain('"kilocode_users"."id" =');
    expect(userJoin.sql).toContain('"kilocode_users"."is_bot" =');
    expect(userJoin.params).toContain(botId);
    expect(userJoin.params).toContain(true);

    const membershipJoin = new PgDialect().sqlToQuery(chain.leftJoin.mock.calls[1]?.[1] as SQL);
    expect(membershipJoin.sql).toContain(
      '"organization_memberships"."organization_id" = "organizations"."id"'
    );
    expect(membershipJoin.sql).toContain('"organization_memberships"."kilo_user_id" =');
    expect(membershipJoin.params).toContain(botId);

    expect(renderSql(chain.where.mock.calls[0]?.[0])).toContain(LIVE_ORGANIZATION_SQL);
  });

  it('returns null when the active organization is absent', async () => {
    const { db } = fakeDb([]);

    await expect(findBotUserForOrgState(db, ORG_ID)).resolves.toBeNull();
  });

  it('reports a missing bot user and non-membership from the organization row', async () => {
    const { db } = fakeDb([joinedBotState()]);

    await expect(findBotUserForOrgState(db, ORG_ID)).resolves.toEqual({
      user: null,
      isMember: false,
    });
  });
});

describe('ensureBotUserForOrg', () => {
  it('returns the existing bot and membership from a single query without writes', async () => {
    const botId = generateBotUserId(ORG_ID);
    const pepper = 'a'.repeat(64);
    const { db, calls } = fakeProvisioningDb({
      select: call =>
        call.table === organizations
          ? [
              joinedBotState({
                userId: botId,
                api_token_pepper: pepper,
                membershipId: 'membership-1',
              }),
            ]
          : [],
    });

    await expect(ensureBotUserForOrg(db, ORG_ID)).resolves.toEqual({
      id: botId,
      api_token_pepper: pepper,
      blocked_at: null,
      blocked_reason: null,
    });
    expect(calls.select).toHaveLength(1);
    expect(calls.insert).toHaveLength(0);
    expect(calls.update).toHaveLength(0);
  });

  it('rejects a missing or soft-deleted organization in one query with zero writes', async () => {
    const { db, calls } = fakeProvisioningDb({
      select: () => [],
    });

    await expect(ensureBotUserForOrg(db, ORG_ID)).rejects.toThrow(
      `Organization not found: ${ORG_ID}`
    );
    expect(calls.select).toHaveLength(1);
    expect(calls.insert).toHaveLength(0);
    expect(calls.update).toHaveLength(0);
  });

  it('persists the shared bot defaults and returns the inserted row', async () => {
    const botId = generateBotUserId(ORG_ID);
    const persistedPepper = 'c'.repeat(64);
    const { db, calls } = fakeProvisioningDb({
      select: call => (call.table === organizations ? [joinedBotState()] : []),
      insert: call => {
        if (call.table === kilocode_users) {
          return [persistedBot(call.values, { api_token_pepper: persistedPepper })];
        }
        return [{ id: 'membership-1' }];
      },
    });

    const [result, identifiers] = await Promise.all([
      ensureBotUserForOrg(db, ORG_ID),
      generateBotUserSafetyIdentifiers(botId),
    ]);

    expect(result).toEqual({
      id: botId,
      api_token_pepper: persistedPepper,
      blocked_at: null,
      blocked_reason: null,
    });
    const userInsert = calls.insert[0]?.values;
    expect(userInsert).toMatchObject({
      id: botId,
      google_user_email: generateBotUserEmail(ORG_ID),
      normalized_email: generateBotUserEmail(ORG_ID).toLowerCase(),
      email_domain: 'kilocode.internal',
      is_bot: true,
      is_admin: false,
      auto_top_up_enabled: false,
      openrouter_upstream_safety_identifier: null,
      openrouter_downstream_safety_identifier: identifiers.openrouter_downstream_safety_identifier,
      vercel_downstream_safety_identifier: identifiers.vercel_downstream_safety_identifier,
    });
    expect(userInsert?.google_user_image_url).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(userInsert?.stripe_customer_id).toMatch(/^bot_stripe_[0-9a-f]{16}$/);
    expect(userInsert?.api_token_pepper).toMatch(/^[0-9a-f]{64}$/);
    expect(calls.insert[1]).toMatchObject({
      table: organization_memberships,
      values: { organization_id: ORG_ID, kilo_user_id: botId, role: 'member' },
    });
    expect(calls.insert[1]?.onConflict?.target?.map(column => column.name)).toEqual([
      'organization_id',
      'kilo_user_id',
    ]);
  });

  it('rejects a blocked bot immediately after the joined lookup with zero writes', async () => {
    const botId = generateBotUserId(ORG_ID);
    const { db, calls } = fakeProvisioningDb({
      select: call =>
        call.table === organizations
          ? [
              joinedBotState({
                userId: botId,
                api_token_pepper: null,
                blocked_at: '2026-10-01T00:00:00.000Z',
              }),
            ]
          : [],
    });

    await expect(ensureBotUserForOrg(db, ORG_ID)).rejects.toThrow('Webhook bot user is blocked');
    expect(calls.select).toHaveLength(1);
    expect(calls.insert).toHaveLength(0);
    expect(calls.update).toHaveLength(0);
  });

  it('delegates to provisioning when the bot membership is missing', async () => {
    const botId = generateBotUserId(ORG_ID);
    const pepper = 'a'.repeat(64);
    const existing = persistedBot({ id: botId, api_token_pepper: pepper });
    const { db, calls } = fakeProvisioningDb({
      select: call => {
        if (call.table === organizations) {
          return [joinedBotState({ userId: botId, api_token_pepper: pepper })];
        }
        if (call.table === kilocode_users) return [existing];
        return [];
      },
      insert: () => [{ id: 'membership-1' }],
    });

    await expect(ensureBotUserForOrg(db, ORG_ID)).resolves.toEqual({
      id: botId,
      api_token_pepper: pepper,
      blocked_at: null,
      blocked_reason: null,
    });
    expect(calls.insert.filter(call => call.table === kilocode_users)).toHaveLength(0);
    expect(calls.insert.filter(call => call.table === organization_memberships)).toHaveLength(1);
    expect(calls.select.length).toBeGreaterThan(1);
  });

  it('recovers from a concurrent bot insert and reuses its row', async () => {
    const botId = generateBotUserId(ORG_ID);
    const existing = persistedBot({ id: botId, api_token_pepper: 'a'.repeat(64) });
    let userSelects = 0;
    const { db, calls } = fakeProvisioningDb({
      select: call => {
        if (call.table === organizations) return [joinedBotState()];
        if (call.table !== kilocode_users) return [];
        userSelects++;
        return userSelects === 1 ? [] : [existing];
      },
      insert: call => {
        if (call.table === kilocode_users) {
          const error = new Error('duplicate key value violates unique constraint');
          Object.assign(error, { cause: { cause: { code: '23505' } } });
          throw error;
        }
        return [{ id: 'membership-1' }];
      },
    });

    const result = await ensureBotUserForOrg(db, ORG_ID);

    expect(result).toEqual({
      id: botId,
      api_token_pepper: 'a'.repeat(64),
      blocked_at: null,
      blocked_reason: null,
    });
    expect(calls.select.filter(call => call.table === kilocode_users)).toHaveLength(2);
  });

  it('backfills a legacy null pepper only when it is still null', async () => {
    const botId = generateBotUserId(ORG_ID);
    const legacy = persistedBot({ id: botId, api_token_pepper: null });
    let backfilledPepper: string | undefined;
    const { db, calls } = fakeProvisioningDb({
      select: call => {
        if (call.table === organizations) {
          return [
            joinedBotState({
              userId: botId,
              api_token_pepper: null,
              membershipId: 'membership-1',
            }),
          ];
        }
        if (call.table === kilocode_users) return [legacy];
        return [];
      },
      insert: () => [{ id: 'membership-1' }],
      update: call => {
        backfilledPepper = call.set?.api_token_pepper as string;
        return [{ ...legacy, api_token_pepper: backfilledPepper }];
      },
    });

    const result = await ensureBotUserForOrg(db, ORG_ID);

    expect(backfilledPepper).toMatch(/^[0-9a-f]{64}$/);
    expect(result.api_token_pepper).toBe(backfilledPepper);
    const sql = new PgDialect().sqlToQuery(calls.update[0]?.where as SQL).sql;
    expect(sql).toContain('"kilocode_users"."api_token_pepper" is null');
  });

  it('returns the concurrent winner pepper when the guarded backfill loses its race', async () => {
    const botId = generateBotUserId(ORG_ID);
    const legacy = persistedBot({ id: botId, api_token_pepper: null });
    const winner = persistedBot({ id: botId, api_token_pepper: 'b'.repeat(64) });
    let userSelects = 0;
    const { db, calls } = fakeProvisioningDb({
      select: call => {
        if (call.table === organizations) {
          return [
            joinedBotState({
              userId: botId,
              api_token_pepper: null,
              membershipId: 'membership-1',
            }),
          ];
        }
        if (call.table !== kilocode_users) return [];
        userSelects++;
        return userSelects === 1 ? [legacy] : [winner];
      },
      insert: () => [{ id: 'membership-1' }],
      update: () => [],
    });

    const result = await ensureBotUserForOrg(db, ORG_ID);

    expect(result.api_token_pepper).toBe('b'.repeat(64));
    expect(calls.update).toHaveLength(1);
    expect(calls.select.filter(call => call.table === kilocode_users)).toHaveLength(2);
  });

  it.each(['', '   ', '\t', '\u00a0', '\ufeff', '\u2003'])(
    'rejects a blank pepper %j that is still blank after the guarded backfill',
    async blankPepper => {
      const botId = generateBotUserId(ORG_ID);
      const legacy = persistedBot({ id: botId, api_token_pepper: blankPepper });
      const { db, calls } = fakeProvisioningDb({
        select: call => {
          if (call.table === organizations) {
            return [
              joinedBotState({
                userId: botId,
                api_token_pepper: blankPepper,
                membershipId: 'membership-1',
              }),
            ];
          }
          return call.table === kilocode_users ? [legacy] : [];
        },
        insert: () => [{ id: 'membership-1' }],
        update: () => [],
      });

      await expect(ensureBotUserForOrg(db, ORG_ID)).rejects.toThrow(
        `Webhook bot user ${botId} has no API token pepper`
      );
      expect(calls.update).toHaveLength(1);
      const sql = new PgDialect().sqlToQuery(calls.update[0]?.where as SQL).sql;
      expect(sql).toContain('"kilocode_users"."api_token_pepper" is null');
      expect(sql).toContain(
        `btrim("kilocode_users"."api_token_pepper", E'${PEPPER_WHITESPACE_ESCAPES}') = ''`
      );
    }
  );
});
