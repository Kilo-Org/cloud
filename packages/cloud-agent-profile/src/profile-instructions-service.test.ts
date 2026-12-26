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
  createInstruction,
  updateInstruction,
  deleteInstruction,
  setInstructionEnabled,
  listInstructionMetadataForProfile,
  getProfileInstructionMetadata,
  getProfileInstruction,
} from './profile-instructions-service';
import type { ProfileOwner } from './types';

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
  if (typeof value !== 'object' || value === null) return false;
  const chunk = value as { name?: unknown; dataType?: unknown; columnType?: unknown };
  return (
    typeof chunk.name === 'string' &&
    typeof chunk.dataType === 'string' &&
    typeof chunk.columnType === 'string'
  );
}

function isParamChunk(value: unknown): value is { value: unknown } {
  if (typeof value !== 'object' || value === null || !('value' in value)) return false;
  return 'encoder' in value || typeof (value as { value?: unknown }).value === 'string';
}

function collectPredicates(node: unknown, pairs: Array<[string, unknown]>): void {
  if (typeof node !== 'object' || node === null) return;
  const chunks = (node as { queryChunks?: unknown }).queryChunks;
  if (!Array.isArray(chunks)) return;
  let column: string | undefined;
  for (const chunk of chunks) {
    if (isColumnChunk(chunk)) {
      column = chunk.name;
      continue;
    }
    if (isParamChunk(chunk)) {
      if (column) pairs.push([column, chunk.value]);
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
  instructionFields?: Record<string, Partial<InstructionRow>>;
}) {
  const profileExists = options.profileExists ?? true;
  const state = {
    instructionCount: options.instructionCount ?? 0,
    inserted: [] as Array<{ name: string; content: string }>,
    lockCalls: 0,
    updateSets: [] as Array<Record<string, unknown>>,
    instructionSelects: [] as string[][],
    instructions: new Map<string, InstructionRow>(
      Object.entries(options.instructions ?? {}).map(([id, profileId]) => [
        id,
        {
          id,
          profile_id: profileId,
          name: `instruction-${id}`,
          content: `content-${id}`,
          enabled: true,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-02T00:00:00.000Z',
          ...options.instructionFields?.[id],
        },
      ])
    ),
  };

  function matchingInstructions(condition: unknown): InstructionRow[] {
    const predicates: Array<[string, unknown]> = [];
    collectPredicates(condition, predicates);
    return [...state.instructions.values()].filter(row =>
      predicates.every(([column, value]) => row[column] === value)
    );
  }

  function projectFields(row: InstructionRow, fields: Record<string, unknown>) {
    const projected: Record<string, unknown> = {};
    for (const [key, column] of Object.entries(fields)) {
      const columnName = isColumnChunk(column) ? column.name : key;
      projected[key] = row[columnName];
    }
    return projected;
  }

  function buildSelect(table: unknown, fields: unknown, condition: unknown) {
    const resolveRows = () => {
      if (table === agent_environment_profiles) {
        return profileExists ? [{ id: PROFILE_ID }] : [];
      }
      if (table === agent_environment_profile_instructions) {
        if (typeof fields === 'object' && fields !== null && 'n' in fields) {
          return [{ n: state.instructionCount }];
        }
        const rows = matchingInstructions(condition);
        if (typeof fields === 'object' && fields !== null) {
          state.instructionSelects.push(Object.keys(fields));
          return rows.map(row => projectFields(row, fields as Record<string, unknown>));
        }
        return rows;
      }
      throw new Error('Instruction service test db: unexpected table');
    };

    const result = {
      for: () => {
        state.lockCalls += 1;
        return result;
      },
      limit: () => result,
      orderBy: () => result,
      then: (onFulfilled?: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown) =>
        Promise.resolve(resolveRows()).then(onFulfilled, onRejected),
    };
    return result;
  }

  const select = (fields?: unknown) => ({
    from: (table: unknown) => ({
      where: (condition: unknown) => buildSelect(table, fields, condition),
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
      instructions: { 'instruction-1': 'other-profile' },
    });

    await expect(
      updateInstruction(db, PROFILE_ID, 'instruction-1', { content: 'Updated' }, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.instructions.get('instruction-1')).toMatchObject({
      profile_id: 'other-profile',
      content: 'content-instruction-1',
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
      instructions: { 'instruction-1': 'other-profile' },
    });

    await expect(
      setInstructionEnabled(db, PROFILE_ID, 'instruction-1', true, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.instructions.get('instruction-1')?.enabled).toBe(true);
  });
});

describe('instruction metadata and single-instruction reads', () => {
  const DETAILS = {
    content: '# Detailed rules',
    enabled: false,
    created_at: '2026-02-01T00:00:00.000Z',
    updated_at: '2026-02-02T00:00:00.000Z',
  };

  test('listInstructionMetadataForProfile projects metadata columns and never selects content', async () => {
    const { db, state } = createInstructionServiceDb({
      instructions: { 'instruction-1': PROFILE_ID },
      instructionFields: { 'instruction-1': { name: 'repo-rules', ...DETAILS } },
    });

    const rows = await listInstructionMetadataForProfile(db, PROFILE_ID);

    expect(rows).toEqual([
      {
        id: 'instruction-1',
        name: 'repo-rules',
        enabled: false,
        createdAt: DETAILS.created_at,
        updatedAt: DETAILS.updated_at,
      },
    ]);
    expect(rows[0]).not.toHaveProperty('content');
    expect(state.instructionSelects.at(-1)).toEqual([
      'id',
      'name',
      'enabled',
      'created_at',
      'updated_at',
    ]);
    expect(state.instructionSelects.at(-1)).not.toContain('content');
  });

  test('getProfileInstructionMetadata verifies ownership before reading metadata', async () => {
    const missingProfile = createInstructionServiceDb({ profileExists: false });
    await expect(
      getProfileInstructionMetadata(missingProfile.db, PROFILE_ID, OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(missingProfile.state.instructionSelects).toEqual([]);

    const owned = createInstructionServiceDb({
      instructions: { 'instruction-1': PROFILE_ID },
      instructionFields: { 'instruction-1': { name: 'repo-rules', ...DETAILS } },
    });
    await expect(getProfileInstructionMetadata(owned.db, PROFILE_ID, OWNER)).resolves.toEqual([
      {
        id: 'instruction-1',
        name: 'repo-rules',
        enabled: false,
        createdAt: DETAILS.created_at,
        updatedAt: DETAILS.updated_at,
      },
    ]);
  });

  test('getProfileInstruction returns full content for an instruction owned by the profile', async () => {
    const { db } = createInstructionServiceDb({
      instructions: { 'instruction-1': PROFILE_ID },
      instructionFields: { 'instruction-1': { name: 'repo-rules', ...DETAILS } },
    });

    await expect(getProfileInstruction(db, PROFILE_ID, 'instruction-1', OWNER)).resolves.toEqual({
      id: 'instruction-1',
      name: 'repo-rules',
      content: DETAILS.content,
      enabled: false,
      createdAt: DETAILS.created_at,
      updatedAt: DETAILS.updated_at,
    });
  });

  test('getProfileInstruction scopes the lookup to the profile and enforces ownership', async () => {
    const crossProfile = createInstructionServiceDb({
      instructions: { 'instruction-1': 'other-profile' },
    });
    await expect(
      getProfileInstruction(crossProfile.db, PROFILE_ID, 'instruction-1', OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const missingProfile = createInstructionServiceDb({
      profileExists: false,
      instructions: { 'instruction-1': PROFILE_ID },
    });
    await expect(
      getProfileInstruction(missingProfile.db, PROFILE_ID, 'instruction-1', OWNER)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(missingProfile.state.instructionSelects).toEqual([]);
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
