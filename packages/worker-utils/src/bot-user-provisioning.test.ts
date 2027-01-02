import { createHash } from 'node:crypto';
import { kilocode_users, organization_memberships } from '@kilocode/db/schema';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  OPENROUTER_PROVIDER_HASH_PEPPER,
  VERCEL_PROVIDER_HASH_PEPPER,
} from '../../db/src/provider-safety-identifier';
import {
  BOT_AVATAR_PLACEHOLDER,
  buildBotUserInsertValues,
  ensureBotOrgMembership,
  findOrCreateBotUser,
  generateBotUserSafetyIdentifiers,
  normalizeEmail,
  PEPPER_WHITESPACE_ESCAPES,
  provisionBotUserForOrg,
} from './account-access';

type SelectCall = {
  selection: unknown;
  table: unknown;
  where: unknown;
  limit: number | undefined;
};
type InsertCall = {
  table: unknown;
  values: Record<string, unknown>;
  onConflict?: { target?: unknown };
  returning?: unknown;
};
type UpdateCall = {
  table: unknown;
  set?: Record<string, unknown>;
  where?: unknown;
  returning?: unknown;
};

function createFakeDb(handlers: {
  select?: (call: SelectCall, index: number) => unknown[] | Promise<unknown[]>;
  insert?: (call: InsertCall, index: number) => unknown[] | Promise<unknown[]>;
  update?: (call: UpdateCall, index: number) => unknown[] | Promise<unknown[]>;
}) {
  const calls = {
    select: [] as SelectCall[],
    insert: [] as InsertCall[],
    update: [] as UpdateCall[],
  };
  let selectIndex = 0;
  let insertIndex = 0;
  let updateIndex = 0;

  const db = {
    select(selection?: unknown) {
      const call: SelectCall = {
        selection,
        table: undefined,
        where: undefined,
        limit: undefined,
      };
      const builder = {
        from(table: unknown) {
          call.table = table;
          return builder;
        },
        where(where: unknown) {
          call.where = where;
          return builder;
        },
        limit(limit: number) {
          call.limit = limit;
          calls.select.push(call);
          return Promise.resolve(handlers.select?.(call, selectIndex++) ?? []);
        },
      };
      return builder;
    },
    insert(table: unknown) {
      const call: InsertCall = { table, values: {} };
      const builder = {
        values(values: Record<string, unknown>) {
          call.values = values;
          return builder;
        },
        onConflictDoNothing(config?: { target?: unknown }) {
          call.onConflict = config;
          return builder;
        },
        returning(selection?: unknown) {
          call.returning = selection;
          calls.insert.push(call);
          return Promise.resolve(handlers.insert?.(call, insertIndex++) ?? []);
        },
      };
      return builder;
    },
    update(table: unknown) {
      const call: UpdateCall = { table };
      const builder = {
        set(set: Record<string, unknown>) {
          call.set = set;
          return builder;
        },
        where(where: unknown) {
          call.where = where;
          return builder;
        },
        returning(selection?: unknown) {
          call.returning = selection;
          calls.update.push(call);
          return Promise.resolve(handlers.update?.(call, updateIndex++) ?? []);
        },
      };
      return builder;
    },
  };

  return { db: db as never, calls };
}

const identity = {
  id: '00000000-0000-4000-8000-000000000001',
  email: ' Webhook.Bot+tag@example.com ',
  displayName: 'Webhook Bot',
  emailDomain: 'example.com',
};

const botRow = (values: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
  ({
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
  }) as Record<string, unknown>;

function decodePgEscapeString(value: string): string[] {
  return Array.from(
    value.replace(/\\(u[0-9a-fA-F]{4}|[0-7]{1,3}|.)/g, (_match, escape: string) => {
      if (escape.startsWith('u')) {
        return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
      }
      if (/^[0-7]+$/.test(escape)) {
        return String.fromCharCode(Number.parseInt(escape, 8));
      }
      return (
        ({ t: '\t', n: '\n', r: '\r', f: '\f', b: '\b' } as Record<string, string>)[escape] ??
        escape
      );
    })
  );
}

describe('bot user provisioning', () => {
  it('matches every code point JavaScript trim() removes', () => {
    const trimWhitespace = Array.from({ length: 0x10000 }, (_, codePoint) =>
      String.fromCharCode(codePoint)
    ).filter(character => character.trim() === '');
    const escapedWhitespace = decodePgEscapeString(PEPPER_WHITESPACE_ESCAPES);

    expect(new Set(escapedWhitespace).size).toBe(escapedWhitespace.length);
    expect(escapedWhitespace.sort()).toEqual(trimWhitespace.sort());
  });

  it.each([
    [' First.Last+tag@example.com ', 'first.last@example.com'],
    ['+local@example.com', '+local@example.com'],
    ['a.b+1@example.com', 'a.b@example.com'],
    ['ab+2@example.org', 'ab@example.org'],
    ['.@example.com', '.@example.com'],
    ['not-an-email', 'not-an-email'],
  ])('normalizes %j to %j like the canonical email rule', (email, expected) => {
    expect(normalizeEmail(email)).toBe(expected);
  });

  it('matches the canonical cross-runtime safety identifier vectors', async () => {
    const hash = (value: string, encoding: 'base64' | 'hex') =>
      createHash('sha256').update(value).digest(encoding);
    const userId = '00000000-0000-4000-8000-000000000001';
    const vercelExpected = hash('d20250815' + VERCEL_PROVIDER_HASH_PEPPER + userId, 'base64');
    const openRouterHash = hash('d20250815' + OPENROUTER_PROVIDER_HASH_PEPPER + userId, 'base64');
    const organizationId = 'synthetic-upstream-org';
    const upstreamExpected = hash(`${organizationId}-${openRouterHash}-${openRouterHash}`, 'hex');

    const identifiers = await generateBotUserSafetyIdentifiers(userId);
    expect(identifiers.vercel_downstream_safety_identifier).toBe(vercelExpected);
    expect(identifiers.openrouter_downstream_safety_identifier).toBe(openRouterHash);
    expect(identifiers.openrouter_upstream_safety_identifier).toBeNull();

    const upstream = await generateBotUserSafetyIdentifiers(userId, organizationId);
    expect(upstream.openrouter_upstream_safety_identifier).toBe(upstreamExpected);
  });

  it('persists every bot default and safety identifier', async () => {
    const [values, withOrg, identifiers, withOrgIdentifiers] = await Promise.all([
      buildBotUserInsertValues(identity),
      buildBotUserInsertValues(identity, { openRouterOrgId: 'org-openrouter' }),
      generateBotUserSafetyIdentifiers(identity.id),
      generateBotUserSafetyIdentifiers(identity.id, 'org-openrouter'),
    ]);

    const { openrouter_downstream_safety_identifier: downstream } = identifiers;
    const { vercel_downstream_safety_identifier: vercel } = identifiers;
    expect(downstream).not.toBe(vercel);
    expect(values).toMatchObject({
      id: identity.id,
      google_user_email: identity.email,
      normalized_email: 'webhook.bot@example.com',
      email_domain: 'example.com',
      google_user_name: 'Webhook Bot',
      google_user_image_url: BOT_AVATAR_PLACEHOLDER,
      is_bot: true,
      is_admin: false,
      auto_top_up_enabled: false,
      openrouter_upstream_safety_identifier: null,
      openrouter_downstream_safety_identifier: downstream,
      vercel_downstream_safety_identifier: vercel,
    });
    expect(values.stripe_customer_id).toMatch(/^bot_stripe_[0-9a-f]{16}$/);
    expect(values.api_token_pepper).toMatch(/^[0-9a-f]{64}$/);

    expect(withOrg.openrouter_downstream_safety_identifier).toBe(downstream);
    expect(withOrg.openrouter_upstream_safety_identifier).toBe(
      withOrgIdentifiers.openrouter_upstream_safety_identifier
    );
    expect(withOrg.openrouter_upstream_safety_identifier).not.toBeNull();
  });

  it('creates the bot and membership through one canonical insert path', async () => {
    let persisted: Record<string, unknown> | undefined;
    const { db, calls } = createFakeDb({
      select: () => [],
      insert: call => {
        if (call.table === kilocode_users) {
          persisted = botRow(call.values);
          return [persisted];
        }
        return [{ id: 'membership-1' }];
      },
    });

    const result = await provisionBotUserForOrg(db, {
      organizationId: 'org-1',
      identity,
      membershipEnsured: details => {
        expect(details).toEqual({ botUserId: identity.id, organizationId: 'org-1', added: true });
      },
    });

    expect(result.created).toBe(true);
    expect(result.membershipAdded).toBe(true);
    expect(result.user).toBe(persisted);
    expect(calls.insert[0]?.values).toMatchObject({
      id: identity.id,
      normalized_email: 'webhook.bot@example.com',
      is_admin: false,
      auto_top_up_enabled: false,
    });
    expect(calls.insert[1]).toMatchObject({
      table: organization_memberships,
      values: { organization_id: 'org-1', kilo_user_id: identity.id, role: 'member' },
    });
    const target = calls.insert[1]?.onConflict?.target as { name?: string }[];
    expect(target.map(column => column.name)).toEqual(['organization_id', 'kilo_user_id']);
  });

  it('recovers from a concurrent create when the unique violation is nested', async () => {
    const existing = botRow({ id: identity.id, api_token_pepper: 'a'.repeat(64) });
    let userSelects = 0;
    const { db, calls } = createFakeDb({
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

    const result = await findOrCreateBotUser(db, identity);

    expect(result).toEqual({ user: existing, created: false });
    expect(calls.insert).toHaveLength(1);
    expect(calls.select.filter(call => call.table === kilocode_users)).toHaveLength(2);
  });

  it('rethrows insert failures that are not unique violations', async () => {
    const error = new Error('connection lost');
    const { db } = createFakeDb({
      select: () => [],
      insert: call => {
        if (call.table === kilocode_users) throw error;
        return [];
      },
    });

    await expect(findOrCreateBotUser(db, identity)).rejects.toBe(error);
  });

  it('refuses a blocked bot before writing membership or backfilling its pepper', async () => {
    const blocked = botRow(
      { id: identity.id, api_token_pepper: null },
      { blocked_at: '2026-10-01T00:00:00.000Z' }
    );
    const { db, calls } = createFakeDb({
      select: () => [blocked],
    });

    await expect(
      provisionBotUserForOrg(db, {
        organizationId: 'org-1',
        identity,
        blockedMessage: () => 'Webhook bot user is blocked',
        backfillNullPepper: true,
      })
    ).rejects.toThrow('Webhook bot user is blocked');
    expect(calls.insert).toHaveLength(0);
    expect(calls.update).toHaveLength(0);
  });

  it('backfills a null pepper only while null and rereads on a lost race', async () => {
    const legacy = botRow({ id: identity.id, api_token_pepper: null });
    const winner = botRow({ id: identity.id, api_token_pepper: 'b'.repeat(64) });
    let userSelects = 0;
    const { db, calls } = createFakeDb({
      select: call => {
        if (call.table !== kilocode_users) return [];
        userSelects++;
        if (userSelects === 1) return [legacy];
        return [winner];
      },
      insert: () => [{ id: 'membership-1' }],
      update: () => [],
    });

    const result = await provisionBotUserForOrg(db, {
      organizationId: 'org-1',
      identity,
      backfillNullPepper: true,
    });

    expect(result.user).toBe(winner);
    expect(calls.update).toHaveLength(1);
    const sql = new PgDialect().sqlToQuery(calls.update[0]?.where as SQL).sql;
    expect(sql).toContain('"kilocode_users"."api_token_pepper" is null');
  });

  it.each(['', '   ', '\t', '\u00a0', '\ufeff', '\u2003'])(
    'backfills a blank pepper %j guarded against concurrent writes',
    async blankPepper => {
      const legacy = botRow({ id: identity.id, api_token_pepper: blankPepper });
      const winner = botRow({ id: identity.id, api_token_pepper: 'c'.repeat(64) });
      let userSelects = 0;
      const { db, calls } = createFakeDb({
        select: call => {
          if (call.table !== kilocode_users) return [];
          userSelects++;
          if (userSelects === 1) return [legacy];
          return [winner];
        },
        insert: () => [{ id: 'membership-1' }],
        update: () => [],
      });

      const result = await provisionBotUserForOrg(db, {
        organizationId: 'org-1',
        identity,
        backfillNullPepper: true,
      });

      expect(result.user).toBe(winner);
      expect(calls.update).toHaveLength(1);
      const sql = new PgDialect().sqlToQuery(calls.update[0]?.where as SQL).sql;
      expect(sql).toContain('"kilocode_users"."api_token_pepper" is null');
      expect(sql).toContain(
        `btrim("kilocode_users"."api_token_pepper", E'${PEPPER_WHITESPACE_ESCAPES}') = ''`
      );
    }
  );

  it('checks the direct member role after a conflict-safe membership insert', async () => {
    let role = 'owner';
    let membershipSelects = 0;
    const { db, calls } = createFakeDb({
      select: call => {
        if (call.table === organization_memberships) {
          membershipSelects++;
          return membershipSelects === 1 ? [] : [{ role }];
        }
        return [];
      },
      insert: () => [],
    });

    const mismatch = new Error('role mismatch');
    await expect(
      ensureBotOrgMembership(db, 'bot-1', 'org-1', {
        requireMemberRole: true,
        createRoleMismatchError: () => mismatch,
      })
    ).rejects.toBe(mismatch);

    role = 'member';
    membershipSelects = 0;
    await expect(
      ensureBotOrgMembership(db, 'bot-1', 'org-1', { requireMemberRole: true })
    ).resolves.toEqual({ added: false });
    expect(calls.insert).toHaveLength(2);
  });
});
