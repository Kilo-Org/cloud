import { describe, expect, it } from 'vitest';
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
  projectStoredRouteSpec,
  projectStoredRuntimeAgents,
  RESERVED_RUNTIME_AGENT_SLUGS,
  RuntimeAgentSchema,
} from './runtime-profile.js';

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
