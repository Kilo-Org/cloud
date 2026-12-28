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
  config,
  makeConfig,
  motion,
  orgBoundary,
  orgBoundaryCalls,
  queryError,
  readiness,
  renderScreen,
  resetHarness,
  routerPush,
  skeletonRenders,
  status,
  unmountMountedRenderers,
} from './bitbucket-overview.test-helpers';
import { ReviewerHeader } from '@/components/code-reviewer/reviewer-header';
import { lightColors } from '@/lib/hooks/use-theme-colors';

beforeEach(resetHarness);

afterEach(() => {
  unmountMountedRenderers();
  vi.useRealTimers();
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

describe('BitbucketOverview additional permissions warning', () => {
  const UNEXPECTED_SCOPES = ['pipeline:write', 'repository:admin'];

  function unexpectedScopesStatus(over: Record<string, unknown> = {}) {
    return {
      method: 'workspace_access_token',
      status: 'connected',
      integrationId: 'bitbucket-1',
      unexpectedScopes: UNEXPECTED_SCOPES,
      ...over,
    };
  }

  function textValues(renderer: TestRenderer.ReactTestRenderer): string[] {
    return renderer.root
      .findAllByType('Text')
      .map(node => node.props.children)
      .filter((child): child is string => typeof child === 'string');
  }

  it('warns above the Automatic reviews card and replaces the token from the manager button', async () => {
    config.data = makeConfig();
    status.data = unexpectedScopesStatus();

    const renderer = await renderScreen();
    const painted = textValues(renderer);
    const title = i18n.t('codeReviewer.bitbucket.unexpectedScopesTitle');
    const body = i18n.t('codeReviewer.bitbucket.unexpectedScopesConsequence');
    const autoReviews = i18n.t('codeReviewer.autoReviews');
    const scopeList = UNEXPECTED_SCOPES.join(', ');

    expect(painted).toContain(title);
    expect(painted).toContain(i18n.t('codeReviewer.bitbucket.unexpectedScopesIntro'));
    expect(painted).toContain(scopeList);
    expect(painted).toContain(body);
    expect(painted.indexOf(title)).toBeLessThan(painted.indexOf(autoReviews));

    const alerts = renderer.root.findAll(node => node.props.accessibilityRole === 'alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.props.accessible).toBe(true);
    expect(alerts[0]?.props.accessibilityLiveRegion).toBe('polite');
    // The alert carries only the text, so the button below it stays its own focus target.
    expect(alerts[0]?.findAllByType('Button')).toHaveLength(0);

    const cards = renderer.root.findAll(
      node =>
        typeof node.props.className === 'string' && node.props.className.includes('bg-warn-tile-bg')
    );
    expect(cards).toHaveLength(1);
    expect(cards[0]?.props.className).toContain('border-warn-tile-border');

    const titleNode = renderer.root
      .findAllByType('Text')
      .find(node => node.props.children === title);
    expect(titleNode?.props.className).toContain('text-warn');
    const bodyNode = renderer.root.findAllByType('Text').find(node => node.props.children === body);
    expect(bodyNode?.props.className).toContain('text-foreground');
    const scopesNode = renderer.root
      .findAllByType('Text')
      .find(node => node.props.children === scopeList);
    expect(scopesNode?.props.variant).toBe('mono');
    expect(scopesNode?.props.className).toContain('text-foreground');

    const icon = renderer.root.findAllByType('TriangleAlert')[0];
    expect(icon?.props.color).toBe(lightColors.warn);

    const buttons = renderer.root.findAllByType('Button');
    expect(buttons).toHaveLength(1);
    const onPress = buttons[0]?.props.onPress as (() => void) | undefined;
    expect(onPress).toBeDefined();
    act(() => {
      onPress?.();
    });
    expect(routerPush).toHaveBeenCalledWith({
      pathname: '/(app)/bitbucket-connect',
      params: { scope: 'org_1' },
    });
  });

  it('guides a viewer who cannot manage the connection without offering the button', async () => {
    config.data = makeConfig();
    status.data = unexpectedScopesStatus();
    const readOnly = i18n.t('codeReviewer.bitbucket.unexpectedScopesReadOnly');

    const renderer = await renderScreen({ canEdit: false });

    expect(textValues(renderer)).toContain(i18n.t('codeReviewer.bitbucket.unexpectedScopesTitle'));
    expect(textValues(renderer)).toContain(readOnly);
    expect(readOnly).toContain('organization owner, admin, or billing manager');
    expect(renderer.root.findAllByType('Button')).toHaveLength(0);
    expect(routerPush).not.toHaveBeenCalled();
  });

  it('renders no warning for empty scopes, OAuth, or a disconnected status', async () => {
    config.data = makeConfig();
    status.data = unexpectedScopesStatus({ unexpectedScopes: [] });
    const empty = await renderScreen();
    expect(empty.root.findAll(node => node.props.accessibilityRole === 'alert')).toHaveLength(0);

    status.data = unexpectedScopesStatus({ method: 'oauth' });
    const oauth = await renderScreen();
    expect(oauth.root.findAll(node => node.props.accessibilityRole === 'alert')).toHaveLength(0);

    status.data = unexpectedScopesStatus({ status: 'not_connected' });
    const disconnected = await renderScreen();
    expect(
      disconnected.root.findAll(node => node.props.accessibilityRole === 'alert')
    ).toHaveLength(0);
  });
});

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
