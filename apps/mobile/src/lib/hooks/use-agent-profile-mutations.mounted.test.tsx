/* eslint-disable max-lines -- one mounted suite covers delete scoping, scoped invalidation, create cache insertion, and toast copy */
import { type MobileRouter } from '@kilocode/trpc/mobile';
import { type ReactNode } from 'react';
import { act } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner-native';

import { i18n } from '@/i18n';
import { useTriggerProfiles } from '@/lib/cloud-triggers/use-trigger-options';
import { type AgentProfileOwnerType } from '@/lib/hooks/agent-profile-types';
import { useAgentProfileMutations } from '@/lib/hooks/use-agent-profile-mutations';
import {
  useAgentProfileList,
  useAgentProfileMetadataList,
  useAgentProfileVars,
} from '@/lib/hooks/use-agent-profiles';
import { trpcClient, TRPCProvider, useTRPC } from '@/lib/trpc';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

const transport = vi.hoisted(() =>
  vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
);
const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn<(message: string) => void>(),
}));

// vi.mock factories are hoisted above static imports, so they import lazily.
vi.mock('@/lib/trpc', async () => {
  const { createTRPCContext } = await import('@trpc/tanstack-react-query');
  const { createTRPCClient, httpLink } = await import('@trpc/client');
  return {
    ...createTRPCContext<MobileRouter>(),
    trpcClient: createTRPCClient<MobileRouter>({
      links: [httpLink({ url: 'https://profiles.test/api/trpc', fetch: transport })],
    }),
  };
});
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('react-native', () => ({ AccessibilityInfo: accessibilityMock }));

const responses: Record<string, unknown> = {
  'agentProfiles.list': [],
  'agentProfiles.vars': [
    {
      key: 'API_BASE',
      value: 'http://localhost:3000',
      isSecret: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  'agentProfiles.delete': { success: true },
  'agentProfiles.update': { success: true },
  'agentProfiles.overview': { id: 'profile-1', name: 'Profile' },
  'agentProfiles.listMetadata': [{ id: 'profile-1', name: 'Profile', isDefault: false }],
  'agentProfiles.listCombined': {
    orgProfiles: [],
    personalProfiles: [],
    effectiveDefaultId: null,
  },
};

function procedureOf(input: RequestInfo | URL): string {
  const url = new URL(input instanceof Request ? input.url : input.toString());
  return url.pathname.replace('/api/trpc/', '');
}

function callsTo(procedure: string): number {
  return transport.mock.calls.filter(([input]) => procedureOf(input) === procedure).length;
}

type DeleteProfile = (input: { profileId: string }) => Promise<unknown>;

/** The profile Overview screen's queries: the list behind it, the detail, and its mutations. */
function ProfileOverviewProbe({ holder }: { holder: { current: DeleteProfile | null } }) {
  useAgentProfileList();
  useAgentProfileVars('profile-1');
  holder.current = useAgentProfileMutations().deleteProfile.mutateAsync;
  return null;
}

describe('useAgentProfileMutations deleteProfile', () => {
  beforeEach(() => {
    transport.mockReset().mockImplementation(async input => {
      await Promise.resolve();
      return Response.json({ result: { data: responses[procedureOf(input)] } });
    });
  });

  it('refetches the profile list but not the deleted profile while its screen is mounted', async () => {
    const queryClient = createTestQueryClient();
    const holder: { current: DeleteProfile | null } = { current: null };
    const { unmount } = await renderWithProviders(<ProfileOverviewProbe holder={holder} />, {
      queryClient,
      wrapper: ({ children }: { children: ReactNode }) => (
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {children}
        </TRPCProvider>
      ),
    });
    await waitFor(() => callsTo('agentProfiles.vars') === 1 && callsTo('agentProfiles.list') === 1);

    await act(async () => {
      await holder.current?.({ profileId: 'profile-1' });
    });

    await waitFor(() => callsTo('agentProfiles.list') === 2);
    expect(callsTo('agentProfiles.vars')).toBe(1);
    unmount();
  });
});

type UpdateScopedProfile = (input: { profileId: string; name: string }) => Promise<unknown>;

/** The overview list plus two profiles' section reads and one profile summary. */
function UpdateScopeProbe({
  holder,
  organizationId,
}: {
  holder: { current: UpdateScopedProfile | null };
  organizationId: string;
}) {
  useAgentProfileList(organizationId);
  useAgentProfileVars('profile-1', organizationId);
  useAgentProfileVars('profile-2', organizationId);
  useAgentProfileMetadataList(organizationId);
  holder.current = useAgentProfileMutations(organizationId).update.mutateAsync;
  return null;
}

describe('useAgentProfileMutations scoped invalidation', () => {
  beforeEach(() => {
    transport.mockReset().mockImplementation(async input => {
      await Promise.resolve();
      return Response.json({ result: { data: responses[procedureOf(input)] } });
    });
  });

  it('refetches only the organization list and edited profile summary on update', async () => {
    const queryClient = createTestQueryClient();
    const holder: { current: UpdateScopedProfile | null } = { current: null };
    const { unmount } = await renderWithProviders(
      <UpdateScopeProbe holder={holder} organizationId="org-1" />,
      {
        queryClient,
        wrapper: ({ children }: { children: ReactNode }) => (
          <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
            {children}
          </TRPCProvider>
        ),
      }
    );
    await waitFor(
      () =>
        callsTo('agentProfiles.listCombined') === 1 &&
        callsTo('agentProfiles.vars') === 2 &&
        callsTo('agentProfiles.listMetadata') === 1
    );

    await act(async () => {
      await holder.current?.({ profileId: 'profile-1', name: 'Renamed' });
    });

    await waitFor(
      () =>
        callsTo('agentProfiles.listCombined') === 2 && callsTo('agentProfiles.listMetadata') === 2
    );
    expect(callsTo('agentProfiles.vars')).toBe(2);
    expect(callsTo('agentProfiles.overview')).toBe(0);
    expect(callsTo('agentProfiles.get')).toBe(0);
    unmount();
  });
});

type DefaultMutation = (input: { profileId: string; organizationId?: string }) => Promise<unknown>;

type ScopedDefaultHandle = {
  orgOne: DefaultMutation;
  orgTwo: DefaultMutation;
  personal: DefaultMutation;
  trpc: ReturnType<typeof useTRPC>;
};

/** Two organizations' and the personal default switches sharing one query cache. */
function ScopedDefaultProbe({ holder }: { holder: { current: ScopedDefaultHandle | null } }) {
  const trpc = useTRPC();
  holder.current = {
    orgOne: useAgentProfileMutations('org-1').setAsDefault.mutateAsync,
    orgTwo: useAgentProfileMutations('org-2').setAsDefault.mutateAsync,
    personal: useAgentProfileMutations().setAsDefault.mutateAsync,
    trpc,
  };
  return null;
}

describe('useAgentProfileMutations scoped default generations', () => {
  beforeEach(() => {
    transport.mockReset();
  });

  it('keeps another organization mutation from suppressing rollback of a failed default switch', async () => {
    const first = deferredResponse();
    const second = deferredResponse();
    let calls = 0;
    transport.mockImplementation(() => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    });
    const queryClient = createTestQueryClient();
    const holder: { current: ScopedDefaultHandle | null } = { current: null };
    const { unmount } = await renderWithProviders(<ScopedDefaultProbe holder={holder} />, {
      queryClient,
      wrapper: ({ children }: { children: ReactNode }) => (
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {children}
        </TRPCProvider>
      ),
    });
    const handles = holder.current;
    if (handles === null) {
      throw new Error('scoped default probe did not render');
    }
    const orgOneKey = handles.trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' });
    const orgTwoKey = handles.trpc.agentProfiles.list.queryKey({ organizationId: 'org-2' });
    queryClient.setQueryData(orgOneKey, [
      profileSummary({ id: 'org-one-a', isDefault: true }),
      profileSummary({ id: 'org-one-b', isDefault: false }),
    ]);
    queryClient.setQueryData(orgTwoKey, [
      profileSummary({ id: 'org-two-a', isDefault: true }),
      profileSummary({ id: 'org-two-b', isDefault: false }),
    ]);

    const failed = handles.orgOne({ profileId: 'org-one-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 1);
    const other = handles.orgTwo({ profileId: 'org-two-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 2);

    first.resolve(
      Response.json(
        {
          error: {
            message: 'boom',
            code: -32_603,
            data: {
              code: 'INTERNAL_SERVER_ERROR',
              httpStatus: 500,
              path: 'agentProfiles.setAsDefault',
            },
          },
        },
        { status: 500 }
      )
    );
    await act(async () => {
      try {
        await failed;
      } catch {
        // Expected rejection; the test asserts the optimistic cache rollback.
      }
    });

    expect(queryClient.getQueryData(orgOneKey)).toMatchObject([
      { id: 'org-one-a', isDefault: true },
      { id: 'org-one-b', isDefault: false },
    ]);

    second.resolve(Response.json({ result: { data: { success: true } } }));
    await act(async () => {
      await other;
    });
    unmount();
  });

  it('keeps a failed personal default rollback from stomping an organization optimistic default', async () => {
    const first = deferredResponse();
    const second = deferredResponse();
    let calls = 0;
    transport.mockImplementation(() => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    });
    const queryClient = createTestQueryClient();
    const holder: { current: ScopedDefaultHandle | null } = { current: null };
    const { unmount } = await renderWithProviders(<ScopedDefaultProbe holder={holder} />, {
      queryClient,
      wrapper: ({ children }: { children: ReactNode }) => (
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {children}
        </TRPCProvider>
      ),
    });
    const handles = holder.current;
    if (handles === null) {
      throw new Error('scoped default probe did not render');
    }
    const combinedKey = handles.trpc.agentProfiles.listCombined.queryKey({
      organizationId: 'org-1',
    });
    queryClient.setQueryData(combinedKey, {
      orgProfiles: [
        profileSummary({ id: 'org-a', isDefault: true, ownerType: 'organization' }),
        profileSummary({ id: 'org-b', isDefault: false, ownerType: 'organization' }),
      ],
      personalProfiles: [
        profileSummary({ id: 'personal-a', isDefault: true, ownerType: 'user' }),
        profileSummary({ id: 'personal-b', isDefault: false, ownerType: 'user' }),
      ],
      effectiveDefaultId: 'personal-a',
    });

    const failedPersonal = handles.personal({ profileId: 'personal-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 1);
    const orgSwitch = handles.orgOne({ profileId: 'org-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 2);

    first.resolve(
      Response.json(
        {
          error: {
            message: 'boom',
            code: -32_603,
            data: {
              code: 'INTERNAL_SERVER_ERROR',
              httpStatus: 500,
              path: 'agentProfiles.setAsDefault',
            },
          },
        },
        { status: 500 }
      )
    );
    await act(async () => {
      try {
        await failedPersonal;
      } catch {
        // Expected rejection; the test asserts the newer optimistic write survives.
      }
    });

    expect(queryClient.getQueryData(combinedKey)).toMatchObject({
      orgProfiles: [
        { id: 'org-a', isDefault: false },
        { id: 'org-b', isDefault: true },
      ],
    });

    second.resolve(Response.json({ result: { data: { success: true } } }));
    await act(async () => {
      await orgSwitch;
    });
    unmount();
  });

  it('keeps a failed organization default rollback from stomping a personal optimistic default', async () => {
    const first = deferredResponse();
    const second = deferredResponse();
    let calls = 0;
    transport.mockImplementation(() => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    });
    const queryClient = createTestQueryClient();
    const holder: { current: ScopedDefaultHandle | null } = { current: null };
    const { unmount } = await renderWithProviders(<ScopedDefaultProbe holder={holder} />, {
      queryClient,
      wrapper: ({ children }: { children: ReactNode }) => (
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {children}
        </TRPCProvider>
      ),
    });
    const handles = holder.current;
    if (handles === null) {
      throw new Error('scoped default probe did not render');
    }
    const combinedKey = handles.trpc.agentProfiles.listCombined.queryKey({
      organizationId: 'org-1',
    });
    queryClient.setQueryData(combinedKey, {
      orgProfiles: [
        profileSummary({ id: 'org-a', isDefault: true, ownerType: 'organization' }),
        profileSummary({ id: 'org-b', isDefault: false, ownerType: 'organization' }),
      ],
      personalProfiles: [
        profileSummary({ id: 'personal-a', isDefault: true, ownerType: 'user' }),
        profileSummary({ id: 'personal-b', isDefault: false, ownerType: 'user' }),
      ],
      effectiveDefaultId: 'personal-a',
    });

    const failedOrg = handles.orgOne({ profileId: 'org-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 1);
    const personalSwitch = handles.personal({ profileId: 'personal-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 2);

    first.resolve(
      Response.json(
        {
          error: {
            message: 'boom',
            code: -32_603,
            data: {
              code: 'INTERNAL_SERVER_ERROR',
              httpStatus: 500,
              path: 'agentProfiles.setAsDefault',
            },
          },
        },
        { status: 500 }
      )
    );
    await act(async () => {
      try {
        await failedOrg;
      } catch {
        // Expected rejection; the test asserts the newer optimistic write survives.
      }
    });

    expect(queryClient.getQueryData(combinedKey)).toMatchObject({
      personalProfiles: [
        { id: 'personal-a', isDefault: false },
        { id: 'personal-b', isDefault: true },
      ],
      effectiveDefaultId: 'personal-b',
    });

    second.resolve(Response.json({ result: { data: { success: true } } }));
    await act(async () => {
      await personalSwitch;
    });
    unmount();
  });

  it('restores both fields when personal and organization defaults fail in sequence', async () => {
    const personalResult = deferredResponse();
    const orgResult = deferredResponse();
    let calls = 0;
    transport.mockImplementation(input => {
      if (procedureOf(input) !== 'agentProfiles.setAsDefault') {
        return Promise.resolve(Response.json({ result: { data: responses[procedureOf(input)] } }));
      }
      calls += 1;
      return calls === 1 ? personalResult.promise : orgResult.promise;
    });
    const queryClient = createTestQueryClient();
    const holder: { current: ScopedDefaultHandle | null } = { current: null };
    const { unmount } = await renderWithProviders(<ScopedDefaultProbe holder={holder} />, {
      queryClient,
      wrapper: ({ children }: { children: ReactNode }) => (
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {children}
        </TRPCProvider>
      ),
    });
    const handles = holder.current;
    if (handles === null) {
      throw new Error('scoped default probe did not render');
    }
    const combinedKey = handles.trpc.agentProfiles.listCombined.queryKey({
      organizationId: 'org-1',
    });
    const initial = {
      orgProfiles: [
        profileSummary({ id: 'org-a', isDefault: true, ownerType: 'organization' }),
        profileSummary({ id: 'org-b', isDefault: false, ownerType: 'organization' }),
      ],
      personalProfiles: [
        profileSummary({ id: 'personal-a', isDefault: true, ownerType: 'user' }),
        profileSummary({ id: 'personal-b', isDefault: false, ownerType: 'user' }),
      ],
      effectiveDefaultId: 'personal-a',
    };
    queryClient.setQueryData(combinedKey, initial);

    const failedPersonal = handles.personal({ profileId: 'personal-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 1);
    const failedOrg = handles.orgOne({ profileId: 'org-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 2);

    personalResult.resolve(
      Response.json(
        {
          error: {
            message: 'boom',
            code: -32_603,
            data: {
              code: 'INTERNAL_SERVER_ERROR',
              httpStatus: 500,
              path: 'agentProfiles.setAsDefault',
            },
          },
        },
        { status: 500 }
      )
    );
    await act(async () => {
      try {
        await failedPersonal;
      } catch {
        // Expected rejection; the organization optimistic write must survive it.
      }
    });
    expect(queryClient.getQueryData(combinedKey)).toMatchObject({
      orgProfiles: [
        { id: 'org-a', isDefault: false },
        { id: 'org-b', isDefault: true },
      ],
      personalProfiles: [
        { id: 'personal-a', isDefault: true },
        { id: 'personal-b', isDefault: false },
      ],
      effectiveDefaultId: 'personal-a',
    });

    orgResult.resolve(
      Response.json(
        {
          error: {
            message: 'boom',
            code: -32_603,
            data: {
              code: 'INTERNAL_SERVER_ERROR',
              httpStatus: 500,
              path: 'agentProfiles.setAsDefault',
            },
          },
        },
        { status: 500 }
      )
    );
    await act(async () => {
      try {
        await failedOrg;
      } catch {
        // Expected rejection; the failed personal default must not be restored.
      }
    });
    expect(queryClient.getQueryData(combinedKey)).toMatchObject(initial);
    unmount();
  });

  it('restores both fields when organization and personal defaults fail in reverse order', async () => {
    const orgResult = deferredResponse();
    const personalResult = deferredResponse();
    let calls = 0;
    transport.mockImplementation(input => {
      if (procedureOf(input) !== 'agentProfiles.setAsDefault') {
        return Promise.resolve(Response.json({ result: { data: responses[procedureOf(input)] } }));
      }
      calls += 1;
      return calls === 1 ? orgResult.promise : personalResult.promise;
    });
    const queryClient = createTestQueryClient();
    const holder: { current: ScopedDefaultHandle | null } = { current: null };
    const { unmount } = await renderWithProviders(<ScopedDefaultProbe holder={holder} />, {
      queryClient,
      wrapper: ({ children }: { children: ReactNode }) => (
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {children}
        </TRPCProvider>
      ),
    });
    const handles = holder.current;
    if (handles === null) {
      throw new Error('scoped default probe did not render');
    }
    const combinedKey = handles.trpc.agentProfiles.listCombined.queryKey({
      organizationId: 'org-1',
    });
    const initial = {
      orgProfiles: [
        profileSummary({ id: 'org-a', isDefault: true, ownerType: 'organization' }),
        profileSummary({ id: 'org-b', isDefault: false, ownerType: 'organization' }),
      ],
      personalProfiles: [
        profileSummary({ id: 'personal-a', isDefault: true, ownerType: 'user' }),
        profileSummary({ id: 'personal-b', isDefault: false, ownerType: 'user' }),
      ],
      effectiveDefaultId: 'personal-a',
    };
    queryClient.setQueryData(combinedKey, initial);

    const failedOrg = handles.orgOne({ profileId: 'org-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 1);
    const failedPersonal = handles.personal({ profileId: 'personal-b' });
    await waitFor(() => callsTo('agentProfiles.setAsDefault') === 2);

    orgResult.resolve(
      Response.json(
        {
          error: {
            message: 'boom',
            code: -32_603,
            data: {
              code: 'INTERNAL_SERVER_ERROR',
              httpStatus: 500,
              path: 'agentProfiles.setAsDefault',
            },
          },
        },
        { status: 500 }
      )
    );
    await act(async () => {
      try {
        await failedOrg;
      } catch {
        // Expected rejection; the personal optimistic write must survive it.
      }
    });
    expect(queryClient.getQueryData(combinedKey)).toMatchObject({
      orgProfiles: [
        { id: 'org-a', isDefault: true },
        { id: 'org-b', isDefault: false },
      ],
      personalProfiles: [
        { id: 'personal-a', isDefault: false },
        { id: 'personal-b', isDefault: true },
      ],
      effectiveDefaultId: 'personal-b',
    });

    personalResult.resolve(
      Response.json(
        {
          error: {
            message: 'boom',
            code: -32_603,
            data: {
              code: 'INTERNAL_SERVER_ERROR',
              httpStatus: 500,
              path: 'agentProfiles.setAsDefault',
            },
          },
        },
        { status: 500 }
      )
    );
    await act(async () => {
      try {
        await failedPersonal;
      } catch {
        // Expected rejection; the failed organization default must not be restored.
      }
    });
    expect(queryClient.getQueryData(combinedKey)).toMatchObject(initial);
    unmount();
  });
});

type MetadataMutationHandles = {
  create: (input: CreateProfileInput) => Promise<unknown>;
  update: (input: { profileId: string; name: string }) => Promise<unknown>;
  deleteProfile: (input: { profileId: string }) => Promise<unknown>;
};

/** The profile mutations plus the metadata lists for personal and two organizations. */
function MetadataScopeProbe({
  holder,
  organizationId,
}: {
  holder: { current: MetadataMutationHandles | null };
  organizationId?: string;
}) {
  useAgentProfileMetadataList();
  useAgentProfileMetadataList('org-1');
  useAgentProfileMetadataList('org-2');
  const mutations = useAgentProfileMutations(organizationId);
  holder.current = {
    create: mutations.create.mutateAsync,
    update: mutations.update.mutateAsync,
    deleteProfile: mutations.deleteProfile.mutateAsync,
  };
  return null;
}

function metadataScopeCalls(scope: string | undefined): number {
  return transport.mock.calls.filter(([input]) => {
    if (procedureOf(input) !== 'agentProfiles.listMetadata') {
      return false;
    }
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const raw = url.searchParams.get('input');
    if (raw === null) {
      return false;
    }
    const parsed = JSON.parse(raw) as {
      json?: { organizationId?: string };
      organizationId?: string;
    };
    return (parsed.json ?? parsed).organizationId === scope;
  }).length;
}

describe('useAgentProfileMutations metadata invalidation scope', () => {
  beforeEach(() => {
    transport.mockReset().mockImplementation(async input => {
      await Promise.resolve();
      const procedure = procedureOf(input);
      const data =
        procedure === 'agentProfiles.create' ? { id: 'created-profile' } : responses[procedure];
      return Response.json({ result: { data } });
    });
  });

  async function mountMetadataScopeProbe(organizationId?: string) {
    const queryClient = createTestQueryClient();
    const holder: { current: MetadataMutationHandles | null } = { current: null };
    const { unmount } = await renderWithProviders(
      <MetadataScopeProbe holder={holder} organizationId={organizationId} />,
      {
        queryClient,
        wrapper: ({ children }: { children: ReactNode }) => (
          <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
            {children}
          </TRPCProvider>
        ),
      }
    );
    await waitFor(() => callsTo('agentProfiles.listMetadata') === 3);
    const current = holder.current;
    if (current === null) {
      throw new Error('metadata scope probe did not render');
    }
    return { handles: current, unmount };
  }

  it('refetches only the organization metadata list on organization create', async () => {
    const { handles, unmount } = await mountMetadataScopeProbe('org-1');
    await act(async () => {
      await handles.create({ name: 'Team setup' });
    });

    await waitFor(() => metadataScopeCalls('org-1') === 2);
    expect(metadataScopeCalls(undefined)).toBe(1);
    expect(metadataScopeCalls('org-2')).toBe(1);
    unmount();
  });

  it('refetches only the personal metadata list on personal create and rename', async () => {
    const { handles, unmount } = await mountMetadataScopeProbe();
    await act(async () => {
      await handles.create({ name: 'Personal setup' });
    });
    await waitFor(() => metadataScopeCalls(undefined) === 2);

    await act(async () => {
      await handles.update({ profileId: 'profile-1', name: 'Renamed' });
    });
    await waitFor(() => metadataScopeCalls(undefined) === 3);

    expect(metadataScopeCalls('org-1')).toBe(1);
    expect(metadataScopeCalls('org-2')).toBe(1);
    unmount();
  });

  it('refetches only the organization metadata list on organization delete', async () => {
    const { handles, unmount } = await mountMetadataScopeProbe('org-1');
    await act(async () => {
      await handles.deleteProfile({ profileId: 'profile-1' });
    });

    await waitFor(() => metadataScopeCalls('org-1') === 2);
    expect(metadataScopeCalls(undefined)).toBe(1);
    expect(metadataScopeCalls('org-2')).toBe(1);
    unmount();
  });
});

type CreateProfileInput = {
  name: string;
  description?: string;
  vars?: { key: string; value: string; isSecret: boolean }[];
  commands?: string[];
  setAsDefault?: boolean;
  organizationId?: string;
};

type CreateProfile = (input: CreateProfileInput) => Promise<unknown>;

/** The composer's Save as profile path: a write under the session's organization. */
function CreateProfileProbe({ holder }: { holder: { current: CreateProfile | null } }) {
  holder.current = useAgentProfileMutations('org-1').create.mutateAsync;
  return null;
}

// The refusal `ensureOrganizationAccess` throws for a role that cannot manage
// the organization's profiles.
const ROLE_DENIED = 'You do not have the required organizational role to access this feature';

/** A rejected organization profile write, as the tRPC client reports it. */
function deniedResponse(message = ROLE_DENIED) {
  return Response.json(
    {
      error: {
        message,
        code: -32_003,
        data: { code: 'UNAUTHORIZED', httpStatus: 401, path: 'agentProfiles.create' },
      },
    },
    { status: 401 }
  );
}

function mountCreateProbe(holder: { current: CreateProfile | null }) {
  const queryClient = createTestQueryClient();
  return renderWithProviders(<CreateProfileProbe holder={holder} />, {
    queryClient,
    wrapper: ({ children }: { children: ReactNode }) => (
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        {children}
      </TRPCProvider>
    ),
  });
}

type CreateCacheHolder = {
  create: CreateProfile;
  trpc: ReturnType<typeof useTRPC>;
};

/** The create path plus the tRPC key helpers, so a test can seed and inspect caches. */
function CreateCacheProbe({
  holder,
  organizationId,
}: {
  holder: { current: CreateCacheHolder | null };
  organizationId?: string;
}) {
  const trpc = useTRPC();
  holder.current = {
    create: useAgentProfileMutations(organizationId).create.mutateAsync,
    trpc,
  };
  return null;
}

async function mountCreateCacheProbe(organizationId?: string) {
  const queryClient = createTestQueryClient();
  const holder: { current: CreateCacheHolder | null } = { current: null };
  const { unmount } = await renderWithProviders(
    <CreateCacheProbe holder={holder} organizationId={organizationId} />,
    {
      queryClient,
      wrapper: ({ children }: { children: ReactNode }) => (
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {children}
        </TRPCProvider>
      ),
    }
  );
  const current = holder.current;
  if (current === null) {
    throw new Error('create cache probe did not render');
  }
  return { queryClient, holder: current, unmount };
}

/** The mounted list plus the create mutation, to race the list read against create. */
function CreateWithListProbe({
  holder,
  organizationId,
}: {
  holder: { current: CreateCacheHolder | null };
  organizationId?: string;
}) {
  const trpc = useTRPC();
  useAgentProfileList(organizationId);
  holder.current = {
    create: useAgentProfileMutations(organizationId).create.mutateAsync,
    trpc,
  };
  return null;
}

/** The trigger picker's organization list alongside a personal create. */
function PersonalCreateWithOrgListProbe({
  holder,
}: {
  holder: { current: CreateCacheHolder | null };
}) {
  const trpc = useTRPC();
  useTriggerProfiles('org-1', true);
  holder.current = {
    create: useAgentProfileMutations().create.mutateAsync,
    trpc,
  };
  return null;
}

async function mountCreateWithListProbe(organizationId?: string) {
  const queryClient = createTestQueryClient();
  const holder: { current: CreateCacheHolder | null } = { current: null };
  const { unmount } = await renderWithProviders(
    <CreateWithListProbe holder={holder} organizationId={organizationId} />,
    {
      queryClient,
      wrapper: ({ children }: { children: ReactNode }) => (
        <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
          {children}
        </TRPCProvider>
      ),
    }
  );
  const current = holder.current;
  if (current === null) {
    throw new Error('create with list probe did not render');
  }
  return { queryClient, holder: current, unmount };
}

function deferredResponse() {
  return Promise.withResolvers<Response>();
}

type ProfileSummaryFixture = {
  id: string;
  name: string;
  description: null;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  varCount: number;
  commandCount: number;
  mcpServerCount: number;
  skillCount: number;
  agentCount: number;
  kiloCommandCount: number;
  instructionCount: number;
};

function profileSummary(
  overrides: Partial<ProfileSummaryFixture> & { ownerType: AgentProfileOwnerType }
): ProfileSummaryFixture & { ownerType: AgentProfileOwnerType };
function profileSummary(overrides?: Partial<ProfileSummaryFixture>): ProfileSummaryFixture;
function profileSummary(
  overrides: Partial<ProfileSummaryFixture> = {}
): ProfileSummaryFixture & { ownerType?: AgentProfileOwnerType } {
  return {
    id: 'profile-1',
    name: 'Profile',
    description: null,
    isDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    varCount: 0,
    commandCount: 0,
    mcpServerCount: 0,
    skillCount: 0,
    agentCount: 0,
    kiloCommandCount: 0,
    instructionCount: 0,
    ...overrides,
  };
}

/** The Advanced Configuration panel's Save as profile path: it states the refusal itself. */
function QuietCreateProfileProbe({ holder }: { holder: { current: CreateProfile | null } }) {
  holder.current = useAgentProfileMutations('org-1', {
    quietCreateErrorToast: true,
  }).create.mutateAsync;
  return null;
}

type UpdateProfile = (input: { profileId: string; name?: string }) => Promise<unknown>;

/**
 * The Overview screen's rename path. It asks for the quiet create as well, so
 * the case below fails if that option ever reaches a mutation other than
 * `create`: the update here must still toast.
 */
function UpdateProfileProbe({ holder }: { holder: { current: UpdateProfile | null } }) {
  holder.current = useAgentProfileMutations('org-1', {
    quietCreateErrorToast: true,
  }).update.mutateAsync;
  return null;
}

function mountQuietCreateProbe(holder: { current: CreateProfile | null }) {
  const queryClient = createTestQueryClient();
  return renderWithProviders(<QuietCreateProfileProbe holder={holder} />, {
    queryClient,
    wrapper: ({ children }: { children: ReactNode }) => (
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        {children}
      </TRPCProvider>
    ),
  });
}

function mountUpdateProbe(holder: { current: UpdateProfile | null }) {
  const queryClient = createTestQueryClient();
  return renderWithProviders(<UpdateProfileProbe holder={holder} />, {
    queryClient,
    wrapper: ({ children }: { children: ReactNode }) => (
      <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
        {children}
      </TRPCProvider>
    ),
  });
}

describe('useAgentProfileMutations create cache insertion', () => {
  beforeEach(() => {
    transport.mockReset().mockImplementation(async input => {
      await Promise.resolve();
      const procedure = procedureOf(input);
      const data =
        procedure === 'agentProfiles.create' ? { id: 'created-profile' } : responses[procedure];
      return Response.json({ result: { data } });
    });
  });

  it('writes an organization create into that organization cache and keeps personal-default precedence', async () => {
    const { queryClient, holder, unmount } = await mountCreateCacheProbe('org-1');
    const trpc = holder.trpc;
    const orgListKey = trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' });
    const personalListKey = trpc.agentProfiles.list.queryKey({});
    const orgCombinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
    const otherCombinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-2' });
    queryClient.setQueryData(orgListKey, [
      profileSummary({ id: 'old-org', name: 'Old org', isDefault: true }),
    ]);
    queryClient.setQueryData(personalListKey, [
      profileSummary({ id: 'personal-default', isDefault: true }),
    ]);
    queryClient.setQueryData(orgCombinedKey, {
      orgProfiles: [
        profileSummary({
          id: 'old-org',
          name: 'Old org',
          isDefault: true,
          ownerType: 'organization',
        }),
      ],
      personalProfiles: [
        profileSummary({ id: 'personal-default', isDefault: true, ownerType: 'user' }),
      ],
      effectiveDefaultId: 'personal-default',
    });
    const otherCombined = {
      orgProfiles: [profileSummary({ id: 'other', isDefault: true, ownerType: 'organization' })],
      personalProfiles: [
        profileSummary({ id: 'other-personal', isDefault: false, ownerType: 'user' }),
      ],
      effectiveDefaultId: 'other',
    };
    queryClient.setQueryData(otherCombinedKey, otherCombined);

    await act(async () => {
      await holder.create({
        name: 'Team setup',
        description: 'Shared',
        vars: [
          { key: 'API_KEY', value: 'a', isSecret: false },
          { key: 'TOKEN', value: 'b', isSecret: true },
        ],
        commands: ['pnpm install', '   '],
        setAsDefault: true,
      });
    });

    const orgList = queryClient.getQueryData<Record<string, unknown>[]>(orgListKey);
    expect(orgList).toMatchObject([
      { id: 'old-org', isDefault: false },
      {
        id: 'created-profile',
        name: 'Team setup',
        description: 'Shared',
        isDefault: true,
        varCount: 2,
        commandCount: 1,
        mcpServerCount: 0,
        skillCount: 0,
        agentCount: 0,
        kiloCommandCount: 0,
        instructionCount: 0,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
      },
    ]);
    expect(orgList?.[1]).not.toHaveProperty('ownerType');
    expect(queryClient.getQueryData(personalListKey)).toMatchObject([
      { id: 'personal-default', isDefault: true },
    ]);
    expect(queryClient.getQueryData(orgCombinedKey)).toEqual({
      orgProfiles: [
        expect.objectContaining({ id: 'old-org', isDefault: false }),
        expect.objectContaining({
          id: 'created-profile',
          ownerType: 'organization',
          isDefault: true,
          varCount: 2,
          commandCount: 1,
        }),
      ],
      personalProfiles: [expect.objectContaining({ id: 'personal-default', isDefault: true })],
      effectiveDefaultId: 'personal-default',
    });
    expect(queryClient.getQueryData(otherCombinedKey)).toEqual(otherCombined);
    unmount();
  });

  it('makes a created organization default effective when no personal default exists', async () => {
    const { queryClient, holder, unmount } = await mountCreateCacheProbe('org-1');
    const trpc = holder.trpc;
    const orgCombinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
    queryClient.setQueryData(orgCombinedKey, {
      orgProfiles: [profileSummary({ id: 'old-org', isDefault: true, ownerType: 'organization' })],
      personalProfiles: [profileSummary({ id: 'personal', isDefault: false, ownerType: 'user' })],
      effectiveDefaultId: 'old-org',
    });
    // A second organization's cache must never move with this scope's create.
    const otherCombinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-2' });
    const otherCombined = {
      orgProfiles: [profileSummary({ id: 'other', isDefault: true, ownerType: 'organization' })],
      personalProfiles: [],
      effectiveDefaultId: 'other',
    };
    queryClient.setQueryData(otherCombinedKey, otherCombined);

    await act(async () => {
      await holder.create({ name: 'Team default', setAsDefault: true });
    });

    expect(queryClient.getQueryData(orgCombinedKey)).toMatchObject({
      orgProfiles: [
        { id: 'old-org', isDefault: false },
        { id: 'created-profile', ownerType: 'organization', isDefault: true },
      ],
      personalProfiles: [{ id: 'personal', isDefault: false }],
      effectiveDefaultId: 'created-profile',
    });
    expect(queryClient.getQueryData(otherCombinedKey)).toEqual(otherCombined);
    unmount();
  });

  it('writes a personal create into the personal list and every combined personal bucket', async () => {
    const { queryClient, holder, unmount } = await mountCreateCacheProbe();
    const trpc = holder.trpc;
    const personalListKey = trpc.agentProfiles.list.queryKey({});
    const orgListKey = trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' });
    const combinedOneKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
    const combinedTwoKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-2' });
    queryClient.setQueryData(personalListKey, [
      profileSummary({ id: 'personal-old', isDefault: true }),
    ]);
    queryClient.setQueryData(orgListKey, [profileSummary({ id: 'org-old', isDefault: true })]);
    const combined = {
      orgProfiles: [
        profileSummary({ id: 'org-default', isDefault: true, ownerType: 'organization' }),
      ],
      personalProfiles: [
        profileSummary({ id: 'personal-old', isDefault: true, ownerType: 'user' }),
      ],
      effectiveDefaultId: 'personal-old',
    };
    queryClient.setQueryData(combinedOneKey, combined);
    queryClient.setQueryData(combinedTwoKey, combined);

    await act(async () => {
      await holder.create({
        name: 'Personal setup',
        vars: [{ key: 'API_KEY', value: 'a', isSecret: false }],
        commands: ['pnpm test'],
        setAsDefault: true,
      });
    });

    const personalList = queryClient.getQueryData<Record<string, unknown>[]>(personalListKey);
    expect(personalList).toMatchObject([
      { id: 'personal-old', isDefault: false },
      {
        id: 'created-profile',
        name: 'Personal setup',
        description: null,
        isDefault: true,
        varCount: 1,
        commandCount: 1,
      },
    ]);
    expect(personalList?.[1]).not.toHaveProperty('ownerType');
    expect(queryClient.getQueryData(orgListKey)).toMatchObject([
      { id: 'org-old', isDefault: true },
    ]);
    for (const key of [combinedOneKey, combinedTwoKey]) {
      expect(queryClient.getQueryData(key)).toMatchObject({
        orgProfiles: [{ id: 'org-default', isDefault: true }],
        personalProfiles: [
          { id: 'personal-old', isDefault: false },
          { id: 'created-profile', ownerType: 'user', isDefault: true },
        ],
        effectiveDefaultId: 'created-profile',
      });
    }
    unmount();
  });

  it('cancels an in-flight organization list read before inserting the created profile', async () => {
    const initialRead = deferredResponse();
    let combinedReads = 0;
    transport.mockImplementation(async input => {
      await Promise.resolve();
      const procedure = procedureOf(input);
      if (procedure === 'agentProfiles.create') {
        return Response.json({ result: { data: { id: 'created-profile' } } });
      }
      if (procedure === 'agentProfiles.listCombined') {
        combinedReads += 1;
        if (combinedReads === 1) {
          return initialRead.promise;
        }
        return Response.json({
          result: {
            data: {
              orgProfiles: [
                profileSummary({
                  id: 'created-profile',
                  name: 'Team setup',
                  ownerType: 'organization',
                }),
              ],
              personalProfiles: [],
              effectiveDefaultId: 'created-profile',
            },
          },
        });
      }
      return Response.json({ result: { data: responses[procedure] } });
    });

    const { queryClient, holder, unmount } = await mountCreateWithListProbe('org-1');
    await waitFor(() => combinedReads === 1);

    await act(async () => {
      await holder.create({ name: 'Team setup' });
    });
    // The pre-create response lands late and must not overwrite the created row.
    initialRead.resolve(
      Response.json({
        result: {
          data: {
            orgProfiles: [
              profileSummary({ id: 'old-org', ownerType: 'organization', isDefault: false }),
            ],
            personalProfiles: [],
            effectiveDefaultId: 'old-org',
          },
        },
      })
    );

    const combinedKey = holder.trpc.agentProfiles.listCombined.queryKey({
      organizationId: 'org-1',
    });
    await waitFor(() => {
      const combined = queryClient.getQueryData<{ orgProfiles: { id: string }[] }>(combinedKey);
      return (
        combined?.orgProfiles.length === 1 && combined.orgProfiles[0]?.id === 'created-profile'
      );
    });
    const combined = queryClient.getQueryData<{ orgProfiles: { id: string }[] }>(combinedKey);
    expect(combined?.orgProfiles.map(profile => profile.id)).toEqual(['created-profile']);
    expect(combinedReads).toBe(2);
    unmount();
  });

  it('cancels an in-flight personal list read before inserting the created profile', async () => {
    const initialRead = deferredResponse();
    let personalReads = 0;
    transport.mockImplementation(async input => {
      await Promise.resolve();
      const procedure = procedureOf(input);
      if (procedure === 'agentProfiles.create') {
        return Response.json({ result: { data: { id: 'created-profile' } } });
      }
      if (procedure === 'agentProfiles.list') {
        personalReads += 1;
        if (personalReads === 1) {
          return initialRead.promise;
        }
        return Response.json({
          result: {
            data: [profileSummary({ id: 'created-profile', name: 'Personal setup' })],
          },
        });
      }
      return Response.json({ result: { data: responses[procedure] } });
    });

    const { queryClient, holder, unmount } = await mountCreateWithListProbe();
    await waitFor(() => personalReads === 1);

    await act(async () => {
      await holder.create({ name: 'Personal setup' });
    });
    initialRead.resolve(
      Response.json({
        result: { data: [profileSummary({ id: 'personal-old' })] },
      })
    );

    const personalKey = holder.trpc.agentProfiles.list.queryKey({});
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ id: string }[]>(personalKey);
      return rows?.length === 1 && rows[0]?.id === 'created-profile';
    });
    const rows = queryClient.getQueryData<{ id: string }[]>(personalKey);
    expect(rows?.map(profile => profile.id)).toEqual(['created-profile']);
    expect(personalReads).toBe(2);
    unmount();
  });

  it('leaves an in-flight organization list read running on personal create', async () => {
    const orgRead = deferredResponse();
    transport.mockImplementation(async input => {
      await Promise.resolve();
      const procedure = procedureOf(input);
      if (procedure === 'agentProfiles.create') {
        return Response.json({ result: { data: { id: 'created-profile' } } });
      }
      if (procedure === 'agentProfiles.list') {
        return orgRead.promise;
      }
      return Response.json({ result: { data: responses[procedure] } });
    });

    const queryClient = createTestQueryClient();
    const holder: { current: CreateCacheHolder | null } = { current: null };
    const { unmount } = await renderWithProviders(
      <PersonalCreateWithOrgListProbe holder={holder} />,
      {
        queryClient,
        wrapper: ({ children }: { children: ReactNode }) => (
          <TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
            {children}
          </TRPCProvider>
        ),
      }
    );
    const current = holder.current;
    if (current === null) {
      throw new Error('personal create probe did not render');
    }
    await waitFor(() => callsTo('agentProfiles.list') === 1);

    await act(async () => {
      await current.create({ name: 'Personal setup' });
    });
    orgRead.resolve(
      Response.json({
        result: { data: [profileSummary({ id: 'org-profile', name: 'Team setup' })] },
      })
    );

    const orgListKey = current.trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ id: string }[]>(orgListKey);
      return rows?.length === 1 && rows[0]?.id === 'org-profile';
    });
    expect(callsTo('agentProfiles.list')).toBe(1);
    unmount();
  });
});

describe('useAgentProfileMutations toast copy', () => {
  beforeEach(() => {
    vi.mocked(toast.error).mockReset();
    accessibilityMock.announceForAccessibility.mockReset();
    transport.mockReset();
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('explains an organization-role refusal in the active language', async () => {
    transport.mockImplementation(async () => {
      await Promise.resolve();
      return deniedResponse();
    });
    await i18n.changeLanguage('pt-BR');

    const holder: { current: CreateProfile | null } = { current: null };
    const { unmount } = await mountCreateProbe(holder);
    await act(async () => {
      await holder.current?.({ name: 'Team setup' }).catch(() => undefined);
    });

    expect(callsTo('agentProfiles.create')).toBe(1);
    const localized =
      'Somente proprietários e administradores da organização podem alterar os perfis da organização.';
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(localized, undefined);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledExactlyOnceWith(localized);
    unmount();
  });

  it('relays any other rejection sentence unchanged', async () => {
    transport.mockImplementation(async () => {
      await Promise.resolve();
      return deniedResponse('Organization not found');
    });

    const holder: { current: CreateProfile | null } = { current: null };
    const { unmount } = await mountCreateProbe(holder);
    await act(async () => {
      await holder.current?.({ name: 'Team setup' }).catch(() => undefined);
    });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Organization not found', undefined);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledExactlyOnceWith(
      'Organization not found'
    );
    unmount();
  });

  it('stays silent for a refused quiet create, whose caller states the refusal itself', async () => {
    transport.mockImplementation(async () => {
      await Promise.resolve();
      return deniedResponse();
    });

    const holder: { current: CreateProfile | null } = { current: null };
    const { unmount } = await mountQuietCreateProbe(holder);
    await act(async () => {
      await holder.current?.({ name: 'Team setup' }).catch(() => undefined);
    });

    expect(callsTo('agentProfiles.create')).toBe(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(accessibilityMock.announceForAccessibility).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps the toast for every other mutation when the quiet create is asked for', async () => {
    transport.mockImplementation(async () => {
      await Promise.resolve();
      return deniedResponse('Organization not found');
    });

    const holder: { current: UpdateProfile | null } = { current: null };
    const { unmount } = await mountUpdateProbe(holder);
    await act(async () => {
      await holder
        .current?.({ profileId: '11111111-1111-4111-8111-111111111111', name: 'Renamed' })
        .catch(() => undefined);
    });

    expect(toast.error).toHaveBeenCalledExactlyOnceWith('Organization not found', undefined);
    expect(accessibilityMock.announceForAccessibility).toHaveBeenCalledExactlyOnceWith(
      'Organization not found'
    );
    unmount();
  });
});
