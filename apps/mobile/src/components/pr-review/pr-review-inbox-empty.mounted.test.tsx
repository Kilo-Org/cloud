import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { InboxEmpty } from './pr-review-inbox-empty';
import { type PrInboxView } from './pr-review-inbox-view';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/pr-review/pr-review-reconnect-notice', () => ({
  PrReviewReconnectNotice: 'PrReviewReconnectNotice',
}));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowRight: 'DirectionalArrowRight',
}));
vi.mock('@/components/ui/icons', () => ({ GitPullRequest: 'GitPullRequest' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
// The real predicate owns the refusal set; here the mock mirrors it plus a
// future refused-organization kind so the body's delegation is observable.
vi.mock('./pr-review-inbox-view', () => ({
  isOrganizationAccessView: (view: { kind: string }) =>
    ['access-denied', 'organization-unavailable', 'future-refusal'].includes(view.kind),
}));

function mountEmpty(view: PrInboxView) {
  const onContinueInPersonal = vi.fn<() => void>();
  let renderer = undefined as TestRenderer.ReactTestRenderer | undefined;
  act(() => {
    renderer = TestRenderer.create(
      createElement(InboxEmpty, {
        view,
        onRetry: vi.fn<() => void>(),
        isRetrying: false,
        reconnectPlatform: null,
        organizationId: 'org-1',
        onContinueInPersonal,
      })
    );
  });
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return { renderer, onContinueInPersonal };
}

function organizationAccessError(renderer: TestRenderer.ReactTestRenderer) {
  const error = renderer.root.find(node => String(node.type) === 'QueryError');
  return error.props as {
    variant?: string;
    title?: string;
    message?: string;
    onRetry?: unknown;
    action?: { props: { label?: string; onPress?: () => void } };
  };
}

describe('InboxEmpty organization access states', () => {
  it('renders a kind marked by isOrganizationAccessView without Retry', () => {
    const { renderer, onContinueInPersonal } = mountEmpty({
      kind: 'future-refusal',
      showLoadMoreRetry: false,
    } as unknown as PrInboxView);

    const error = organizationAccessError(renderer);
    expect(error.variant).toBe('permission');
    expect(error.title).toBe('prReview.inbox.accessLostTitle');
    expect(error.onRetry).toBeUndefined();
    expect(error.action?.props.label).toBe('prReview.inbox.continueInPersonal');
    act(() => error.action?.props.onPress?.());
    expect(onContinueInPersonal).toHaveBeenCalledTimes(1);
  });

  it('preserves the existing organization access copy variants', () => {
    const denied = mountEmpty({ kind: 'access-denied', showLoadMoreRetry: false }).renderer;
    expect(organizationAccessError(denied)).toMatchObject({
      variant: 'permission',
      title: 'prReview.inbox.accessLostTitle',
      message: 'prReview.inbox.accessLostDescription',
    });

    const unavailable = mountEmpty({
      kind: 'organization-unavailable',
      showLoadMoreRetry: false,
    }).renderer;
    expect(organizationAccessError(unavailable)).toMatchObject({
      variant: 'not-found',
      title: 'prReview.inbox.organizationUnavailableTitle',
      message: 'prReview.inbox.organizationUnavailableDescription',
    });
  });
});
