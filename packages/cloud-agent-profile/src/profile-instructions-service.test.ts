import { describe, test, expect } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import {
  agent_environment_profile_instructions,
  agent_environment_profiles,
} from '@kilocode/db/schema';
import {
  MAX_PROFILE_INSTRUCTIONS,
  instructionCreateInputSchema,
  instructionUpdateInputSchema,
  listInstructionMetadataForProfile,
  getProfileInstructions,
  getProfileInstructionMetadata,
  getProfileInstruction,
  createInstruction,
  updateInstruction,
  deleteInstruction,
  setInstructionEnabled,
} from './profile-instructions-service';
import type { ProfileOwner } from './types';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const OWNER: ProfileOwner = { type: 'user', id: 'user_test' };
const PROFILE_ID = '11111111-1111-4111-8111-111111111111';

/**
 * Minimal instruction-store stand-in. Transactions are serialized so the
 * service's count-then-insert sequence inside its transaction runs in order.
 * It does not model PostgreSQL row-lock visibility: the `.for('update')` call
 * is only counted, and no two-connection lock-ordering test exists here.
 */
type InstructionRow = {
  id: string;
  profile_id: string;
  name: string;
  content: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
} & Record<string, unknown>;

function isColumnChunk(value: unknown): value is { name: string } {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const chunk = value as { name?: unknown; dataType?: unknown; columnType?: unknown };
  return (
    typeof chunk.name === 'string' &&
    typeof chunk.dataType === 'string' &&
    typeof chunk.columnType === 'string'
  );
}

function isParamChunk(value: unknown): value is { value: unknown } {
  if (typeof value !== 'object' || value === null || !('value' in value)) {
    return false;
  }
  return 'encoder' in value || typeof (value as { value?: unknown }).value === 'string';
}

function collectPredicates(node: unknown, pairs: Array<[string, unknown]>): void {
  if (typeof node !== 'object' || node === null) {
    return;
  }
  const chunks = (node as { queryChunks?: unknown }).queryChunks;
  if (!Array.isArray(chunks)) {
    return;
  }
  let column: string | undefined;
  for (const chunk of chunks) {
    if (isColumnChunk(chunk)) {
      column = chunk.name;
      continue;
    }
    if (isParamChunk(chunk)) {
      if (column) {
        pairs.push([column, chunk.value]);
      }
      continue;
    }
    if (typeof chunk === 'object' && chunk !== null && 'queryChunks' in chunk) {
      collectPredicates(chunk, pairs);
    }
  }
}

function createInstructionServiceDb(options: {
  profileExists?: boolean;
  instructionCount?: number;
  instructions?: Record<string, string>;
  instructionRows?: InstructionRow[];
}) {
  const profileExists = options.profileExists ?? true;
  const state = {
    instructionCount: options.instructionCount ?? 0,
    inserted: [] as Array<{ name: string; content: string }>,
    lockCalls: 0,
    updateSets: [] as Array<Record<string, unknown>>,
    selections: [] as Array<{ table: unknown; fields: unknown }>,
    instructions: new Map<string, InstructionRow>([
      ...Object.entries(options.instructions ?? {}).map(
        ([id, profileId]) =>
          [
            id,
            {
              id,
              profile_id: profileId,
              name: '',
              content: '',
              enabled: true,
              created_at: '',
              updated_at: '',
            },
          ] as [string, InstructionRow]
      ),
      ...(options.instructionRows ?? []).map(row => [row.id, row] as [string, InstructionRow]),
    ]),
  };

  function matchingInstructions(condition: unknown): InstructionRow[] {
    const predicates: Array<[string, unknown]> = [];
    collectPredicates(condition, predicates);
    return [...state.instructions.values()].filter(row =>
      predicates.every(([column, value]) => row[column] === value)
    );
  }

  function buildSelect(table: unknown, fields: unknown, condition: unknown) {
    state.selections.push({ table, fields });
    const resolveRows = () => {
      if (table === agent_environment_profiles) {
        return profileExists ? [{ id: PROFILE_ID }] : [];
      }
      if (table === agent_environment_profile_instructions) {
        if (typeof fields === 'object' && fields !== null && 'n' in fields) {
          return [{ n: state.instructionCount }];
        }
        const rows = matchingInstructions(condition);
        if (fields === undefined) {
          return rows;
        }
        if (typeof fields !== 'object' || fields === null) {
          return rows;
        }
        const keys = Object.keys(fields);
        return rows.map(row => {
          const projected: Record<string, unknown> = {};
          for (const key of keys) {
            if (key === 'createdAt') {
              projected[key] = row.created_at;
            } else if (key === 'updatedAt') {
              projected[key] = row.updated_at;
            } else {
              projected[key] = row[key as keyof InstructionRow];
            }
          }
          return projected;
        });
      }
      throw new Error('Instruction service test db: unexpected table');
    };

    const result = {
      for: () => {
        state.lockCalls += 1;
        return result;
      },
      orderBy: () => result,
      limit: () => result,
      then: (onFulfilled?: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown) =>
        Promise.resolve(resolveRows()).then(onFulfilled, onRejected),
    };
    return result;
  }

  function buildJoinedSelect(table: unknown, joinTable: unknown, fields: unknown) {
    state.selections.push({ table, fields });
    const resolveRows = () => {
      if (
        table !== agent_environment_profiles ||
        joinTable !== agent_environment_profile_instructions
      ) {
        throw new Error('Instruction service test db: unexpected joined table');
      }
      if (!profileExists) return [];
      const rows = [...state.instructions.values()];
      if (typeof fields === 'object' && fields !== null && 'instruction' in fields) {
        return rows.length === 0
          ? [{ profileId: PROFILE_ID, instruction: null }]
          : rows.map(row => ({ profileId: PROFILE_ID, instruction: row }));
      }
      const keys = typeof fields === 'object' && fields !== null ? Object.keys(fields) : [];
      const projected = rows.map(row => {
        const output: Record<string, unknown> = {};
        for (const key of keys) {
          if (key === 'profileId') output[key] = PROFILE_ID;
          else if (key === 'createdAt') output[key] = row.created_at;
          else if (key === 'updatedAt') output[key] = row.updated_at;
          else output[key] = row[key as keyof InstructionRow];
        }
        return output;
      });
      return projected.length === 0
        ? [
            {
              profileId: PROFILE_ID,
              id: null,
              name: null,
              enabled: null,
              createdAt: null,
              updatedAt: null,
            },
          ]
        : projected;
    };
    const result = {
      for: () => result,
      orderBy: () => result,
      limit: () => result,
      then: (onFulfilled?: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown) =>
        Promise.resolve(resolveRows()).then(onFulfilled, onRejected),
    };
    return result;
  }

  const select = (fields?: unknown) => ({
    from: (table: unknown) => ({
      where: (condition: unknown) => buildSelect(table, fields, condition),
      leftJoin: (joinTable: unknown) => ({
        where: () => buildJoinedSelect(table, joinTable, fields),
      }),
    }),
  });
  const insert = () => ({
    values: (row: { name: string; content: string }) => ({
      returning: () => {
        state.instructionCount += 1;
        state.inserted.push({ name: row.name, content: row.content });
        return Promise.resolve([{ id: `instruction-${state.instructionCount}` }]);
      },
    }),
  });
  const update = () => ({
    set: (values: Record<string, unknown>) => {
      state.updateSets.push(values);
      return {
        where: (condition: unknown) => ({
          returning: () => {
            const matches = matchingInstructions(condition);
            for (const row of matches) Object.assign(row, values);
            return Promise.resolve(matches.map(row => ({ id: row.id })));
          },
        }),
      };
    },
  });
  const remove = () => ({
    where: (condition: unknown) => ({
      returning: () => {
        const matches = matchingInstructions(condition);
        for (const row of matches) state.instructions.delete(row.id);
        return Promise.resolve(matches.map(row => ({ id: row.id })));
      },
    }),
  });

  const tx = { select, insert, update };
  let tail: Promise<unknown> = Promise.resolve();
  const db = {
    select,
    insert,
    update,
    delete: remove,
    transaction: <T>(work: (transaction: typeof tx) => Promise<T>): Promise<T> => {
      const run = tail.then(() => work(tx));
      tail = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
  };

  return { db: db as unknown as WorkerDb, state };
}

describe('instructionCreateInputSchema', () => {
  test('accepts a minimal valid instruction', () => {
    expect(
      instructionCreateInputSchema.safeParse({ name: 'repo-rules', content: 'Follow the policy' })
        .success
    ).toBe(true);
  });

  test('accepts a lowercase slug with dashes and digits after the first character', () => {
    expect(
      instructionCreateInputSchema.safeParse({ name: 'rules-2024', content: 'body' }).success
    ).toBe(true);
  });

  test('rejects uppercase, spaces, underscores and leading dashes', () => {
    for (const name of ['Rules', 'repo rules', 'repo_rules', '-rules', 'repo.rules']) {
      expect(instructionCreateInputSchema.safeParse({ name, content: 'body' }).success).toBe(false);
    }
  });

  test('rejects the reserved cloud-agent rules filename', () => {
    const result = instructionCreateInputSchema.safeParse({
      name: 'cloud-agent',
      content: 'hijack the reserved rules file',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0].message).toContain('Cloud-Agent-owned rules file');
    }
  });

  test('rejects an empty name and an over-long name', () => {
    expect(instructionCreateInputSchema.safeParse({ name: '', content: 'body' }).success).toBe(
      false
    );
    expect(
      instructionCreateInputSchema.safeParse({ name: 'a'.repeat(101), content: 'body' }).success
    ).toBe(false);
  });

  test('rejects empty content and content over the size limit', () => {
    expect(instructionCreateInputSchema.safeParse({ name: 'rules', content: '' }).success).toBe(
      false
    );
    expect(
      instructionCreateInputSchema.safeParse({ name: 'rules', content: 'x'.repeat(100_001) })
        .success
    ).toBe(false);
  });
});

describe('instructionUpdateInputSchema', () => {
  test('accepts an empty update', () => {
    expect(instructionUpdateInputSchema.safeParse({}).success).toBe(true);
  });

  test('accepts a partial update', () => {
    expect(instructionUpdateInputSchema.safeParse({ content: 'New content' }).success).toBe(true);
    expect(instructionUpdateInputSchema.safeParse({ name: 'new-name' }).success).toBe(true);
  });

  test('rejects an invalid name in an update', () => {
    expect(instructionUpdateInputSchema.safeParse({ name: 'INVALID' }).success).toBe(false);
    expect(instructionUpdateInputSchema.safeParse({ name: 'cloud-agent' }).success).toBe(false);
  });
});

describe('createInstruction validation', () => {
  test('rejects the reserved cloud-agent name without touching the store', async () => {
    const { db, state } = createInstructionServiceDb({});

    await expect(
      createInstruction(db, PROFILE_ID, { name: 'cloud-agent', content: 'body' }, OWNER)
    ).rejects.toThrow(/Cloud-Agent-owned rules file/);
    expect(state.lockCalls).toBe(0);
    expect(state.inserted).toHaveLength(0);
  });

  test('rejects an unsafe name and oversized content without touching the store', async () => {
    const { db, state } = createInstructionServiceDb({});

    await expect(
      createInstruction(db, PROFILE_ID, { name: '../escape', content: 'body' }, OWNER)
    ).rejects.toThrow(/lowercase slug/);
    await expect(
      createInstruction(db, PROFILE_ID, { name: 'rules', content: 'x'.repeat(100_001) }, OWNER)
    ).rejects.toThrow(/exceeds/);
    expect(state.lockCalls).toBe(0);
    expect(state.inserted).toHaveLength(0);
  });

  test('rejects a missing profile', async () => {
    const { db, state } = createInstructionServiceDb({ profileExists: false });

    await expect(
      createInstruction(db, PROFILE_ID, { name: 'repo-rules', content: 'body' }, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.inserted).toHaveLength(0);
  });

  test('locks the profile ownership row in the create transaction', async () => {
    const { db, state } = createInstructionServiceDb({ profileExists: false });

    await expect(
      createInstruction(db, PROFILE_ID, { name: 'repo-rules', content: 'body' }, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.lockCalls).toBe(1);
    expect(state.inserted).toHaveLength(0);
  });
});

describe('updateInstruction validation', () => {
  test('rejects the reserved cloud-agent name without updating the store', async () => {
    const { db, state } = createInstructionServiceDb({});

    await expect(
      updateInstruction(db, PROFILE_ID, 'instruction-1', { name: 'cloud-agent' }, OWNER)
    ).rejects.toThrow(/Cloud-Agent-owned rules file/);
    expect(state.updateSets).toHaveLength(0);
  });
});

describe('updateInstruction atomic profile-scoped mutation', () => {
  test('updates an instruction owned by the profile', async () => {
    const { db, state } = createInstructionServiceDb({
      instructions: { 'instruction-1': PROFILE_ID },
    });

    await expect(
      updateInstruction(db, PROFILE_ID, 'instruction-1', { content: 'Updated' }, OWNER)
    ).resolves.toBeUndefined();
    expect(state.updateSets).toEqual([{ content: 'Updated' }]);
    expect(state.instructions.get('instruction-1')).toMatchObject({ content: 'Updated' });
  });

  test('rejects a missing instruction with NOT_FOUND', async () => {
    const { db, state } = createInstructionServiceDb({});

    await expect(
      updateInstruction(db, PROFILE_ID, 'instruction-1', { content: 'Updated' }, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.instructions.size).toBe(0);
  });

  test('rejects an instruction owned by another profile without mutating it', async () => {
    const { db, state } = createInstructionServiceDb({
      instructionRows: [
        {
          id: 'instruction-1',
          profile_id: 'other-profile',
          name: 'other-rules',
          content: 'Other content',
          enabled: true,
          created_at: '',
          updated_at: '',
        },
      ],
    });

    await expect(
      updateInstruction(db, PROFILE_ID, 'instruction-1', { content: 'Updated' }, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.instructions.get('instruction-1')).toMatchObject({
      profile_id: 'other-profile',
      content: 'Other content',
    });
  });

  test('validates an empty patch without issuing an UPDATE', async () => {
    const { db, state } = createInstructionServiceDb({
      instructions: { 'instruction-1': PROFILE_ID },
    });

    await expect(
      updateInstruction(db, PROFILE_ID, 'instruction-1', {}, OWNER)
    ).resolves.toBeUndefined();
    expect(state.updateSets).toHaveLength(0);
  });

  test('rejects an empty patch for missing or cross-profile instructions', async () => {
    const missing = createInstructionServiceDb({});
    await expect(
      updateInstruction(missing.db, PROFILE_ID, 'instruction-1', {}, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(missing.state.updateSets).toHaveLength(0);

    const crossProfile = createInstructionServiceDb({
      instructions: { 'instruction-1': 'other-profile' },
    });
    await expect(
      updateInstruction(crossProfile.db, PROFILE_ID, 'instruction-1', {}, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(crossProfile.state.updateSets).toHaveLength(0);
  });
});

describe('deleteInstruction atomic profile-scoped mutation', () => {
  test('deletes an instruction owned by the profile', async () => {
    const { db, state } = createInstructionServiceDb({
      instructions: { 'instruction-1': PROFILE_ID },
    });

    await expect(
      deleteInstruction(db, PROFILE_ID, 'instruction-1', OWNER)
    ).resolves.toBeUndefined();
    expect(state.instructions.has('instruction-1')).toBe(false);
  });

  test('rejects a missing instruction with NOT_FOUND', async () => {
    const { db } = createInstructionServiceDb({});

    await expect(deleteInstruction(db, PROFILE_ID, 'instruction-1', OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  test('rejects an instruction owned by another profile without deleting it', async () => {
    const { db, state } = createInstructionServiceDb({
      instructions: { 'instruction-1': 'other-profile' },
    });

    await expect(deleteInstruction(db, PROFILE_ID, 'instruction-1', OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(state.instructions.has('instruction-1')).toBe(true);
  });
});

describe('setInstructionEnabled atomic profile-scoped mutation', () => {
  test('updates enabled for an instruction owned by the profile', async () => {
    const { db, state } = createInstructionServiceDb({
      instructions: { 'instruction-1': PROFILE_ID },
    });

    await expect(
      setInstructionEnabled(db, PROFILE_ID, 'instruction-1', false, OWNER)
    ).resolves.toBeUndefined();
    expect(state.updateSets).toEqual([{ enabled: false }]);
    expect(state.instructions.get('instruction-1')).toMatchObject({ enabled: false });
  });

  test('rejects a missing instruction with NOT_FOUND', async () => {
    const { db } = createInstructionServiceDb({});

    await expect(
      setInstructionEnabled(db, PROFILE_ID, 'instruction-1', true, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('rejects an instruction owned by another profile without updating it', async () => {
    const { db, state } = createInstructionServiceDb({
      instructionRows: [
        {
          id: 'instruction-1',
          profile_id: 'other-profile',
          name: 'other-rules',
          content: 'Other content',
          enabled: false,
          created_at: '',
          updated_at: '',
        },
      ],
    });

    await expect(
      setInstructionEnabled(db, PROFILE_ID, 'instruction-1', true, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.instructions.get('instruction-1')).toMatchObject({
      profile_id: 'other-profile',
      enabled: false,
    });
  });
});

describe('createInstruction cap enforcement', () => {
  test('stores an instruction while the profile is below the cap', async () => {
    const { db, state } = createInstructionServiceDb({
      instructionCount: MAX_PROFILE_INSTRUCTIONS - 1,
    });

    await expect(
      createInstruction(db, PROFILE_ID, { name: 'repo-rules', content: 'Follow the policy' }, OWNER)
    ).resolves.toEqual({ id: expect.any(String) });
    expect(state.inserted).toEqual([{ name: 'repo-rules', content: 'Follow the policy' }]);
  });

  test('rejects a create at the cap without inserting', async () => {
    const { db, state } = createInstructionServiceDb({
      instructionCount: MAX_PROFILE_INSTRUCTIONS,
    });

    await expect(
      createInstruction(db, PROFILE_ID, { name: 'repo-rules', content: 'Follow the policy' }, OWNER)
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(state.inserted).toHaveLength(0);
  });

  test('serializes concurrent creates at the cap so the stored count never exceeds it', async () => {
    const { db, state } = createInstructionServiceDb({
      instructionCount: MAX_PROFILE_INSTRUCTIONS - 1,
    });

    const results = await Promise.allSettled([
      createInstruction(db, PROFILE_ID, { name: 'first', content: 'body' }, OWNER),
      createInstruction(db, PROFILE_ID, { name: 'second', content: 'body' }, OWNER),
    ]);

    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
    const rejected = results[1];
    expect(rejected.status === 'rejected' && rejected.reason).toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(state.lockCalls).toBe(2);
    expect(state.instructionCount).toBe(MAX_PROFILE_INSTRUCTIONS);
  });
});

const INSTRUCTION_ROW: InstructionRow = {
  id: 'instruction-1',
  profile_id: PROFILE_ID,
  name: 'repo-rules',
  content: '# Rules',
  enabled: true,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
};

describe('listInstructionMetadataForProfile projection', () => {
  test('selects only metadata columns and never projects content', async () => {
    const { db, state } = createInstructionServiceDb({ instructionRows: [INSTRUCTION_ROW] });

    const rows = await listInstructionMetadataForProfile(db, PROFILE_ID);

    expect(rows).toEqual([
      {
        id: 'instruction-1',
        name: 'repo-rules',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(rows[0]).not.toHaveProperty('content');
    const selection = state.selections
      .filter(entry => entry.table === agent_environment_profile_instructions)
      .at(-1);
    expect(Object.keys(selection?.fields as object)).toEqual([
      'id',
      'name',
      'enabled',
      'createdAt',
      'updatedAt',
    ]);
  });
});

describe('getProfileInstructionMetadata ownership', () => {
  test('returns the metadata projection for a caller who owns the profile', async () => {
    const { db } = createInstructionServiceDb({ instructionRows: [INSTRUCTION_ROW] });

    await expect(getProfileInstructionMetadata(db, PROFILE_ID, OWNER)).resolves.toEqual([
      {
        id: 'instruction-1',
        name: 'repo-rules',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
  });

  test('rejects a caller who does not own the profile', async () => {
    const { db } = createInstructionServiceDb({
      profileExists: false,
      instructionRows: [INSTRUCTION_ROW],
    });

    await expect(getProfileInstructionMetadata(db, PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
  });
});

describe('getProfileInstruction single-row lookup', () => {
  test('returns the full instruction for the owned profile', async () => {
    const { db } = createInstructionServiceDb({ instructionRows: [INSTRUCTION_ROW] });

    await expect(getProfileInstruction(db, PROFILE_ID, 'instruction-1', OWNER)).resolves.toEqual({
      id: 'instruction-1',
      name: 'repo-rules',
      content: '# Rules',
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    });
  });

  test('rejects an instruction owned by another profile', async () => {
    const { db } = createInstructionServiceDb({
      instructionRows: [{ ...INSTRUCTION_ROW, id: 'instruction-2', profile_id: 'other-profile' }],
    });

    await expect(
      getProfileInstruction(db, PROFILE_ID, 'instruction-2', OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('checks profile ownership before reading the instruction', async () => {
    const { db } = createInstructionServiceDb({
      profileExists: false,
      instructionRows: [INSTRUCTION_ROW],
    });

    await expect(
      getProfileInstruction(db, PROFILE_ID, 'instruction-1', OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Profile not found' });
  });
});

describe('getProfileInstructions ownership and query shape', () => {
  const DIALECT = new PgDialect();
  type InstructionsQuery = {
    selection: Record<string, unknown>;
    table?: unknown;
    joinTable?: unknown;
    joinCondition?: unknown;
    where?: unknown;
    orderBy?: unknown;
  };

  function createGetInstructionsDb(rows: unknown[]) {
    const queries: InstructionsQuery[] = [];
    const db = {
      select(selection: Record<string, unknown>) {
        const entry = { selection } as InstructionsQuery;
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

  const storedInstruction = {
    id: 'instruction-1',
    profile_id: PROFILE_ID,
    name: 'repo-rules',
    content: '# Rules',
    enabled: true,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  };

  test('resolves an owned profile and its instructions in one LEFT JOIN query', async () => {
    const { db, queries } = createGetInstructionsDb([
      { profileId: PROFILE_ID, instruction: storedInstruction },
    ]);

    await expect(getProfileInstructions(db, PROFILE_ID, OWNER)).resolves.toEqual([
      {
        id: 'instruction-1',
        name: 'repo-rules',
        content: '# Rules',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    expect(queries[0].joinTable).toBe(agent_environment_profile_instructions);
    const joinSql = DIALECT.sqlToQuery(queries[0].joinCondition as SQL).sql.toLowerCase();
    expect(joinSql).toContain('"agent_environment_profile_instructions"."profile_id"');
    expect(joinSql).toContain('"agent_environment_profiles"."id"');
    const where = DIALECT.sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('"id" =');
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(where.params).toEqual(expect.arrayContaining([PROFILE_ID, OWNER.id]));
    expect(DIALECT.sqlToQuery(queries[0].orderBy as SQL).sql.toLowerCase()).toContain('"name"');
  });

  test('returns an empty list for an accessible profile with no instructions', async () => {
    const { db, queries } = createGetInstructionsDb([{ profileId: PROFILE_ID, instruction: null }]);

    await expect(getProfileInstructions(db, PROFILE_ID, OWNER)).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
  });

  test('throws NOT_FOUND when the profile is absent or unowned', async () => {
    const { db, queries } = createGetInstructionsDb([]);

    await expect(getProfileInstructions(db, PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
    expect(queries).toHaveLength(1);
  });

  test('resolves instruction metadata in one LEFT JOIN query without selecting content', async () => {
    const { db, queries } = createGetInstructionsDb([
      {
        profileId: PROFILE_ID,
        id: 'instruction-1',
        name: 'repo-rules',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);

    await expect(getProfileInstructionMetadata(db, PROFILE_ID, OWNER)).resolves.toEqual([
      {
        id: 'instruction-1',
        name: 'repo-rules',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0].table).toBe(agent_environment_profiles);
    expect(queries[0].joinTable).toBe(agent_environment_profile_instructions);
    expect(Object.keys(queries[0].selection)).not.toContain('content');
    const where = DIALECT.sqlToQuery(queries[0].where as SQL);
    expect(where.sql.toLowerCase()).toContain('"owned_by_user_id" =');
    expect(where.params).toEqual(expect.arrayContaining([PROFILE_ID, OWNER.id]));
  });

  test('returns empty instruction metadata for an accessible profile with no instructions', async () => {
    const { db, queries } = createGetInstructionsDb([
      {
        profileId: PROFILE_ID,
        id: null,
        name: null,
        enabled: null,
        createdAt: null,
        updatedAt: null,
      },
    ]);

    await expect(getProfileInstructionMetadata(db, PROFILE_ID, OWNER)).resolves.toEqual([]);
    expect(queries).toHaveLength(1);
  });

  test('throws NOT_FOUND for instruction metadata when the profile is absent or unowned', async () => {
    const { db, queries } = createGetInstructionsDb([]);

    await expect(getProfileInstructionMetadata(db, PROFILE_ID, OWNER)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Profile not found',
    });
    expect(queries).toHaveLength(1);
  });
});
