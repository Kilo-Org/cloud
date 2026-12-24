import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import { organization_memberships } from '@kilocode/db/schema';
import {
  assertBotUserNotBlocked,
  buildBotUserInsertValues,
  ensureBotApiTokenPepper,
  ensureBotIsOrgMember,
  findBotUserById,
  findOrCreateBotUser,
  type BotProvisioningDb,
  type BotProvisioningExecutor,
  type BotUserIdentity,
  type BotUserRow,
} from './bot-user-provisioning';
import {
  generateOpenRouterDownstreamSafetyIdentifier,
  generateOpenRouterUpstreamSafetyIdentifier,
  generateVercelDownstreamSafetyIdentifier,
} from './safety-identifiers';

const identity: BotUserIdentity = {
  id: 'bot-webhook-org-1',
  email: 'webhook-bot-org-1@example.test',
  displayName: 'Webhook Bot',
  emailDomain: 'kilocode.internal',
};

function botRow(overrides: Partial<BotUserRow> = {}): BotUserRow {
  const values = buildBotUserInsertValues(identity, {
    openRouterOrgId: 'synthetic-openrouter-org',
  });
  return {
    ...values,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    hosted_domain: null,
    microdollars_used: 0,
    kilo_pass_threshold: null,
    app_store_account_token: '00000000-0000-4000-8000-000000000001',
    is_super_admin: false,
    can_view_sessions: false,
    can_manage_credits: false,
    can_export_api_request_logs: false,
    can_access_factory: false,
    can_export_org_usage: false,
    can_use_internal_read_proxy: false,
    internal_read_proxy_generation: 1,
    total_microdollars_acquired: 0,
    next_credit_expiration_at: null,
    has_validation_stytch: null,
    has_validation_novel_card_with_hold: false,
    blocked_reason: null,
    blocked_at: null,
    blocked_by_kilo_user_id: null,
    web_session_pepper: null,
    kiloclaw_early_access: false,
    default_model: null,
    cohorts: {},
    completed_welcome_form: false,
    linkedin_url: null,
    github_url: null,
    discord_server_membership_verified_at: null,
    customer_source: null,
    signup_ip: null,
    account_deletion_requested_at: null,
    external_id: null,
    personal_account_disabled: false,
    byok_kilo_credits_fallback: false,
    anthropic_user_profile_id: null,
    user_numeric_id: 1,
    has_usage: false,
    ...overrides,
  } as unknown as BotUserRow;
}

function compileCondition(condition: SQL) {
  return new PgDialect().sqlToQuery(condition);
}

function fakeSelect(rows: unknown[]) {
  let condition: SQL | undefined;
  const limit = vi.fn(async () => rows);
  const where = vi.fn((value: SQL) => {
    condition = value;
    return { limit };
  });
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  return {
    db: { select } as unknown as Pick<BotProvisioningDb, 'select'>,
    select,
    limit,
    condition: () => condition,
  };
}

describe('buildBotUserInsertValues', () => {
  it('populates safety identifiers, pepper, and billing/admin defaults from explicit org config', () => {
    const values = buildBotUserInsertValues(identity, {
      openRouterOrgId: 'synthetic-openrouter-org',
    });

    expect(values).toMatchObject({
      id: identity.id,
      google_user_email: identity.email,
      normalized_email: identity.email,
      email_domain: 'kilocode.internal',
      google_user_name: 'Webhook Bot',
      is_bot: true,
      is_admin: false,
      auto_top_up_enabled: false,
      openrouter_upstream_safety_identifier: generateOpenRouterUpstreamSafetyIdentifier(
        identity.id,
        'synthetic-openrouter-org'
      ),
      openrouter_downstream_safety_identifier: generateOpenRouterDownstreamSafetyIdentifier(
        identity.id
      ),
      vercel_downstream_safety_identifier: generateVercelDownstreamSafetyIdentifier(identity.id),
    });
    expect(values.api_token_pepper).toMatch(/^[a-f0-9]{64}$/);
    expect(values.stripe_customer_id).toMatch(/^bot_stripe_[a-f0-9]{16}$/);
    expect(values.openrouter_upstream_safety_identifier).not.toBeNull();
  });

  it('leaves the upstream safety identifier null without organization config', () => {
    const values = buildBotUserInsertValues(identity);
    expect(values.openrouter_upstream_safety_identifier).toBeNull();
  });

  it('lets a caller-supplied resolver own upstream identifier derivation', () => {
    const resolver = vi.fn(() => 'synthetic-upstream-id');
    const values = buildBotUserInsertValues(identity, {
      resolveOpenRouterUpstreamSafetyIdentifier: resolver,
    });
    expect(resolver).toHaveBeenCalledWith(identity.id);
    expect(values.openrouter_upstream_safety_identifier).toBe('synthetic-upstream-id');
  });
});

describe('findBotUserById', () => {
  it('filters by generated id and is_bot so a non-bot row is not adopted', async () => {
    const row = botRow();
    const { db, condition } = fakeSelect([row]);

    await expect(findBotUserById(db, identity.id)).resolves.toBe(row);

    const compiled = compileCondition(condition()!);
    expect(compiled.sql).toContain('"kilocode_users"."id" =');
    expect(compiled.sql).toContain('"kilocode_users"."is_bot" =');
    expect(compiled.params).toEqual([identity.id, true]);
  });
});

describe('findOrCreateBotUser', () => {
  it('recovers the winning row after a concurrent unique violation', async () => {
    const winner = botRow();
    const selectQueue: unknown[][] = [[], [winner]];
    let selectCall = 0;
    const select = vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: async () => selectQueue[selectCall++] ?? [],
        }),
      }),
    }));
    const insert = vi.fn(() => ({
      values: () => ({
        returning: async () => {
          throw new Error('duplicate key', { cause: { code: '23505' } });
        },
      }),
    }));
    const db = { select, insert } as unknown as BotProvisioningDb;

    const result = await findOrCreateBotUser(db, identity, {
      openRouterOrgId: 'synthetic-openrouter-org',
    });

    expect(result).toEqual({ user: winner, created: false });
    expect(select).toHaveBeenCalledTimes(2);
  });

  it('rethrows a non-unique insert failure', async () => {
    const select = vi.fn(() => ({
      from: () => ({ where: () => ({ limit: async () => [] }) }),
    }));
    const failure = new Error('connection reset');
    const insert = vi.fn(() => ({
      values: () => ({
        returning: async () => {
          throw failure;
        },
      }),
    }));
    const db = { select, insert } as unknown as BotProvisioningDb;

    await expect(findOrCreateBotUser(db, identity)).rejects.toBe(failure);
  });
});

describe('assertBotUserNotBlocked', () => {
  it.each([
    { blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: null },
    { blocked_at: null, blocked_reason: 'soft-deleted' },
  ])('rejects a blocked bot row (%o)', blocked => {
    expect(() => assertBotUserNotBlocked({ id: identity.id, ...blocked })).toThrow(
      `Cannot use blocked bot user ${identity.id}`
    );
  });

  it('accepts an unblocked bot row', () => {
    expect(() =>
      assertBotUserNotBlocked({ id: identity.id, blocked_at: null, blocked_reason: null })
    ).not.toThrow();
  });
});

describe('ensureBotIsOrgMember', () => {
  function fakeMemberDb(options: {
    existingRoles: Array<{ role: string } | undefined>;
    insertedIds: Array<{ id: string } | undefined>;
  }) {
    let selectIndex = 0;
    let condition: SQL | undefined;
    const where = vi.fn((value: SQL) => {
      condition = value;
      return {
        limit: async () => {
          const next = options.existingRoles[selectIndex++];
          return next ? [next] : [];
        },
      };
    });
    const select = vi.fn(() => ({
      from: () => ({ where }),
    }));
    let insertedValues: unknown;
    let conflictTarget: unknown;
    const returning = vi.fn(async () => options.insertedIds);
    const insert = vi.fn((table: unknown) => ({
      values: (values: unknown) => {
        if (table === organization_memberships) insertedValues = values;
        return {
          onConflictDoNothing: (config: unknown) => {
            conflictTarget = config;
            return { returning };
          },
        };
      },
    }));
    return {
      db: { select, insert } as unknown as BotProvisioningExecutor,
      select,
      insert,
      condition: () => condition,
      insertedValues: () => insertedValues,
      conflictTarget: () => conflictTarget,
    };
  }

  it('inserts a member with onConflictDoNothing on organization and user', async () => {
    const fake = fakeMemberDb({ existingRoles: [undefined], insertedIds: [{ id: 'member-1' }] });

    await expect(ensureBotIsOrgMember(fake.db, identity.id, 'org-1')).resolves.toEqual({
      inserted: true,
    });

    expect(fake.insertedValues()).toEqual({
      organization_id: 'org-1',
      kilo_user_id: identity.id,
      role: 'member',
    });
    expect(fake.conflictTarget()).toEqual({
      target: [organization_memberships.organization_id, organization_memberships.kilo_user_id],
    });
  });

  it('treats a concurrent membership insert conflict as a no-op', async () => {
    const fake = fakeMemberDb({ existingRoles: [undefined], insertedIds: [] });

    await expect(ensureBotIsOrgMember(fake.db, identity.id, 'org-1')).resolves.toEqual({
      inserted: false,
    });
    expect(fake.conflictTarget()).toEqual({
      target: [organization_memberships.organization_id, organization_memberships.kilo_user_id],
    });
  });

  it('reuses an existing membership without inserting', async () => {
    const fake = fakeMemberDb({ existingRoles: [{ role: 'member' }], insertedIds: [] });

    await expect(ensureBotIsOrgMember(fake.db, identity.id, 'org-1')).resolves.toEqual({
      inserted: false,
    });
    expect(fake.insert).not.toHaveBeenCalled();
    const compiled = compileCondition(fake.condition()!);
    expect(compiled.params).toEqual(['org-1', identity.id]);
  });

  it('re-reads a concurrent conflict when a direct member role is required', async () => {
    const fake = fakeMemberDb({
      existingRoles: [undefined, { role: 'owner' }],
      insertedIds: [],
    });

    await expect(
      ensureBotIsOrgMember(fake.db, identity.id, 'org-1', {
        requireMemberRole: true,
        createRoleMismatchError: () => new Error('member role required'),
      })
    ).rejects.toThrow('member role required');
  });
});

describe('ensureBotApiTokenPepper', () => {
  function fakePepperDb(options: {
    updatedPeppers: Array<{ api_token_pepper: string | null }>;
    rereadPeppers: Array<{ api_token_pepper: string | null }>;
  }) {
    let updateSet: unknown;
    let updateCondition: SQL | undefined;
    const returning = vi.fn(async () => options.updatedPeppers);
    const update = vi.fn(() => ({
      set: (values: unknown) => {
        updateSet = values;
        return {
          where: (condition: SQL) => {
            updateCondition = condition;
            return { returning };
          },
        };
      },
    }));
    const select = vi.fn(() => ({
      from: () => ({
        where: () => ({
          limit: async () => options.rereadPeppers,
        }),
      }),
    }));
    return {
      db: { update, select } as unknown as Pick<BotProvisioningDb, 'select' | 'update'>,
      select,
      updateSet: () => updateSet as { api_token_pepper: string },
      updateCondition: () => updateCondition,
    };
  }

  it('conditionally writes a new pepper only while the bot pepper is null', async () => {
    const fake = fakePepperDb({
      updatedPeppers: [{ api_token_pepper: 'new-pepper' }],
      rereadPeppers: [{ api_token_pepper: 'winner-pepper' }],
    });

    await expect(ensureBotApiTokenPepper(fake.db, identity.id)).resolves.toBe('new-pepper');
    expect(fake.select).not.toHaveBeenCalled();
    const compiled = compileCondition(fake.updateCondition()!);
    expect(compiled.sql).toContain('"kilocode_users"."is_bot" =');
    expect(compiled.sql).toContain('"kilocode_users"."api_token_pepper" is null');
    expect(compiled.params).toEqual([identity.id, true]);
  });

  it('preserves the winning pepper when a concurrent backfill wins the update', async () => {
    const fake = fakePepperDb({
      updatedPeppers: [],
      rereadPeppers: [{ api_token_pepper: 'winner-pepper' }],
    });

    await expect(ensureBotApiTokenPepper(fake.db, identity.id)).resolves.toBe('winner-pepper');
    expect(fake.select).toHaveBeenCalledTimes(1);
  });

  it('rejects when no pepper is stored after losing the backfill race', async () => {
    const fake = fakePepperDb({
      updatedPeppers: [],
      rereadPeppers: [{ api_token_pepper: null }],
    });

    await expect(ensureBotApiTokenPepper(fake.db, identity.id)).rejects.toThrow(
      `Bot user ${identity.id} has no API token pepper`
    );
  });
});
