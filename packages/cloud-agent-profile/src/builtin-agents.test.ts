import { describe, expect, it } from 'vitest';
import { BUILTIN_AGENT_MODES } from '@kilocode/app-shared/agent-profile';
import {
  BuiltinAgentSettingsInputSchema,
  BuiltinAgentSettingsSchema,
  CLOUD_AGENT_BUILTIN_AGENTS,
  mergeBuiltinAgentSettingsPreservingUnknown,
  normalizeBuiltinAgentSettings,
  parsePersistedBuiltinAgentSettings,
} from './builtin-agents';

describe('builtin agent settings', () => {
  it('keeps primary built-in agents in canonical mode order', () => {
    const primary = CLOUD_AGENT_BUILTIN_AGENTS.filter(agent => agent.kind === 'primary');
    expect(primary.map(agent => agent.slug)).toEqual([...BUILTIN_AGENT_MODES]);
    expect(primary.map(agent => agent.name)).toEqual([
      'Code',
      'Plan',
      'Debug',
      'Orchestrator',
      'Ask',
    ]);
    expect(primary.map(agent => agent.canDisable)).toEqual([false, true, true, true, true]);
  });
  it('accepts model and visibility overrides', () => {
    const settings = BuiltinAgentSettingsInputSchema.parse({
      explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
      compaction: { model: 'kilo/anthropic/claude-haiku-4.5', variant: 'low' },
      plan: { disable: true },
    });
    expect(settings).toEqual({
      explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
      compaction: { model: 'kilo/anthropic/claude-haiku-4.5', variant: 'low' },
      plan: { disable: true },
    });
  });

  it('rejects unknown agents and disabled required agents', () => {
    expect(BuiltinAgentSettingsSchema.safeParse({ unknown: { model: 'kilo/test' } }).success).toBe(
      false
    );
    expect(BuiltinAgentSettingsInputSchema.safeParse({ code: { disable: true } }).success).toBe(
      false
    );
    expect(BuiltinAgentSettingsInputSchema.safeParse({ explore: { disable: true } }).success).toBe(
      false
    );
  });

  it('rejects a variant without a model', () => {
    expect(
      BuiltinAgentSettingsInputSchema.safeParse({ compaction: { variant: 'low' } }).success
    ).toBe(false);
  });

  it('drops empty and disallowed rows instead of persisting them', () => {
    const parsed = BuiltinAgentSettingsSchema.parse({ plan: {}, code: { disable: true } });
    expect(normalizeBuiltinAgentSettings(parsed)).toEqual({});
  });

  it('tolerates N-1 persisted fixtures and HEAD fixtures with newer slugs and fields', () => {
    const nMinusOneFixture = {
      explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
      plan: { disable: true },
    };
    expect(parsePersistedBuiltinAgentSettings(nMinusOneFixture)).toEqual(nMinusOneFixture);

    const headFixture = {
      plan: { disable: true, reasoningEffort: 'high' },
      futureAgent: { model: 'kilo/anthropic/claude-opus-4.5' },
      explore: { model: 42 },
      compaction: { model: 'kilo/anthropic/claude-haiku-4.5', variant: 'low' },
      code: { model: 'kilo/anthropic/claude-sonnet-4.5', disable: true },
    };
    expect(parsePersistedBuiltinAgentSettings(headFixture)).toEqual({
      plan: { disable: true },
      compaction: { model: 'kilo/anthropic/claude-haiku-4.5', variant: 'low' },
      code: { model: 'kilo/anthropic/claude-sonnet-4.5' },
    });
    expect(parsePersistedBuiltinAgentSettings(null)).toEqual({});
    expect(parsePersistedBuiltinAgentSettings(['futureAgent'])).toEqual({});
  });

  it('preserves unknown slugs and unknown override fields when merging known settings', () => {
    const merged = mergeBuiltinAgentSettingsPreservingUnknown(
      {
        plan: { disable: true, reasoningEffort: 'high' },
        futureAgent: { model: 'kilo/anthropic/claude-opus-4.5', extra: true },
        explore: { model: 'kilo/anthropic/claude-haiku-4.5' },
      },
      { plan: { model: 'kilo/anthropic/claude-sonnet-4.5' } }
    );
    expect(merged).toEqual({
      futureAgent: { model: 'kilo/anthropic/claude-opus-4.5', extra: true },
      plan: { reasoningEffort: 'high', model: 'kilo/anthropic/claude-sonnet-4.5' },
    });
  });

  it('preserves own __proto__ slugs and override fields without changing prototypes', () => {
    const existing = JSON.parse(
      '{"__proto__":{"polluted":true},"plan":{"disable":true,"__proto__":{"polluted":true},"reasoningEffort":"high"}}'
    ) as unknown;
    const merged = mergeBuiltinAgentSettingsPreservingUnknown(existing, {
      plan: { model: 'kilo/anthropic/claude-sonnet-4.5' },
    });

    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(Object.hasOwn(merged, '__proto__')).toBe(true);
    expect(merged.__proto__).toEqual({ polluted: true });

    const planOverride = merged.plan as Record<string, unknown>;
    expect(Object.getPrototypeOf(planOverride)).toBe(Object.prototype);
    expect(Object.hasOwn(planOverride, '__proto__')).toBe(true);
    expect(planOverride.__proto__).toEqual({ polluted: true });
    expect(planOverride).toMatchObject({
      reasoningEffort: 'high',
      model: 'kilo/anthropic/claude-sonnet-4.5',
    });
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });
});
