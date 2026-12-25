import { describe, expect, it } from 'vitest';
import { RESERVED_AGENT_SLUGS } from '@kilocode/app-shared/agent-profile';
import {
  isReservedRuntimeAgentSlug,
  PersistedRuntimeAgentsSchema,
  projectStoredRouteSpec,
  projectStoredRuntimeAgents,
  RESERVED_RUNTIME_AGENT_SLUGS,
  RuntimeAgentSchema,
  RuntimeProfileLimits,
} from './runtime-profile.js';

function agent(slug: string) {
  return { slug, name: slug, config: { prompt: `You are ${slug}` } };
}

describe('shared agent id list parity', () => {
  it('keeps the runtime list equal to the shared profile list', () => {
    expect([...RESERVED_RUNTIME_AGENT_SLUGS].sort()).toEqual([...RESERVED_AGENT_SLUGS].sort());
  });

  it('agrees with the shared helper on every id', () => {
    for (const slug of RESERVED_AGENT_SLUGS) {
      expect(isReservedRuntimeAgentSlug(slug), slug).toBe(true);
    }
    expect(isReservedRuntimeAgentSlug('reviewer')).toBe(false);
  });
});

describe('RuntimeAgentSchema CLI-owned ids', () => {
  it.each(['general', 'explore', 'compaction', 'title', 'summary'])(
    'rejects an id that belongs to the CLI: %j',
    slug => {
      expect(RuntimeAgentSchema.safeParse(agent(slug)).success).toBe(false);
    }
  );

  it('accepts a free slug and keeps the entry', () => {
    const reviewer = agent('reviewer');

    expect(RuntimeAgentSchema.parse(reviewer)).toEqual(reviewer);
  });
});

describe('PersistedRuntimeAgentsSchema', () => {
  it('drops an entry with a CLI-owned id and keeps the rest verbatim', () => {
    const reviewer = agent('reviewer');

    expect(PersistedRuntimeAgentsSchema.parse([reviewer, agent('explore')])).toEqual([reviewer]);
  });

  it('keeps undefined undefined', () => {
    expect(PersistedRuntimeAgentsSchema.parse(undefined)).toBeUndefined();
  });

  it('passes a non-array value through the projection unchanged', () => {
    const notAList = { slug: 'explore' };

    expect(projectStoredRuntimeAgents(notAList)).toBe(notAList);
    expect(PersistedRuntimeAgentsSchema.safeParse(notAList).success).toBe(false);
  });
});

describe('RuntimeAgentSchema permission and options bounds', () => {
  function accepts(config: Record<string, unknown>) {
    return RuntimeAgentSchema.safeParse({ slug: 'reviewer', name: 'Reviewer', config }).success;
  }

  it('accepts bounded permission maps, null sentinels, and options', () => {
    expect(accepts({ permission: 'allow' })).toBe(true);
    expect(
      accepts({
        permission: { edit: null, bash: { 'git *': 'allow', '*': 'ask' } },
        options: { custom: { nested: ['value', 1, true, null] } },
      })
    ).toBe(true);
  });

  it('rejects permission maps over structural and serialized size bounds', () => {
    const maxTools = RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_TOOLS;
    const tools = Object.fromEntries(
      Array.from({ length: maxTools + 1 }, (_, index) => [`tool_${index}`, 'allow'])
    );
    expect(accepts({ permission: tools })).toBe(false);

    const maxPatterns = RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_PATTERNS;
    const patterns = Object.fromEntries(
      Array.from({ length: maxPatterns + 1 }, (_, index) => [`path/${index}`, 'allow'])
    );
    expect(accepts({ permission: { read: patterns } })).toBe(false);

    const longKey = 'k'.repeat(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_KEY_LENGTH + 1);
    expect(accepts({ permission: { [longKey]: 'allow' } })).toBe(false);
    expect(accepts({ permission: { read: { [longKey]: 'allow' } } })).toBe(false);

    const largeRule = Object.fromEntries(
      Array.from({ length: 70 }, (_, index) => [`${'x'.repeat(250)}${index}`, 'allow'])
    );
    expect(accepts({ permission: { read: largeRule } })).toBe(false);

    const mediumRule = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`path/${'x'.repeat(240)}/${index}`, 'allow'])
    );
    const oversizedPermission = Object.fromEntries(
      Array.from({ length: 7 }, (_, index) => [`tool_${index}`, mediumRule])
    );
    expect(accepts({ permission: oversizedPermission })).toBe(false);
  });

  it('rejects permission values that are neither actions nor rule maps', () => {
    for (const value of [42, true, ['allow'], { nested: { deep: 'allow' } }, undefined]) {
      const label = JSON.stringify(value) ?? 'undefined';
      expect(accepts({ permission: { edit: value } }), label).toBe(false);
      expect(accepts({ permission: { bash: { '*': value } } }), label).toBe(false);
    }
  });

  it('rejects options over key, depth, node, and serialized size bounds', () => {
    const maxTopKeys = RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_TOP_LEVEL_KEYS;
    const wide = Object.fromEntries(
      Array.from({ length: maxTopKeys + 1 }, (_, index) => [`key_${index}`, index])
    );
    expect(accepts({ options: wide })).toBe(false);

    const longKey = 'k'.repeat(RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_KEY_LENGTH + 1);
    expect(accepts({ options: { [longKey]: 'value' } })).toBe(false);

    const maxDepth = RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_NESTING_DEPTH;
    let deep: unknown = 'leaf';
    for (let index = 0; index < maxDepth + 2; index += 1) {
      deep = { nested: deep };
    }
    expect(accepts({ options: { deep } })).toBe(false);

    const maxNodes = RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_TOTAL_NODES;
    const manyNodes = Object.fromEntries(
      Array.from({ length: maxTopKeys }, (_, index) => [
        `key_${index}`,
        Array.from({ length: maxNodes / 16 }, () => 1),
      ])
    );
    expect(accepts({ options: manyNodes })).toBe(false);

    const oversizedOptions = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`key_${index}`, 'x'.repeat(10_000)])
    );
    expect(accepts({ options: oversizedOptions })).toBe(false);

    const wideArray = Array.from({ length: maxNodes + 1 }, () => null);
    expect(accepts({ options: { wideArray } })).toBe(false);
  });

  it('rejects non-JSON values, cycles, and array roots in options', () => {
    expect(accepts({ options: { bad: undefined } })).toBe(false);
    expect(accepts({ options: { bad: Number.NaN } })).toBe(false);
    expect(accepts({ options: { bad: BigInt(1) } })).toBe(false);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(accepts({ options: cyclic })).toBe(false);
    expect(accepts({ options: [1, 2] })).toBe(false);
  });

  it('keeps accepted shared references in options', () => {
    const shared = { value: 1 };
    expect(accepts({ options: { first: shared, second: shared } })).toBe(true);
  });

  it('keeps PersistedRuntimeAgentsSchema tolerant of stored configs over write bounds', () => {
    const maxTools = RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_TOOLS;
    const tools = Object.fromEntries(
      Array.from({ length: maxTools + 1 }, (_, index) => [`tool_${index}`, 'allow'])
    );
    const longKey = 'k'.repeat(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_KEY_LENGTH + 1);
    const maxDepth = RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_NESTING_DEPTH;
    let deep: unknown = 'leaf';
    for (let index = 0; index < maxDepth + 4; index += 1) {
      deep = { nested: deep };
    }
    const maxNodes = RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_TOTAL_NODES;
    const stored = {
      slug: 'reviewer',
      name: 'Reviewer',
      config: {
        permission: { ...tools, read: { [longKey]: 'allow' }, legacy: { nested: 'allow' } },
        options: {
          deep,
          [`key_${longKey}`]: 'value',
          list: Array.from({ length: maxNodes + 1 }, () => null),
        },
      },
    };

    expect(RuntimeAgentSchema.safeParse(stored).success).toBe(false);
    expect(PersistedRuntimeAgentsSchema.safeParse([stored]).success).toBe(true);
  });
});

describe('projectStoredRouteSpec', () => {
  it('projects both the skill files and the runtime agents of a stored spec', () => {
    const spec = {
      model: 'kilo/anthropic/claude-sonnet-4.5',
      runtimeSkills: [
        {
          name: 'review',
          rawMarkdown: '# Review',
          files: { 'scripts/run.sh': 'echo ok', './bad.md': 'drop' },
        },
      ],
      runtimeAgents: [agent('reviewer'), agent('explore')],
    };

    expect(projectStoredRouteSpec(spec)).toEqual({
      model: 'kilo/anthropic/claude-sonnet-4.5',
      runtimeSkills: [
        { name: 'review', rawMarkdown: '# Review', files: { 'scripts/run.sh': 'echo ok' } },
      ],
      runtimeAgents: [agent('reviewer')],
    });
  });

  it('leaves a spec with neither key unchanged', () => {
    const spec = { model: 'kilo/anthropic/claude-sonnet-4.5' };

    expect(projectStoredRouteSpec(spec)).toBe(spec);
  });
});
