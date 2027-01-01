import { describe, test, expect } from 'vitest';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profiles,
  agent_environment_profile_kilo_commands,
} from '@kilocode/db/schema';
import {
  MAX_PROFILE_KILO_COMMANDS,
  MAX_KILO_COMMAND_AGENT_LENGTH,
  MAX_KILO_COMMAND_MODEL_LENGTH,
  kiloCommandNameSchema,
  kiloCommandReorderIdsSchema,
  kiloCommandCreateInputSchema,
  kiloCommandUpdateInputSchema,
  BUILTIN_COMMAND_NAMES,
  reorderKiloCommands,
  getProfileKiloCommands,
  createKiloCommand,
  updateKiloCommand,
  deleteKiloCommand,
  setKiloCommandEnabled,
  type KiloCommandCreateInput,
} from './profile-kilo-commands-service';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import type { ProfileOwner } from './types';

const PROFILE_ID = '11111111-1111-4111-8111-111111111111';
const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };

function commandId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

/**
 * Stand-in for the command store. Ownership reads resolve to one profile row;
 * the reorder write reports the requested ids this test says the profile owns,
 * so a requested id outside that set exercises the conflict path. Writes and
 * their predicates are recorded.
 */
function createReorderServiceDb(options: { profileExists?: boolean; ownedIds?: string[] }) {
  const profileExists = options.profileExists ?? true;
  const ownedIds = options.ownedIds ?? [];
  const state = {
    updateSets: [] as Array<Record<string, unknown>>,
    conditions: [] as unknown[],
  };

  const select = () => ({
    from: (table: unknown) => ({
      where: () => {
        if (table === agent_environment_profiles) {
          return { limit: () => Promise.resolve(profileExists ? [{ id: PROFILE_ID }] : []) };
        }
        throw new Error('reorder service test db: unexpected pre-read');
      },
    }),
  });

  const update = () => ({
    set: (values: Record<string, unknown>) => ({
      where: (condition: unknown) => {
        state.updateSets.push(values);
        state.conditions.push(condition);
        const rendered = new PgDialect().sqlToQuery(condition as SQL);
        const requested = new Set(
          rendered.params.filter((param): param is string => typeof param === 'string')
        );
        return {
          returning: () =>
            Promise.resolve(ownedIds.filter(id => requested.has(id)).map(id => ({ id }))),
        };
      },
    }),
  });

  const tx = { select, update };
  const db = {
    select,
    update,
    transaction: <T>(work: (transaction: typeof tx) => Promise<T>): Promise<T> => work(tx),
  };

  return { db: db as unknown as WorkerDb, state };
}

function commandInput(name: string): KiloCommandCreateInput {
  return { name, template: `Run ${name}` };
}

describe('kiloCommandNameSchema', () => {
  test('accepts valid slug', () => {
    expect(kiloCommandNameSchema.safeParse('commit').success).toBe(true);
  });

  test('accepts slug with dashes', () => {
    expect(kiloCommandNameSchema.safeParse('my-command').success).toBe(true);
  });

  test('accepts slug with digits after first char', () => {
    expect(kiloCommandNameSchema.safeParse('deploy2').success).toBe(true);
  });

  test('rejects uppercase', () => {
    expect(kiloCommandNameSchema.safeParse('Commit').success).toBe(false);
  });

  test('rejects starting with digit', () => {
    expect(kiloCommandNameSchema.safeParse('1command').success).toBe(false);
  });

  test('rejects underscores', () => {
    expect(kiloCommandNameSchema.safeParse('my_command').success).toBe(false);
  });

  test('rejects spaces', () => {
    expect(kiloCommandNameSchema.safeParse('my command').success).toBe(false);
  });

  test('rejects empty string', () => {
    expect(kiloCommandNameSchema.safeParse('').success).toBe(false);
  });

  test('rejects built-in command name', () => {
    const result = kiloCommandNameSchema.safeParse('review');
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].message).toContain('built-in');
    }
  });

  test('rejects all built-in command names', () => {
    for (const name of BUILTIN_COMMAND_NAMES) {
      expect(kiloCommandNameSchema.safeParse(name).success).toBe(false);
    }
  });
});

describe('kiloCommandCreateInputSchema', () => {
  test('accepts minimal valid input', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      name: 'deploy',
      template: 'Deploy the application',
    });
    expect(result.success).toBe(true);
  });

  test('accepts full valid input', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      name: 'deploy',
      description: 'Deploy to production',
      template: 'Deploy $ARGUMENTS to production',
      agent: 'code',
      model: 'claude-3',
      subtask: true,
    });
    expect(result.success).toBe(true);
  });

  test('rejects missing name', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      template: 'Deploy',
    });
    expect(result.success).toBe(false);
  });

  test('rejects missing template', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      name: 'deploy',
    });
    expect(result.success).toBe(false);
  });

  test('rejects empty template', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      name: 'deploy',
      template: '',
    });
    expect(result.success).toBe(false);
  });

  test('rejects template exceeding max length', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      name: 'deploy',
      template: 'x'.repeat(100_001),
    });
    expect(result.success).toBe(false);
  });

  test('rejects description exceeding max length', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      name: 'deploy',
      template: 'Deploy',
      description: 'x'.repeat(2001),
    });
    expect(result.success).toBe(false);
  });

  test('accepts an agent and model at the limit', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      name: 'deploy',
      template: 'Deploy',
      agent: 'x'.repeat(MAX_KILO_COMMAND_AGENT_LENGTH),
      model: 'x'.repeat(MAX_KILO_COMMAND_MODEL_LENGTH),
    });
    expect(result.success).toBe(true);
  });

  test('rejects an agent one character over the limit', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      name: 'deploy',
      template: 'Deploy',
      agent: 'x'.repeat(MAX_KILO_COMMAND_AGENT_LENGTH + 1),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find(candidate => candidate.path[0] === 'agent');
      expect(issue).toEqual(
        expect.objectContaining({
          code: 'too_big',
          path: ['agent'],
          maximum: MAX_KILO_COMMAND_AGENT_LENGTH,
        })
      );
    }
  });

  test('rejects a model one character over the limit', () => {
    const result = kiloCommandCreateInputSchema.safeParse({
      name: 'deploy',
      template: 'Deploy',
      model: 'x'.repeat(MAX_KILO_COMMAND_MODEL_LENGTH + 1),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find(candidate => candidate.path[0] === 'model');
      expect(issue).toEqual(
        expect.objectContaining({
          code: 'too_big',
          path: ['model'],
          maximum: MAX_KILO_COMMAND_MODEL_LENGTH,
        })
      );
    }
  });
});

describe('kiloCommandUpdateInputSchema', () => {
  test('accepts empty update', () => {
    const result = kiloCommandUpdateInputSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  test('accepts partial update', () => {
    const result = kiloCommandUpdateInputSchema.safeParse({
      template: 'New template',
      subtask: true,
    });
    expect(result.success).toBe(true);
  });

  test('allows nulling optional fields', () => {
    const result = kiloCommandUpdateInputSchema.safeParse({
      description: null,
      agent: null,
      model: null,
    });
    expect(result.success).toBe(true);
  });

  test('rejects invalid name in update', () => {
    const result = kiloCommandUpdateInputSchema.safeParse({
      name: 'INVALID',
    });
    expect(result.success).toBe(false);
  });

  test('accepts an agent and model at the limit', () => {
    const result = kiloCommandUpdateInputSchema.safeParse({
      agent: 'x'.repeat(MAX_KILO_COMMAND_AGENT_LENGTH),
      model: 'x'.repeat(MAX_KILO_COMMAND_MODEL_LENGTH),
    });
    expect(result.success).toBe(true);
  });

  test('rejects an agent one character over the limit', () => {
    const result = kiloCommandUpdateInputSchema.safeParse({
      agent: 'x'.repeat(MAX_KILO_COMMAND_AGENT_LENGTH + 1),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find(candidate => candidate.path[0] === 'agent');
      expect(issue).toEqual(
        expect.objectContaining({
          code: 'too_big',
          path: ['agent'],
          maximum: MAX_KILO_COMMAND_AGENT_LENGTH,
        })
      );
    }
  });

  test('rejects a model one character over the limit', () => {
    const result = kiloCommandUpdateInputSchema.safeParse({
      model: 'x'.repeat(MAX_KILO_COMMAND_MODEL_LENGTH + 1),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find(candidate => candidate.path[0] === 'model');
      expect(issue).toEqual(
        expect.objectContaining({
          code: 'too_big',
          path: ['model'],
          maximum: MAX_KILO_COMMAND_MODEL_LENGTH,
        })
      );
    }
  });
});

describe('kiloCommandReorderIdsSchema', () => {
  test('accepts a distinct list at the profile command limit', () => {
    const ids = Array.from({ length: MAX_PROFILE_KILO_COMMANDS }, (_, index) => commandId(index));
    expect(kiloCommandReorderIdsSchema.safeParse(ids).success).toBe(true);
  });

  test('rejects a list longer than the profile command limit', () => {
    const ids = Array.from({ length: MAX_PROFILE_KILO_COMMANDS + 1 }, (_, index) =>
      commandId(index)
    );
    expect(kiloCommandReorderIdsSchema.safeParse(ids).success).toBe(false);
  });

  test('rejects a repeated id', () => {
    expect(kiloCommandReorderIdsSchema.safeParse([commandId(1), commandId(1)]).success).toBe(false);
  });
});

function assertReorderScopedCondition(condition: unknown, orderedIds: string[]) {
  const rendered = new PgDialect().sqlToQuery(condition as SQL);
  const sql = rendered.sql.toLowerCase();
  expect(sql).toContain('"profile_id" =');
  expect(sql).toContain('"id" in (');
  expect(rendered.params).toEqual(expect.arrayContaining([PROFILE_ID, ...orderedIds]));
}

describe('reorderKiloCommands', () => {
  test('applies the whole order in a single set-based update', async () => {
    const ids = [commandId(1), commandId(2), commandId(3)];
    const { db, state } = createReorderServiceDb({ ownedIds: ids });
    const orderedIds = [ids[2], ids[0], ids[1]];

    await reorderKiloCommands(db, PROFILE_ID, orderedIds, OWNER);

    expect(state.updateSets).toHaveLength(1);
    assertReorderScopedCondition(state.conditions[0], orderedIds);
    const sortOrder = state.updateSets[0].sort_order;
    if (!(sortOrder instanceof SQL)) {
      throw new Error('sort_order must be a SQL expression');
    }
    const params = new PgDialect().sqlToQuery(sortOrder).params;
    expect(params).toEqual(expect.arrayContaining([ids[2], 0, ids[0], 1, ids[1], 2]));
  });

  test('rejects a list longer than the profile limit before writing', async () => {
    const ids = Array.from({ length: MAX_PROFILE_KILO_COMMANDS + 1 }, (_, index) =>
      commandId(index)
    );
    const { db, state } = createReorderServiceDb({ ownedIds: ids });

    await expect(reorderKiloCommands(db, PROFILE_ID, ids, OWNER)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(state.updateSets).toHaveLength(0);
  });

  test('treats an empty order as a no-op', async () => {
    const { db, state } = createReorderServiceDb({ ownedIds: [] });

    await reorderKiloCommands(db, PROFILE_ID, [], OWNER);

    expect(state.updateSets).toHaveLength(0);
  });

  test('rejects a repeated id before writing', async () => {
    const ids = [commandId(1), commandId(2)];
    const { db, state } = createReorderServiceDb({ ownedIds: ids });

    await expect(
      reorderKiloCommands(db, PROFILE_ID, [ids[0], ids[1], ids[0]], OWNER)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(state.updateSets).toHaveLength(0);
  });

  test('rejects an id the profile does not own after issuing the scoped update', async () => {
    const owned = [commandId(1), commandId(2)];
    const orderedIds = [owned[0], commandId(9), owned[1]];
    const { db, state } = createReorderServiceDb({ ownedIds: owned });

    await expect(reorderKiloCommands(db, PROFILE_ID, orderedIds, OWNER)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(state.updateSets).toHaveLength(1);
    assertReorderScopedCondition(state.conditions[0], orderedIds);
    // The router test at apps/web/src/routers/agent-profiles-router.test.ts asserts
    // the stored order is unchanged after this conflict, since the real transaction
    // rolls the scoped update back.
  });
});

function createCommandMutationDb(options: { matched?: boolean; allowChildSelect?: boolean } = {}) {
  const matched = options.matched ?? true;
  const state = {
    updateSets: [] as Array<Record<string, unknown>>,
    conditions: [] as unknown[],
  };
  const commandIdValue = commandId(1);

  const select = () => ({
    from: (table: unknown) => ({
      where: () => {
        if (table === agent_environment_profiles) {
          return {
            limit: () => Promise.resolve([{ id: PROFILE_ID, owned_by_user_id: OWNER.id }]),
          };
        }
        if (table === agent_environment_profile_kilo_commands && options.allowChildSelect) {
          return {
            limit: () => Promise.resolve(matched ? [{ id: commandIdValue }] : []),
          };
        }
        throw new Error('command mutation test db: unexpected pre-read');
      },
    }),
  });

  const update = () => ({
    set: (values: Record<string, unknown>) => ({
      where: (condition: unknown) => {
        state.updateSets.push(values);
        state.conditions.push(condition);
        return {
          returning: () => Promise.resolve(matched ? [{ id: commandIdValue }] : []),
        };
      },
    }),
  });

  const remove = () => ({
    where: (condition: unknown) => {
      state.conditions.push(condition);
      return {
        returning: () => Promise.resolve(matched ? [{ id: commandIdValue }] : []),
      };
    },
  });

  const db = { select, update, delete: remove } as unknown as WorkerDb;
  return { db, state };
}

function assertProfileScopedCondition(condition: unknown, rowId: string) {
  const rendered = new PgDialect().sqlToQuery(condition as SQL);
  expect(rendered.sql.toLowerCase()).toContain('"profile_id" =');
  expect(rendered.params).toEqual(expect.arrayContaining([rowId, PROFILE_ID]));
}

describe('scoped command mutations', () => {
  test('updates a command with a profile-scoped write without pre-reading the row', async () => {
    const { db, state } = createCommandMutationDb();

    await updateKiloCommand(db, PROFILE_ID, commandId(1), { template: 'New template' }, OWNER);

    expect(state.updateSets).toEqual([{ template: 'New template' }]);
    assertProfileScopedCondition(state.conditions[0], commandId(1));
  });

  test('deletes a command with a profile-scoped write without pre-reading the row', async () => {
    const { db, state } = createCommandMutationDb();

    await deleteKiloCommand(db, PROFILE_ID, commandId(1), OWNER);

    assertProfileScopedCondition(state.conditions[0], commandId(1));
  });

  test('toggles a command with a profile-scoped write without pre-reading the row', async () => {
    const { db, state } = createCommandMutationDb();

    await setKiloCommandEnabled(db, PROFILE_ID, commandId(1), false, OWNER);

    expect(state.updateSets).toEqual([{ enabled: false }]);
    assertProfileScopedCondition(state.conditions[0], commandId(1));
  });

  test('throws NOT_FOUND when a scoped write matches no command row', async () => {
    const { db } = createCommandMutationDb({ matched: false });

    await expect(
      updateKiloCommand(db, PROFILE_ID, commandId(1), { template: 'New template' }, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Command not found' });
    await expect(deleteKiloCommand(db, PROFILE_ID, commandId(1), OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Command not found',
    });
    await expect(
      setKiloCommandEnabled(db, PROFILE_ID, commandId(1), false, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Command not found' });
  });

  test('verifies an empty update without writing', async () => {
    const { db, state } = createCommandMutationDb({ allowChildSelect: true });

    await updateKiloCommand(db, PROFILE_ID, commandId(1), {}, OWNER);

    expect(state.updateSets).toHaveLength(0);
  });

  test('throws NOT_FOUND for an empty update when the command is missing', async () => {
    const { db, state } = createCommandMutationDb({
      matched: false,
      allowChildSelect: true,
    });

    await expect(updateKiloCommand(db, PROFILE_ID, commandId(1), {}, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Command not found',
    });
    expect(state.updateSets).toHaveLength(0);
  });
});

describe('createKiloCommand cap enforcement', () => {
  test('stores a command while the profile is below the cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_KILO_COMMANDS - 1);

    await expect(
      createKiloCommand(db, TEST_PROFILE_ID, commandInput('deploy'), OWNER)
    ).resolves.toEqual({ id: expect.any(String) });
    expect(state.rowCount).toBe(MAX_PROFILE_KILO_COMMANDS);
    expect(state.lockCalls).toBe(1);
  });

  test('rejects a create at the cap without inserting', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_KILO_COMMANDS);

    await expect(
      createKiloCommand(db, TEST_PROFILE_ID, commandInput('deploy'), OWNER)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(state.rowCount).toBe(MAX_PROFILE_KILO_COMMANDS);
    expect(state.lockCalls).toBe(1);
  });

  test('keeps concurrent creates within the per-profile cap', async () => {
    const { db, state } = createLimitTestDb(MAX_PROFILE_KILO_COMMANDS - 1);

    const results = await Promise.allSettled([
      createKiloCommand(db, TEST_PROFILE_ID, commandInput('first'), OWNER),
      createKiloCommand(db, TEST_PROFILE_ID, commandInput('second'), OWNER),
    ]);

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    expect(state.rowCount).toBe(MAX_PROFILE_KILO_COMMANDS);
    expect(state.lockCalls).toBe(2);
  });
});

describe('getProfileKiloCommands ownership and query shape', () => {
  const DIALECT = new PgDialect();
  type KiloCommandsQuery = {
    selection: Record<string, unknown>;
    table?: unknown;
    joinTable?: unknown;
    joinCondition?: unknown;
    where?: unknown;
    orderBy?: readonly unknown[];
  };

  function createGetKiloCommandsDb(rows: unknown[]) {
    const queries: KiloCommandsQuery[] = [];
    const db = {
      select(selection: Record<string, unknown>) {
        const entry = { selection, orderBy: [] } as KiloCommandsQuery;
        const query = {
          from(table: unknown) {
            entry.table = table;
            queries.push(entry);
            return query;
          },
          leftJoin(table: unknown, condition: unknown) {
            entry.joinTable = table;
            entry.joinCondition = condition;
            return query;
          },
          where(condition: unknown) {
            entry.where = condition;
            return query;
          },
          orderBy(...columns: unknown[]) {
            entry.orderBy = columns;
            return Promise.resolve(rows);
          },
        };
        return query;
      },
    } as unknown as WorkerDb;
    return { db, queries };
  }

  const storedCommand = {
    id: commandId(1),
    profile_id: PROFILE_ID,
    name: 'deploy',
    description: 'Deploy services',
    template: 'deploy {{env}}',
    agent: 'general',
    model: 'kilo/model',
    subtask: false,
    enabled: true,
    sort_order: 3,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  };

  test('resolves an owned profile and its slash commands in one LEFT JOIN query', async () => {
    const { db, queries } = createGetKiloCommandsDb([
      { profileId: PROFILE_ID, command: storedCommand },
    ]);

    await expect(getProfileKiloCommands(db, PROFILE_ID, OWNER)).resolves.toEqual([
      {
        id: commandId(1),
        name: 'deploy',
        description: 'Deploy services',
        template: 'deploy {{env}}',
        agent: 'general',
        model: 'kilo/model',
        subtask: false,
        enabled: true,
        sortOrder: 3,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    expect(queries[0].joinTable).toBe(agent_environment_profile_kilo_commands);
    const joinSql = DIALECT.sqlToQuery(queries[0].joinCondition as SQL).sql.toLowerCase();
    expect(joinSql).toContain('"agent_environment_profile_kilo_commands"."profile_id"');
    expect(joinSql).toContain('"agent_environment_profiles"."id"');
    const where = DIALECT.sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('"id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(where.params).toEqual(expect.arrayContaining([PROFILE_ID, OWNER.id]));
    const orderSql = (queries[0].orderBy ?? [])
      .map(column => DIALECT.sqlToQuery(column as SQL).sql.toLowerCase())
      .join(', ');
    expect(orderSql).toContain('"sort_order"');
    expect(orderSql).toContain('"name"');
  });

  test('returns an empty list for an accessible profile with no slash commands', async () => {
    const { db, queries } = createGetKiloCommandsDb([{ profileId: PROFILE_ID, command: null }]);

    await expect(getProfileKiloCommands(db, PROFILE_ID, OWNER)).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
  });

  test('throws NOT_FOUND when the profile is absent or unowned', async () => {
    const { db, queries } = createGetKiloCommandsDb([]);

    await expect(getProfileKiloCommands(db, PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
    expect(queries).toHaveLength(1);
  });
});
