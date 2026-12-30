import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type EffectiveProfileCustomModes,
  useEffectiveProfileCustomModes,
} from './use-effective-profile-custom-modes';

// Hoisted so the `vi.mock` factories below can record into them without hitting
// the temporal dead zone while the mocked modules are imported.
const listCalls = vi.hoisted(() => [] as { tag: 'list' | 'listCombined'; enabled?: boolean }[]);

type AgentRead = {
  profileId: string;
  organizationId: string | undefined;
  enabled: boolean;
  includePersonal: boolean;
};

type DefaultRead = {
  organizationId: string | undefined;
  enabled: boolean;
};

/**
 * Every `useAgentProfileAgents` call, so a test can prove the profile's agents
 * read fires only for an explicit profile and carries the right scope and
 * personal fallback. The module is mocked as a whole: the hook under test
 * decides which profile and scope to read, and the real read adds nothing those
 * assertions need.
 */
const agentReads = vi.hoisted(() => [] as AgentRead[]);
const defaultReads = vi.hoisted(() => [] as DefaultRead[]);
const agentResult = vi.hoisted(() => ({
  current: { data: undefined as unknown, isLoading: false, isSuccess: true },
}));
const defaultResult = vi.hoisted(() => ({
  current: { data: undefined as unknown, isLoading: false, isSuccess: true },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentProfiles: {
      list: {
        queryOptions: (_input: Record<string, unknown>, options?: { enabled?: boolean }) => {
          listCalls.push({ tag: 'list', enabled: options?.enabled });
          return { tag: 'list' };
        },
      },
      listCombined: {
        queryOptions: (_input: Record<string, unknown>, options?: { enabled?: boolean }) => {
          listCalls.push({ tag: 'listCombined', enabled: options?.enabled });
          return { tag: 'listCombined' };
        },
      },
    },
  }),
  trpcClient: {},
}));

vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useAgentProfileAgents: (
    profileId: string,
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
  useEffectiveDefaultProfileAgents: (
    organizationId: string | undefined,
    options: { enabled?: boolean } = {}
  ) => {
    defaultReads.push({
      organizationId,
      enabled: options.enabled ?? true,
    });
    return defaultResult.current;
  },
}));

function agent(slug: string) {
  return { slug, name: slug, config: {} };
}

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
): {
  result: EffectiveProfileCustomModes;
  agentsRead: (typeof agentReads)[number] | undefined;
  defaultRead: (typeof defaultReads)[number] | undefined;
} {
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
  return {
    result,
    agentsRead: agentReads.at(-1),
    defaultRead: defaultReads.at(-1),
  };
}

beforeEach(() => {
  listCalls.splice(0);
  agentReads.splice(0);
  defaultReads.splice(0);
  agentResult.current = { data: undefined, isLoading: false, isSuccess: true };
  defaultResult.current = { data: undefined, isLoading: false, isSuccess: true };
});

describe('useEffectiveProfileCustomModes', () => {
  it('reads an explicit org-context profile immediately without default-context reads', () => {
    // The explicit profile wins: neither list reads nor the effective-default
    // agents read run; the agents read fires immediately and allows the
    // caller's personal profile to resolve under the organization context.
    agentResult.current = { data: [agent('recorded-role')], isLoading: false, isSuccess: true };

    const { result, agentsRead, defaultRead } = mount('org-1', 'p-recorded');

    expect(listCalls).toEqual([]);
    expect(defaultRead).toEqual({ organizationId: 'org-1', enabled: false });
    expect(agentsRead).toEqual({
      profileId: 'p-recorded',
      organizationId: 'org-1',
      enabled: true,
      includePersonal: true,
    });
    expect(result.customOptions.map(option => option.value)).toEqual(['recorded-role']);
    expect(result.settled).toBe(true);
  });

  it("reads an org context's effective default profile agents in one query", () => {
    defaultResult.current = {
      data: [agent('personal-default-role')],
      isLoading: false,
      isSuccess: true,
    };

    const { result, agentsRead, defaultRead } = mount('org-1', null);

    expect(listCalls).toEqual([]);
    expect(defaultRead).toEqual({ organizationId: 'org-1', enabled: true });
    expect(agentsRead).toEqual({
      profileId: '',
      organizationId: 'org-1',
      enabled: false,
      includePersonal: true,
    });
    expect(result.customOptions.map(option => option.value)).toEqual(['personal-default-role']);
    expect(result.settled).toBe(true);
  });

  it('reads an explicit personal-context profile without default-context reads', () => {
    const { result, agentsRead, defaultRead } = mount(undefined, 'p-personal');

    expect(listCalls).toEqual([]);
    expect(defaultRead).toEqual({ organizationId: undefined, enabled: false });
    expect(agentsRead).toEqual({
      profileId: 'p-personal',
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
    expect(result.settled).toBe(true);
  });

  it("reads the effective default profile's agents when no profile is recorded", () => {
    defaultResult.current = { data: [agent('p-default-role')], isLoading: false, isSuccess: true };

    const { result, agentsRead, defaultRead } = mount(undefined, null);

    expect(listCalls).toEqual([]);
    expect(defaultRead).toEqual({ organizationId: undefined, enabled: true });
    expect(agentsRead).toEqual({
      profileId: '',
      organizationId: undefined,
      enabled: false,
      includePersonal: false,
    });
    expect(result.customOptions.map(option => option.value)).toEqual(['p-default-role']);
    expect(result.settled).toBe(true);
  });

  it('is not settled until the effective default agents read succeeds', () => {
    defaultResult.current = { data: undefined, isLoading: true, isSuccess: false };

    const { result, defaultRead } = mount(undefined, undefined);

    expect(defaultRead?.enabled).toBe(true);
    expect(result.settled).toBe(false);
  });

  it('disables every read when the caller holds the hook', () => {
    defaultResult.current = { data: [agent('p-default-role')], isLoading: false, isSuccess: true };

    const { result, agentsRead, defaultRead } = mount('org-1', null, { enabled: false });

    expect(defaultRead).toEqual({ organizationId: 'org-1', enabled: false });
    expect(agentsRead).toEqual({
      profileId: '',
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
