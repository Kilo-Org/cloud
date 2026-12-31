import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner-native';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type RepoBindingLike } from '@/components/profiles/repo-bindings-model';
import { announceForA11y } from '@/lib/a11y/announce';
import { useRepoBindingMutations, useRepoBindings } from '@/lib/hooks/use-repo-bindings';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  listRepoBindings: vi.fn(),
  bindMutationFn: vi.fn(),
  unbindMutationFn: vi.fn(),
  inputs: undefined as unknown,
}));

vi.mock('@/lib/trpc', () => {
  const trpc = {
    agentProfiles: {
      pathFilter: () => ({ queryKey: ['agentProfiles'] }),
      listRepoBindings: {
        pathFilter: () => ({ queryKey: ['agentProfiles', 'listRepoBindings'] }),
        queryKey: (input: unknown) => ['agentProfiles', 'listRepoBindings', input],
        queryOptions: (input: unknown) => {
          mocks.inputs = input;
          return {
            queryKey: ['agentProfiles', 'listRepoBindings', input],
            queryFn: () => mocks.listRepoBindings(),
          };
        },
      },
      bindToRepo: {
        pathFilter: () => ({ queryKey: ['agentProfiles', 'listRepoBindings'] }),
        mutationOptions: (options: Record<string, unknown>) => ({
          ...options,
          mutationFn: mocks.bindMutationFn,
        }),
      },
      unbindRepo: {
        pathFilter: () => ({ queryKey: ['agentProfiles', 'listRepoBindings'] }),
        mutationOptions: (options: Record<string, unknown>) => ({
          ...options,
          mutationFn: mocks.unbindMutationFn,
        }),
      },
    },
  };
  return { useTRPC: () => trpc };
});

vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: vi.fn(), sendAccessibilityEvent: vi.fn() },
}));

vi.mock('@/lib/a11y/announce', () => ({ announceForA11y: vi.fn() }));

// ── Helpers ────────────────────────────────────────────────────────────────

type BindingsResult = ReturnType<typeof useRepoBindings>;
type MutationsResult = ReturnType<typeof useRepoBindingMutations>;

function binding(repoFullName: string): RepoBindingLike {
  return { repoFullName, platform: 'github', profileId: 'profile-1', profileName: 'Backend' };
}

function BindingsProbe({
  holder,
  organizationId,
  profileId,
}: {
  holder: { current: BindingsResult | null };
  organizationId?: string;
  profileId?: string;
}) {
  holder.current = useRepoBindings(organizationId, profileId);
  return null;
}

function current(holder: { current: BindingsResult | null }): BindingsResult {
  const result = holder.current;
  if (!result) {
    throw new Error('probe did not render');
  }
  return result;
}

function MutationsProbe({ holder }: { holder: { current: MutationsResult | null } }) {
  holder.current = useRepoBindingMutations();
  return null;
}

function currentMutations(holder: { current: MutationsResult | null }): MutationsResult {
  const result = holder.current;
  if (!result) {
    throw new Error('mutations probe did not render');
  }
  return result;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('useRepoBindings', () => {
  beforeEach(() => {
    mocks.listRepoBindings.mockReset().mockResolvedValue([]);
    mocks.bindMutationFn.mockReset();
    mocks.unbindMutationFn.mockReset();
    mocks.inputs = undefined;
    vi.mocked(toast.error).mockReset();
    vi.mocked(announceForA11y).mockReset();
  });

  it('starts empty on an organization switch instead of keeping the prior rows', async () => {
    const first = Promise.withResolvers<RepoBindingLike[]>();
    const second = Promise.withResolvers<RepoBindingLike[]>();
    mocks.listRepoBindings.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const holder: { current: BindingsResult | null } = { current: null };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(BindingsProbe, { holder, organizationId: 'org-1' })
    );

    first.resolve([binding('org-1/api')]);
    await waitFor(() => current(holder).bindings.length === 1);

    // Switch context while the new organization's read is still pending. The
    // previous organization's bindings must not render under the new scope,
    // because the unbind mutation now carries the newly selected organization.
    await act(async () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(BindingsProbe, { holder, organizationId: 'org-2' })
        )
      );
      await Promise.resolve();
    });

    expect(current(holder).bindings).toEqual([]);
    expect(current(holder).isLoading).toBe(true);

    second.resolve([binding('org-2/api')]);
    await waitFor(() => {
      const bindings: readonly RepoBindingLike[] = current(holder).bindings;
      return bindings.map(row => row.repoFullName).join(',') === 'org-2/api';
    });
    unmount();
  });

  it('reads the personal context without an organizationId', async () => {
    const holder: { current: BindingsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(BindingsProbe, { holder }));

    await waitFor(() => mocks.listRepoBindings.mock.calls.length > 0);
    expect(mocks.inputs).toEqual({});
    unmount();
  });

  it('passes profileId alongside organizationId when filtering by profile', async () => {
    const holder: { current: BindingsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(BindingsProbe, { holder, organizationId: 'org-1', profileId: 'profile-1' })
    );

    await waitFor(() => mocks.listRepoBindings.mock.calls.length > 0);
    expect(mocks.inputs).toEqual({ organizationId: 'org-1', profileId: 'profile-1' });
    unmount();
  });

  it('passes profileId for the personal context without an organizationId', async () => {
    const holder: { current: BindingsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(BindingsProbe, { holder, profileId: 'profile-1' })
    );

    await waitFor(() => mocks.listRepoBindings.mock.calls.length > 0);
    expect(mocks.inputs).toEqual({ profileId: 'profile-1' });
    unmount();
  });

  it('announces a bind failure through both the visual toast and screen readers', async () => {
    const message = 'Repository bindings are limited';
    mocks.bindMutationFn.mockRejectedValueOnce(new Error(message));
    const holder: { current: MutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(MutationsProbe, { holder }));

    await act(async () => {
      await expect(
        currentMutations(holder).bind.mutateAsync({
          profileId: 'profile-1',
          repoFullName: 'org/api',
          platform: 'github',
        })
      ).rejects.toThrow(message);
    });

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(message);
    expect(announceForA11y).toHaveBeenCalledTimes(1);
    expect(announceForA11y).toHaveBeenCalledWith(message);
    unmount();
  });

  it('announces an unbind failure through both the visual toast and screen readers', async () => {
    const message = 'Repository is not bound';
    mocks.unbindMutationFn.mockRejectedValueOnce(new Error(message));
    const holder: { current: MutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(MutationsProbe, { holder }));

    await act(async () => {
      await expect(
        currentMutations(holder).unbind.mutateAsync({
          repoFullName: 'org/api',
          platform: 'github',
        })
      ).rejects.toThrow(message);
    });

    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error).mock.calls[0]?.[0]).toBe(message);
    expect(announceForA11y).toHaveBeenCalledTimes(1);
    expect(announceForA11y).toHaveBeenCalledWith(message);
    unmount();
  });
});
