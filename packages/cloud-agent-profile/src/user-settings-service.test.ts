import { describe, expect, it } from 'vitest';
import type { ProfileDatabase } from './types';
import { getCloudAgentUserSettings } from './user-settings-service';

function fakeDb(rows: unknown[]) {
  const calls = {
    selects: 0,
    selectedKeys: [] as string[],
    limit: undefined as number | undefined,
  };
  const db = {
    select(fields: Record<string, unknown>) {
      calls.selects++;
      calls.selectedKeys = Object.keys(fields);
      return {
        from() {
          return {
            where() {
              return {
                limit(limit: number) {
                  calls.limit = limit;
                  return Promise.resolve(rows);
                },
              };
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as ProfileDatabase, calls };
}

describe('getCloudAgentUserSettings', () => {
  it('reads every personal preference in one primary-key SELECT', async () => {
    const { db, calls } = fakeDb([
      {
        builtinAgents: { plan: { disable: true } },
        modelContextLimits: { 'openai/gpt-6.1-sol': 300_000 },
        webSearchEnabled: true,
        webSearchProvider: 'parallel',
        autoCommit: false,
        autoBranch: true,
      },
    ]);

    const settings = await getCloudAgentUserSettings(db, 'user-1');

    expect(calls.selects).toBe(1);
    expect(calls.selectedKeys).toEqual([
      'builtinAgents',
      'modelContextLimits',
      'webSearchEnabled',
      'webSearchProvider',
      'autoCommit',
      'autoBranch',
    ]);
    expect(calls.limit).toBe(1);
    expect(settings).toEqual({
      builtinAgents: { plan: { disable: true } },
      modelContextLimits: { 'openai/gpt-6.1-sol': 300_000 },
      webSearchPreference: 'parallel',
      autoGit: { autoCommit: false, autoBranch: true },
    });
  });

  it('returns fresh defaults when the user has no settings row', async () => {
    const { db } = fakeDb([]);

    await expect(getCloudAgentUserSettings(db, 'user-1')).resolves.toEqual({
      builtinAgents: {},
      modelContextLimits: {},
      webSearchPreference: 'default',
      autoGit: { autoCommit: true, autoBranch: true },
    });
  });

  it('degrades only invalid fields without discarding valid sibling settings', async () => {
    const { db } = fakeDb([
      {
        builtinAgents: { plan: { model: 42 } },
        modelContextLimits: { 'openai/gpt-6.1-sol': 10 },
        webSearchEnabled: true,
        webSearchProvider: 'retired-provider',
        autoCommit: false,
        autoBranch: false,
      },
    ]);

    await expect(getCloudAgentUserSettings(db, 'user-1')).resolves.toEqual({
      builtinAgents: {},
      modelContextLimits: {},
      webSearchPreference: 'default',
      autoGit: { autoCommit: false, autoBranch: false },
    });
  });

  it('keeps valid builtin overrides when newer or malformed builtin agent entries coexist', async () => {
    const { db } = fakeDb([
      {
        builtinAgents: {
          plan: { disable: true, reasoningEffort: 'high' },
          futureAgent: { model: 'kilo/anthropic/claude-opus-4.5' },
          explore: { model: 42 },
        },
        modelContextLimits: { 'openai/gpt-6.1-sol': 300_000 },
        webSearchEnabled: true,
        webSearchProvider: 'parallel',
        autoCommit: true,
        autoBranch: true,
      },
    ]);

    await expect(getCloudAgentUserSettings(db, 'user-1')).resolves.toEqual({
      builtinAgents: { plan: { disable: true } },
      modelContextLimits: { 'openai/gpt-6.1-sol': 300_000 },
      webSearchPreference: 'parallel',
      autoGit: { autoCommit: true, autoBranch: true },
    });
  });

  it('keeps valid builtin agents when only model context limits are invalid', async () => {
    const { db } = fakeDb([
      {
        builtinAgents: { plan: { disable: true } },
        modelContextLimits: { 'openai/gpt-6.1-sol': 10 },
        webSearchEnabled: false,
        webSearchProvider: 'parallel',
        autoCommit: true,
        autoBranch: false,
      },
    ]);

    await expect(getCloudAgentUserSettings(db, 'user-1')).resolves.toEqual({
      builtinAgents: { plan: { disable: true } },
      modelContextLimits: {},
      webSearchPreference: 'off',
      autoGit: { autoCommit: true, autoBranch: false },
    });
  });
});
