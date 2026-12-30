import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type EffectiveProfileCustomModes,
  useEffectiveProfileCustomModes,
} from './use-effective-profile-custom-modes';

// Hoisted so the `vi.mock` factory below can record into it without hitting
// the temporal dead zone while the mocked module is imported.
const calls = vi.hoisted(() => [] as { tag: 'list' | 'listCombined' | 'agents' }[]);

type AgentRead = {
  profileId: string | undefined;
  organizationId: string | undefined;
  enabled: boolean;
  includePersonal: boolean;
};

/**
 * Every `useAgentProfileAgents` call, so a test can prove the profile's agents
 * read fires immediately with the right profile and scope. The module is
 * mocked as a whole: the hook under test decides which profile and scope to
 * read, and the real read adds nothing those assertions need.
 */
const agentReads = vi.hoisted(() => [] as AgentRead[]);
const agentResult = vi.hoisted(() => ({
  current: {
    data: undefined as unknown,
    isLoading: false,
    isSuccess: true,
  },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentProfiles: {
      list: {
        queryOptions: () => {
          calls.push({ tag: 'list' });
          return { tag: 'list' };
        },
      },
      listCombined: {
        queryOptions: () => {
          calls.push({ tag: 'listCombined' });
          return { tag: 'listCombined' };
        },
      },
      agents: {
        queryOptions: () => {
          calls.push({ tag: 'agents' });
          return { tag: 'agents' };
        },
      },
    },
  }),
  trpcClient: {},
}));

vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileAgents: (
    profileId: string | undefined,
    organizationId: string | undefined,
    options: { enabled?: boolean; includePersonal?: boolean } = {}
  ) => {
    agentReads.push({
      profileId,
      organizationId,
      enabled: options.enabled ?? true,
      includePersonal: options.includePersonal ?? false,
    });
    return agentResult.current;
  },
}));

function Harness({
  organizationId,
  profileId,
  options,
  resultRef,
}: {
  organizationId?: string;
  profileId?: string | null;
  options?: { enabled?: boolean };
  resultRef: { current: EffectiveProfileCustomModes | null };
}) {
  const result = useEffectiveProfileCustomModes(organizationId, profileId, options);
  resultRef.current = result;
  return null;
}

function mount(
  organizationId?: string,
  profileId?: string | null,
  options?: { enabled?: boolean }
): { result: EffectiveProfileCustomModes; agentsRead: (typeof agentReads)[number] | undefined } {
  const resultRef: { current: EffectiveProfileCustomModes | null } = { current: null };
  act(() => {
    TestRenderer.create(
      React.createElement(Harness, { organizationId, profileId, options, resultRef })
    );
  });
  const result = resultRef.current;
  if (result === null) {
    throw new Error('useEffectiveProfileCustomModes did not run');
  }
  return { result, agentsRead: agentReads.at(-1) };
}

beforeEach(() => {
  calls.splice(0);
  agentReads.splice(0);
  agentResult.current = { data: undefined, isLoading: false, isSuccess: true };
});

describe('useEffectiveProfileCustomModes', () => {
  it('reads an explicit org-context profile immediately without list reads', () => {
    const { result, agentsRead } = mount('org-1', 'p-recorded');

    expect(calls).toEqual([]);
    expect(agentsRead).toEqual({
      profileId: 'p-recorded',
      organizationId: 'org-1',
      enabled: true,
      includePersonal: true,
    });
    expect(result.settled).toBe(true);
  });

  it("fetches an org context's effective default profile directly without list reads", () => {
    const { result, agentsRead } = mount('org-1', null);

    expect(calls).toEqual([]);
    expect(agentsRead).toEqual({
      profileId: undefined,
      organizationId: 'org-1',
      enabled: true,
      includePersonal: true,
    });
    expect(result.settled).toBe(true);
  });

  it('reads an explicit personal-context profile without list reads', () => {
    const { result, agentsRead } = mount(undefined, 'p-personal');

    expect(calls).toEqual([]);
    expect(agentsRead).toEqual({
      profileId: 'p-personal',
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
    expect(result.settled).toBe(true);
  });

  it("fetches a personal context's effective default profile directly without list reads", () => {
    const { result, agentsRead } = mount(undefined, undefined);

    expect(calls).toEqual([]);
    expect(agentsRead).toEqual({
      profileId: undefined,
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
    expect(result.settled).toBe(true);
  });

  it('stays unsettled while the effective default agents read is in flight', () => {
    agentResult.current = { data: undefined, isLoading: true, isSuccess: false };

    const { result, agentsRead } = mount(undefined, null);

    expect(agentsRead).toEqual({
      profileId: undefined,
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
    expect(result.isLoading).toBe(true);
    expect(result.settled).toBe(false);
  });

  it('disables every read when the caller holds the hook', () => {
    agentResult.current = {
      data: [
        {
          id: 'agent_1',
          slug: 'reviewer',
          name: 'Reviewer',
          config: {},
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      isLoading: false,
      isSuccess: true,
    };

    const { result, agentsRead } = mount('org-1', 'p-recorded', { enabled: false });

    expect(calls).toEqual([]);
    expect(agentsRead).toEqual({
      profileId: 'p-recorded',
      organizationId: 'org-1',
      enabled: false,
      includePersonal: true,
    });
    expect(result.profileAgents).toEqual([]);
    expect(result.customOptions).toEqual([]);
    expect(result.isLoading).toBe(false);
    expect(result.settled).toBe(false);
  });
});
