import { onlineManager } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The mock harness is imported before any product module so its `vi.mock`
// calls register before the modules under test are loaded.
import {
  connectivityState,
  findConfigureRows,
  findNode,
  flushIdle,
  mountProfile,
  nodeCount,
  organizationsQueryFn,
  providersQueryFn,
} from '@/components/profile-screen.test-helpers';
import { i18n } from '@/i18n';
import { waitFor } from '@/test/render-with-providers';

// The account row opens the shared picker through the press-burst guard; these
// assertions read the screen, not the navigation, so the guarded push is a stub.
vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => vi.fn(),
}));

describe('ProfileScreen deferred queries while offline', () => {
  beforeEach(() => {
    vi.useRealTimers();
    onlineManager.setOnline(true);
    connectivityState.value = 'online';
    providersQueryFn.mockReset();
    organizationsQueryFn.mockReset();
  });

  it('settles the linked-accounts read while the app reports offline', async () => {
    // NetInfo can hold the device offline while the backend is reachable. A
    // paused read is pending without fetching, so neither the row nor the error
    // surface renders: the screen must ask Query to settle regardless.
    providersQueryFn.mockResolvedValue({
      providers: [{ provider: 'github', email: 'dev@example.test' }],
    });
    organizationsQueryFn.mockResolvedValue([]);
    onlineManager.setOnline(false);

    const { renderer, unmount } = await mountProfile();

    flushIdle();
    await waitFor(() => findConfigureRows(renderer.root, 'GitHub').length === 1);

    expect(findConfigureRows(renderer.root, 'GitHub')[0]?.props.subtitle).toBe('dev@example.test');
    expect(nodeCount(renderer.root, 'Skeleton')).toBe(0);

    unmount();
  });

  it('settles the organizations read while the app reports offline', async () => {
    // Same trap as the linked-accounts read: the organizations list resolves
    // the Agents scope, so a read paused by the online manager leaves the
    // organization section and both agent rows waiting on a request that never
    // starts. It must ask Query to settle regardless.
    providersQueryFn.mockResolvedValue({ providers: [] });
    organizationsQueryFn.mockResolvedValue([
      { organizationId: 'org-1', organizationName: 'Kilo', role: 'admin' },
    ]);
    onlineManager.setOnline(false);

    const { renderer, unmount } = await mountProfile();

    flushIdle();
    // The resolved role is the settle signal: the row stays disabled until the
    // organizations read hands the active context its membership.
    await waitFor(
      () =>
        findConfigureRows(renderer.root, i18n.t('profile.manageOrganization'))[0]?.props
          .disabled === false
    );

    const [organizationRow] = findConfigureRows(
      renderer.root,
      i18n.t('profile.manageOrganization')
    );
    expect(organizationRow?.props.disabled).toBe(false);
    expect(nodeCount(renderer.root, 'QueryError')).toBe(0);

    unmount();
  });

  it('settles an unreachable linked-accounts read to its retry surface while offline', async () => {
    providersQueryFn.mockRejectedValue(new Error('Network request failed'));
    organizationsQueryFn.mockResolvedValue([]);
    onlineManager.setOnline(false);

    const { renderer, unmount } = await mountProfile();

    flushIdle();
    await waitFor(() => nodeCount(renderer.root, 'QueryError') > 0);

    const queryError = findNode(renderer.root, 'QueryError');
    expect(queryError?.props.title).toBe('Could not load accounts');
    expect(typeof queryError?.props.onRetry).toBe('function');
    expect(nodeCount(renderer.root, 'Skeleton')).toBe(0);

    unmount();
  });

  it('names connectivity when the failed read lands on a confirmed-offline device', async () => {
    providersQueryFn.mockRejectedValue(new Error('Network request failed'));
    organizationsQueryFn.mockResolvedValue([]);
    connectivityState.value = 'offline';

    const { renderer, unmount } = await mountProfile();

    flushIdle();
    await waitFor(() => nodeCount(renderer.root, 'QueryError') > 0);

    expect(findNode(renderer.root, 'QueryError')?.props.variant).toBe('offline');

    unmount();
  });
});
