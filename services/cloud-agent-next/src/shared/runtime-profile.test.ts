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

describe('RuntimeAgentSchema bounded permission and options', () => {
  function patternedPermission(toolCount: number, patternsPerTool: number) {
    return Object.fromEntries(
      Array.from({ length: toolCount }, (_, toolIndex) => [
        `tool-${toolIndex}`,
        Object.fromEntries(
          Array.from({ length: patternsPerTool }, (_, patternIndex) => [
            `pattern-${patternIndex}`,
            'allow',
          ])
        ),
      ])
    );
  }

  it('accepts every CLI permission shape and rejects malformed values', () => {
    for (const permission of [
      'allow',
      'ask',
      'deny',
      { edit: 'deny', bash: { 'git *': 'allow', 'rm *': null }, read: null },
    ]) {
      expect(RuntimeAgentSchema.safeParse(agent('reviewer')).success).toBe(true);
      expect(
        RuntimeAgentSchema.safeParse({ ...agent('reviewer'), config: { permission } }).success
      ).toBe(true);
    }
    for (const permission of ['maybe', { edit: 'allow-ish' }, { bash: { 'git *': true } }, []]) {
      expect(
        RuntimeAgentSchema.safeParse({ ...agent('reviewer'), config: { permission } }).success
      ).toBe(false);
    }
  });

  it('caps permission tool count, key lengths, and pattern counts', () => {
    const overTools = patternedPermission(
      RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_TOOLS + 1,
      1
    );
    const longToolKey = {
      ['t'.repeat(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_TOOL_KEY_LENGTH + 1)]: {
        '*': 'allow',
      },
    };
    const overPatternsPerTool = {
      bash: Object.fromEntries(
        Array.from(
          { length: RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_PATTERNS_PER_TOOL + 1 },
          (_, index) => [`pattern-${index}`, 'allow']
        )
      ),
    };
    const overTotalPatterns = patternedPermission(
      3,
      Math.ceil(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_PATTERNS_TOTAL / 3)
    );
    const longPatternKey = {
      bash: {
        ['p'.repeat(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_PATTERN_KEY_LENGTH + 1)]:
          'allow',
      },
    };
    for (const permission of [
      overTools,
      longToolKey,
      overPatternsPerTool,
      overTotalPatterns,
      longPatternKey,
    ]) {
      expect(
        RuntimeAgentSchema.safeParse({ ...agent('reviewer'), config: { permission } }).success
      ).toBe(false);
    }
    expect(
      RuntimeAgentSchema.safeParse({
        ...agent('reviewer'),
        config: {
          permission: patternedPermission(
            RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_TOOLS,
            1
          ),
        },
      }).success
    ).toBe(true);
  });

  it('caps options key count, key length, nesting depth, and serialized size', () => {
    const optionsWith = (options: Record<string, unknown>) =>
      RuntimeAgentSchema.safeParse({ ...agent('reviewer'), config: { options } }).success;
    const overKeys = Object.fromEntries(
      Array.from(
        { length: RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_KEYS + 1 },
        (_, index) => [`key${index}`, true]
      )
    );
    const longKey = {
      ['k'.repeat(RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_KEY_LENGTH + 1)]: true,
    };
    let deep: unknown = 'leaf';
    for (let index = 0; index <= RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_DEPTH; index++) {
      deep = { nested: deep };
    }
    const oversized = {
      value: 'x'.repeat(RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES),
    };

    expect(
      optionsWith({ custom_key: 'value', nested: { enabled: true, list: [1, true, null] } })
    ).toBe(true);
    expect(optionsWith(overKeys)).toBe(false);
    expect(optionsWith(longKey)).toBe(false);
    expect(optionsWith({ nested: deep })).toBe(false);
    expect(optionsWith(oversized)).toBe(false);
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
