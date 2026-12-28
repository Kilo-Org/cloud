import {
  h,
  resetProfileOverview,
} from '@/components/profiles/profile-overview-screen.harness.test-helpers';
import {
  changeText,
  findAll,
  mountScreen,
  testProfile,
} from '@/components/profiles/profile-overview-screen.test-helpers';
import { beforeEach, describe, expect, it } from 'vitest';

import '@/i18n';

describe('ProfileOverviewScreen without the manage role', () => {
  beforeEach(() => {
    resetProfileOverview();
    h.permission = 'read-only';
  });

  it('renders a read-only overview for an organization profile', async () => {
    h.query.data = testProfile();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen('org-1');

    // The statement that names who may change an organization profile sits in
    // the slot the manager's delete action would occupy, above the inert form.
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).toContain(
      'Only organization owners and admins can change organization profiles.'
    );

    // No destructive delete action for a non-manager.
    expect(findAll(renderer.root, 'Button')).toHaveLength(1);

    // The metadata save button stays in the tree but disabled.
    expect(findAll(renderer.root, 'Button')[0]?.props.disabled).toBe(true);

    // The default toggle is disabled.
    expect(findAll(renderer.root, 'PreferenceRow')[0]?.props.disabled).toBe(true);
    expect(findAll(renderer.root, 'ProfileRepoPinsSection')[0]?.props.canManage).toBe(false);

    unmount();
  });

  it('never guards the metadata of a read-only viewer', async () => {
    h.query.data = testProfile();
    h.query.isPending = false;

    const { renderer, unmount } = await mountScreen('org-1');

    changeText(renderer.root, 'Profile description', 'Typed into a disabled field');

    expect(h.guard.enabled).toBe(false);

    unmount();
  });

  it('claims neither of the two roles while the role is unresolved', async () => {
    h.query.data = testProfile();
    h.query.isPending = false;
    h.permission = 'resolving';

    const { renderer, unmount } = await mountScreen('org-1');

    // The membership list has not answered, so the screen says neither that
    // the reader may change the profile nor that someone else must.
    expect(findAll(renderer.root, 'Text').map(node => node.props.children)).not.toContain(
      'Only organization owners and admins can change organization profiles.'
    );
    // The metadata form's own Save button is the only one left: no Import and
    // no Delete, the same as a member.
    expect(findAll(renderer.root, 'Button')).toHaveLength(1);

    unmount();
  });
});
