import { describe, expect, test } from 'vitest';
import {
  MAX_PROFILE_COMMAND_LENGTH,
  MAX_PROFILE_COMMANDS,
  listCommands,
  setCommands,
} from './profile-commands-service';
import { createProfileWithContent } from './profile-create-service';
import { createLimitTestDb, TEST_PROFILE_ID } from './profile-limit-test-db';
import type { ProfileOwner } from './types';
import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_commands,
  agent_environment_profiles,
} from '@kilocode/db/schema';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };

/** The maximum list: every command exactly at the length bound. */
function commandsAtCap(): string[] {
  return Array.from({ length: MAX_PROFILE_COMMANDS }, () => 'x'.repeat(MAX_PROFILE_COMMAND_LENGTH));
}

describe('createProfileWithContent command bounds', () => {
  test('refuses one command over the list cap without storing anything', async () => {
    const { db, state } = createLimitTestDb(0);
    const overCap = Array.from({ length: MAX_PROFILE_COMMANDS + 1 }, () => 'npm ci');

    await expect(
      createProfileWithContent(db, '', OWNER, OWNER.id, {
        name: 'Over Cap Commands',
        commands: overCap,
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `Profiles are limited to ${String(MAX_PROFILE_COMMANDS)} setup commands`,
    });

    expect(state.profileInserts).toBe(0);
    expect(state.commands).toEqual([]);
  });

  test('refuses a command one character over the length cap without storing anything', async () => {
    const { db, state } = createLimitTestDb(0);

    await expect(
      createProfileWithContent(db, '', OWNER, OWNER.id, {
        name: 'Long Command',
        commands: ['x'.repeat(MAX_PROFILE_COMMAND_LENGTH + 1)],
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `Setup commands are limited to ${String(MAX_PROFILE_COMMAND_LENGTH)} characters`,
    });

    expect(state.profileInserts).toBe(0);
    expect(state.commands).toEqual([]);
  });

  test('drops a blank command and stores the rest without storing anything else', async () => {
    const { db, state } = createLimitTestDb(0);

    await expect(
      createProfileWithContent(db, '', OWNER, OWNER.id, {
        name: 'Blank Command',
        commands: ['', 'npm ci'],
      })
    ).resolves.toEqual({ id: expect.any(String) });

    expect(state.profileInserts).toBe(1);
    expect(state.commandRows).toEqual([{ command: 'npm ci', sequence: 0 }]);
  });

  test('stores no command rows when every command is blank', async () => {
    const { db, state } = createLimitTestDb(0);

    await expect(
      createProfileWithContent(db, '', OWNER, OWNER.id, {
        name: 'All Blank',
        commands: ['', '   '],
      })
    ).resolves.toEqual({ id: expect.any(String) });

    expect(state.profileInserts).toBe(1);
    expect(state.commands).toEqual([]);
  });

  test('stores exactly the cap of maximum-length commands', async () => {
    const { db, state } = createLimitTestDb(0);
    const atCap = commandsAtCap();

    await expect(
      createProfileWithContent(db, '', OWNER, OWNER.id, { name: 'At Cap', commands: atCap })
    ).resolves.toEqual({ id: expect.any(String) });

    expect(state.profileInserts).toBe(1);
    expect(state.commands).toEqual(atCap);
  });

  test('takes the owner creation lock before it inserts the profile', async () => {
    const { db, state } = createLimitTestDb(0);

    await createProfileWithContent(db, '', OWNER, OWNER.id, {
      name: 'Locked',
      commands: ['npm ci'],
    });

    expect(state.advisoryLocks).toBe(1);
    expect(state.profileInserts).toBe(1);
  });
});

describe('setCommands command bounds', () => {
  test('refuses one command over the list cap and leaves the stored list', async () => {
    const stored = ['npm ci', 'npm test'];
    const { db, state } = createLimitTestDb(0, [], [], stored);
    const overCap = Array.from({ length: MAX_PROFILE_COMMANDS + 1 }, () => 'npm ci');

    await expect(setCommands(db, TEST_PROFILE_ID, overCap, OWNER)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `Profiles are limited to ${String(MAX_PROFILE_COMMANDS)} setup commands`,
    });

    // The refusal lands before the delete, so the old list is still there.
    expect(state.commandDeletes).toBe(0);
    expect(state.commands).toEqual(stored);
  });

  test('refuses an over-cap list from a foreign owner with NOT_FOUND', async () => {
    const stored = ['npm ci'];
    const { db, state } = createLimitTestDb(
      1,
      [],
      [{ id: TEST_PROFILE_ID, ownerType: 'user', ownerId: 'other_user', isDefault: false }],
      stored
    );
    const overCap = Array.from({ length: MAX_PROFILE_COMMANDS + 1 }, () => 'npm ci');

    // The ownership check runs first, so a caller without the profile learns
    // that instead of a verdict on the list.
    await expect(setCommands(db, TEST_PROFILE_ID, overCap, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });

    expect(state.commandDeletes).toBe(0);
    expect(state.commands).toEqual(stored);
  });

  test('refuses a command over the length cap and leaves the stored list', async () => {
    const stored = ['npm ci'];
    const { db, state } = createLimitTestDb(0, [], [], stored);

    await expect(
      setCommands(db, TEST_PROFILE_ID, ['x'.repeat(MAX_PROFILE_COMMAND_LENGTH + 1)], OWNER)
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `Setup commands are limited to ${String(MAX_PROFILE_COMMAND_LENGTH)} characters`,
    });

    expect(state.commandDeletes).toBe(0);
    expect(state.commands).toEqual(stored);
  });

  test('replaces the stored list with exactly the cap of maximum-length commands', async () => {
    const { db, state } = createLimitTestDb(0, [], [], ['npm ci']);
    const atCap = commandsAtCap();

    await expect(setCommands(db, TEST_PROFILE_ID, atCap, OWNER)).resolves.toBeUndefined();

    expect(state.commandDeletes).toBe(1);
    expect(state.commands).toEqual(atCap);
  });

  test('drops blank commands and renumbers the stored sequence', async () => {
    const { db, state } = createLimitTestDb(0, [], [], ['npm ci']);

    await expect(
      setCommands(db, TEST_PROFILE_ID, ['npm ci', '', '  ', 'npm test'], OWNER)
    ).resolves.toBeUndefined();

    expect(state.commandDeletes).toBe(1);
    expect(state.commandInserts).toBe(1);
    expect(state.commandRows).toEqual([
      { command: 'npm ci', sequence: 0 },
      { command: 'npm test', sequence: 1 },
    ]);
  });

  test('deletes the stored list and inserts nothing when every command is blank', async () => {
    const { db, state } = createLimitTestDb(0, [], [], ['npm ci', 'npm test']);

    await expect(setCommands(db, TEST_PROFILE_ID, ['', '   '], OWNER)).resolves.toBeUndefined();

    expect(state.commandDeletes).toBe(1);
    expect(state.commandInserts).toBe(0);
    expect(state.commands).toEqual([]);
  });

  test('accepts a list at the cap once blank commands are dropped', async () => {
    const { db, state } = createLimitTestDb(0, [], [], ['npm ci']);
    const atCap = commandsAtCap();
    const withBlanks = [...atCap, '', '  '];

    await expect(setCommands(db, TEST_PROFILE_ID, withBlanks, OWNER)).resolves.toBeUndefined();

    expect(state.commandDeletes).toBe(1);
    expect(state.commands).toEqual(atCap);
  });

  test('refuses when the commands that survive dropping blanks exceed the cap', async () => {
    const stored = ['npm ci'];
    const { db, state } = createLimitTestDb(0, [], [], stored);
    const overCap = [...Array.from({ length: MAX_PROFILE_COMMANDS + 1 }, () => 'npm ci'), '', '  '];

    await expect(setCommands(db, TEST_PROFILE_ID, overCap, OWNER)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `Profiles are limited to ${String(MAX_PROFILE_COMMANDS)} setup commands`,
    });

    expect(state.commandDeletes).toBe(0);
    expect(state.commands).toEqual(stored);
  });
});

describe('listCommands ownership and query shape', () => {
  const DIALECT = new PgDialect();
  type CommandsQuery = {
    selection: Record<string, unknown>;
    table?: unknown;
    joinTable?: unknown;
    joinCondition?: unknown;
    where?: unknown;
    orderBy?: unknown;
  };

  function createListCommandsDb(rows: unknown[]) {
    const queries: CommandsQuery[] = [];
    const db = {
      select(selection: Record<string, unknown>) {
        const entry = { selection } as CommandsQuery;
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
          orderBy(column: unknown) {
            entry.orderBy = column;
            return Promise.resolve(rows);
          },
        };
        return query;
      },
    } as unknown as WorkerDb;
    return { db, queries };
  }

  test('resolves an owned profile and its commands in one LEFT JOIN query', async () => {
    const { db, queries } = createListCommandsDb([
      { profileId: TEST_PROFILE_ID, sequence: 0, command: 'npm ci' },
      { profileId: TEST_PROFILE_ID, sequence: 1, command: 'npm test' },
    ]);

    await expect(listCommands(db, TEST_PROFILE_ID, OWNER)).resolves.toEqual([
      { sequence: 0, command: 'npm ci' },
      { sequence: 1, command: 'npm test' },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    expect(queries[0].joinTable).toBe(agent_environment_profile_commands);
    const joinSql = DIALECT.sqlToQuery(queries[0].joinCondition as SQL).sql.toLowerCase();
    expect(joinSql).toContain('"agent_environment_profile_commands"."profile_id"');
    expect(joinSql).toContain('"agent_environment_profiles"."id"');
    const where = DIALECT.sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('"id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(where.params).toEqual(expect.arrayContaining([TEST_PROFILE_ID, OWNER.id]));
    expect(DIALECT.sqlToQuery(sql`${queries[0].orderBy as SQL}`).sql.toLowerCase()).toContain(
      '"sequence"'
    );
  });

  test('returns an empty list for an accessible profile with no commands', async () => {
    const { db, queries } = createListCommandsDb([
      { profileId: TEST_PROFILE_ID, sequence: null, command: null },
    ]);

    await expect(listCommands(db, TEST_PROFILE_ID, OWNER)).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
  });

  test('throws NOT_FOUND when the profile is absent or unowned', async () => {
    const { db, queries } = createListCommandsDb([]);

    await expect(listCommands(db, TEST_PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
    expect(queries).toHaveLength(1);
  });
});
