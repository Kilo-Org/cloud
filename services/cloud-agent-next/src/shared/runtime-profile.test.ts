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

describe('RuntimeAgentSchema permission and options bounds', () => {
  it('accepts bounded permission maps and options', () => {
    const reviewer = {
      ...agent('reviewer'),
      config: {
        permission: { edit: 'deny', bash: { 'git *': 'allow', '*': 'ask' } },
        options: { custom: { nested: ['value', 1, true, null] } },
      },
    };

    expect(RuntimeAgentSchema.safeParse(reviewer).success).toBe(true);
  });

  it('rejects oversized permission tool maps and pattern maps', () => {
    const tools = Object.fromEntries(
      Array.from({ length: RuntimeProfileLimits.MAX_PERMISSION_TOOL_ENTRIES + 1 }, (_, index) => [
        `tool_${index}`,
        'allow',
      ])
    );
    const patterns = Object.fromEntries(
      Array.from(
        { length: RuntimeProfileLimits.MAX_PERMISSION_PATTERN_ENTRIES + 1 },
        (_, index) => [`path/${index}`, 'allow']
      )
    );

    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { permission: tools },
      }).success
    ).toBe(false);
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { permission: { read: patterns } },
      }).success
    ).toBe(false);
  });

  it('rejects long permission keys, oversized rules, and invalid rule values', () => {
    const longKey = 'k'.repeat(RuntimeProfileLimits.MAX_PERMISSION_KEY_LENGTH + 1);
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { permission: { [longKey]: 'allow' } },
      }).success
    ).toBe(false);
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { permission: { read: { [longKey]: 'allow' } } },
      }).success
    ).toBe(false);

    const largeRule = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [
        `${'x'.repeat(252)}${String(index).padStart(4, '0')}`,
        'allow',
      ])
    );
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { permission: { read: largeRule } },
      }).success
    ).toBe(false);

    const oversizedPermission = Object.fromEntries(
      Array.from({ length: 7 }, (_, index) => [
        `tool_${index}`,
        Object.fromEntries(
          Array.from({ length: 40 }, (_, patternIndex) => [
            `path/${'x'.repeat(240)}/${patternIndex}`,
            'allow',
          ])
        ),
      ])
    );
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { permission: oversizedPermission },
      }).success
    ).toBe(false);

    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { permission: { bash: 'maybe' } },
      }).success
    ).toBe(false);
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { permission: { bash: { '*': 'maybe' } } },
      }).success
    ).toBe(false);
  });

  it('rejects options exceeding key, node, depth, size, and JSON limits', () => {
    const wide = Object.fromEntries(
      Array.from(
        { length: RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS + 1 },
        (_, index) => [`key_${index}`, index]
      )
    );
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { options: wide },
      }).success
    ).toBe(false);

    const longKey = {
      ['k'.repeat(RuntimeProfileLimits.MAX_AGENT_OPTIONS_KEY_LENGTH + 1)]: 'value',
    };
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { options: longKey },
      }).success
    ).toBe(false);

    let deep: unknown = 'leaf';
    for (let index = 0; index < RuntimeProfileLimits.MAX_AGENT_OPTIONS_NESTING_DEPTH + 2; index++) {
      deep = { nested: deep };
    }
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { options: { deep } },
      }).success
    ).toBe(false);

    const manyNodes = Object.fromEntries(
      Array.from({ length: RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOP_LEVEL_KEYS }, (_, index) => [
        `key_${index}`,
        Array.from({ length: RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOTAL_NODES / 16 }, () => 1),
      ])
    );
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { options: manyNodes },
      }).success
    ).toBe(false);

    const oversizedOptions = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`key_${index}`, 'x'.repeat(10_000)])
    );
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { options: oversizedOptions },
      }).success
    ).toBe(false);

    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { options: { bad: Number.NaN } },
      }).success
    ).toBe(false);
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { options: { bad: BigInt(1) } },
      }).success
    ).toBe(false);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { options: cyclic },
      }).success
    ).toBe(false);

    const wideArray = Array.from(
      { length: RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOTAL_NODES + 1 },
      () => null
    );
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: { options: { wideArray } },
      }).success
    ).toBe(false);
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

  it('loads stored agents whose permission or options exceed the write caps', () => {
    const stored = {
      ...agent('reviewer'),
      config: {
        permission: Object.fromEntries(
          Array.from(
            { length: RuntimeProfileLimits.MAX_PERMISSION_TOOL_ENTRIES + 1 },
            (_, index) => [`tool_${index}`, 'allow']
          )
        ),
        options: {
          [`key_${'k'.repeat(RuntimeProfileLimits.MAX_AGENT_OPTIONS_KEY_LENGTH)}`]: 'value',
          list: Array.from(
            { length: RuntimeProfileLimits.MAX_AGENT_OPTIONS_TOTAL_NODES + 1 },
            () => null
          ),
        },
      },
    };

    expect(RuntimeAgentSchema.safeParse(stored).success).toBe(false);
    expect(PersistedRuntimeAgentsSchema.parse([stored])).toEqual([stored]);
    expect(PersistedRuntimeAgentsSchema.parse([stored, agent('explore')])).toEqual([stored]);
  });

  it('passes a non-array value through the projection unchanged', () => {
    const notAList = { slug: 'explore' };

    expect(projectStoredRuntimeAgents(notAList)).toBe(notAList);
    expect(PersistedRuntimeAgentsSchema.safeParse(notAList).success).toBe(false);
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
