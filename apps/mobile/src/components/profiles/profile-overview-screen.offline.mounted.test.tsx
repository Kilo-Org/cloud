import {
  h,
  resetProfileOverview,
} from '@/components/profiles/profile-overview-screen.harness.test-helpers';
import {
  findAll,
  findField,
  findOne,
  mountScreen,
  testProfile,
} from '@/components/profiles/profile-overview-screen.test-helpers';
import { beforeEach, describe, expect, it } from 'vitest';

import '@/i18n';

/**
 * A failed refetch must not make a cached profile unopenable: the overview
 * keeps the profile mounted under the error banner, and the banner names
 * connectivity when the device is confirmed offline. Regression surface for
 * the profile-editor save/open drain item.
 */
describe('ProfileOverviewScreen offline refetch', () => {
  beforeEach(() => {
    resetProfileOverview();
  });

  it('offline refetch failure keeps the cached profile mounted and names connectivity', async () => {
    h.query.data = testProfile();
    h.query.isPending = false;
    h.query.isError = true;
    h.connectivity = 'offline';

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'QueryError').props.variant).toBe('offline');
    // The cached profile stays usable under the banner.
    expect(findField(renderer.root, 'Profile name')).toBeTruthy();
    expect(findAll(renderer.root, 'ConfigureRow').length).toBeGreaterThan(0);
    expect(findOne(renderer.root, 'QueryError').props.placement).toBe('top');

    unmount();
  });

  it('online refetch failure with cached profile keeps the server variant', async () => {
    h.query.data = testProfile();
    h.query.isPending = false;
    h.query.isError = true;
    h.connectivity = 'online';

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'QueryError').props.variant).toBe('server');
    expect(findField(renderer.root, 'Profile name')).toBeTruthy();

    unmount();
  });

  it('unknown connectivity refetch failure keeps the server variant', async () => {
    h.query.data = testProfile();
    h.query.isPending = false;
    h.query.isError = true;
    h.connectivity = 'unknown';

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'QueryError').props.variant).toBe('server');

    unmount();
  });

  it('error with no cached data renders only the error, no form', async () => {
    h.query.data = undefined;
    h.query.isPending = false;
    h.query.isError = true;
    h.connectivity = 'offline';

    const { renderer, unmount } = await mountScreen();

    expect(findOne(renderer.root, 'QueryError').props.variant).toBe('offline');
    expect(findAll(renderer.root, 'FormField')).toHaveLength(0);
    // Nothing sits under the error, so it owns the surface: it centres and no
    // tab scroller wraps it.
    expect(findOne(renderer.root, 'QueryError').props.placement).toBe('center');
    expect(findAll(renderer.root, 'TabScreenScrollView')).toHaveLength(0);

    unmount();
  });

  it('success render passes no QueryError', async () => {
    h.query.data = testProfile();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen();

    expect(findAll(renderer.root, 'QueryError')).toHaveLength(0);

    unmount();
  });
});
