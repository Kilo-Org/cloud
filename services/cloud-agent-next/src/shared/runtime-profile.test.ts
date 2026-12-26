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
  StoredRuntimeAgentsSchema,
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

function customAgent(config: Record<string, unknown>) {
  return { slug: 'reviewer', name: 'Reviewer', config };
}

describe('RuntimeAgentSchema permission bounds', () => {
  it('accepts bare actions and bounded per-tool rule maps', () => {
    expect(RuntimeAgentSchema.safeParse(customAgent({ permission: 'deny' })).success).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(
        customAgent({ permission: { edit: null, bash: { 'git *': 'allow', '*': null } } })
      ).success
    ).toBe(true);
  });

  it('rejects invalid rule leaves, non-plain values, and null top-level permissions', () => {
    for (const permission of [
      null,
      [],
      new Date(),
      { edit: 42 },
      { edit: 'maybe' },
      { bash: [] },
      { bash: { '*': 'maybe' } },
      { bash: { '*': 7 } },
    ]) {
      expect(
        RuntimeAgentSchema.safeParse(customAgent({ permission })).success,
        JSON.stringify(permission)
      ).toBe(false);
    }
  });

  it('bounds tool and pattern counts and key lengths', () => {
    const tools = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`tool_${index}`, 'allow']));
    expect(
      RuntimeAgentSchema.safeParse(
        customAgent({ permission: tools(RuntimeProfileLimits.MAX_PERMISSION_TOOL_ENTRIES) })
      ).success
    ).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(
        customAgent({ permission: tools(RuntimeProfileLimits.MAX_PERMISSION_TOOL_ENTRIES + 1) })
      ).success
    ).toBe(false);

    const patterns = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`cmd/${index}`, 'allow']));
    expect(
      RuntimeAgentSchema.safeParse(
        customAgent({
          permission: { bash: patterns(RuntimeProfileLimits.MAX_PERMISSION_PATTERN_ENTRIES) },
        })
      ).success
    ).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(
        customAgent({
          permission: {
            bash: patterns(RuntimeProfileLimits.MAX_PERMISSION_PATTERN_ENTRIES + 1),
          },
        })
      ).success
    ).toBe(false);

    const longKey = 'k'.repeat(RuntimeProfileLimits.MAX_PERMISSION_KEY_LENGTH);
    expect(
      RuntimeAgentSchema.safeParse(customAgent({ permission: { [longKey]: 'allow' } })).success
    ).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(customAgent({ permission: { [`${longKey}k`]: 'allow' } }))
        .success
    ).toBe(false);
    expect(
      RuntimeAgentSchema.safeParse(customAgent({ permission: { bash: { [longKey]: 'allow' } } }))
        .success
    ).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(
        customAgent({ permission: { bash: { [`${longKey}k`]: 'allow' } } })
      ).success
    ).toBe(false);
  });

  it('bounds serialized permission rule and config sizes', () => {
    const oversizedRule = Object.fromEntries(
      Array.from({ length: 80 }, (_, index) => [
        `${'k'.repeat(RuntimeProfileLimits.MAX_PERMISSION_KEY_LENGTH - 3)}${index}`,
        'allow',
      ])
    );
    expect(
      RuntimeAgentSchema.safeParse(customAgent({ permission: { bash: oversizedRule } })).success
    ).toBe(false);

    const smallerRule = Object.fromEntries(
      Array.from({ length: 25 }, (_, index) => [
        `${'k'.repeat(RuntimeProfileLimits.MAX_PERMISSION_KEY_LENGTH - 3)}${index}`,
        'allow',
      ])
    );
    const oversizedConfig = Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [`tool_${index}`, smallerRule])
    );
    expect(RuntimeAgentSchema.safeParse(customAgent({ permission: oversizedConfig })).success).toBe(
      false
    );
  });
});

describe('RuntimeAgentSchema options bounds', () => {
  it('accepts nested JSON options and shared references', () => {
    const shared = { value: 1 };
    expect(
      RuntimeAgentSchema.safeParse(
        customAgent({
          options: {
            nested: { list: [1, true, null, 'x'] },
            first: shared,
            second: shared,
          },
        })
      ).success
    ).toBe(true);
  });

  it('rejects non-JSON values, non-plain objects, arrays, and cycles', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    class Custom {}
    const invalidOptions: unknown[] = [
      [],
      new Date(),
      { bad: undefined },
      { bad: Number.NaN },
      { bad: Number.POSITIVE_INFINITY },
      { bad: 1n },
      { bad: () => 1 },
      { bad: new Date() },
      { bad: new Custom() },
      cyclic,
    ];
    invalidOptions.forEach((options, index) => {
      expect(RuntimeAgentSchema.safeParse(customAgent({ options })).success, `case ${index}`).toBe(
        false
      );
    });
  });

  it('bounds top-level keys, key lengths, nodes, nesting, and serialized size', () => {
    const wide = Object.fromEntries(
      Array.from({ length: RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS }, (_, index) => [
        `key_${index}`,
        index,
      ])
    );
    expect(RuntimeAgentSchema.safeParse(customAgent({ options: wide })).success).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(
        customAgent({
          options: { ...wide, extra: 1 },
        })
      ).success
    ).toBe(false);

    const longKey = 'k'.repeat(RuntimeProfileLimits.MAX_AGENT_OPTIONS_KEY_LENGTH + 1);
    expect(
      RuntimeAgentSchema.safeParse(customAgent({ options: { [longKey]: 'value' } })).success
    ).toBe(false);

    let deep: unknown = 'leaf';
    for (
      let index = 0;
      index < RuntimeProfileLimits.MAX_AGENT_OPTIONS_NESTING_DEPTH + 2;
      index += 1
    ) {
      deep = { nested: deep };
    }
    expect(RuntimeAgentSchema.safeParse(customAgent({ options: { deep } })).success).toBe(false);

    const manyNodes = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [
        `key_${index}`,
        Array.from({ length: 40 }, () => 1),
      ])
    );
    expect(RuntimeAgentSchema.safeParse(customAgent({ options: manyNodes })).success).toBe(false);

    expect(
      RuntimeAgentSchema.safeParse(
        customAgent({
          options: { big: 'x'.repeat(RuntimeProfileLimits.MAX_AGENT_OPTIONS_JSON_BYTES) },
        })
      ).success
    ).toBe(false);
  });
});

describe('StoredRuntimeAgentsSchema compatibility', () => {
  const oversizedPermissionAgent = customAgent({
    permission: {
      bash: Object.fromEntries(
        Array.from({ length: 200 }, (_, index) => [`cmd ${index}`, 'allow'])
      ),
    },
    options: { big: 'x'.repeat(70_000) },
  });

  it('keeps stored sessions with pre-bound or narrowed permission and options readable', () => {
    expect(RuntimeAgentSchema.safeParse(oversizedPermissionAgent).success).toBe(false);
    expect(StoredRuntimeAgentsSchema.safeParse([oversizedPermissionAgent]).success).toBe(true);
    expect(PersistedRuntimeAgentsSchema.safeParse([oversizedPermissionAgent]).success).toBe(true);
  });

  it('keeps reserved-slug rejection strict for stored route specs and drops reserved entries when persisting', () => {
    const reserved = { slug: 'explore', name: 'Explore', config: {} };
    expect(StoredRuntimeAgentsSchema.safeParse([reserved]).success).toBe(false);
    expect(PersistedRuntimeAgentsSchema.parse([oversizedPermissionAgent, reserved])).toEqual([
      oversizedPermissionAgent,
    ]);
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
