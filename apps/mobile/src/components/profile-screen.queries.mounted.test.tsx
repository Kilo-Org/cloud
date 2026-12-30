import type * as ProfileAgentNavigationModule from '@/lib/profile-agent-navigation';
import {
  advanceUntil,
  authState,
  connectivityState,
  deleteAccountState,
  findConfigureRows,
  findNode,
  flushIdle,
  getProfileAgentScopeMock,
  idleState,
  keys,
  mountProfile,
  nodeCount,
  nodeCountWithChildren,
  organizationsQueryFn,
  organizationState,
  providersQueryFn,
  routerPush,
  setOrganizationIdFn,
  signOutFn,
} from '@/components/profile-screen.test-helpers';
import { onlineManager } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { AFTER_IDLE_FALLBACK_MS } from '@/lib/hooks/use-after-idle';
import { act } from '@/test/renderer';
import { createTestQueryClient, waitFor } from '@/test/render-with-providers';
import { getCodeReviewerProfilePath, getProfilesPath } from '@/lib/profile-agent-navigation';
import { getSecurityAgentPath } from '@/lib/security-agent';
import { contextPickerSlot, UNFENCED_ROUTE_KEY } from '@/lib/route-registry';

vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('@/lib/hooks/use-single-push-route', () => ({
  useSinglePushRoute: () => routerPush,
}));

// Reset all shared harness state before every test so merged describes stay order-independent.
beforeEach(() => {
  vi.useRealTimers();
  onlineManager.setOnline(true);
  connectivityState.value = 'online';
  authState.token = 'token-1';
  authState.hasSession = true;
  organizationState.organizationId = 'org-1';
  organizationState.isLoaded = true;
  deleteAccountState.phase = 'idle';
  deleteAccountState.code = '';
  deleteAccountState.canSubmitCode = false;
  idleState.storedCallback = undefined;
  idleState.cancel.mockReset();
  getProfileAgentScopeMock.mockReset();
  setOrganizationIdFn.mockReset();
  providersQueryFn.mockReset();
  organizationsQueryFn.mockReset();
  routerPush.mockReset();
  signOutFn.mockReset();
});

describe('profile-screen.queries', () => {
  describe('ProfileScreen deferred queries', () => {
    beforeEach(() => {
      vi.useRealTimers();
      // A test that simulates the app reporting offline must not leak that state.
      onlineManager.setOnline(true);
      connectivityState.value = 'online';
      providersQueryFn.mockReset();
      organizationsQueryFn.mockReset();
      signOutFn.mockReset();
      routerPush.mockReset();
      authState.token = 'token-1';
      authState.hasSession = true;
      idleState.storedCallback = undefined;
      idleState.cancel.mockReset();
      getProfileAgentScopeMock.mockReset();
      getProfileAgentScopeMock.mockReturnValue('personal');
      organizationState.organizationId = 'org-1';
      organizationState.isLoaded = true;
      setOrganizationIdFn.mockReset();
    });

    it('defers both queries until interactions settle, showing the skeleton first', async () => {
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockResolvedValue([]);

      const { renderer, unmount } = await mountProfile();

      // Before the flush: neither query fired, the content-shaped skeleton
      // (icon tile + two text bars) shows, and the scope resolver has no list to
      // read yet, so the agent rows stay disabled.
      expect(providersQueryFn).not.toHaveBeenCalled();
      expect(organizationsQueryFn).not.toHaveBeenCalled();
      expect(nodeCount(renderer.root, 'Skeleton')).toBe(3);
      expect(getProfileAgentScopeMock.mock.calls.at(-1)?.[1]).toBeUndefined();

      flushIdle();

      await waitFor(
        () => providersQueryFn.mock.calls.length > 0 && organizationsQueryFn.mock.calls.length > 0
      );
      expect(providersQueryFn).toHaveBeenCalledTimes(1);
      expect(organizationsQueryFn).toHaveBeenCalledTimes(1);

      // Once the deferred read answers, the resolver receives the list itself.
      await waitFor(() => Array.isArray(getProfileAgentScopeMock.mock.calls.at(-1)?.[1]));

      unmount();
    });

    it('repro: renders the linked account when interactions never report idle', async () => {
      providersQueryFn.mockResolvedValue({
        providers: [{ provider: 'github', email: 'dev@kilo.ai' }],
      });
      organizationsQueryFn.mockResolvedValue([]);

      vi.useFakeTimers();
      const { renderer, unmount } = await mountProfile();

      // The automated-session state: the callback captured by the
      // `requestIdleCallback` stub is never flushed, so the deferred reads stay
      // gated and only the hook's timer fallback can release them. Before the
      // fix this mount stayed on the skeleton forever and the signed-in address
      // -- the only place the app renders it -- never appeared.
      expect(providersQueryFn).not.toHaveBeenCalled();
      await advanceUntil(
        () => findConfigureRows(renderer.root, 'GitHub').length === 1,
        AFTER_IDLE_FALLBACK_MS * 4
      );
      vi.useRealTimers();

      expect(providersQueryFn).toHaveBeenCalledTimes(1);
      expect(findConfigureRows(renderer.root, 'GitHub')[0]?.props.subtitle).toBe('dev@kilo.ai');
      expect(nodeCountWithChildren(renderer.root, 'Text', 'Linked accounts')).toBe(1);

      unmount();
    });

    it('renders cached providers without the skeleton before the flush', async () => {
      const queryClient = createTestQueryClient();
      queryClient.setQueryData(keys.providers, {
        providers: [{ provider: 'github', email: 'dev@kilo.ai' }],
      });
      queryClient.setQueryData(keys.organizations, [
        { organizationId: 'org-1', organizationName: 'Kilo', role: 'admin' },
      ]);

      const { renderer, unmount } = await mountProfile(queryClient);

      expect(providersQueryFn).not.toHaveBeenCalled();
      expect(nodeCount(renderer.root, 'Skeleton')).toBe(0);
      expect(renderer.root.findAllByProps({ title: 'GitHub' })).toHaveLength(1);

      unmount();
    });

    it('gives every profile destination its documented row-palette hue', async () => {
      const queryClient = createTestQueryClient();
      queryClient.setQueryData(keys.providers, {
        providers: [{ provider: 'github', email: 'dev@kilo.ai' }],
      });
      queryClient.setQueryData(keys.organizations, [
        { organizationId: 'org-1', organizationName: 'Kilo', role: 'admin' },
      ]);

      const { renderer, unmount } = await mountProfile(queryClient);
      const root = renderer.root;

      // The destination table from `agent-color.ts`: the hue identifies the row's
      // destination, so it is passed explicitly and never derived from the label.
      const expectRowHue = (title: string, hue: string) => {
        const rows = findConfigureRows(root, title);
        expect(rows).toHaveLength(1);
        expect(rows[0]?.props.hue).toBe(hue);
      };
      expectRowHue(i18n.t('common.codeReviewer'), 'honey');
      expectRowHue(i18n.t('common.securityAgent'), 'honey');
      expectRowHue(i18n.t('common.prReview'), 'gold');
      expectRowHue(i18n.t('profile.manageOrganization'), 'lime');
      expectRowHue(i18n.t('common.preferences'), 'sage');
      expectRowHue(i18n.t('tour.tutorialLabel'), 'sage');
      expectRowHue('GitHub', 'moss');

      const actionTiles = root.findAll(
        node =>
          typeof node.type === 'string' &&
          (node.type as string) === 'ConfigureRow' &&
          node.props.variant === 'action'
      );
      expect(actionTiles).toHaveLength(4);
      const hueByLabel = new Map(actionTiles.map(tile => [tile.props.title as string, tile]));
      expect(hueByLabel.get(i18n.t('profile.feedback'))?.props.hue).toBe('fern');
      expect(hueByLabel.get(i18n.t('profile.privacyChoices'))?.props.hue).toBe('fern');
      expect(hueByLabel.get(i18n.t('common.signOut'))?.props.hue).toBe('fern');

      // Delete account takes the same family step, and the danger tone still wins
      // inside the row primitive.
      const deleteAccount = hueByLabel.get(i18n.t('profile.deleteAccount'));
      expect(deleteAccount?.props.hue).toBe('fern');
      expect(deleteAccount?.props.destructive).toBe(true);

      unmount();
    });

    it('paints the linked account row without an entering animation once the providers load', async () => {
      providersQueryFn.mockResolvedValue({
        providers: [{ provider: 'github', email: 'dev@kilo.ai' }],
      });
      organizationsQueryFn.mockResolvedValue([]);

      const { renderer, unmount } = await mountProfile();

      flushIdle();
      await waitFor(() => findConfigureRows(renderer.root, 'GitHub').length === 1);

      const row = findConfigureRows(renderer.root, 'GitHub')[0];
      if (!row) {
        throw new Error('GitHub row was not rendered');
      }

      // A Reanimated entering animation does not run while the app is
      // backgrounded: the row stays mounted at opacity 0, so the `Linked
      // accounts` header sits alone above the tab bar and the Actions section is
      // pushed out of the viewport. The row must be painted in the frame its data
      // arrives, with no ancestor holding an entering animation.
      const ancestorsWithEntering: string[] = [];
      for (let node = row.parent; node; node = node.parent) {
        if ('entering' in node.props) {
          ancestorsWithEntering.push(node.type as string);
        }
      }
      expect(ancestorsWithEntering).toEqual([]);

      unmount();
    });

    it('renders QueryError with retry after the deferred providers query fails', async () => {
      providersQueryFn.mockRejectedValue(new Error('boom'));
      organizationsQueryFn.mockResolvedValue([]);

      const { renderer, unmount } = await mountProfile();

      flushIdle();
      await waitFor(() => nodeCount(renderer.root, 'QueryError') > 0);

      const queryError = findNode(renderer.root, 'QueryError');
      expect(queryError?.props.title).toBe('Could not load accounts');
      expect(typeof queryError?.props.onRetry).toBe('function');

      unmount();
    });

    it.each([null, 'token-1'])(
      'does not fire the queries without hasSession (token: %s)',
      async token => {
        authState.token = token;
        authState.hasSession = false;
        const { unmount } = await mountProfile();

        flushIdle();
        await act(async () => {
          await new Promise<void>(resolve => {
            setTimeout(resolve, 0);
          });
        });

        expect(providersQueryFn).not.toHaveBeenCalled();
        expect(organizationsQueryFn).not.toHaveBeenCalled();

        unmount();
      }
    );

    it('fires both queries for a UTS-only session without a local token', async () => {
      // A UTS-granted session is authenticated by `hasSession` alone: there is
      // no local token, and a regression that re-gates either read on `token`
      // would leave the screen on its skeleton forever.
      authState.token = null;
      authState.hasSession = true;
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockResolvedValue([]);

      const { unmount } = await mountProfile();

      flushIdle();
      await waitFor(
        () => providersQueryFn.mock.calls.length > 0 && organizationsQueryFn.mock.calls.length > 0
      );

      expect(providersQueryFn).toHaveBeenCalledTimes(1);
      expect(organizationsQueryFn).toHaveBeenCalledTimes(1);

      unmount();
    });

    it('cancels the interaction handle on unmount', async () => {
      const { unmount } = await mountProfile();

      expect(idleState.cancel).not.toHaveBeenCalled();
      unmount();
      expect(idleState.cancel).toHaveBeenCalledTimes(1);
    });

    it('renders a cached providers error without the skeleton or a refire before the flush', async () => {
      providersQueryFn.mockRejectedValue(new Error('boom'));
      organizationsQueryFn.mockResolvedValue([]);

      const queryClient = createTestQueryClient();
      const first = await mountProfile(queryClient);

      // Settle the first mount into the error state so the error is cached.
      flushIdle();
      await waitFor(() => nodeCount(first.renderer.root, 'QueryError') > 0);

      // Unmount without clearing the cache (the harness `unmount` clears it).
      act(() => {
        first.renderer.unmount();
      });

      // The error is now cached; reset the call history so a refire is observable.
      providersQueryFn.mockClear();

      const second = await mountProfile(queryClient);

      // Before the flush: the cached error renders, no skeleton, and no refire.
      expect(nodeCount(second.renderer.root, 'QueryError')).toBe(1);
      expect(nodeCount(second.renderer.root, 'Skeleton')).toBe(0);
      expect(providersQueryFn).not.toHaveBeenCalled();

      second.unmount();
    });

    it('renders the permanent Tutorial row and pushes the tour route unconditionally', async () => {
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockResolvedValue([]);

      const { renderer, unmount } = await mountProfile();

      const rows = renderer.root.findAllByProps({ title: 'Tutorial' });
      expect(rows.length).toBe(1);
      const row = rows[0];
      if (!row) {
        throw new Error('Tutorial row was not rendered');
      }
      act(() => {
        (row.props as { onPress?: () => void }).onPress?.();
      });
      expect(routerPush).toHaveBeenCalledWith('/(app)/tour');

      unmount();
    });

    it('hides the linked-accounts section when the deferred fetch settles empty', async () => {
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockResolvedValue([]);

      const { renderer, unmount } = await mountProfile();

      flushIdle();
      await waitFor(
        () => providersQueryFn.mock.calls.length > 0 && organizationsQueryFn.mock.calls.length > 0
      );

      // After the deferred fetch settles empty: no skeleton and no header.
      await waitFor(
        () =>
          nodeCountWithChildren(renderer.root, 'Text', 'Linked accounts') === 0 &&
          nodeCount(renderer.root, 'Skeleton') === 0
      );

      expect(nodeCountWithChildren(renderer.root, 'Text', 'Linked accounts')).toBe(0);

      unmount();
    });

    it('seeds the delete confirmation code field from the hook code', async () => {
      deleteAccountState.phase = 'awaiting-code';
      deleteAccountState.code = '246810';
      const { renderer, unmount } = await mountProfile();
      expect(findNode(renderer.root, 'FormField')?.props.defaultValue).toBe('246810');
      unmount();
    });
  });
});

describe('profile-screen.agent-rows', () => {
  /**
   * The three rows under AGENTS in the Profile tab are the only way into the code
   * reviewer, the security agent and the agent profiles from that tab, and each
   * one opens the screen for the account scope the tab shows.
   */
  describe('ProfileScreen agent rows', () => {
    beforeEach(() => {
      providersQueryFn.mockReset();
      organizationsQueryFn.mockReset();
      signOutFn.mockReset();
      routerPush.mockReset();
      authState.token = 'token-1';
      idleState.storedCallback = undefined;
      idleState.cancel.mockReset();
      getProfileAgentScopeMock.mockReset();
    });

    function cachedProfile() {
      const queryClient = createTestQueryClient();
      queryClient.setQueryData(keys.providers, {
        providers: [{ provider: 'github', email: 'dev@kilo.ai' }],
      });
      queryClient.setQueryData(keys.organizations, [
        { organizationId: 'org-1', organizationName: 'Kilo', role: 'admin' },
      ]);
      return queryClient;
    }

    function pressRow(root: Parameters<typeof findConfigureRows>[0], title: string) {
      const [row] = findConfigureRows(root, title);
      const onPress = row?.props.onPress as (() => void) | undefined;
      if (!onPress) {
        throw new Error(`The ${title} row is not pressable`);
      }
      act(() => {
        onPress();
      });
    }

    it('opens each screen for the selected organization', async () => {
      getProfileAgentScopeMock.mockReturnValue('org-1');

      const { renderer, unmount } = await mountProfile(cachedProfile());
      const root = renderer.root;

      pressRow(root, i18n.t('common.codeReviewer'));
      expect(routerPush).toHaveBeenLastCalledWith(getCodeReviewerProfilePath('org-1'));

      pressRow(root, i18n.t('common.securityAgent'));
      expect(routerPush).toHaveBeenLastCalledWith(getSecurityAgentPath('org-1'));

      pressRow(root, i18n.t('profiles.title'));
      expect(routerPush).toHaveBeenLastCalledWith(getProfilesPath());

      expect(routerPush).toHaveBeenCalledTimes(3);
      unmount();
    });

    it('opens each screen for the personal scope', async () => {
      getProfileAgentScopeMock.mockReturnValue('personal');

      const { renderer, unmount } = await mountProfile(cachedProfile());
      const root = renderer.root;

      pressRow(root, i18n.t('common.codeReviewer'));
      expect(routerPush).toHaveBeenLastCalledWith(getCodeReviewerProfilePath('personal'));

      pressRow(root, i18n.t('common.securityAgent'));
      expect(routerPush).toHaveBeenLastCalledWith(getSecurityAgentPath('personal'));

      unmount();
    });

    it('keeps both rows usable from cached organizations while a refresh is in flight', async () => {
      // The real resolver, not a canned scope: gating the scope on the refresh
      // disabled both rows for as long as the organizations read kept fetching,
      // with no error and no way in.
      const navigation = await vi.importActual<typeof ProfileAgentNavigationModule>(
        '@/lib/profile-agent-navigation'
      );
      getProfileAgentScopeMock.mockImplementation(navigation.getProfileAgentScope);
      providersQueryFn.mockResolvedValue({ providers: [] });
      // A refresh that never answers.
      const stalledRefresh = Promise.withResolvers<undefined>();
      organizationsQueryFn.mockReturnValue(stalledRefresh.promise);

      const queryClient = createTestQueryClient();
      queryClient.setQueryData(keys.organizations, [
        { organizationId: 'org-1', organizationName: 'Kilo', role: 'admin' },
      ]);

      const { renderer, unmount } = await mountProfile(queryClient);
      const root = renderer.root;

      flushIdle();
      act(() => {
        // The refetch never answers, so this promise stays pending by design.
        void queryClient.invalidateQueries({ queryKey: keys.organizations });
      });
      await waitFor(
        () => queryClient.getQueryState(keys.organizations)?.fetchStatus === 'fetching'
      );
      // Flush the observer notification the refetch schedules, so the rows are
      // judged on a render that knows the refresh is in flight.
      await act(async () => {
        const tick = Promise.withResolvers<undefined>();
        setTimeout(() => {
          tick.resolve(undefined);
        }, 0);
        await tick.promise;
      });

      const [codeReviewerRow] = findConfigureRows(root, i18n.t('common.codeReviewer'));
      const [securityAgentRow] = findConfigureRows(root, i18n.t('common.securityAgent'));
      expect(codeReviewerRow?.props.disabled).toBe(false);
      expect(securityAgentRow?.props.disabled).toBe(false);

      pressRow(root, i18n.t('common.codeReviewer'));
      expect(routerPush).toHaveBeenLastCalledWith(getCodeReviewerProfilePath('org-1'));

      pressRow(root, i18n.t('common.securityAgent'));
      expect(routerPush).toHaveBeenLastCalledWith(getSecurityAgentPath('org-1'));

      unmount();
    });
  });
});

describe('profile-screen.linked-accounts', () => {
  describe('ProfileScreen linked accounts', () => {
    beforeEach(() => {
      vi.useRealTimers();
      onlineManager.setOnline(true);
      providersQueryFn.mockReset();
      organizationsQueryFn.mockReset();
    });

    it('keeps the rows and shows the stale line when a refetch fails after a successful read', async () => {
      const queryClient = createTestQueryClient();
      queryClient.setQueryData(keys.providers, {
        providers: [{ provider: 'github', email: 'dev@kilo.ai' }],
      });
      queryClient.setQueryData(keys.organizations, []);
      providersQueryFn.mockRejectedValue(new Error('accounts read failed'));

      const { renderer, unmount } = await mountProfile(queryClient);
      expect(findConfigureRows(renderer.root, 'GitHub')).toHaveLength(1);

      // The deferred read enables only after the idle latch opens, and
      // `refetchQueries` skips a disabled query.
      flushIdle();
      await act(async () => {
        await Promise.resolve();
      });

      // A refetch the person did not start (focus, reconnect) fails over the
      // retained rows.
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: keys.providers });
      });
      await waitFor(
        () =>
          nodeCountWithChildren(
            renderer.root,
            'Text',
            i18n.t('agents.sessionList.couldNotRefresh')
          ) === 1
      );

      // Rows stay the answer: a stale marker, not a claim the accounts could not load.
      expect(findConfigureRows(renderer.root, 'GitHub')).toHaveLength(1);
      expect(nodeCount(renderer.root, 'QueryError')).toBe(0);
      expect(
        nodeCountWithChildren(renderer.root, 'Text', i18n.t('profile.couldNotLoadAccounts'))
      ).toBe(0);

      unmount();
    });
  });
});

describe('profile-screen.native-remote', () => {
  beforeEach(() => {
    routerPush.mockReset();
    organizationsQueryFn.mockResolvedValue([]);
    providersQueryFn.mockResolvedValue({ providers: [] });
  });

  // The demo entry pushes through the press-burst guard, and this assertion reads
  // the router mock, so the guarded push is that function.

  describe('Profile native remote demo entry', () => {
    it('is absent in a release bundle', async () => {
      const { renderer, unmount } = await mountProfile();
      expect(findConfigureRows(renderer.root, i18n.t('nativeRemote.title'))).toHaveLength(0);
      unmount();
    });

    it('opens the preview route in a development bundle', async () => {
      vi.stubGlobal('__DEV__', true);
      const { renderer, unmount } = await mountProfile();
      const [row] = findConfigureRows(renderer.root, i18n.t('nativeRemote.title'));
      const onPress = row?.props.onPress as (() => void) | undefined;
      if (!onPress) {
        throw new Error('Native remote entry is missing');
      }
      act(() => {
        onPress();
      });
      expect(routerPush).toHaveBeenCalledWith('/(app)/native-remote');
      unmount();
    });
  });
});

describe('profile-screen.organization', () => {
  describe('ProfileScreen Organization section', () => {
    beforeEach(() => {
      vi.useRealTimers();
      providersQueryFn.mockReset();
      organizationsQueryFn.mockReset();
      routerPush.mockReset();
      authState.token = 'token-1';
      idleState.storedCallback = undefined;
      idleState.cancel.mockReset();
      organizationState.organizationId = 'org-1';
      organizationState.isLoaded = true;
      setOrganizationIdFn.mockReset();
    });

    it('keeps organization management reachable from Profile in Personal context', async () => {
      organizationState.organizationId = null;
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockResolvedValue([
        { organizationId: 'org-1', organizationName: 'Kilo', role: 'admin' },
        { organizationId: 'org-2', organizationName: 'Acme', role: 'member' },
      ]);

      const { renderer, unmount } = await mountProfile();
      const root = renderer.root;

      flushIdle();
      const chooserTitle = i18n.t('organization.boundary.selectOrganization');
      await waitFor(() => findConfigureRows(root, chooserTitle).length === 1);

      // Personal is the credit-account context, and the Organization section is
      // still on Profile with a control that reaches the memberships.
      expect(nodeCountWithChildren(root, 'Text', i18n.t('common.organization'))).toBe(1);
      const row = findConfigureRows(root, chooserTitle)[0];
      expect(row?.props.hue).toBe('lime');
      expect(nodeCount(root, 'BottomSheet')).toBe(0);

      act(() => {
        (row?.props as { onPress?: () => void } | undefined)?.onPress?.();
      });

      // The row opens the shared account picker route, and the route is handed
      // Personal first, then both memberships, with the current account marked.
      expect(routerPush).toHaveBeenCalledWith('/(app)/context-picker');
      const bridge = contextPickerSlot.get(UNFENCED_ROUTE_KEY);
      if (bridge === undefined) {
        throw new Error('the account picker route was not handed a bridge');
      }
      expect(bridge.options).toEqual([i18n.t('common.personal'), 'Kilo', 'Acme']);
      expect(bridge.currentIndex).toBe(0);

      act(() => {
        bridge.onSelect(2);
      });

      expect(setOrganizationIdFn).toHaveBeenCalledWith('org-2');
      // Choosing stays on Profile; the section renders the chosen organization's
      // row once the context publishes instead of navigating away.
      expect(routerPush).toHaveBeenCalledTimes(1);

      unmount();
    });

    it('keeps the section when a selected organization switches to Personal with memberships listed', async () => {
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockResolvedValue([
        { organizationId: 'org-1', organizationName: 'Kilo', role: 'admin' },
      ]);

      const queryClient = createTestQueryClient();
      const { renderer, unmount } = await mountProfile(queryClient);
      const root = renderer.root;

      flushIdle();
      const chooserTitle = i18n.t('organization.boundary.selectOrganization');
      await waitFor(
        () => findConfigureRows(root, i18n.t('profile.manageOrganization')).length === 1
      );

      // The mocked context reads its state at render time, so the cache write is
      // what re-renders the screen after the context switches to Personal. The
      // write adds a membership so the cached list itself changes and the query
      // observer re-renders even though the selected organization was unchanged.
      act(() => {
        organizationState.organizationId = null;
        queryClient.setQueryData(keys.organizations, [
          { organizationId: 'org-1', organizationName: 'Kilo', role: 'admin' },
          { organizationId: 'org-2', organizationName: 'Acme', role: 'member' },
        ]);
      });

      await waitFor(() => findConfigureRows(root, chooserTitle).length === 1);

      expect(nodeCountWithChildren(root, 'Text', i18n.t('common.organization'))).toBe(1);
      expect(findConfigureRows(root, i18n.t('profile.manageOrganization'))).toHaveLength(0);
      expect(findConfigureRows(root, chooserTitle)).toHaveLength(1);

      unmount();
    });

    it('keeps the Organization section and its retry when the memberships read fails', async () => {
      organizationState.organizationId = null;
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockRejectedValue(new Error('memberships unavailable'));

      const { renderer, unmount } = await mountProfile();
      const root = renderer.root;

      flushIdle();
      await waitFor(() => nodeCount(root, 'QueryError') === 1);

      expect(nodeCountWithChildren(root, 'Text', i18n.t('common.organization'))).toBe(1);
      const error = findNode(root, 'QueryError');
      expect(error?.props.title).toBe(i18n.t('profile.couldNotLoadOrganization'));
      expect(
        findConfigureRows(root, i18n.t('organization.boundary.selectOrganization'))
      ).toHaveLength(0);
      // The error branch renders its retry where the rows would be, so no Create
      // organization row paints beside it and the section offers the retry alone.
      expect(findConfigureRows(root, i18n.t('organization.create.title'))).toHaveLength(0);

      const callsBeforeRetry = organizationsQueryFn.mock.calls.length;
      act(() => {
        (error?.props as { onRetry?: () => void } | undefined)?.onRetry?.();
      });

      await waitFor(() => organizationsQueryFn.mock.calls.length > callsBeforeRetry);

      unmount();
    });

    it('offers Create organization when the memberships read settles empty', async () => {
      organizationState.organizationId = null;
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockResolvedValue([]);

      const { renderer, unmount } = await mountProfile();
      const root = renderer.root;

      flushIdle();
      await waitFor(
        () => providersQueryFn.mock.calls.length > 0 && organizationsQueryFn.mock.calls.length > 0
      );
      await waitFor(() => nodeCount(root, 'Skeleton') === 0);

      // A settled read that lists no memberships still keeps the section: Create
      // organization is the only entry to that flow, so an account without one
      // has to be offered it here. The account-picker row is dropped instead of
      // opening a list that holds Personal and nothing else.
      expect(nodeCountWithChildren(root, 'Text', i18n.t('common.organization'))).toBe(1);
      expect(findConfigureRows(root, i18n.t('organization.create.title'))).toHaveLength(1);
      expect(
        findConfigureRows(root, i18n.t('organization.boundary.selectOrganization'))
      ).toHaveLength(0);

      const row = findConfigureRows(root, i18n.t('organization.create.title'))[0];
      act(() => {
        (row?.props as { onPress?: () => void } | undefined)?.onPress?.();
      });

      // The row reaches the shared route builder's href, so the create flow opens
      // from Profile itself rather than sending the user through the hub.
      expect(routerPush).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization/create');

      unmount();
    });

    it('keeps the Organization section hidden before the memberships read settles', async () => {
      organizationState.organizationId = null;
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockReturnValue(new Promise<never>(() => undefined));

      const { renderer, unmount } = await mountProfile();
      const root = renderer.root;

      flushIdle();

      // A read that has not settled yet is not a read that found nothing: the
      // section stays hidden so no empty state paints and then flips once the
      // list arrives.
      expect(nodeCountWithChildren(root, 'Text', i18n.t('common.organization'))).toBe(0);
      expect(findConfigureRows(root, i18n.t('organization.create.title'))).toHaveLength(0);

      unmount();
    });

    it('waits for the organization restore before offering the picker', async () => {
      organizationState.organizationId = null;
      organizationState.isLoaded = false;

      const queryClient = createTestQueryClient();
      queryClient.setQueryData(keys.providers, { providers: [] });
      queryClient.setQueryData(keys.organizations, [
        { organizationId: 'org-1', organizationName: 'Kilo', role: 'admin' },
        { organizationId: 'org-2', organizationName: 'Acme', role: 'member' },
      ]);

      const { renderer, unmount } = await mountProfile(queryClient);

      // Cached memberships are already enough to render, but the stored selection
      // has not been restored yet, so the chooser must not paint and then flip to
      // the active organization's row.
      expect(nodeCountWithChildren(renderer.root, 'Text', i18n.t('common.organization'))).toBe(0);
      expect(
        findConfigureRows(renderer.root, i18n.t('organization.boundary.selectOrganization'))
      ).toHaveLength(0);

      unmount();
    });

    it('labels the active organization row by management role', async () => {
      providersQueryFn.mockResolvedValue({ providers: [] });
      organizationsQueryFn.mockResolvedValue([
        { organizationId: 'org-1', organizationName: 'Kilo', role: 'billing_manager' },
      ]);

      const { renderer, unmount } = await mountProfile();
      const root = renderer.root;

      flushIdle();
      const viewTitle = i18n.t('profile.viewOrganization');
      // The row shows the same view title and stays disabled until the active
      // membership resolves, so wait for the role label to settle.
      await waitFor(() => {
        const [row] = findConfigureRows(root, viewTitle);
        return row?.props.disabled === false;
      });

      expect(findConfigureRows(root, i18n.t('profile.manageOrganization'))).toHaveLength(0);
      expect(
        findConfigureRows(root, i18n.t('organization.boundary.selectOrganization'))
      ).toHaveLength(0);

      unmount();
    });
  });
});

describe('profile-screen.queries-offline', () => {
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

      expect(findConfigureRows(renderer.root, 'GitHub')[0]?.props.subtitle).toBe(
        'dev@example.test'
      );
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
});
