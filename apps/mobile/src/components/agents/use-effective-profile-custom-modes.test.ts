import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type EffectiveProfileCustomModes,
  useEffectiveProfileCustomModes,
} from './use-effective-profile-custom-modes';

// Hoisted so the `vi.mock` factories below can record into them without hitting
// the temporal dead zone while the mocked modules are imported.
const calls = vi.hoisted(() => [] as { tag: 'list' | 'listCombined'; enabled?: boolean }[]);

type AgentRead = {
  profileId: string | undefined;
  organizationId: string | undefined;
  enabled: boolean;
  includePersonal: boolean;
};

/**
 * Every `useAgentProfileAgents` call, so a test can prove the agents read fires
 * immediately for both an explicit profile and the server-resolved default. The
 * module is mocked as a whole: the hook under test decides which profile and
 * scope to read, and the real read adds nothing those assertions need.
 */
const agentReads = vi.hoisted(() => [] as AgentRead[]);
const agentResult = vi.hoisted(() => ({
  current: { data: undefined as unknown, isLoading: false, isSuccess: true },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentProfiles: {
      list: {
        queryOptions: (_input: Record<string, unknown>, options?: { enabled?: boolean }) => {
          calls.push({ tag: 'list', enabled: options?.enabled });
          return { tag: 'list' };
        },
      },
      listCombined: {
        queryOptions: (_input: Record<string, unknown>, options?: { enabled?: boolean }) => {
          calls.push({ tag: 'listCombined', enabled: options?.enabled });
          return { tag: 'listCombined' };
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
  it('reads an explicit org-context profile immediately without any list queries', () => {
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

  it('reads the org default profile agents immediately with no profile list query', () => {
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

  it('reads an explicit personal-context profile immediately without any list queries', () => {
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

  it('reads the personal default profile agents immediately with no profile list query', () => {
    const { result, agentsRead } = mount(undefined, null);

    expect(calls).toEqual([]);
    expect(agentsRead).toEqual({
      profileId: undefined,
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
    expect(result.settled).toBe(true);
  });

  it('settles only once the immediate agents read succeeds', () => {
    agentResult.current = {
      data: [{ slug: 'reviewer', name: 'Reviewer', config: {} }],
      isLoading: false,
      isSuccess: false,
    };

    const { result } = mount(undefined, null);

    expect(result.settled).toBe(false);
  });

  it('disables every read when the caller holds the hook', () => {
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
