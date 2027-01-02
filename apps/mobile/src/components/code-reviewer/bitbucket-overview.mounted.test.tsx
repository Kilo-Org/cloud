/* eslint-disable max-lines -- one mounted suite for the overview's surfaces: the config body, the rows and the not-connected state share one mock harness */
// The Bitbucket reviewer overview must paint one surface for its config read:
// rows from cache, an error with retry, or a loading state. A pending read that
// nothing is fetching (the state a cancelled first fetch reverts to) used to
// match none of the screen's separate tests, leaving the header over an empty
// scroll area.

import { act, type TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import {
  computeNotice,
  computeNoticeCalls,
  computeSectionCalls,
  config,
  makeConfig,
  motion,
  orgBoundary,
  orgBoundaryCalls,
  queryError,
  readiness,
  renderScreen,
  resetHarness,
  save,
  skeletonRenders,
  status,
  unmountMountedRenderers,
} from './bitbucket-overview.test-helpers';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';

beforeEach(resetHarness);

afterEach(() => {
  unmountMountedRenderers();
  vi.useRealTimers();
});

describe('BitbucketOverview compute allocation', () => {
  it('wires the organization Bitbucket Compute section and saves the selected allocation', async () => {
    config.data = makeConfig({ sandboxAllocation: 'aws-ec2-8g' });

    await renderScreen();

    const section = computeSectionCalls.at(-1);
    expect(section).toMatchObject({
      scope: 'org_1',
      repositoryType: 'bitbucket',
      savedAllocation: 'aws-ec2-8g',
      canEdit: true,
      isSaving: false,
    });
    section?.onSelect?.('aws-ec2-4g');
    expect(save.mutate).toHaveBeenCalledWith({ sandboxAllocation: 'aws-ec2-4g' });
  });

  it('passes read-only editing state to the Compute section', async () => {
    config.data = makeConfig({ sandboxAllocation: 'aws-ec2-8g' });

    await renderScreen({ canEdit: false });

    expect(computeSectionCalls.at(-1)?.canEdit).toBe(false);
  });
});

describe('BitbucketOverview config body', () => {
  it('keeps the skeleton while the first read is pending and idle', async () => {
    await renderScreen();

    expect(skeletonRenders.count).toBeGreaterThan(0);
    expect(queryError.variants).toEqual([]);
  });

  it('restarts an idle read once and then offers Retry', async () => {
    vi.useFakeTimers();
    config.refetch.mockImplementation(() => Promise.resolve());

    await renderScreen();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    expect(config.refetch).toHaveBeenCalledTimes(1);
    expect(queryError.variants).toEqual(['server']);
    expect(queryError.retries).toHaveLength(1);
  });

  it('keeps cached rows through a failed background refetch', async () => {
    config.data = makeConfig();
    config.isError = true;

    await renderScreen();

    expect(queryError.variants).toEqual([]);
    expect(skeletonRenders.count).toBe(0);
  });

  it('shows the offline error when the read is paused with known connectivity', async () => {
    config.fetchStatus = 'paused';

    await renderScreen();

    expect(queryError.variants).toEqual(['offline']);
  });
});

describe('BitbucketOverview compute notice', () => {
  it('passes the organization, platform and saved allocation to the notice', async () => {
    config.data = makeConfig({ sandboxAllocation: 'aws-ec2-8g' });

    await renderScreen();

    expect(computeNoticeCalls.at(-1)).toEqual({
      organizationId: 'org_1',
      repositoryType: 'bitbucket',
      allocation: 'aws-ec2-8g',
      enabled: true,
    });
  });

  it('keeps the overview on its skeleton until the compute notice query settles', async () => {
    config.data = makeConfig({ sandboxAllocation: 'aws-ec2-8g' });
    computeNotice.isLoading = true;

    const loading = await renderScreen();
    const hasAutoReviews = (renderer: TestRenderer.ReactTestRenderer) =>
      renderer.root
        .findAllByType('Text' as never)
        .some(node => node.props.children === i18n.t('codeReviewer.autoReviews'));

    expect(skeletonRenders.count).toBeGreaterThan(0);
    expect(hasAutoReviews(loading)).toBe(false);
    loading.unmount();

    skeletonRenders.count = 0;
    computeNotice.isLoading = false;
    const ready = await renderScreen();

    expect(skeletonRenders.count).toBe(0);
    expect(hasAutoReviews(ready)).toBe(true);
  });
});

describe('BitbucketOverview Automatic reviews workspace line', () => {
  /** The muted line painted under the Automatic reviews label, when present. */
  function accountLines(renderer: TestRenderer.ReactTestRenderer): unknown[] {
    return renderer.root
      .findAllByType('Text')
      .filter(node => node.props.variant === 'muted')
      .map(node => node.props.children);
  }

  it('paints the connected workspace under the label', async () => {
    config.data = makeConfig();

    const renderer = await renderScreen();

    expect(accountLines(renderer)).toEqual(['ws']);
  });

  it('paints the label alone so the row keeps one line without a workspace slug', async () => {
    // An empty line here made the card taller than the sibling Follow REVIEW.md
    // row and lifted the label above the switch's centre.
    readiness.workspaceSlug = undefined;
    config.data = makeConfig();

    const renderer = await renderScreen();

    expect(accountLines(renderer)).toEqual([]);
  });
});

describe('BitbucketOverview rows entrance', () => {
  /** The animated container that holds every configuration row. */
  function rowsContainer(renderer: TestRenderer.ReactTestRenderer) {
    return renderer.root
      .findAllByType('Animated.View')
      .find(node => node.props.className === 'gap-6');
  }

  it('paints the rows without an entrance animation under reduced motion', async () => {
    // An entrance that never runs leaves the container at its initial opacity,
    // so the rows exist but paint nothing and the body stays empty until the
    // screen remounts.
    motion.reducedMotion = true;
    config.data = makeConfig();

    const renderer = await renderScreen();

    expect(rowsContainer(renderer)?.props.entering).toBeUndefined();
  });

  it('keeps the crossfade entrance while motion is allowed', async () => {
    motion.reducedMotion = false;
    config.data = makeConfig();

    const renderer = await renderScreen();

    expect(rowsContainer(renderer)?.props.entering).toBeDefined();
  });
});

// The shared Button is stubbed out, so the action is found by the props the
// empty state's action element carries rather than by its rendered label.
function connectActions(root: TestRenderer.ReactTestRenderer) {
  const label = i18n.t('common.connectBitbucket');
  return root.root.findAll(node => typeof node.type === 'function' && node.props.label === label, {
    deep: false,
  });
}

describe('BitbucketOverview OAuth connection card', () => {
  /** The row title the card paints over the managed-on-web line. */
  function cardTitle(renderer: TestRenderer.ReactTestRenderer): unknown[] {
    return renderer.root
      .findAllByType('Text')
      .filter(node => node.props.className === 'text-sm font-medium')
      .map(node => node.props.children);
  }

  // The granted-name case lives in `bitbucket-overview-connection.mounted.test.tsx`,
  // which asserts the same row title from the full OAuth status shape; only the
  // empty-name fallback is new.
  it('reads Connected when the authorization names an empty workspace', async () => {
    // The status read passes the server's `displayName` through, so an empty
    // string reaches the card: a nullish fallback painted a blank title.
    readiness.connected = false;
    readiness.integrationId = null;
    status.data = {
      method: 'oauth',
      status: 'connected',
      workspace: { slug: 'acme', displayName: '' },
    };

    const renderer = await renderScreen();

    expect(cardTitle(renderer)).toEqual([i18n.t('common.connected')]);
  });
});

describe('BitbucketOverview not-connected state', () => {
  it('states the next step without repeating the organization in the connect description', async () => {
    readiness.connected = false;
    readiness.integrationId = null;

    const root = await renderScreen();
    const text = JSON.stringify(root.toJSON());
    const description = i18n.t('codeReviewer.bitbucketConnect.descriptionOverview');

    // The token field lives on the sheet the action opens, so the copy names
    // that step; "paste it below" pointed at a button with no field under it.
    // The header subtitle above already names the organization, so the
    // description leaves the name out instead of naming it a second time.
    expect(text).toContain(description);
    expect(description).not.toContain('{{organization}}');
    expect(description).not.toContain('Acme Robotics');
    // `ScreenHeader` is stubbed to null here, so the header's one mention is
    // asserted through the subtitle it receives, and the painted body text stays
    // free of the name.
    expect(root.root.findAllByType(ReviewerHeader).map(header => header.props.subtitle)).toEqual([
      'Acme Robotics',
    ]);
    expect(text).not.toContain('Acme Robotics');
    expect(text).not.toContain('{{');
    expect(connectActions(root)).toHaveLength(1);
    expect(orgBoundaryCalls.length).toBeGreaterThan(0);
    expect(orgBoundaryCalls.every(scope => scope === 'org_1')).toBe(true);
  });

  it('offers no connect action when the organization cannot be resolved', async () => {
    readiness.connected = false;
    readiness.integrationId = null;
    orgBoundary.resolved = false;

    const root = await renderScreen();
    const text = JSON.stringify(root.toJSON());

    const roleSentence = i18n.t('prReview.connect.adminOnlyConnectDescription');
    expect(text).toContain(roleSentence);
    // The who-can-connect sentence appears once, as the screen's own claim: a
    // second occurrence would be a line restating the not-connected state the
    // title already names.
    expect(text.split(roleSentence).length - 1).toBe(1);
    expect(connectActions(root)).toHaveLength(0);
  });

  it('keeps the skeleton while the organization list resolves', async () => {
    readiness.connected = false;
    readiness.integrationId = null;
    orgBoundary.resolved = false;
    orgBoundary.resolving = true;

    const root = await renderScreen();
    const text = JSON.stringify(root.toJSON());

    expect(skeletonRenders.count).toBeGreaterThan(0);
    expect(text).not.toContain(i18n.t('prReview.connect.adminOnlyConnectDescription'));
    expect(text).not.toContain('{{');
    expect(connectActions(root)).toHaveLength(0);
  });
});
