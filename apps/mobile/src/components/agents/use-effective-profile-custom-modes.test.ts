import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type EffectiveProfileCustomModes,
  useEffectiveProfileCustomModes,
} from './use-effective-profile-custom-modes';

type EffectiveAgentsData = {
  profileId: string | null;
  ownerType: 'organization' | 'user' | null;
  agents: {
    slug: string;
    name: string;
    config: {
      description?: string | null;
      mode?: string | null;
      hidden?: boolean;
      disable?: boolean;
    };
  }[];
};

type EffectiveAgentsRead = {
  profileId: string | null | undefined;
  organizationId: string | undefined;
  enabled: boolean;
};

const effectiveReads = vi.hoisted(() => [] as EffectiveAgentsRead[]);

const effectiveResult = vi.hoisted(() => ({
  data: undefined as EffectiveAgentsData | undefined,
  isLoading: false,
  isSuccess: false,
}));

vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useEffectiveAgentProfileAgents: (
    profileId: string | null | undefined,
    organizationId: string | undefined,
    enabled: boolean
  ) => {
    effectiveReads.push({ profileId, organizationId, enabled });
    return effectiveResult;
  },
}));

function agentRow(slug: string, config: EffectiveAgentsData['agents'][number]['config'] = {}) {
  return { slug, name: slug, config };
}

function Harness({
  organizationId,
  profileId,
  enabled,
  resultRef,
}: {
  organizationId?: string;
  profileId?: string | null;
  enabled?: boolean;
  resultRef: { current: EffectiveProfileCustomModes | null };
}) {
  const result = useEffectiveProfileCustomModes(organizationId, profileId, { enabled });
  resultRef.current = result;
  return null;
}

function mount(
  organizationId?: string,
  profileId?: string | null,
  enabled?: boolean
): {
  result: EffectiveProfileCustomModes;
  read: EffectiveAgentsRead | undefined;
} {
  const resultRef: { current: EffectiveProfileCustomModes | null } = { current: null };
  act(() => {
    TestRenderer.create(
      React.createElement(Harness, { organizationId, profileId, enabled, resultRef })
    );
  });
  const result = resultRef.current;
  if (result === null) {
    throw new Error('useEffectiveProfileCustomModes did not run');
  }
  return { result, read: effectiveReads.at(-1) };
}

beforeEach(() => {
  effectiveReads.splice(0);
  effectiveResult.data = undefined;
  effectiveResult.isLoading = false;
  effectiveResult.isSuccess = false;
});

describe('useEffectiveProfileCustomModes', () => {
  it('resolves an explicit profile through the single effective-agents read', () => {
    effectiveResult.data = {
      profileId: 'p-recorded',
      ownerType: 'organization',
      agents: [agentRow('reviewer')],
    };
    effectiveResult.isSuccess = true;

    const { result, read } = mount('org-1', 'p-recorded');

    expect(effectiveReads).toHaveLength(1);
    expect(read).toEqual({
      profileId: 'p-recorded',
      organizationId: 'org-1',
      enabled: true,
    });
    expect(result.profileAgents.map(agent => agent.slug)).toEqual(['reviewer']);
    expect(result.customOptions.map(option => option.value)).toEqual(['reviewer']);
    expect(result.settled).toBe(true);
  });

  it('lets the server resolve the default profile when none is recorded', () => {
    effectiveResult.data = {
      profileId: 'p-default',
      ownerType: 'user',
      agents: [agentRow('default-agent')],
    };
    effectiveResult.isSuccess = true;

    const { result, read } = mount('org-1', null);

    expect(effectiveReads).toHaveLength(1);
    expect(read).toEqual({
      profileId: undefined,
      organizationId: 'org-1',
      enabled: true,
    });
    expect(result.profileAgents.map(agent => agent.slug)).toEqual(['default-agent']);
    expect(result.settled).toBe(true);
  });

  it('holds the read and reports not settled when disabled', () => {
    effectiveResult.data = {
      profileId: 'p-recorded',
      ownerType: 'user',
      agents: [agentRow('reviewer')],
    };
    effectiveResult.isSuccess = true;

    const { result, read } = mount(undefined, 'p-recorded', false);

    expect(effectiveReads).toHaveLength(1);
    expect(read).toEqual({
      profileId: 'p-recorded',
      organizationId: undefined,
      enabled: false,
    });
    expect(result.profileAgents).toEqual([]);
    expect(result.customOptions).toEqual([]);
    expect(result.settled).toBe(false);
  });

  it('degrades a failed or empty result to no custom options until a read succeeds', () => {
    const failed = mount(undefined, 'p-personal');
    expect(failed.result.profileAgents).toEqual([]);
    expect(failed.result.customOptions).toEqual([]);
    expect(failed.result.settled).toBe(false);

    effectiveResult.data = { profileId: null, ownerType: null, agents: [] };
    effectiveResult.isSuccess = true;
    const empty = mount(undefined, null);
    expect(empty.result.profileAgents).toEqual([]);
    expect(empty.result.customOptions).toEqual([]);
    expect(empty.result.settled).toBe(true);
  });

  it('returns visible agents in slug order', () => {
    effectiveResult.data = {
      profileId: 'p-ordered',
      ownerType: 'user',
      agents: [
        agentRow('alpha'),
        agentRow('hidden', { hidden: true }),
        agentRow('beta', { description: 'Beta role' }),
        agentRow('subagent', { mode: 'subagent' }),
      ],
    };
    effectiveResult.isSuccess = true;

    const { result } = mount(undefined, 'p-ordered');

    expect(result.profileAgents.map(agent => agent.slug)).toEqual(['alpha', 'beta']);
    expect(result.customOptions).toEqual([
      { value: 'alpha', label: 'alpha', description: '' },
      { value: 'beta', label: 'beta', description: 'Beta role' },
    ]);
  });
});
