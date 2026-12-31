import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type EffectiveProfileCustomModes,
  useEffectiveProfileCustomModes,
} from './use-effective-profile-custom-modes';

type AgentRead = {
  profileId: string | undefined;
  organizationId: string | undefined;
  enabled: boolean;
  includePersonal: boolean;
};

/**
 * Every `useAgentProfileAgents` call, so a test can prove the hook fires the
 * agents read immediately, in a single call, and carries the right scope and
 * personal fallback. The module is mocked as a whole: the hook under test
 * decides which profile and scope to read, and the real read adds nothing
 * those assertions need.
 */
const agentReads = vi.hoisted(() => [] as AgentRead[]);
const agentResult = vi.hoisted(() => ({
  current: { data: undefined as unknown, isLoading: false, isSuccess: true },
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
  agentReads.splice(0);
  agentResult.current = { data: undefined, isLoading: false, isSuccess: true };
});

describe('useEffectiveProfileCustomModes', () => {
  it('reads an explicit org-context profile immediately in one agents call', () => {
    const { result, agentsRead } = mount('org-1', 'p-recorded');

    expect(agentReads).toHaveLength(1);
    expect(agentsRead).toEqual({
      profileId: 'p-recorded',
      organizationId: 'org-1',
      enabled: true,
      includePersonal: true,
    });
    expect(result.settled).toBe(true);
  });

  it("asks the server to resolve an org context's effective default in one agents call", () => {
    const { result, agentsRead } = mount('org-1', null);

    expect(agentReads).toHaveLength(1);
    expect(agentsRead).toEqual({
      profileId: undefined,
      organizationId: 'org-1',
      enabled: true,
      includePersonal: true,
    });
    expect(result.settled).toBe(true);
  });

  it('reads an explicit personal-context profile immediately in one agents call', () => {
    const { result, agentsRead } = mount(undefined, 'p-personal');

    expect(agentReads).toHaveLength(1);
    expect(agentsRead).toEqual({
      profileId: 'p-personal',
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
    expect(result.settled).toBe(true);
  });

  it('asks the server to resolve the personal default when no profile is recorded', () => {
    const { result, agentsRead } = mount(undefined, null);

    expect(agentReads).toHaveLength(1);
    expect(agentsRead).toEqual({
      profileId: undefined,
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
    expect(result.settled).toBe(true);
  });

  it('keeps an empty recorded profile id disabled instead of resolving a default', () => {
    const { agentsRead } = mount(undefined, '');

    expect(agentsRead).toEqual({
      profileId: '',
      organizationId: undefined,
      enabled: true,
      includePersonal: false,
    });
  });

  it('disables the agents read and settles nothing when the caller holds the hook', () => {
    agentResult.current = {
      data: [{ slug: 'role', name: 'Role', config: { mode: 'primary' } }],
      isLoading: false,
      isSuccess: true,
    };

    const { result, agentsRead } = mount('org-1', 'p-recorded', { enabled: false });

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

  it('reports empty options and not settled when the agents query has not succeeded', () => {
    agentResult.current = { data: undefined, isLoading: true, isSuccess: false };

    const { result, agentsRead } = mount(undefined, null);

    expect(agentReads).toHaveLength(1);
    expect(agentsRead?.enabled).toBe(true);
    expect(result.profileAgents).toEqual([]);
    expect(result.customOptions).toEqual([]);
    expect(result.isLoading).toBe(true);
    expect(result.settled).toBe(false);
  });
});
