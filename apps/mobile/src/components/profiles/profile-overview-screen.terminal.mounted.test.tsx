import { RequestDeadlineError } from '@kilocode/event-service';
import {
  h,
  resetProfileOverview,
} from '@/components/profiles/profile-overview-screen.harness.test-helpers';
import {
  findAll,
  findOne,
  mountScreen,
  queryErrorProps,
  rerenderScreen,
  testProfile,
} from '@/components/profiles/profile-overview-screen.test-helpers';
import { QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act } from '@/test/renderer';
import { waitFor } from '@/test/render-with-providers';

/**
 * Error states a Retry cannot resolve. A profile the server no longer serves
 * left the Profiles list advertising a row that opened into a load-failure
 * banner whose Retry re-issued the same answer forever; the screen now says
 * the profile is gone and returns to the list.
 */
describe('ProfileOverviewScreen terminal error states', () => {
  beforeEach(() => {
    resetProfileOverview();
  });

  it('stale row: NOT_FOUND names the missing profile, offers no Retry, and refreshes the lists', async () => {
    Object.assign(h.query, {
      data: testProfile(),
      isError: true,
      isPending: false,
      error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
    });
    const invalidate = vi.spyOn(QueryClient.prototype, 'invalidateQueries');

    const { renderer, unmount } = await mountScreen();

    const props = queryErrorProps(renderer.root);
    expect(props.variant).toBe('not-found');
    // The not-found variant's own copy names the removal; the screen's generic
    // load-failure title would claim the app broke.
    expect(props.title).toBeUndefined();
    // Retry would re-issue the same answer, and the header's back control is
    // already the way out, so no second control is composed here.
    expect(props.onRetry).toBeUndefined();
    expect(props.action).toBeUndefined();
    // A cached profile must not stay editable once the server refuses it.
    expect(findAll(renderer.root, 'FormField')).toHaveLength(0);
    expect(findAll(renderer.root, 'Button')).toHaveLength(0);
    // With nothing to show under it, the error owns the surface: it centres and
    // no tab scroller holds it.
    expect(props.placement).toBe('center');
    expect(findAll(renderer.root, 'TabScreenScrollView')).toHaveLength(0);
    // Without history the header back lands on the Profiles list.
    expect(findOne(renderer.root, 'ScreenHeader').props.backFallback).toBe(
      '/(app)/(tabs)/(3_profile)/profiles'
    );

    // The dead row leaves the lists; the failed detail read is not refetched.
    await waitFor(() =>
      invalidate.mock.calls.some(call => call[0]?.queryKey?.[1] === 'listCombined')
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['agentProfiles', 'list'] });
    expect(h.query.refetch).not.toHaveBeenCalled();

    unmount();
  });

  it('app stack: the header Back falls back to the app stack Profiles list', async () => {
    Object.assign(h.query, { data: testProfile(), isError: false, isPending: false });

    const { renderer, unmount } = await mountScreen(undefined, 'app');

    // Both Stacks mount this screen, and a cold deep link arrives with nothing
    // to pop, so the fallback stays in the Stack that mounted it.
    expect(findOne(renderer.root, 'ScreenHeader').props.backFallback).toBe(
      '/(app)/profile-management'
    );

    unmount();
  });

  it('permission: a refused read shows the permission state without Retry', async () => {
    Object.assign(h.query, {
      data: testProfile(),
      isError: true,
      isPending: false,
      error: { data: { code: 'FORBIDDEN', httpStatus: 403 } },
    });

    const { renderer, unmount } = await mountScreen();

    const props = queryErrorProps(renderer.root);
    expect(props.variant).toBe('permission');
    expect(props.onRetry).toBeUndefined();
    expect(props.action).toBeUndefined();
    expect(findAll(renderer.root, 'FormField')).toHaveLength(0);

    unmount();
  });

  it('timeout: a slow response leaves the title to the timeout variant copy', async () => {
    Object.assign(h.query, {
      data: testProfile(),
      isError: true,
      isPending: false,
      error: new RequestDeadlineError(15_000),
    });

    const { renderer, unmount } = await mountScreen();

    const props = queryErrorProps(renderer.root);
    expect(props.variant).toBe('timeout');
    expect(props.title).toBeUndefined();
    expect(props.onRetry).toBeDefined();

    unmount();
  });

  it('retryable: a failure without a code keeps the banner, the Retry action and the cached editor', async () => {
    Object.assign(h.query, {
      data: testProfile(),
      isError: true,
      isPending: false,
      error: new Error('aborted'),
    });

    const { renderer, unmount } = await mountScreen();

    const props = queryErrorProps(renderer.root);
    expect(props.variant).toBe('server');
    expect(props.title).toBe("Couldn't load profiles");
    expect(props.onRetry).toBeDefined();
    expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);
    // The cached editor sits under the error, so it stays a banner in the body.
    expect(props.placement).toBe('top');
    expect(findAll(renderer.root, 'TabScreenScrollView')).toHaveLength(1);

    unmount();
  });

  // The tab keeps this stack across tab switches, so a route that showed a
  // working profile and then loses it leaves nothing to read and nothing to
  // press. The screen returns the tab to its Profile root instead.
  it('gone after rendering: a deleted profile returns the Profile tab to its root', async () => {
    Object.assign(h.query, { data: testProfile(), isPending: false });

    const { renderer, queryClient, unmount } = await mountScreen();
    expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);

    Object.assign(h.query, {
      isError: true,
      error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
    });
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });

    expect(queryErrorProps(renderer.root).variant).toBe('not-found');
    expect(h.dismissAll).toHaveBeenCalledTimes(1);

    unmount();
  });

  it('gone on arrival: a cached profile the first read refuses keeps the terminal view', async () => {
    Object.assign(h.query, {
      data: testProfile(),
      isError: true,
      isPending: false,
      error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
    });

    const { renderer, unmount } = await mountScreen();

    // The profile never painted, so the reader must still see why the route is
    // empty, and Back stays the way out.
    expect(queryErrorProps(renderer.root).variant).toBe('not-found');
    expect(findAll(renderer.root, 'FormField')).toHaveLength(0);
    expect(h.dismissAll).not.toHaveBeenCalled();

    unmount();
  });

  it('permission after rendering: the refusal keeps its screen so the reason stays readable', async () => {
    Object.assign(h.query, { data: testProfile(), isPending: false });

    const { renderer, queryClient, unmount } = await mountScreen();
    expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);

    Object.assign(h.query, {
      isError: true,
      error: { data: { code: 'FORBIDDEN', httpStatus: 403 } },
    });
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });

    // A permission answer is about the reader's access, not a deletion: the
    // screen states it, so leaving would discard the only explanation.
    expect(queryErrorProps(renderer.root).variant).toBe('permission');
    expect(h.dismissAll).not.toHaveBeenCalled();

    unmount();
  });

  it('retryable after rendering: the stack stays for the Retry and the cached editor', async () => {
    Object.assign(h.query, { data: testProfile(), isPending: false });

    const { renderer, queryClient, unmount } = await mountScreen();

    Object.assign(h.query, { isError: true, error: new Error('aborted') });
    await act(async () => {
      rerenderScreen(renderer, queryClient);
      await Promise.resolve();
    });

    expect(queryErrorProps(renderer.root).onRetry).toBeDefined();
    expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);
    expect(h.dismissAll).not.toHaveBeenCalled();

    unmount();
  });

  it('app stack: a rendered profile that is then refused keeps the terminal view', async () => {
    Object.assign(h.query, { data: testProfile(), isPending: false });

    const { renderer, queryClient, unmount } = await mountScreen(undefined, 'app');

    Object.assign(h.query, {
      isError: true,
      error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
    });
    await act(async () => {
      rerenderScreen(renderer, queryClient, { stack: 'app' });
      await Promise.resolve();
    });

    expect(queryErrorProps(renderer.root).variant).toBe('not-found');
    expect(h.dismissAll).not.toHaveBeenCalled();

    unmount();
  });

  it('other profile: an instance that served another profile keeps the refusal', async () => {
    Object.assign(h.query, { data: testProfile(), isPending: false });

    const { renderer, queryClient, unmount } = await mountScreen();
    expect(findAll(renderer.root, 'FormField').length).toBeGreaterThan(0);

    // The navigator reuses this instance when it opens the same route name with
    // other params, so it now serves a profile it never painted.
    Object.assign(h.query, {
      data: testProfile({ id: 'profile-2', name: 'Second profile' }),
      isError: true,
      error: { data: { code: 'NOT_FOUND', httpStatus: 404 } },
    });
    await act(async () => {
      rerenderScreen(renderer, queryClient, { profileId: 'profile-2' });
      await Promise.resolve();
    });

    expect(queryErrorProps(renderer.root).variant).toBe('not-found');
    expect(h.dismissAll).not.toHaveBeenCalled();

    unmount();
  });
});
