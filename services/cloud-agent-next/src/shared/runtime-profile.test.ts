import { describe, expect, it, vi } from 'vitest';
import { RESERVED_AGENT_SLUGS } from '@kilocode/app-shared/agent-profile';
import {
  AGENT_PERMISSION_ACTIONS as CANONICAL_AGENT_PERMISSION_ACTIONS,
  AGENT_VISIBILITY_MODES as CANONICAL_AGENT_VISIBILITY_MODES,
  PERMISSION_RESPONSES as CANONICAL_PERMISSION_RESPONSES,
  agentPermissionActionSchema as canonicalAgentPermissionActionSchema,
  agentVisibilityModeSchema as canonicalAgentVisibilityModeSchema,
  permissionResponseSchema as canonicalPermissionResponseSchema,
} from '@kilocode/session-ingest-contracts';
import {
  AGENT_PERMISSION_ACTIONS,
  AGENT_VISIBILITY_MODES,
  agentPermissionActionSchema,
  agentVisibilityModeSchema,
  isReservedRuntimeAgentSlug,
  PERMISSION_RESPONSES,
  permissionResponseSchema,
  PersistedRuntimeAgentsSchema,
  PersistedRuntimeSkillsSchema,
  projectStoredRouteSpec,
  projectStoredRuntimeAgents,
  RESERVED_RUNTIME_AGENT_SLUGS,
  RuntimeAgentSchema,
  RuntimeSkillsSchema,
  StoredRuntimeAgentsSchema,
} from './runtime-profile.js';

type CallSpy = {
  mockClear: () => unknown;
  mock: { calls: unknown[] };
  mockRestore: () => void;
};

function countCalls(run: () => unknown, spy: CallSpy): number {
  spy.mockClear();
  try {
    run();
    return spy.mock.calls.length;
  } finally {
    spy.mockRestore();
  }
}

function agent(slug: string) {
  return { slug, name: slug, config: { prompt: `You are ${slug}` } };
}

describe('shared agent vocabulary parity', () => {
  it('keeps permission actions equal to the canonical contract', () => {
    expect([...AGENT_PERMISSION_ACTIONS].sort()).toEqual(
      [...CANONICAL_AGENT_PERMISSION_ACTIONS].sort()
    );
    for (const action of CANONICAL_AGENT_PERMISSION_ACTIONS) {
      expect(agentPermissionActionSchema.safeParse(action).success, action).toBe(true);
      expect(canonicalAgentPermissionActionSchema.safeParse(action).success, action).toBe(true);
    }
    expect(agentPermissionActionSchema.safeParse('maybe').success).toBe(false);
  });

  it('keeps visibility modes equal to the canonical contract', () => {
    expect([...AGENT_VISIBILITY_MODES].sort()).toEqual(
      [...CANONICAL_AGENT_VISIBILITY_MODES].sort()
    );
    for (const mode of CANONICAL_AGENT_VISIBILITY_MODES) {
      expect(agentVisibilityModeSchema.safeParse(mode).success, mode).toBe(true);
      expect(canonicalAgentVisibilityModeSchema.safeParse(mode).success, mode).toBe(true);
    }
    expect(agentVisibilityModeSchema.safeParse('hidden').success).toBe(false);
  });

  it('keeps permission responses equal to the canonical contract', () => {
    expect([...PERMISSION_RESPONSES].sort()).toEqual([...CANONICAL_PERMISSION_RESPONSES].sort());
    for (const response of CANONICAL_PERMISSION_RESPONSES) {
      expect(permissionResponseSchema.safeParse(response).success, response).toBe(true);
      expect(canonicalPermissionResponseSchema.safeParse(response).success, response).toBe(true);
    }
    expect(permissionResponseSchema.safeParse('never').success).toBe(false);
  });
});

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
  it('accepts every canonical agent visibility mode', () => {
    for (const mode of AGENT_VISIBILITY_MODES) {
      expect(
        RuntimeAgentSchema.safeParse({ slug: 'reviewer', name: 'Reviewer', config: { mode } })
          .success,
        mode
      ).toBe(true);
    }
    expect(
      RuntimeAgentSchema.safeParse({
        slug: 'reviewer',
        name: 'Reviewer',
        config: { mode: 'hidden' },
      }).success
    ).toBe(false);
  });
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
  function reviewerWithConfig(config: Record<string, unknown>) {
    return { slug: 'reviewer', name: 'Reviewer', config };
  }

  it('accepts permission and options within the profile limits', () => {
    const manyTools = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [`tool-${index}`, 'allow'])
    );
    const manyPatterns = Object.fromEntries(
      Array.from({ length: 128 }, (_, index) => [`pattern-${index}`, 'deny'])
    );
    expect(
      RuntimeAgentSchema.safeParse(reviewerWithConfig({ permission: manyTools })).success
    ).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(
        reviewerWithConfig({ permission: { bash: manyPatterns, edit: null } })
      ).success
    ).toBe(true);
    expect(
      RuntimeAgentSchema.safeParse(
        reviewerWithConfig({ options: { nested: { list: [1, 'two', null, true] } } })
      ).success
    ).toBe(true);
  });

  it('rejects permission maps beyond the tool, pattern, key, and byte caps', () => {
    const tooManyTools = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`tool-${index}`, 'allow'])
    );
    const tooManyPatterns = {
      bash: Object.fromEntries(
        Array.from({ length: 129 }, (_, index) => [`pattern-${index}`, 'allow'])
      ),
    };
    const longToolKey = { ['k'.repeat(257)]: 'allow' };
    const longPatternKey = { bash: { ['k'.repeat(257)]: 'allow' } };
    const oversizedRule = {
      bash: Object.fromEntries(
        Array.from({ length: 128 }, (_, index) => [`${'k'.repeat(200)}-${index}`, 'allow'])
      ),
    };
    const oversizedConfig = Object.fromEntries(
      Array.from({ length: 64 }, (_, index) => [
        `tool-${index}`,
        Object.fromEntries(
          Array.from({ length: 7 }, (__, pattern) => [`${'p'.repeat(240)}-${pattern}`, 'allow'])
        ),
      ])
    );
    for (const permission of [
      tooManyTools,
      tooManyPatterns,
      longToolKey,
      longPatternKey,
      oversizedRule,
      oversizedConfig,
    ]) {
      expect(RuntimeAgentSchema.safeParse(reviewerWithConfig({ permission })).success).toBe(false);
    }
  });

  it('rejects options beyond the key, node, depth, shape, and byte caps', () => {
    const tooManyKeys = Object.fromEntries(
      Array.from({ length: 65 }, (_, index) => [`key-${index}`, index])
    );
    const tooManyNodes = { list: Array.from({ length: 2048 }, () => 0) };
    const longKey = { ['k'.repeat(257)]: 'value' };
    let deep: unknown = 1;
    for (let level = 0; level < 34; level++) deep = { nested: deep };
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const options of [
      tooManyKeys,
      tooManyNodes,
      longKey,
      { deep },
      { value: Number.POSITIVE_INFINITY },
      { value: Number.NaN },
      { value: new Date() },
      cyclic,
      { text: 'x'.repeat(70_000) },
    ]) {
      expect(RuntimeAgentSchema.safeParse(reviewerWithConfig({ options })).success).toBe(false);
    }
  });

  it('keeps legacy stored permission and options shapes readable', () => {
    const legacy = reviewerWithConfig({
      permission: Object.fromEntries(
        Array.from({ length: 65 }, (_, index) => [`tool-${index}`, 'allow'])
      ),
      options: { text: 'x'.repeat(70_000), nested: { list: Array.from({ length: 2048 }) } },
    });

    expect(PersistedRuntimeAgentsSchema.parse([legacy, agent('explore')])).toEqual([legacy]);
  });
});

describe('stored runtime profile reads', () => {
  it('parses current stored skills once without cloning or revalidating', () => {
    const skills = [
      {
        name: 'review',
        rawMarkdown: '# Review',
        files: { 'scripts/run.sh': 'echo ok', 'notes/check.md': 'check' },
      },
    ];

    const strictCalls = countCalls(
      () => RuntimeSkillsSchema.parse(skills),
      vi.spyOn(Object, 'entries')
    );
    let parsed: unknown;
    const persistedCalls = countCalls(
      () => {
        parsed = PersistedRuntimeSkillsSchema.parse(skills);
      },
      vi.spyOn(Object, 'entries')
    );

    expect(parsed).toEqual(skills);
    expect(persistedCalls).toBe(strictCalls);
  });

  it('parses current stored agents once without projecting the list', () => {
    const agents = [agent('reviewer'), agent('helper')];

    const strictCalls = countCalls(
      () => StoredRuntimeAgentsSchema.parse(agents),
      vi.spyOn(Array.prototype, 'filter')
    );
    let parsed: unknown;
    const persistedCalls = countCalls(
      () => {
        parsed = PersistedRuntimeAgentsSchema.parse(agents);
      },
      vi.spyOn(Array.prototype, 'filter')
    );

    expect(parsed).toEqual(agents);
    expect(persistedCalls).toBe(strictCalls);
  });

  it('projects legacy stored skill companion paths when strict parsing rejects', () => {
    const skills = [
      {
        name: 'review',
        rawMarkdown: '# Review',
        files: { 'legacy/./notes.md': 'legacy', 'scripts/run.sh': 'echo ok' },
      },
    ];

    expect(PersistedRuntimeSkillsSchema.parse(skills)).toEqual([
      { name: 'review', rawMarkdown: '# Review', files: { 'scripts/run.sh': 'echo ok' } },
    ]);
  });

  it('keeps undefined and rejects malformed stored skills', () => {
    expect(PersistedRuntimeSkillsSchema.parse(undefined)).toBeUndefined();
    expect(PersistedRuntimeSkillsSchema.safeParse({ name: 'review' }).success).toBe(false);
    expect(
      PersistedRuntimeSkillsSchema.safeParse([
        { name: 'review', rawMarkdown: '# Review', files: 'nope' },
      ]).success
    ).toBe(false);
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
