import {
  announceForAccessibility,
  flashListProps,
  inboxChips,
  inboxState,
  insetsState,
  makeItem,
  metadataText,
  mountInboxList,
  platformState,
} from './pr-review-inbox-list.test-helpers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, type TestRenderer } from '@/test/renderer';
import { createElement } from 'react';
import { PrReviewInboxList } from './pr-review-inbox-list';

describe('PrReviewInboxList side insets (landscape)', () => {
  beforeEach(() => {
    insetsState.top = 0;
    insetsState.bottom = 0;
    insetsState.left = 0;
    insetsState.right = 0;
    inboxState.query.isPending = false;
    inboxState.query.isFetching = false;
    inboxState.query.hasNextPage = false;
    inboxState.query.isFetchingNextPage = false;
    inboxState.items = [makeItem()];
    inboxState.firstPageErrorState = null;
    inboxState.laterPageError = false;
  });

  it('carries zero side paddings at zero portrait insets and renders rows', () => {
    const renderer = mountInboxList();

    expect(flashListProps(renderer).contentContainerStyle).toEqual({
      paddingLeft: 0,
      paddingRight: 0,
    });
    // Populated view renders inside the padded container.
    expect(
      renderer.root.findAll(
        node =>
          String(node.type) === 'Pressable' &&
          node.props.accessibilityLabel ===
            'Fix the thing, octocat/hello-world#7, just now, prReview.terms.pullRequest'
      )
    ).toHaveLength(1);
  });

  it('clears the sensor housing with the landscape side insets', () => {
    insetsState.left = 47;
    insetsState.right = 59;
    const renderer = mountInboxList();

    expect(flashListProps(renderer).contentContainerStyle).toEqual({
      paddingLeft: 47,
      paddingRight: 59,
    });
    expect(
      renderer.root.findAll(
        node =>
          String(node.type) === 'Pressable' &&
          node.props.accessibilityLabel ===
            'Fix the thing, octocat/hello-world#7, just now, prReview.terms.pullRequest'
      )
    ).toHaveLength(1);
  });
});

// The row's meta line is a flex row: the ref · age text and the provider chip.
// A long ref (a nested GitLab project path, or `Kilo-Org/cloud#6401` at 12px on
// a 360dp screen) made the row overflow, so the chip ran past the px-6 right
// edge and its rounded end was clipped by the screen. The text is the flexible
// value, so it ellipsizes and the chip keeps its full rounded width inside the
// row — the same fix as `PrRefsRow` in pr-review-overview-parts.tsx.
describe('InboxRow meta line (a long ref keeps the chip inside the row)', () => {
  beforeEach(() => {
    Object.assign(insetsState, { top: 0, bottom: 0, left: 0, right: 0 });
    inboxState.query.isPending = false;
    inboxState.query.isFetching = false;
    inboxState.query.hasNextPage = false;
    inboxState.query.isFetchingNextPage = false;
    inboxState.items = [
      makeItem({ owner: 'Kilo-Org', repo: 'cloud', number: 6401, title: 'chore(kilo-app): bump' }),
    ];
    inboxState.firstPageErrorState = null;
    inboxState.laterPageError = false;
  });

  it('shrinks the ref · age text and holds the provider chip at full width', () => {
    const renderer = mountInboxList();

    // The ref · age text is the row's only single-line muted Text.
    const metaText = renderer.root.find(
      node =>
        String(node.type) === 'Text' &&
        node.props.variant === 'muted' &&
        node.props.numberOfLines === 1
    );
    const metaClassName = String(metaText.props.className);
    expect(metaClassName).toContain('min-w-0');
    expect(metaClassName).toContain('shrink');

    // The provider chip keeps its own width so its rounded-full pill stays
    // intact rather than being squeezed by the flexible text; a draft chip
    // beside it holds the same width.
    inboxState.items = [
      makeItem({ owner: 'Kilo-Org', repo: 'cloud', number: 6401, isDraft: true }),
    ];
    const draftRenderer = mountInboxList();
    const chips = inboxChips(draftRenderer);
    expect(chips).toHaveLength(2);
    for (const chip of chips) {
      expect(String(chip.props.className)).toContain('shrink-0');
    }

    renderer.unmount();
    draftRenderer.unmount();
  });
});

// The explorer found the `Conversation-only fixture` row pushing its provider
// chip off the right edge ("Pull re") because the long repo/time metadata kept
// its intrinsic width. The row must give that metadata up (single line, shrink)
// and hold the chips whole (shrink-0).
describe('InboxRow metadata line', () => {
  beforeEach(() => {
    insetsState.left = 0;
    insetsState.right = 0;
    inboxState.query.isPending = false;
    inboxState.firstPageErrorState = null;
    inboxState.firstPageErrorPlatform = null;
    inboxState.organizationId = null;
    inboxState.laterPageError = false;
    inboxState.items = [
      makeItem({ owner: 'kilo-stub', repo: 'discussion-conversation-only', number: 2 }),
    ];
  });

  it('truncates the metadata and holds the chip whole beside it', () => {
    const renderer = mountInboxList();
    const rowChips = inboxChips(renderer);

    const meta = metadataText(renderer);
    expect(meta.props.numberOfLines).toBe(1);
    expect(String(meta.props.className)).toContain('shrink');
    expect(String(meta.props.className)).toContain('min-w-0');
    expect(rowChips).toHaveLength(1);
    expect(rowChips[0]?.props.className).toContain('shrink-0');
    expect(
      renderer.root.findAll(
        node => String(node.type) === 'Text' && node.props.children === 'prReview.terms.pullRequest'
      )
    ).toHaveLength(1);
  });
});

function accessError(renderer: TestRenderer.ReactTestRenderer) {
  const errors = renderer.root.findAll(node => String(node.type) === 'QueryError');
  const [error] = errors;
  if (!error || errors.length !== 1) {
    throw new Error(`expected one QueryError, received ${String(errors.length)}`);
  }
  return error;
}

type ActionElement = {
  props: { label?: unknown; onPress?: unknown };
};

function isActionElement(value: unknown): value is ActionElement {
  return (
    typeof value === 'object' &&
    value !== null &&
    'props' in value &&
    typeof value.props === 'object' &&
    value.props !== null
  );
}

// `QueryError` is a mocked host component, so the `action` element it was handed
// is not mounted as a child; the element itself is the assertion.
function continueInPersonalPress(renderer: TestRenderer.ReactTestRenderer): () => void {
  const action: unknown = accessError(renderer).props.action;
  if (
    !isActionElement(action) ||
    typeof action.props.label !== 'string' ||
    typeof action.props.onPress !== 'function'
  ) {
    throw new Error('the access state rendered no action button');
  }
  // `StateAction` announces its visible label, so the label is the name.
  expect(action.props.label).toBe('prReview.inbox.continueInPersonal');
  // The mock host element's handler is an opaque function prop.
  const press = action.props.onPress as () => void;
  return press;
}

function inboxRows(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(
    node =>
      String(node.type) === 'Pressable' &&
      node.props.accessibilityLabel ===
        'Fix the thing, octocat/hello-world#7, just now, prReview.terms.pullRequest'
  );
}

describe('InboxRow accessible name', () => {
  beforeEach(() => {
    Object.assign(insetsState, { top: 0, bottom: 0, left: 0, right: 0 });
    inboxState.query.isPending = false;
    inboxState.query.isFetching = false;
    inboxState.query.hasNextPage = false;
    inboxState.query.isFetchingNextPage = false;
    inboxState.firstPageErrorState = null;
    inboxState.laterPageError = false;
  });

  it('announces the visible title, ref, age, provider, and draft state', () => {
    inboxState.items = [
      makeItem({ title: 'Ship the fix', isDraft: false }),
      makeItem({ number: 8, title: 'Draft change', isDraft: true }),
    ];
    const renderer = mountInboxList();

    const rows = renderer.root.findAll(node => String(node.type) === 'Pressable');
    expect(rows.map(row => row.props.accessibilityLabel)).toEqual([
      'Ship the fix, octocat/hello-world#7, just now, prReview.terms.pullRequest',
      'Draft change, octocat/hello-world#8, just now, prReview.terms.pullRequest, common.draft',
    ]);
  });
});

describe('PrReviewInboxList organization access state', () => {
  beforeEach(() => {
    insetsState.top = 0;
    insetsState.bottom = 0;
    insetsState.left = 0;
    insetsState.right = 0;
    inboxState.query.isPending = false;
    inboxState.query.isFetching = false;
    inboxState.query.hasNextPage = false;
    inboxState.query.isFetchingNextPage = false;
    inboxState.items = [makeItem()];
    inboxState.firstPageErrorState = null;
    inboxState.firstPageErrorPlatform = null;
    inboxState.organizationId = 'org-1';
    inboxState.laterPageError = false;
    inboxState.organizationScopeAccess = 'granted';
    inboxState.githubNeedsReconnect = false;
    inboxState.setOrganizationId.mockClear();
  });

  afterEach(() => {
    inboxState.organizationScopeAccess = 'granted';
    inboxState.githubNeedsReconnect = false;
  });

  it('explains a removed membership and drops the rows read under it', () => {
    inboxState.organizationScopeAccess = 'denied';
    const renderer = mountInboxList();

    expect(accessError(renderer).props).toMatchObject({
      variant: 'permission',
      title: 'prReview.inbox.accessLostTitle',
      message: 'prReview.inbox.accessLostDescription',
    });
    expect(inboxRows(renderer)).toHaveLength(0);
    // No Retry: the refused read cannot start working again on its own.
    expect(
      renderer.root.findAll(
        node => String(node.type) === 'Button' && node.props.accessibilityLabel === 'common.retry'
      )
    ).toHaveLength(0);
  });

  it('reports a deleted organization as unavailable', () => {
    inboxState.organizationScopeAccess = 'not-found';
    const renderer = mountInboxList();

    expect(accessError(renderer).props).toMatchObject({
      variant: 'not-found',
      title: 'prReview.inbox.organizationUnavailableTitle',
      message: 'prReview.inbox.organizationUnavailableDescription',
    });
  });

  it('outranks a provider reconnection the reader cannot complete', () => {
    inboxState.organizationScopeAccess = 'denied';
    inboxState.firstPageErrorState = { kind: 'reconnect' };
    inboxState.githubNeedsReconnect = true;
    const renderer = mountInboxList();

    expect(accessError(renderer).props.title).toBe('prReview.inbox.accessLostTitle');
    expect(
      renderer.root.findAll(node => String(node.type) === 'PrReviewReconnectNotice')
    ).toHaveLength(0);
  });

  it('continues in the personal scope when the reader taps the action', () => {
    inboxState.organizationScopeAccess = 'denied';
    const renderer = mountInboxList();

    act(() => {
      continueInPersonalPress(renderer)();
    });

    expect(inboxState.setOrganizationId).toHaveBeenCalledWith(null);
  });

  it('leaves a granted organization on its rows', () => {
    const renderer = mountInboxList();

    expect(renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(0);
    expect(inboxRows(renderer)).toHaveLength(1);
  });
});

const LOADING_LABEL = 'prReview.inbox.loading';

describe('PrReviewInboxList empty-state accessibility identity', () => {
  beforeEach(() => {
    inboxState.query.isPending = true;
    inboxState.query.isFetching = true;
    inboxState.items = [];
    inboxState.firstPageErrorState = null;
    inboxState.firstPageErrorPlatform = null;
    inboxState.organizationId = null;
    inboxState.laterPageError = false;
  });

  it('announces the loading state while no page has arrived', () => {
    const renderer = mountInboxList();
    const loading = renderer.root.findAll(node => node.props.accessibilityLabel === LOADING_LABEL);
    // The skeleton is still the one state that reads as a loading inbox.
    expect(loading).toHaveLength(1);
    expect(renderer.root.findAll(n => String(n.type) === 'PrReviewReconnectNotice')).toHaveLength(
      0
    );
  });

  // A label one level below the body never reaches Android's accessibility tree:
  // the outer node has to carry it, or the announcement is lost entirely.
  it('announces the loading state on the state container itself', () => {
    const renderer = mountInboxList();
    const [slot] = renderer.root.findAll(node => node.props.accessibilityLabel === LOADING_LABEL);

    expect(slot).toBeDefined();
    // The container carries the label and the skeletons sit inside it.
    expect(renderer.root.findAll(node => String(node.type) === 'Skeleton').length).toBeGreaterThan(
      0
    );

    settleOnReconnect(renderer);
    expect(
      renderer.root.findAll(node => node.props.accessibilityLabel === LOADING_LABEL)
    ).toHaveLength(0);
  });

  it('paints the empty section body in the compact form, off its eyebrow', () => {
    // The INBOX state always has the RECENT section below it, so it never owns
    // a clear region: the full-size `top` form put a 56 dp bubble over a 64 dp
    // pin, holding its title 133 dp under the eyebrow and pushing the RECENT
    // state under the tab bar on a compact phone. Compact drops both, and the
    // caller's `pt-4` is the separation the dropped pin used to give.
    inboxState.query.isPending = false;
    inboxState.query.isFetching = false;
    const renderer = mountInboxList();
    const [empty] = renderer.root.findAll(node => String(node.type) === 'EmptyState');
    expect(empty?.props.compact).toBe(true);
    expect(empty?.props.className).toBe('pt-4');
    expect(empty?.props.placement).toBe('top');
  });

  it('gives the reconnect notice its own container instead of the loading one', () => {
    const renderer = mountInboxList();
    const loading = renderer.root.findAll(node => node.props.accessibilityLabel === LOADING_LABEL);
    expect(loading).toHaveLength(1);

    // The first page fails with the code the reconnect view owns, in the slot
    // the skeletons already filled.
    inboxState.query.isPending = false;
    inboxState.query.isFetching = false;
    inboxState.firstPageErrorState = { kind: 'reconnect' };
    inboxState.firstPageErrorPlatform = 'bitbucket';
    act(() => {
      renderer.update(createElement(PrReviewInboxList, { header: null, recents: null }));
    });

    // Nothing announces a loading inbox over the error card any more...
    expect(
      renderer.root.findAll(node => node.props.accessibilityLabel === LOADING_LABEL)
    ).toHaveLength(0);
    const notices = renderer.root.findAll(node => String(node.type) === 'PrReviewReconnectNotice');
    expect(notices).toHaveLength(1);
    // ...because the card is not rendered inside the container the skeletons owned.
    expect(String(notices[0]?.parent?.type)).toBe('View');
    expect(notices[0]?.parent).not.toBe(loading[0]);
    // The card carries no container label of its own: its title, message and
    // button are read as themselves.
    expect(notices[0]?.parent?.props.accessibilityLabel).toBeUndefined();
  });
});

function settleOnReconnect(renderer: TestRenderer.ReactTestRenderer): void {
  inboxState.query.isPending = false;
  inboxState.query.isFetching = false;
  inboxState.firstPageErrorState = { kind: 'reconnect' };
  inboxState.firstPageErrorPlatform = 'bitbucket';
  act(() => {
    renderer.update(createElement(PrReviewInboxList, { header: null, recents: null }));
  });
}

// RECENT is left out while the inbox paints its skeletons. Below them it would
// either reserve their height for a shorter settled body (which put the RECENT
// state under the tab bar on a compact phone) or move up when the inbox
// settled; left out, it appears at the height the settled body leaves it.
describe('PrReviewInboxList RECENT section', () => {
  beforeEach(() => {
    inboxState.query.isPending = true;
    inboxState.query.isFetching = true;
    inboxState.items = [];
    inboxState.firstPageErrorState = null;
    inboxState.firstPageErrorPlatform = null;
    inboxState.organizationId = null;
    inboxState.laterPageError = false;
  });

  it('holds the RECENT section back until the inbox settles', () => {
    const renderer = mountInboxList();
    const eyebrow = () => renderer.root.findAll(node => node.props.children === 'common.recent');
    expect(eyebrow()).toHaveLength(0);

    settleOnReconnect(renderer);
    expect(eyebrow()).toHaveLength(1);
  });

  it('draws RECENT under a settled empty body with no reserved air', () => {
    inboxState.query.isPending = false;
    inboxState.query.isFetching = false;
    const renderer = mountInboxList();
    const [empty] = renderer.root.findAll(node => String(node.type) === 'EmptyState');
    expect(empty).toBeDefined();
    expect(renderer.root.findAll(node => node.props.children === 'common.recent')).toHaveLength(1);
  });
});

describe('PrReviewInboxList load-more failure announcement', () => {
  beforeEach(() => {
    platformState.OS = 'ios';
    announceForAccessibility.mockReset();
    inboxState.retryFailedPages.mockReset();
    inboxState.query.isPending = false;
    inboxState.query.isFetching = false;
    inboxState.query.hasNextPage = true;
    inboxState.query.isFetchingNextPage = false;
    inboxState.items = [makeItem()];
    inboxState.firstPageErrorState = null;
    inboxState.firstPageErrorPlatform = null;
    inboxState.organizationId = null;
    inboxState.organizationScopeAccess = 'granted';
    inboxState.laterPageError = true;
  });

  afterEach(() => {
    platformState.OS = 'ios';
  });

  it('exposes the failure as a polite live region on Android without announcing imperatively', () => {
    platformState.OS = 'android';
    const renderer = mountInboxList();

    const notice = renderer.root.find(
      node => String(node.type) === 'Text' && node.props.children === 'common.couldNotLoadMore'
    );
    expect(notice.props.accessibilityLiveRegion).toBe('polite');
    expect(String(notice.props.className)).toContain('text-center');
    expect(String(notice.props.className)).toContain('text-xs');
    expect(String(notice.props.className)).toContain('text-muted-foreground');
    expect(announceForAccessibility).not.toHaveBeenCalled();

    const retry = renderer.root.find(
      node =>
        String(node.type) === 'Button' &&
        node.props.accessibilityLabel === 'common.retryLoadingMore'
    );
    expect(retry.props.accessibilityLabel).toBe('common.retryLoadingMore');
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(inboxState.retryFailedPages).toHaveBeenCalledTimes(1);
  });

  it('announces the failure once on iOS when it mounts and does not repeat on re-render', () => {
    const renderer = mountInboxList();

    const notice = renderer.root.find(
      node => String(node.type) === 'Text' && node.props.children === 'common.couldNotLoadMore'
    );
    expect(notice.props.accessibilityLiveRegion).toBeUndefined();
    expect(announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(announceForAccessibility).toHaveBeenCalledWith('common.couldNotLoadMore');

    act(() => {
      renderer.update(createElement(PrReviewInboxList, { header: null, recents: null }));
    });
    expect(announceForAccessibility).toHaveBeenCalledTimes(1);
  });
});

describe('PrReviewInboxList states', () => {
  beforeEach(() => {
    insetsState.top = 0;
    insetsState.bottom = 0;
    insetsState.left = 0;
    insetsState.right = 0;
    inboxState.query.isPending = false;
    inboxState.query.isFetching = false;
    inboxState.query.hasNextPage = false;
    inboxState.query.isFetchingNextPage = false;
    inboxState.items = [];
    inboxState.firstPageErrorState = null;
    inboxState.firstPageErrorPlatform = null;
    inboxState.organizationId = null;
    inboxState.laterPageError = false;
  });

  it('shows the empty state and the retryable failure in their states', () => {
    let renderer = mountInboxList();
    expect(renderer.root.findAll(node => String(node.type) === 'EmptyState')).toHaveLength(1);

    inboxState.laterPageError = true;
    renderer = mountInboxList();
    expect(renderer.root.findAll(node => String(node.type) === 'EmptyState')).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(1);
  });

  // The explorer saw an organization member's inbox say "Access denied" when
  // the organization's GitLab connection needed reconnecting: the reconnect
  // state must name THAT provider and its organization, because the notice's
  // connection check has no route scope on this provider-neutral surface and
  // would otherwise re-check GitHub, which cannot fix a GitLab connection.
  it('passes the failing provider and the organization to the reconnect notice', () => {
    inboxState.firstPageErrorState = { kind: 'reconnect' };
    inboxState.firstPageErrorPlatform = 'gitlab';
    inboxState.organizationId = 'org-1';
    const renderer = mountInboxList();

    const notices = renderer.root.findAll(node => String(node.type) === 'PrReviewReconnectNotice');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.props).toMatchObject({ platform: 'gitlab', organizationId: 'org-1' });
    // The permission view is the state this fix removes for an organization
    // member's own inbox.
    expect(renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(0);
  });

  // D5: an inbox read that never reached the server blamed it ("Something went
  // wrong on our end"). The connection now names itself, with Retry.
  it('names the connection for an offline inbox read instead of the server', () => {
    inboxState.items = [];
    inboxState.firstPageErrorState = { kind: 'offline' };
    const bodies = mountInboxList().root.findAll(n => String(n.type) === 'QueryError');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.props.variant).toBe('offline');
    expect(bodies[0]?.props.title).toBe('queryError.offlineTitle');
    expect(bodies[0]?.props.onRetry).toBeTypeOf('function');
  });

  // A pending first read that is not fetching (offline, paused, cancelled)
  // never settles on its own: it takes the retryable body so the user can
  // restart the read, never the skeleton and never a false empty state.
  it('gives a first read that cannot progress the retry action', () => {
    inboxState.query.isPending = true;
    inboxState.query.isFetching = false;
    const bodies = mountInboxList().root.findAll(n => String(n.type) === 'QueryError');
    expect(bodies).toHaveLength(1);
  });
});
