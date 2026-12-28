// A refused organization keeps its own screen of the inbox.
//
// The explorer left PR Review open in an organization, had the membership
// removed, and got a transient "try again shortly" retry whose every attempt
// was refused again — the organization itself was gone, not the provider. The
// inbox must say so and offer the scope that still works, so this suite pins the
// view down: which copy each refusal gets, that the rows read under it are gone,
// that no provider-recovery chrome claims the surface, and that the action
// switches the account context to personal.
import { act, type TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  inboxState,
  insetsState,
  makeItem,
  mountInboxList,
} from './pr-review-inbox-list.test-helpers';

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
      String(node.type) === 'Pressable' && node.props.accessibilityLabel === 'octocat/hello-world#7'
  );
}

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
