import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useQuery } from '@tanstack/react-query';

import {
  type EffectiveProfileCustomModes,
  useEffectiveProfileCustomModes,
} from './use-effective-profile-custom-modes';

// Hoisted so the `vi.mock` factories below can record into them without hitting
// the temporal dead zone while the mocked modules are imported.
const calls = vi.hoisted(() => [] as { tag: 'list' | 'listCombined'; enabled?: boolean }[]);

type AgentRead = {
  profileId: string;
  organizationId: string | undefined;
  enabled: boolean;
  includePersonal: boolean;
};

/**
 * Every `useAgentProfileAgents` call, so a test can prove the profile's agents
 * read fires immediately for an explicit profile and carries the right scope
 * and personal fallback. The module is mocked as a whole: the hook under test
 * decides which profile and scope to read, and the real read adds nothing those
 * assertions need.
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
}));

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }));

function profileRow(id: string, isDefault = false) {
  return {
    id,
    name: id,
    description: null,
    isDefault,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    varCount: 0,
    commandCount: 0,
    mcpServerCount: 0,
    skillCount: 0,
    agentCount: 0,
    kiloCommandCount: 0,
  };
}

type QueryResult = { data: unknown; isLoading: boolean; isSuccess?: boolean };

function mockQueries(results: { list: QueryResult; listCombined: QueryResult }): void {
  const normalized = {
    list: { isSuccess: results.list.data !== undefined, ...results.list },
    listCombined: { isSuccess: results.listCombined.data !== undefined, ...results.listCombined },
  };
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- partial query results; the hook reads only data/isLoading/isSuccess
  vi.mocked(useQuery).mockImplementation(
    ((options: { tag: keyof typeof results }) => normalized[options.tag]) as never
  );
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
  vi.mocked(useQuery).mockReset();
});

describe('useEffectiveProfileCustomModes', () => {
  it('reads an explicit org-context profile immediately without list reads', () => {
    // The combined list is still in flight and disabled for an explicit
    // profile; the agents read must not wait for it and must allow the caller's
    // personal profile to resolve under the organization context.
    mockQueries({
      list: { data: undefined, isLoading: false },
      listCombined: { data: undefined, isLoading: true },
    });

    const { result, agentsRead } = mount('org-1', 'p-recorded');

    expect(calls.find(call => call.tag === 'list')?.enabled).toBe(false);
    expect(calls.find(call => call.tag === 'listCombined')?.enabled).toBe(false);
    expect(agentsRead).toEqual({
      profileId: 'p-recorded',
      organizationId: 'org-1',
      enabled: true,
      includePersonal: true,
    });
    expect(result.settled).toBe(true);
  });

  it("reads an org context's effective default profile with personal fallback", () => {
    mockQueries({
      list: { data: undefined, isLoading: false },
      listCombined: {
        data: {
          orgProfiles: [],
          personalProfiles: [profileRow('p-personal-default')],
          effectiveDefaultId: 'p-personal-default',
        },
        isLoading: false,
      },
    });

    const { result, agentsRead } = mount('org-1', null);

    expect(calls.find(call => call.tag === 'list')?.enabled).toBe(false);
    expect(calls.find(call => call.tag === 'listCombined')?.enabled).toBe(true);
    expect(agentsRead).toEqual({
      profileId: 'p-personal-default',
      organizationId: 'org-1',
      enabled: true,
      includePersonal: true,
    });
    expect(result.settled).toBe(true);
  });

  it('reads an explicit personal-context profile without list reads', () => {
    mockQueries({
      list: { data: undefined, isLoading: true },
      listCombined: { data: undefined, isLoading: false },
    });

    const { result, agentsRead } = mount(undefined, 'p-personal');

    expect(calls.find(call => call.tag === 'list')?.enabled).toBe(false);
    expect(calls.find(call => call.tag === 'listCombined')?.enabled).toBe(false);
    expect(agentsRead).toEqual({
      profileId: 'p-personal',
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
    expect(result.settled).toBe(true);
  });

  it("falls back to the effective default profile's agents when none is recorded", () => {
    mockQueries({
      list: { data: [profileRow('p-default', true)], isLoading: false },
      listCombined: { data: undefined, isLoading: false },
    });

    const { result, agentsRead } = mount(undefined, null);

    expect(calls.find(call => call.tag === 'list')?.enabled).toBe(true);
    expect(calls.find(call => call.tag === 'listCombined')?.enabled).toBe(false);
    expect(agentsRead).toEqual({
      profileId: 'p-default',
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
    expect(result.settled).toBe(true);
  });

  it('disables every read when the caller holds the hook', () => {
    mockQueries({
      list: { data: [profileRow('p-default', true)], isLoading: false },
      listCombined: {
        data: {
          orgProfiles: [profileRow('p-org')],
          personalProfiles: [],
          effectiveDefaultId: 'p-org',
        },
        isLoading: false,
      },
    });

    const { result, agentsRead } = mount('org-1', 'p-recorded', { enabled: false });

    expect(calls.every(call => call.enabled === false)).toBe(true);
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
