import { describe, expect, test } from 'vitest';
import type { WorkerDb } from '@kilocode/db';
import { SKILL_SOURCE_TYPES } from '@kilocode/db/schema-types';
import {
  agent_environment_profile_agents,
  agent_environment_profile_instructions,
  agent_environment_profile_kilo_commands,
  agent_environment_profile_skills,
  agent_environment_profiles,
} from '@kilocode/db/schema';
import {
  MAX_IMPORT_DIFF_CHANGES,
  MAX_IMPORT_DIFF_DEPTH,
  MAX_IMPORT_DIFF_PATH_LENGTH,
} from './import/limits';
import { MAX_IMPORT_INSTRUCTIONS } from './import/instructions';
import type { ParsedLocalConfig } from './import/types';
import {
  applyImport,
  collectFieldChanges,
  configImportPreviewSchema,
  postImportSkillSchema,
  type ConfigImportPreview,
  type ImportFieldChange,
} from './profile-import-service';
import type { ProfileOwner } from './types';

function diff(before: unknown, after: unknown): ImportFieldChange[] {
  const changes: ImportFieldChange[] = [];
  collectFieldChanges(before, after, '', changes);
  return changes;
}

function nest(depth: number, leaf: unknown): unknown {
  let value = leaf;
  for (let index = 0; index < depth; index += 1) {
    value = { nested: value };
  }
  return { root: value };
}

describe('collectFieldChanges', () => {
  test('returns exact field-level diffs for normal profile items', () => {
    const before = {
      name: 'Reviewer',
      config: {
        description: 'Old',
        options: { nested: { count: 1 }, list: [1, 2] },
      },
    };
    const after = {
      name: 'Reviewer',
      config: {
        description: 'New',
        options: { nested: { count: 2 }, list: [1, 3] },
      },
    };

    expect(diff(before, after)).toEqual([
      { field: 'config.description', before: 'Old', after: 'New' },
      { field: 'config.options.nested.count', before: 1, after: 2 },
      { field: 'config.options.list', before: [1, 2], after: [1, 3] },
    ]);
    expect(diff(before, structuredClone(before))).toEqual([]);
  });

  test('bounds depth for deeply nested objects without overflowing the stack', () => {
    const depth = 20_000;
    const changes = diff(nest(depth, { leaf: 1 }), nest(depth, { leaf: 2 }));

    expect(changes.length).toBeGreaterThan(0);
    expect(changes.length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_CHANGES);
    for (const change of changes) {
      expect(change.field.length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_PATH_LENGTH);
      expect(change.field.split('.').length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_DEPTH);
    }
  });

  test('caps total emitted changes for wide objects', () => {
    const before = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, index) => [`key_${index}`, `before_${index}`])
    );
    const after = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, index) => [`key_${index}`, `after_${index}`])
    );

    const changes = diff(before, after);
    expect(changes).toHaveLength(MAX_IMPORT_DIFF_CHANGES);
  });

  test('caps long field paths and still reports the change', () => {
    const longKey = 'k'.repeat(MAX_IMPORT_DIFF_PATH_LENGTH + 500);
    const changes = diff({ [longKey]: 'before' }, { [longKey]: 'after' });

    expect(changes).toHaveLength(1);
    expect(changes[0].field.length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_PATH_LENGTH);
    expect(changes[0].before).toBe('before');
    expect(changes[0].after).toBe('after');
  });

  test('keeps truncated field names distinct for long sibling keys', () => {
    const prefix = 'k'.repeat(MAX_IMPORT_DIFF_PATH_LENGTH + 50);
    const before = { [`${prefix}a`]: 'before-a', [`${prefix}b`]: 'before-b' };
    const after = { [`${prefix}a`]: 'after-a', [`${prefix}b`]: 'after-b' };

    const changes = diff(before, after);
    const fields = changes.map(change => change.field);

    expect(changes).toHaveLength(2);
    expect(new Set(fields).size).toBe(2);
    for (const field of fields) {
      expect(field.length).toBeLessThanOrEqual(MAX_IMPORT_DIFF_PATH_LENGTH);
      expect(field).toContain('…');
    }
  });

  test('stops descending when a field path reaches the length limit', () => {
    const parentKey = 'p'.repeat(MAX_IMPORT_DIFF_PATH_LENGTH - 2);
    const before = { [parentKey]: { b: { first: 1, second: 2 } } };
    const after = { [parentKey]: { b: { first: 3, second: 4 } } };

    const changes = diff(before, after);

    expect(changes).toHaveLength(1);
    expect(changes[0].field).toBe(`${parentKey}.b`);
    expect(changes[0].field.length).toBe(MAX_IMPORT_DIFF_PATH_LENGTH);
    expect(changes[0].before).toEqual({ first: 1, second: 2 });
    expect(changes[0].after).toEqual({ first: 3, second: 4 });
  });

  test('ignores deeply nested identical objects without emitting changes', () => {
    const before = nest(20_000, { leaf: 'same' });
    const after = nest(20_000, { leaf: 'same' });
    expect(diff(before, after)).toEqual([]);
  });
});

describe('configImportPreviewSchema', () => {
  test('preserves companion files and marketplace state on skill previews', () => {
    const preview: ConfigImportPreview = {
      agents: { added: [], changed: [] },
      commands: { added: [], changed: [] },
      skills: {
        added: [
          {
            id: 'deploy',
            item: {
              name: 'deploy',
              description: 'Deploy services',
              rawMarkdown: '# Deploy',
              files: { 'scripts/run.sh': '#!/bin/sh\necho deploy' },
              enabled: true,
              sourceType: 'custom',
              sourceUrl: null,
            },
          },
        ],
        changed: [
          {
            id: 'review',
            before: {
              name: 'review',
              description: 'Old review',
              rawMarkdown: '# Review',
              files: { 'docs/checklist.md': '- check' },
              enabled: false,
              sourceType: 'marketplace',
              sourceUrl: 'https://marketplace.example/skills/review',
            },
            after: {
              name: 'review',
              description: 'New review',
              rawMarkdown: '# Review',
              files: {},
              enabled: true,
              sourceType: 'custom',
              sourceUrl: null,
            },
            changes: [
              { field: 'description', before: 'Old review', after: 'New review' },
              { field: 'sourceType', before: 'marketplace', after: 'custom' },
            ],
          },
        ],
      },
      instructions: { added: [], changed: [] },
      issues: [],
    };

    const parsed = configImportPreviewSchema.parse(preview);

    expect(parsed).toEqual(preview);
    expect(parsed.skills.added[0].item.files).toEqual({
      'scripts/run.sh': '#!/bin/sh\necho deploy',
    });
    expect(parsed.skills.changed[0].before.sourceType).toBe('marketplace');
  });

  test('derives post-import skill source types from the canonical tuple', () => {
    expect(postImportSkillSchema.shape.sourceType.options).toEqual([...SKILL_SOURCE_TYPES]);

    for (const sourceType of ['marketplace', 'custom', 'skills-sh']) {
      expect(
        postImportSkillSchema.safeParse({
          name: 'deploy',
          description: null,
          rawMarkdown: '# Deploy',
          files: {},
          enabled: true,
          sourceType,
          sourceUrl: null,
        }).success
      ).toBe(true);
    }
    expect(
      postImportSkillSchema.safeParse({
        name: 'deploy',
        description: null,
        rawMarkdown: '# Deploy',
        files: {},
        enabled: true,
        sourceType: 'unknown',
        sourceUrl: null,
      }).success
    ).toBe(false);
  });
});

const IMPORT_OWNER: ProfileOwner = { type: 'user', id: 'user_test' };
const IMPORT_PROFILE_ID = '11111111-1111-4111-8111-111111111111';

function equalitiesOf(condition: unknown): ReadonlyArray<{ column: string; value: unknown }> {
  const equalities: Array<{ column: string; value: unknown }> = [];

  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null || !('queryChunks' in node)) return;
    const chunks = (node as { queryChunks?: unknown }).queryChunks;
    if (!Array.isArray(chunks)) return;

    let column: string | null = null;
    let value: unknown;
    let hasValue = false;

    for (const chunk of chunks) {
      if (
        typeof chunk === 'object' &&
        chunk !== null &&
        'name' in chunk &&
        typeof chunk.name === 'string' &&
        'table' in chunk
      ) {
        column = chunk.name;
      } else if (
        typeof chunk === 'object' &&
        chunk !== null &&
        'value' in chunk &&
        'encoder' in chunk
      ) {
        value = chunk.value;
        hasValue = true;
      }
      visit(chunk);
    }

    if (column !== null && hasValue) equalities.push({ column, value });
  };

  visit(condition);
  return equalities;
}

function createImportDb(
  options: {
    profileExists?: boolean;
    profileOwner?: ProfileOwner;
    maxSortOrder?: number | null;
  } = {}
) {
  const profileOwner = options.profileOwner ?? IMPORT_OWNER;
  const profileRow = {
    id: IMPORT_PROFILE_ID,
    owned_by_user_id: profileOwner.type === 'user' ? profileOwner.id : null,
    owned_by_organization_id: profileOwner.type === 'organization' ? profileOwner.id : null,
  };
  const state = {
    transactionCalls: 0,
    lockCalls: 0,
    selectsInsideTransaction: 0,
    selectsOutsideTransaction: 0,
    queriedTablesInsideTransaction: [] as unknown[],
    inserts: [] as Array<{
      table: unknown;
      rows: Array<Record<string, unknown>>;
      config: { set: Record<string, unknown> };
    }>,
  };
  let inTransaction = false;

  const tx = {
    select(fields?: Record<string, unknown>) {
      if (inTransaction) state.selectsInsideTransaction += 1;
      else state.selectsOutsideTransaction += 1;
      let table: unknown;
      let condition: unknown;
      function resolveRows() {
        if (table === agent_environment_profiles) {
          if (options.profileExists === false) return [];
          const matches = equalitiesOf(condition).every(
            ({ column, value }) => profileRow[column as keyof typeof profileRow] === value
          );
          return matches ? [profileRow] : [];
        }
        if (fields && 'lastSortOrder' in fields) {
          return [{ lastSortOrder: options.maxSortOrder ?? null }];
        }
        return [];
      }
      const result = {
        from(nextTable: unknown) {
          table = nextTable;
          if (inTransaction) state.queriedTablesInsideTransaction.push(nextTable);
          return result;
        },
        where: (nextCondition: unknown) => {
          condition = nextCondition;
          return result;
        },
        limit: () => result,
        for: () => {
          state.lockCalls += 1;
          return result;
        },
        then: (
          onFulfilled?: (value: unknown) => unknown,
          onRejected?: (error: unknown) => unknown
        ) => Promise.resolve(resolveRows()).then(onFulfilled, onRejected),
      };
      return result;
    },
    insert(table: unknown) {
      return {
        values(rows: Array<Record<string, unknown>>) {
          return {
            onConflictDoUpdate(config: { set: Record<string, unknown> }) {
              state.inserts.push({ table, rows, config });
              return Promise.resolve();
            },
          };
        },
      };
    },
  };

  const db = {
    transaction: async <T>(work: (transaction: typeof tx) => Promise<T>): Promise<T> => {
      state.transactionCalls += 1;
      inTransaction = true;
      try {
        return await work(tx);
      } finally {
        inTransaction = false;
      }
    },
  } as unknown as WorkerDb;

  return { db, state };
}

function parsedImport(overrides: Partial<ParsedLocalConfig> = {}): ParsedLocalConfig {
  return {
    agents: [],
    commands: [],
    skills: [],
    instructions: [],
    ...overrides,
  };
}

describe('applyImport transactional ownership', () => {
  test('locks ownership inside the transaction and upserts commands in archive order', async () => {
    const { db, state } = createImportDb({ maxSortOrder: 3 });

    await applyImport(
      db,
      IMPORT_PROFILE_ID,
      parsedImport({
        commands: [
          { name: 'second', template: 'Second' },
          { name: 'first', template: 'First' },
        ],
      }),
      IMPORT_OWNER
    );

    expect(state.transactionCalls).toBe(1);
    expect(state.selectsOutsideTransaction).toBe(0);
    expect(state.lockCalls).toBe(1);
    expect(new Set(state.queriedTablesInsideTransaction)).toEqual(
      new Set([agent_environment_profiles, agent_environment_profile_kilo_commands])
    );
    const commandInsert = state.inserts.find(
      insert => insert.table === agent_environment_profile_kilo_commands
    );
    expect(commandInsert?.rows.map(row => [row.name, row.sort_order])).toEqual([
      ['second', 4],
      ['first', 5],
    ]);
    expect(commandInsert?.config.set).not.toHaveProperty('sort_order');
  });

  test('rejects a missing profile before cap checks or writes', async () => {
    const { db, state } = createImportDb({ profileExists: false });

    await expect(
      applyImport(
        db,
        IMPORT_PROFILE_ID,
        parsedImport({ commands: [{ name: 'deploy', template: 'Deploy' }] }),
        IMPORT_OWNER
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Profile not found' });
    expect(state.transactionCalls).toBe(1);
    expect(state.selectsOutsideTransaction).toBe(0);
    expect(state.selectsInsideTransaction).toBe(1);
    expect(state.lockCalls).toBe(1);
    expect(state.inserts).toHaveLength(0);
  });

  test('rejects a profile owned by another user before cap checks or writes', async () => {
    const { db, state } = createImportDb({
      profileOwner: { type: 'user', id: 'user_other' },
    });

    await expect(
      applyImport(
        db,
        IMPORT_PROFILE_ID,
        parsedImport({ commands: [{ name: 'deploy', template: 'Deploy' }] }),
        IMPORT_OWNER
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Profile not found' });
    expect(state.lockCalls).toBe(1);
    expect(state.inserts).toHaveLength(0);
  });

  test('rejects a profile owned by another organization before cap checks or writes', async () => {
    const organization = { type: 'organization' as const, id: 'org_test' };
    const { db, state } = createImportDb({ profileOwner: organization });

    await expect(
      applyImport(
        db,
        IMPORT_PROFILE_ID,
        parsedImport({ commands: [{ name: 'deploy', template: 'Deploy' }] }),
        { type: 'organization', id: 'org_other' }
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Profile not found' });
    expect(state.lockCalls).toBe(1);
    expect(state.inserts).toHaveLength(0);
  });

  test('queries no stored identities for categories absent from the payload', async () => {
    const { db, state } = createImportDb();

    await applyImport(db, IMPORT_PROFILE_ID, parsedImport(), IMPORT_OWNER);

    expect(state.selectsInsideTransaction).toBe(1);
    expect(state.queriedTablesInsideTransaction).toEqual([agent_environment_profiles]);
    expect(state.inserts).toHaveLength(0);
  });

  test('rejects an import over the cap without writing any category', async () => {
    const { db, state } = createImportDb();

    await expect(
      applyImport(
        db,
        IMPORT_PROFILE_ID,
        parsedImport({
          instructions: Array.from({ length: MAX_IMPORT_INSTRUCTIONS + 1 }, (_, index) => ({
            name: `rules-${index}`,
            content: 'body',
          })),
        }),
        IMPORT_OWNER
      )
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(state.lockCalls).toBe(1);
    expect(state.inserts).toHaveLength(0);
  });

  test('queries only the categories present in a partial import', async () => {
    const { db, state } = createImportDb();

    await applyImport(
      db,
      IMPORT_PROFILE_ID,
      parsedImport({
        commands: [{ name: 'deploy', template: 'Deploy' }],
        instructions: [{ name: 'rules', content: 'body' }],
      }),
      IMPORT_OWNER
    );

    expect(new Set(state.queriedTablesInsideTransaction)).toEqual(
      new Set([
        agent_environment_profiles,
        agent_environment_profile_kilo_commands,
        agent_environment_profile_instructions,
      ])
    );
    expect(state.queriedTablesInsideTransaction).not.toContain(agent_environment_profile_agents);
    expect(state.queriedTablesInsideTransaction).not.toContain(agent_environment_profile_skills);
  });
});
