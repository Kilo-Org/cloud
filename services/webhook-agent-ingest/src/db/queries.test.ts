import {
  cloud_agent_webhook_triggers,
  kilocode_users,
  organization_memberships,
} from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  generateBotUserSafetyIdentifiers,
  PEPPER_WHITESPACE_ESCAPES,
} from '@kilocode/worker-utils/account-access';
import { describe, expect, it, vi } from 'vitest';
import {
  ensureBotUserForOrg,
  findCreatorExecutionAuthorization,
  findWebhookTriggerConfigRow,
  generateBotUserEmail,
  generateBotUserId,
  writeWebhookTriggerConfig,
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

function fakeWebhookTriggerDb(
  rows: Record<string, unknown>[],
  updatedRows: Record<string, unknown>[] = [{ id: 'updated' }]
) {
  const chain = {
    table: undefined as unknown,
    whereCondition: undefined as unknown,
    updateValues: undefined as Record<string, unknown> | undefined,
    select: vi.fn(() => chain),
    from: vi.fn((table: unknown) => {
      chain.table = table;
      return chain;
    }),
    where: vi.fn((condition: unknown) => {
      chain.whereCondition = condition;
      return chain;
    }),
    limit: vi.fn(async () => rows),
    update: vi.fn((table: unknown) => {
      chain.table = table;
      return chain;
    }),
    set: vi.fn((values: Record<string, unknown>) => {
      chain.updateValues = values;
      return chain;
    }),
    returning: vi.fn(async () => updatedRows),
  };
  return { db: chain as unknown as WorkerDb, chain };
}

describe('webhook trigger config persistence', () => {
  it('looks up organization triggers by trigger id and organization owner', async () => {
    const { db, chain } = fakeWebhookTriggerDb([{ trigger_id: 'trigger-1' }]);

    await expect(findWebhookTriggerConfigRow(db, `org/${ORG_ID}`, 'trigger-1')).resolves.toEqual({
      trigger_id: 'trigger-1',
    });
    expect(chain.table).toBe(cloud_agent_webhook_triggers);
    const query = new PgDialect().sqlToQuery(chain.whereCondition as SQL);
    expect(query.sql).toContain('"cloud_agent_webhook_triggers"."trigger_id" = $1');
    expect(query.sql).toContain('"cloud_agent_webhook_triggers"."organization_id" = $2');
    expect(query.params).toEqual(['trigger-1', ORG_ID]);
  });

  it('scopes personal trigger lookups to the user and excludes organization rows', async () => {
    const { db, chain } = fakeWebhookTriggerDb([]);

    await expect(findWebhookTriggerConfigRow(db, 'user/user-1', 'trigger-1')).resolves.toBeNull();
    const query = new PgDialect().sqlToQuery(chain.whereCondition as SQL);
    expect(query.sql).toContain('"cloud_agent_webhook_triggers"."user_id" = $2');
    expect(query.sql).toContain('"cloud_agent_webhook_triggers"."organization_id" is null');
    expect(query.params).toEqual(['trigger-1', 'user-1']);
  });

  it('writes canonical configuration columns through the same owner scope', async () => {
    const { db, chain } = fakeWebhookTriggerDb([]);
    const values = {
      target_type: 'cloud_agent',
      cloud_agent_session_id: null,
      kiloclaw_instance_id: null,
      activation_mode: 'webhook',
      cron_expression: null,
      cron_timezone: 'UTC',
      github_repo: 'owner/repo',
      is_active: true,
      profile_id: null,
      execution_user_id: null,
      uts_work_grant_id: null,
      mode: 'code',
      model: 'pg-model',
      variant: null,
      sandbox_allocation: null,
      environment_id: null,
      prompt_template: 'Canonical prompt',
      body_schema: null,
      auto_commit: null,
      condense_on_complete: null,
      skip_if_running: false,
      webhook_auth_header: 'x-secret',
      webhook_auth_secret_hash: 'secret-hash',
    };

    await expect(writeWebhookTriggerConfig(db, 'user/user-1', 'trigger-1', values)).resolves.toBe(
      true
    );

    expect(chain.updateValues).toMatchObject({
      ...values,
      updated_at: expect.any(String),
    });
    const query = new PgDialect().sqlToQuery(chain.whereCondition as SQL);
    expect(query.sql).toContain('"cloud_agent_webhook_triggers"."trigger_id" = $1');
    expect(query.sql).toContain('"cloud_agent_webhook_triggers"."user_id" = $2');
    expect(query.params).toEqual(['trigger-1', 'user-1']);
  });

  it('reports false when no registry row matches the write scope', async () => {
    const { db } = fakeWebhookTriggerDb([], []);
    const values = {
      target_type: 'cloud_agent',
      cloud_agent_session_id: null,
      kiloclaw_instance_id: null,
      activation_mode: 'webhook',
      cron_expression: null,
      cron_timezone: 'UTC',
      github_repo: 'owner/repo',
      is_active: true,
      profile_id: null,
      execution_user_id: null,
      uts_work_grant_id: null,
      mode: 'code',
      model: 'pg-model',
      variant: null,
      sandbox_allocation: null,
      environment_id: null,
      prompt_template: 'Canonical prompt',
      body_schema: null,
      auto_commit: null,
      condense_on_complete: null,
      skip_if_running: false,
      webhook_auth_header: 'x-secret',
      webhook_auth_secret_hash: 'secret-hash',
    };

    await expect(writeWebhookTriggerConfig(db, 'user/user-1', 'trigger-1', values)).resolves.toBe(
      false
    );
  });
});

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

describe('ensureBotUserForOrg', () => {
  it('persists the shared bot defaults and returns the inserted row', async () => {
    const botId = generateBotUserId(ORG_ID);
    const persistedPepper = 'c'.repeat(64);
    const { db, calls } = fakeProvisioningDb({
      select: () => [],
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

  it('rejects a blocked bot before adding membership or rotating its pepper', async () => {
    const botId = generateBotUserId(ORG_ID);
    const blocked = persistedBot(
      { id: botId, api_token_pepper: null },
      { blocked_at: '2026-10-01T00:00:00.000Z' }
    );
    const { db, calls } = fakeProvisioningDb({
      select: () => [blocked],
    });

    await expect(ensureBotUserForOrg(db, ORG_ID)).rejects.toThrow('Webhook bot user is blocked');
    expect(calls.insert).toHaveLength(0);
    expect(calls.update).toHaveLength(0);
  });

  it('recovers from a concurrent bot insert and reuses its row', async () => {
    const botId = generateBotUserId(ORG_ID);
    const existing = persistedBot({ id: botId, api_token_pepper: 'a'.repeat(64) });
    let userSelects = 0;
    const { db, calls } = fakeProvisioningDb({
      select: call => {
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
        select: call => (call.table === kilocode_users ? [legacy] : []),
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
