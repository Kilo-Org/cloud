import { describe, expect, it } from 'vitest';
import type { ProfileDatabase } from './types';
import { BuiltinAgentSettingsSchema } from './builtin-agents';
import { getBuiltinAgentSettings, setBuiltinAgentSettings } from './builtin-agent-settings-service';

function fakeSettingsDb(initialAgents: unknown) {
  const state = {
    agents: initialAgents,
    selects: 0,
    writes: [] as unknown[],
  };
  const db = {
    select() {
      state.selects++;
      return {
        from() {
          return {
            where() {
              return {
                limit() {
                  return Promise.resolve(
                    state.agents === undefined ? [] : [{ agents: state.agents }]
                  );
                },
              };
            },
          };
        },
      };
    },
    insert() {
      return {
        values(row: { builtin_agents: unknown }) {
          return {
            onConflictDoUpdate(config: { set: { builtin_agents: unknown } }) {
              state.agents = config.set.builtin_agents;
              state.writes.push(config.set.builtin_agents);
              return Promise.resolve(row);
            },
          };
        },
      };
    },
  };
  return { db: db as unknown as ProfileDatabase, state };
}

describe('builtin agent settings service', () => {
  it('replays an N-1 persisted fixture through HEAD readers', async () => {
    const nMinusOneFixture = {
      explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
      plan: { disable: true },
    };
    const { db } = fakeSettingsDb(nMinusOneFixture);

    await expect(getBuiltinAgentSettings(db, 'user-1')).resolves.toEqual(nMinusOneFixture);
  });

  it('replays a HEAD fixture with newer slugs, fields, and malformed siblings', async () => {
    const headFixture = {
      plan: { disable: true, reasoningEffort: 'high' },
      futureAgent: { model: 'kilo/anthropic/claude-opus-4.5' },
      explore: { model: 42 },
      code: { model: 'kilo/anthropic/claude-sonnet-4.5', disable: true },
    };
    const { db } = fakeSettingsDb(headFixture);

    await expect(getBuiltinAgentSettings(db, 'user-1')).resolves.toEqual({
      plan: { disable: true },
      code: { model: 'kilo/anthropic/claude-sonnet-4.5' },
    });
  });

  it('preserves unknown entries and fields on save and round-trips known settings', async () => {
    const { db, state } = fakeSettingsDb({
      plan: { disable: true, reasoningEffort: 'high' },
      futureAgent: { model: 'kilo/anthropic/claude-opus-4.5', extra: true },
      explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
    });

    const returned = await setBuiltinAgentSettings(db, 'user-1', {
      plan: { model: 'kilo/anthropic/claude-sonnet-4.5' },
    });

    expect(returned).toEqual({ plan: { model: 'kilo/anthropic/claude-sonnet-4.5' } });
    expect(state.writes).toHaveLength(1);
    expect(state.agents).toEqual({
      futureAgent: { model: 'kilo/anthropic/claude-opus-4.5', extra: true },
      plan: { reasoningEffort: 'high', model: 'kilo/anthropic/claude-sonnet-4.5' },
    });
    await expect(getBuiltinAgentSettings(db, 'user-1')).resolves.toEqual(returned);

    // The known-slug slice of the persisted row remains valid for the N-1 schema.
    expect(BuiltinAgentSettingsSchema.parse(returned)).toEqual(returned);

    // Clearing known settings removes only known slugs; newer entries survive.
    await setBuiltinAgentSettings(db, 'user-1', {});
    expect(state.agents).toEqual({
      futureAgent: { model: 'kilo/anthropic/claude-opus-4.5', extra: true },
    });
  });
});
