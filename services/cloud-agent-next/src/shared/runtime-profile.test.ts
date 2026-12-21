import { describe, expect, it } from 'vitest';
import { RESERVED_AGENT_SLUGS } from '@kilocode/app-shared/agent-profile';
import {
  AgentConfigSchema,
  MAX_AGENT_OPTIONS_DEPTH,
  MAX_AGENT_OPTIONS_JSON_BYTES,
  MAX_AGENT_OPTIONS_KEY_LENGTH,
  MAX_AGENT_OPTIONS_TOTAL_KEYS,
  MAX_AGENT_OPTIONS_TOTAL_NODES,
  MAX_PERMISSION_JSON_BYTES,
  MAX_PERMISSION_KEY_LENGTH,
  MAX_PERMISSION_PATTERNS,
  MAX_PERMISSION_TOOLS,
} from '@kilocode/db/schema-types';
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

const tooManyTools = Object.fromEntries(
  Array.from({ length: MAX_PERMISSION_TOOLS + 1 }, (_, index) => [`tool_${index}`, 'allow'])
);
const tooManyPatterns = {
  bash: Object.fromEntries(
    Array.from({ length: MAX_PERMISSION_PATTERNS + 1 }, (_, index) => [`cmd_${index}`, 'allow'])
  ),
};
const oversizedPermissions = {
  bash: Object.fromEntries(
    Array.from({ length: MAX_PERMISSION_PATTERNS }, (_, index) => [
      `${String(index).padStart(4, '0')}${'x'.repeat(MAX_PERMISSION_KEY_LENGTH - 4)}`,
      'allow',
    ])
  ),
};
const deepOptions = () => {
  let value: Record<string, unknown> = { leaf: true };
  for (let index = 0; index < MAX_AGENT_OPTIONS_DEPTH + 1; index += 1) {
    value = { nested: value };
  }
  return value;
};

describe('RuntimeAgentSchema config bounds parity', () => {
  it('keeps the map bounds equal to the canonical schema constants', () => {
    expect(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_TOOLS).toBe(MAX_PERMISSION_TOOLS);
    expect(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_PATTERNS).toBe(
      MAX_PERMISSION_PATTERNS
    );
    expect(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_KEY_LENGTH).toBe(
      MAX_PERMISSION_KEY_LENGTH
    );
    expect(RuntimeProfileLimits.MAX_RUNTIME_AGENT_PERMISSION_JSON_BYTES).toBe(
      MAX_PERMISSION_JSON_BYTES
    );
    expect(RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_DEPTH).toBe(MAX_AGENT_OPTIONS_DEPTH);
    expect(RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_TOTAL_KEYS).toBe(
      MAX_AGENT_OPTIONS_TOTAL_KEYS
    );
    expect(RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_TOTAL_NODES).toBe(
      MAX_AGENT_OPTIONS_TOTAL_NODES
    );
    expect(RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_KEY_LENGTH).toBe(
      MAX_AGENT_OPTIONS_KEY_LENGTH
    );
    expect(RuntimeProfileLimits.MAX_RUNTIME_AGENT_OPTIONS_JSON_BYTES).toBe(
      MAX_AGENT_OPTIONS_JSON_BYTES
    );
  });

  it('agrees with AgentConfigSchema on config boundary probes', () => {
    const probes: Array<Record<string, unknown>> = [
      {},
      { permission: 'allow' },
      { permission: { bash: { 'git *': 'allow' }, edit: 'deny' } },
      { permission: { edit: null } },
      { permission: tooManyTools },
      { permission: tooManyPatterns },
      { permission: { bash: { ['x'.repeat(MAX_PERMISSION_KEY_LENGTH + 1)]: 'allow' } } },
      { permission: oversizedPermissions },
      { options: { foo: 'bar' } },
      { options: deepOptions() },
      { options: { ['k'.repeat(MAX_AGENT_OPTIONS_KEY_LENGTH + 1)]: true } },
      { options: { blob: 'x'.repeat(MAX_AGENT_OPTIONS_JSON_BYTES) } },
    ];

    for (const config of probes) {
      const expected = AgentConfigSchema.safeParse(config).success;
      const actual = RuntimeAgentSchema.safeParse({
        slug: 'reviewer',
        name: 'Reviewer',
        config,
      }).success;
      expect(actual, JSON.stringify(config).slice(0, 120)).toBe(expected);
    }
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

  it('trims over-limit legacy config maps on read', () => {
    const legacy = {
      slug: 'reviewer',
      name: 'Reviewer',
      config: {
        model: 'anthropic/claude-sonnet-4',
        permission: tooManyTools,
        options: { blob: 'x'.repeat(MAX_AGENT_OPTIONS_JSON_BYTES) },
      },
    };

    expect(RuntimeAgentSchema.safeParse(legacy).success).toBe(false);
    const parsed = PersistedRuntimeAgentsSchema.parse([legacy]);
    expect(Object.keys(parsed![0].config.permission as Record<string, unknown>)).toHaveLength(
      MAX_PERMISSION_TOOLS
    );
    expect(parsed![0].config.options).toBeUndefined();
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
