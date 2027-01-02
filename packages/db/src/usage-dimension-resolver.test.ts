import { beforeEach, describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  GATEWAY_HEADER_VALUE_MAX_LENGTH,
  USAGE_DIMENSION_MAX_LENGTH,
} from '@kilocode/usage-contracts';
import { usage_model, usage_session } from './schema';
import {
  clearUsageDimensionCacheForTests,
  resolveUsageDimensions,
  usageV2DimensionValues,
  type UsageDimensionValues,
} from './usage-dimension-resolver';

const dialect = new PgDialect();

type ResolvedRow = { kind: string; key: string };
type SelectCall = { source: SQL; sql: string; params: unknown[] };
type InsertCall = { table: unknown; values: unknown[]; conflictDoNothing: boolean };

function fakeExecutor(options: { selectResults: ResolvedRow[][]; insertResults?: string[][] }) {
  const selectCalls: SelectCall[] = [];
  const insertCalls: InsertCall[] = [];
  let selectIndex = 0;
  let insertIndex = 0;
  const executor = {
    select: () => ({
      from: async (source: SQL) => {
        const compiled = dialect.sqlToQuery(source);
        selectCalls.push({ source, sql: compiled.sql, params: compiled.params });
        return options.selectResults[selectIndex++] ?? [];
      },
    }),
    insert: (table: unknown) => {
      const call: InsertCall = { table, values: [], conflictDoNothing: false };
      insertCalls.push(call);
      const builder = {
        values: (values: unknown[]) => {
          call.values = values;
          return builder;
        },
        onConflictDoNothing: () => {
          call.conflictDoNothing = true;
          return builder;
        },
        returning: async () => {
          const values = options.insertResults?.[insertIndex++] ?? [];
          return values.map(value => ({ value }));
        },
      };
      return builder;
    },
  };
  return {
    executor: executor as unknown as Parameters<typeof resolveUsageDimensions>[0],
    selectCalls,
    insertCalls,
  };
}

async function resolve(
  executor: Parameters<typeof resolveUsageDimensions>[0],
  values: UsageDimensionValues,
  usageId?: string
) {
  await resolveUsageDimensions(executor, values, usageId ? { usageId } : {});
}

beforeEach(() => {
  clearUsageDimensionCacheForTests();
});

describe('resolveUsageDimensions', () => {
  it('reads existing keys without inserting or locking any dictionary row', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [[{ kind: 'http_user_agent', key: 'existing-agent' }]],
    });
    await resolve(executor, { http_user_agent: ['existing-agent'] });
    expect(selectCalls).toHaveLength(1);
    expect(selectCalls[0].sql).toContain('"http_user_agent"');
    expect(selectCalls[0].sql).not.toContain('DO UPDATE');
    expect(selectCalls[0].params).toContainEqual(['existing-agent']);
    expect(insertCalls).toHaveLength(0);
  });

  it('inserts missing keys with ON CONFLICT DO NOTHING and falls back to a fresh SELECT after a concurrent insert', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [[], [{ kind: 'usage_model', key: 'concurrent-model' }]],
      insertResults: [[]],
    });
    await resolve(executor, { usage_model: ['concurrent-model'] });
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].table).toBe(usage_model);
    expect(insertCalls[0].values).toEqual([{ usage_model: 'concurrent-model' }]);
    expect(insertCalls[0].conflictDoNothing).toBe(true);
    expect(selectCalls).toHaveLength(2);
    expect(selectCalls[1].sql).toContain('"usage_model"');
    expect(selectCalls[1].params).toContainEqual(['concurrent-model']);
  });

  it('accepts keys returned by the insert when no concurrent writer won', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [[]],
      insertResults: [['new-model']],
    });
    await resolve(executor, { usage_model: ['new-model'] });
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].conflictDoNothing).toBe(true);
    expect(selectCalls).toHaveLength(1);
  });

  it('re-queries only the still-missing key after a partial conflict-safe insert and caches all resolved keys', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [
        [{ kind: 'usage_model', key: 'a-existing' }],
        [{ kind: 'usage_model', key: 'c-concurrent' }],
      ],
      insertResults: [['b-inserted']],
    });
    await resolve(executor, { usage_model: ['c-concurrent', 'b-inserted', 'a-existing'] });
    expect(selectCalls).toHaveLength(2);
    expect(selectCalls[0].params).toContainEqual(['a-existing', 'b-inserted', 'c-concurrent']);
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].values).toEqual([
      { usage_model: 'b-inserted' },
      { usage_model: 'c-concurrent' },
    ]);
    expect(selectCalls[1].params).toContainEqual(['c-concurrent']);
    expect(selectCalls[1].params).not.toContainEqual(['b-inserted']);
    expect(selectCalls[1].params).not.toContainEqual(['a-existing']);

    await resolve(executor, { usage_model: ['c-concurrent', 'b-inserted', 'a-existing'] });
    expect(selectCalls).toHaveLength(2);
    expect(insertCalls).toHaveLength(1);
  });

  it('does not insert dimensions for an already-recorded usage id', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [[{ kind: 'usage_exists', key: '1' }]],
    });
    await resolve(executor, { http_user_agent: ['new-agent'] }, 'usage-id');
    expect(selectCalls).toHaveLength(1);
    expect(selectCalls[0].sql).toContain('microdollar_usage');
    expect(insertCalls).toHaveLength(0);
  });

  it('throws when a key remains unresolved after the fallback SELECT', async () => {
    const { executor } = fakeExecutor({
      selectResults: [[], []],
      insertResults: [[]],
    });
    await expect(resolve(executor, { usage_model: ['missing-model'] })).rejects.toThrow(
      'Usage dimension lookup resolution failed'
    );
  });

  it('canonicalizes v2 keys exactly like the SQL dictionary expressions', async () => {
    const longModel = '🌍'.repeat(USAGE_DIMENSION_MAX_LENGTH) + 'tail';
    const canonicalModel = '🌍'.repeat(USAGE_DIMENSION_MAX_LENGTH);
    const longSession = '🪐'.repeat(GATEWAY_HEADER_VALUE_MAX_LENGTH) + 'tail';
    const canonicalSession = '🪐'.repeat(GATEWAY_HEADER_VALUE_MAX_LENGTH);
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [[], []],
      insertResults: [[canonicalModel], [canonicalSession]],
    });
    await resolve(
      executor,
      usageV2DimensionValues([
        {
          model: longModel,
          requested_model: longModel,
          session_id: longSession,
          parent_session_id: '',
        },
      ])
    );
    expect(insertCalls.map(call => call.table)).toEqual([usage_model, usage_session]);
    expect(insertCalls[0].values).toEqual([{ usage_model: canonicalModel }]);
    expect(insertCalls[1].values).toEqual([{ session_id: canonicalSession }]);
    expect(selectCalls[0].params).toContainEqual([canonicalModel]);
    expect(selectCalls[0].params).toContainEqual([canonicalSession]);
  });

  it('canonicalizes lone UTF-16 surrogates to U+FFFD like PostgreSQL UTF-8 encoding', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [[{ kind: 'http_user_agent', key: 'x\ufffd' }]],
    });
    await resolve(executor, { http_user_agent: ['x\ud83d'] });
    expect(selectCalls).toHaveLength(1);
    expect(selectCalls[0].params).toContainEqual(['x\ufffd']);
    expect(selectCalls[0].params).not.toContainEqual(['x\ud83d']);
    expect(insertCalls).toHaveLength(0);
  });

  it('remembers resolved keys so warm writes skip the dictionary round trip', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [[{ kind: 'http_user_agent', key: 'cached-agent' }]],
    });
    await resolve(executor, { http_user_agent: ['cached-agent'] });
    expect(selectCalls).toHaveLength(1);
    await resolve(executor, { http_user_agent: ['cached-agent'] });
    expect(selectCalls).toHaveLength(1);
    expect(insertCalls).toHaveLength(0);
  });

  it('does not cache keys resolved from the initial SELECT when remember is false', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [
        [{ kind: 'http_user_agent', key: 'read-only-agent' }],
        [{ kind: 'http_user_agent', key: 'read-only-agent' }],
      ],
    });
    await resolveUsageDimensions(
      executor,
      { http_user_agent: ['read-only-agent'] },
      { remember: false }
    );
    expect(selectCalls).toHaveLength(1);
    await resolveUsageDimensions(executor, { http_user_agent: ['read-only-agent'] });
    expect(selectCalls).toHaveLength(2);
    expect(insertCalls).toHaveLength(0);
  });

  it('does not cache keys returned by INSERT when remember is false', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [[], []],
      insertResults: [['uncommitted-model'], ['uncommitted-model']],
    });
    await resolveUsageDimensions(
      executor,
      { usage_model: ['uncommitted-model'] },
      { remember: false }
    );
    expect(selectCalls).toHaveLength(1);
    expect(insertCalls).toHaveLength(1);
    await resolveUsageDimensions(executor, { usage_model: ['uncommitted-model'] });
    expect(selectCalls).toHaveLength(2);
    expect(insertCalls).toHaveLength(2);
  });

  it('does not cache keys resolved from the fallback SELECT when remember is false', async () => {
    const { executor, selectCalls, insertCalls } = fakeExecutor({
      selectResults: [
        [],
        [{ kind: 'usage_model', key: 'concurrent-model' }],
        [],
        [{ kind: 'usage_model', key: 'concurrent-model' }],
      ],
      insertResults: [[], []],
    });
    await resolveUsageDimensions(
      executor,
      { usage_model: ['concurrent-model'] },
      { remember: false }
    );
    expect(selectCalls).toHaveLength(2);
    expect(insertCalls).toHaveLength(1);
    await resolveUsageDimensions(executor, { usage_model: ['concurrent-model'] });
    expect(selectCalls).toHaveLength(4);
    expect(insertCalls).toHaveLength(2);
  });
});

describe('usageV2DimensionValues', () => {
  it('maps every distinct source field into the expected dimension key in row order', () => {
    expect(
      usageV2DimensionValues([
        {
          model: 'model-a',
          requested_model: 'requested-a',
          provider: 'provider-a',
          inference_provider: 'inference-a',
          project_id: 'project-a',
          session_id: 'session-a',
          parent_session_id: 'parent-a',
          machine_id: 'machine-a',
        },
        {
          model: 'model-b',
          requested_model: 'requested-b',
          provider: 'provider-b',
          inference_provider: 'inference-b',
          project_id: 'project-b',
          session_id: 'session-b',
          parent_session_id: 'parent-b',
          machine_id: 'machine-b',
        },
      ])
    ).toEqual({
      usage_model: ['model-a', 'requested-a', 'model-b', 'requested-b'],
      usage_provider: ['provider-a', 'inference-a', 'provider-b', 'inference-b'],
      usage_project: ['project-a', 'project-b'],
      usage_session: ['session-a', 'parent-a', 'session-b', 'parent-b'],
      usage_machine: ['machine-a', 'machine-b'],
    });
  });

  it('preserves null and undefined entries per row', () => {
    expect(
      usageV2DimensionValues([
        {
          model: null,
          requested_model: undefined,
          provider: null,
          inference_provider: undefined,
          project_id: null,
          session_id: null,
          parent_session_id: undefined,
          machine_id: undefined,
        },
        { model: 'model-c' },
      ])
    ).toEqual({
      usage_model: [null, undefined, 'model-c', undefined],
      usage_provider: [null, undefined, undefined, undefined],
      usage_project: [null, undefined],
      usage_session: [null, undefined, undefined, undefined],
      usage_machine: [undefined, undefined],
    });
  });
});
