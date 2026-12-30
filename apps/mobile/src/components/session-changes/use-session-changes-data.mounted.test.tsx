import { createElement } from 'react';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useSessionChangesData } from '@/components/session-changes/use-session-changes-data';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

// The relay answers a refresh that could not reach the worktree with a saved
// snapshot; the hook keeps the higher revision. These cases pin what the banner
// says about that capture: it describes the revision the attempt worked
// against, so a fresher install — in the same response or one that lands while
// the attempt is pending — retires it without another press.
type WorktreeCallArgs = {
  cloudAgentSessionId: string;
  organizationId?: string;
};

const requests = vi.hoisted(() => ({
  getWithRuntimeState: vi.fn(),
  getSession: vi.fn(),
  getSessionDiff: vi.fn(),
  getWorktreeChanges: vi.fn<(args: WorktreeCallArgs) => Promise<unknown>>(),
  refreshWorktreeChanges: vi.fn(),
}));
vi.mock('@/lib/auth/auth-context', () => ({ useAuth: () => ({ utsUserId: undefined }) }));

vi.mock('@/lib/trpc', () => {
  const cloud = {
    getSession: { query: requests.getSession },
    getWorktreeChanges: { query: requests.getWorktreeChanges },
    refreshWorktreeChanges: { mutate: requests.refreshWorktreeChanges },
  };
  return {
    trpcClient: { cloudAgentNext: cloud, organizations: { cloudAgentNext: cloud } },
    useTRPC: () => ({
      cliSessionsV2: {
        getWithRuntimeState: {
          queryOptions: () => ({
            queryKey: ['cliSessionsV2', 'getWithRuntimeState'],
            queryFn: () => requests.getWithRuntimeState(),
          }),
        },
        getSessionDiff: {
          queryOptions: () => ({
            queryKey: ['cliSessionsV2', 'diff'],
            queryFn: (context?: { signal?: AbortSignal }) =>
              requests.getSessionDiff(context?.signal),
          }),
        },
      },
    }),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

type HookResult = ReturnType<typeof useSessionChangesData>;

type InitialScope = {
  initialCloudAgentSessionId?: string | null;
  initialOrganizationId?: string;
  initialReadOnly?: boolean;
};

function Probe({
  holder,
  initialScope,
}: {
  holder: { current: HookResult | null };
  initialScope?: InitialScope;
}) {
  holder.current = useSessionChangesData('ses-1', initialScope);
  return null;
}

function current(holder: { current: HookResult | null }): HookResult {
  const value = holder.current;
  if (!value) {
    throw new Error('probe did not render');
  }
  return value;
}

async function mount(): Promise<{ holder: { current: HookResult | null } }> {
  const holder: { current: HookResult | null } = { current: null };
  await renderWithProviders(createElement(Probe, { holder }));
  await waitFor(() => {
    const value = holder.current;
    return value !== null && value.snapshot !== null;
  });
  return { holder };
}

describe('useSessionChangesData refresh failure', () => {
  beforeEach(() => {
    requests.getWithRuntimeState.mockReset();
    requests.getSession.mockReset();
    requests.getSessionDiff.mockReset();
    requests.getWorktreeChanges.mockReset();
    requests.refreshWorktreeChanges.mockReset();
    requests.getWithRuntimeState.mockResolvedValue({
      cloud_agent_session_id: 'ca-1',
      organization_id: null,
      runtimeState: null,
    });
  });

  it('starts the worktree read with the initial scope while session metadata is pending', async () => {
    const metadata = Promise.withResolvers<{
      cloud_agent_session_id: string | null;
      organization_id: string | null;
      runtimeState: null;
    }>();
    requests.getWithRuntimeState.mockReturnValue(metadata.promise);
    requests.getWorktreeChanges.mockResolvedValue({ snapshot: { revision: 1 } });

    const initialOrganizationId = '00000000-0000-4000-8000-000000000001';
    const authoritativeOrganizationId = '00000000-0000-4000-8000-000000000002';
    const holder: { current: HookResult | null } = { current: null };
    await renderWithProviders(
      createElement(Probe, {
        holder,
        initialScope: {
          initialCloudAgentSessionId: 'cloud-initial',
          initialOrganizationId,
        },
      })
    );

    // The route already knows the Cloud Agent session, so its capture starts
    // beside the metadata read instead of waiting behind it.
    await waitFor(() =>
      requests.getWorktreeChanges.mock.calls.some(
        ([args]) =>
          args.cloudAgentSessionId === 'cloud-initial' &&
          args.organizationId === initialOrganizationId
      )
    );
    expect(requests.getSession).not.toHaveBeenCalled();

    metadata.resolve({
      cloud_agent_session_id: 'cloud-resolved',
      organization_id: authoritativeOrganizationId,
      runtimeState: null,
    });
    await waitFor(() => holder.current?.cloudAgentSessionId === 'cloud-resolved');

    expect(holder.current?.organizationId).toBe(authoritativeOrganizationId);
    await waitFor(() =>
      requests.getWorktreeChanges.mock.calls.some(
        ([args]) =>
          args.cloudAgentSessionId === 'cloud-resolved' &&
          args.organizationId === authoritativeOrganizationId
      )
    );
    expect(requests.getSession).not.toHaveBeenCalled();
  });

  it('starts the web diff while metadata is pending for a hinted read-only session', async () => {
    const metadata = Promise.withResolvers<{
      cloud_agent_session_id: string | null;
      organization_id: string | null;
      runtimeState: null;
    }>();
    requests.getWithRuntimeState.mockReturnValue(metadata.promise);
    requests.getWorktreeChanges.mockResolvedValue({ snapshot: null });
    requests.getSessionDiff.mockResolvedValue({ kind: 'files', files: [] });

    const holder: { current: HookResult | null } = { current: null };
    await renderWithProviders(
      createElement(Probe, { holder, initialScope: { initialReadOnly: true } })
    );
    await waitFor(() => requests.getSessionDiff.mock.calls.length === 1);
    expect(requests.getSessionDiff).toHaveBeenCalledTimes(1);
    expect(holder.current?.readOnly).toBe(false);

    metadata.resolve({
      cloud_agent_session_id: null,
      organization_id: null,
      runtimeState: null,
    });
    await waitFor(() => holder.current?.readOnly === true);
    expect(requests.getSessionDiff).toHaveBeenCalledTimes(1);
  });

  it('discards a speculated diff when settled metadata has a Cloud Agent', async () => {
    const metadata = Promise.withResolvers<{
      cloud_agent_session_id: string | null;
      organization_id: string | null;
      runtimeState: null;
    }>();
    requests.getWithRuntimeState.mockReturnValue(metadata.promise);
    requests.getWorktreeChanges.mockResolvedValue({ snapshot: null });
    requests.getSessionDiff.mockResolvedValue({ kind: 'files', files: [{ file: 'src/a.ts' }] });

    const holder: { current: HookResult | null } = { current: null };
    await renderWithProviders(
      createElement(Probe, { holder, initialScope: { initialReadOnly: true } })
    );
    await waitFor(() => requests.getSessionDiff.mock.calls.length === 1);
    expect(requests.getSessionDiff).toHaveBeenCalledTimes(1);

    metadata.resolve({
      cloud_agent_session_id: 'ca-1',
      organization_id: null,
      runtimeState: null,
    });
    await waitFor(() => holder.current?.cloudAgentSessionId === 'ca-1');
    expect(holder.current?.readOnly).toBe(false);
    expect(holder.current?.legacyFiles).toBeNull();
    expect(requests.getSessionDiff).toHaveBeenCalledTimes(1);
  });

  it('cancels the speculative diff when settled metadata has a Cloud Agent', async () => {
    const metadata = Promise.withResolvers<{
      cloud_agent_session_id: string | null;
      organization_id: string | null;
      runtimeState: null;
    }>();
    requests.getWithRuntimeState.mockReturnValue(metadata.promise);
    requests.getWorktreeChanges.mockResolvedValue({ snapshot: null });
    const captured: { signal: AbortSignal | undefined } = { signal: undefined };
    requests.getSessionDiff.mockImplementation((nextSignal?: AbortSignal) => {
      captured.signal = nextSignal;
      return new Promise(() => undefined);
    });

    const holder: { current: HookResult | null } = { current: null };
    await renderWithProviders(
      createElement(Probe, { holder, initialScope: { initialReadOnly: true } })
    );
    await waitFor(() => requests.getSessionDiff.mock.calls.length === 1);
    expect(captured.signal?.aborted).toBe(false);

    metadata.resolve({
      cloud_agent_session_id: 'ca-1',
      organization_id: null,
      runtimeState: null,
    });
    await waitFor(() => holder.current?.cloudAgentSessionId === 'ca-1');
    await waitFor(() => captured.signal?.aborted === true);
    expect(holder.current?.readOnly).toBe(false);
  });

  it('ignores a read-only hint when an initial Cloud Agent id is present', async () => {
    const metadata = Promise.withResolvers<{
      cloud_agent_session_id: string | null;
      organization_id: string | null;
      runtimeState: null;
    }>();
    requests.getWithRuntimeState.mockReturnValue(metadata.promise);
    requests.getWorktreeChanges.mockResolvedValue({ snapshot: null });
    requests.getSessionDiff.mockResolvedValue({ kind: 'files', files: [] });

    const holder: { current: HookResult | null } = { current: null };
    await renderWithProviders(
      createElement(Probe, {
        holder,
        initialScope: { initialCloudAgentSessionId: 'cloud-initial', initialReadOnly: true },
      })
    );
    await Promise.resolve();
    expect(requests.getSessionDiff).not.toHaveBeenCalled();
    metadata.resolve({
      cloud_agent_session_id: null,
      organization_id: null,
      runtimeState: null,
    });
    await waitFor(() => holder.current?.cloudAgentSessionId === null);
  });

  it('retires the banner when the non-refreshed response carries a newer saved snapshot', async () => {
    requests.getWorktreeChanges.mockResolvedValue({ snapshot: { revision: 1 } });
    requests.refreshWorktreeChanges.mockResolvedValue({
      status: 'failed',
      snapshot: { revision: 5 },
    });

    const { holder } = await mount();
    expect(current(holder).snapshot?.revision).toBe(1);

    await act(async () => {
      current(holder).refresh();
      await Promise.resolve();
    });
    await waitFor(() => current(holder).feedback.status !== 'pending');

    expect(current(holder).snapshot?.revision).toBe(5);
    expect(current(holder).failure).toBeNull();
    expect(current(holder).feedback.status).toBe('idle');
  });

  it('retires the failure a pending attempt published once a newer capture has landed', async () => {
    requests.getWorktreeChanges
      .mockResolvedValueOnce({ snapshot: { revision: 1 } })
      .mockResolvedValue({ snapshot: { revision: 10 } });
    const reply = Promise.withResolvers<{ status: string; snapshot: unknown }>();
    requests.refreshWorktreeChanges.mockReturnValue(reply.promise);

    const { holder } = await mount();
    expect(current(holder).snapshot?.revision).toBe(1);

    await act(async () => {
      current(holder).refresh();
      await Promise.resolve();
    });
    expect(current(holder).feedback.status).toBe('pending');

    // A reconnect capture lands while the attempt is still in flight.
    await act(async () => {
      await current(holder).changesQuery.refetch();
    });
    await waitFor(() => current(holder).snapshot?.revision === 10);

    reply.resolve({ status: 'failed', snapshot: null });
    await waitFor(() => current(holder).feedback.status !== 'pending');

    expect(current(holder).failure).toBeNull();
    // Both captures are the only worktree reads: no further press or capture
    // was needed to retire it.
    expect(requests.getWorktreeChanges).toHaveBeenCalledTimes(2);
  });
});
