import * as React from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  type EffectiveProfileCustomModes,
  useEffectiveProfileCustomModes,
} from './use-effective-profile-custom-modes';

// Hoisted so the `vi.mock` factories below can record into them without hitting
// the temporal dead zone while the mocked modules are imported.
const serverReads = vi.hoisted(
  () =>
    [] as {
      profileId: string | null | undefined;
      organizationId: string | undefined;
      enabled: boolean;
    }[]
);
const otherResults = vi.hoisted(() => [] as string[]);

let queryResult: { data: unknown; isLoading: boolean; isSuccess: boolean } = {
  data: undefined,
  isLoading: false,
  isSuccess: false,
};

vi.mock('@/lib/hooks/use-agent-profiles', () => ({
  useResolvedAgentProfileAgents: (
    profileId: string | null | undefined,
    organizationId: string | undefined,
    enabled: boolean
  ) => {
    serverReads.push({ profileId, organizationId, enabled });
    return queryResult;
  },
}));

// The picker must not read the profile lists or the per-profile agents
// procedure to resolve ownership/defaults any more.
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentProfiles: {
      list: {
        queryOptions: () => {
          otherResults.push('list');
          return { tag: 'list' };
        },
      },
      listCombined: {
        queryOptions: () => {
          otherResults.push('listCombined');
          return { tag: 'listCombined' };
        },
      },
      agents: {
        queryOptions: () => {
          otherResults.push('agents');
          return { tag: 'agents' };
        },
      },
    },
  }),
  trpcClient: {},
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => {
    otherResults.push('useQuery');
    return { data: undefined, isLoading: false, isSuccess: false };
  },
}));

function agent(slug: string, name: string) {
  return {
    id: `agent-${slug}`,
    slug,
    name,
    config: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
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
  const result = useEffectiveProfileCustomModes(
    organizationId,
    profileId,
    enabled === undefined ? {} : { enabled }
  );
  resultRef.current = result;
  return null;
}

function mount({
  organizationId,
  profileId,
  enabled,
}: {
  organizationId?: string;
  profileId?: string | null;
  enabled?: boolean;
}): EffectiveProfileCustomModes {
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
  return result;
}

beforeEach(() => {
  serverReads.splice(0);
  otherResults.splice(0);
  queryResult = { data: undefined, isLoading: false, isSuccess: false };
});

describe('useEffectiveProfileCustomModes', () => {
  it('resolves an org explicit profile in one server read with its organization id', () => {
    queryResult = { data: [agent('reviewer', 'Reviewer')], isLoading: false, isSuccess: true };

    const result = mount({ organizationId: 'org-1', profileId: 'p-recorded' });

    expect(serverReads).toEqual([
      { profileId: 'p-recorded', organizationId: 'org-1', enabled: true },
    ]);
    expect(otherResults).toEqual([]);
    expect(result.profileAgents.map(entry => entry.slug)).toEqual(['reviewer']);
    expect(result.customOptions.map(option => option.value)).toEqual(['reviewer']);
    expect(result.isLoading).toBe(false);
    expect(result.settled).toBe(true);
  });

  it('resolves an explicit personal profile without an organization id', () => {
    queryResult = { data: [], isLoading: false, isSuccess: true };

    mount({ profileId: 'p-personal' });

    expect(serverReads).toEqual([
      { profileId: 'p-personal', organizationId: undefined, enabled: true },
    ]);
    expect(otherResults).toEqual([]);
  });

  it('lets the server resolve the effective default when no profile is recorded', () => {
    queryResult = {
      data: [agent('default-role', 'Default role')],
      isLoading: false,
      isSuccess: true,
    };

    const result = mount({ organizationId: 'org-1', profileId: null });

    expect(serverReads).toEqual([{ profileId: null, organizationId: 'org-1', enabled: true }]);
    expect(otherResults).toEqual([]);
    expect(result.profileAgents.map(entry => entry.slug)).toEqual(['default-role']);
    expect(result.settled).toBe(true);
  });

  it('settles to an empty list when the server finds no default profile', () => {
    queryResult = { data: [], isLoading: false, isSuccess: true };

    const result = mount({ profileId: null });

    expect(result.profileAgents).toEqual([]);
    expect(result.customOptions).toEqual([]);
    expect(result.settled).toBe(true);
  });

  it('leaves a missing or foreign explicit profile unsettled', () => {
    queryResult = { data: undefined, isLoading: false, isSuccess: false };

    const result = mount({ organizationId: 'org-1', profileId: 'p-foreign' });

    expect(result.profileAgents).toEqual([]);
    expect(result.customOptions).toEqual([]);
    expect(result.settled).toBe(false);
  });

  it('holds the server read and hides agents while disabled', () => {
    queryResult = {
      data: [agent('reviewer', 'Reviewer')],
      isLoading: true,
      isSuccess: true,
    };

    const result = mount({
      organizationId: 'org-1',
      profileId: 'p-recorded',
      enabled: false,
    });

    expect(serverReads).toEqual([
      { profileId: 'p-recorded', organizationId: 'org-1', enabled: false },
    ]);
    expect(result.profileAgents).toEqual([]);
    expect(result.customOptions).toEqual([]);
    expect(result.isLoading).toBe(false);
    expect(result.settled).toBe(false);
  });
});
