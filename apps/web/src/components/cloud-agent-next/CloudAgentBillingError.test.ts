import { describe, expect, it } from '@jest/globals';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));

import {
  billingBalanceCopy,
  CloudAgentBillingError,
  currentPaymentReturnPath,
} from './CloudAgentBillingError';
import { SessionDollarVisibilityProvider } from './session-dollar-visibility';

type BillingErrorProps = ComponentProps<typeof CloudAgentBillingError>;

const personal = { payerName: 'Your account', action: { href: '/credits', label: 'Add credits' } };
const orgBillingManager = {
  payerName: 'Acme Engineering',
  action: { href: '/organizations/org-1', label: 'Add organization credits' },
};
const orgMember = { payerName: 'Acme Engineering', memberGuidance: true };

function renderBillingError(props: BillingErrorProps): string {
  return renderToStaticMarkup(createElement(CloudAgentBillingError, props));
}

describe('CloudAgentBillingError', () => {
  it('renders an accessible personal 402 with both balances and action', () => {
    const html = renderBillingError({
      failure: {
        code: 'INSUFFICIENT_CREDITS',
        payer: { type: 'user', id: 'u1' },
        retryable: false,
        remainingMicrodollars: 1_250_000,
        minimumRequiredMicrodollars: 2_000_000,
      },
      presentation: personal,
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain(
      'Your account needs more credits for Cloud Agent compute. Add credits, then send a new message.'
    );
    expect(html).toContain('Available: $1.25 · Need at least $2.00');
    expect(html).not.toContain('Your prompt did not start.');
    expect(html).toContain('Add credits');
  });

  it.each([
    ['remainingMicrodollars', 'Available: $1.00'],
    ['minimumRequiredMicrodollars', 'Need at least $2.00'],
  ] as const)('renders %s independently', (key, text) => {
    const html = renderBillingError({
      failure: {
        code: 'INSUFFICIENT_CREDITS',
        payer: { type: 'org', id: 'org-1' },
        retryable: false,
        [key]: key === 'remainingMicrodollars' ? 1_000_000 : 2_000_000,
      },
      presentation: orgBillingManager,
    });
    expect(html).toContain(text);
    expect(html).toContain('Acme Engineering');
    expect(html).toContain('Add organization credits');
  });

  it('names the roles that can pay a member organization without navigating there', () => {
    const html = renderBillingError({
      failure: {
        code: 'INSUFFICIENT_CREDITS',
        payer: { type: 'org', id: 'org-1' },
        retryable: false,
      },
      presentation: orgMember,
    });
    expect(html).toContain('Acme Engineering cannot cover Cloud Agent compute.');
    expect(html).toContain('check your daily spending limit');
    expect(html).toContain('An organization owner, admin, or billing manager can add credits.');
    expect(html).not.toContain('<button');
  });

  it.each([
    [
      'COMPUTE_STOPPING',
      'Cloud Agent is saving and stopping compute. Your prompt has not started. Try again after shutdown completes.',
    ],
    [
      'BILLING_UNAVAILABLE',
      'Cloud Agent cannot verify compute billing right now. Try again shortly.',
    ],
  ] as const)('renders exact %s core copy without an action', (code, copy) => {
    const html = renderBillingError({
      failure: { code, payer: { type: 'user', id: 'u1' }, retryable: true },
      presentation: { payerName: 'Your account' },
    });
    expect(html).toContain(copy);
    expect(html).not.toContain('href=');
  });

  it('keeps the complete query string for a payment return', () => {
    expect(
      currentPaymentReturnPath({
        pathname: '/cloud/chat',
        search: '?sessionId=ses-1&tab=chat',
      } as Location)
    ).toBe('/cloud/chat?sessionId=ses-1&tab=chat');
  });

  it.each([
    [4_999_999, '$4.999999'],
    [4_999_990, '$4.99999'],
  ])('does not round a rejected balance of %i up to the minimum', (balance, available) => {
    expect(
      billingBalanceCopy({
        code: 'INSUFFICIENT_CREDITS',
        payer: { type: 'user', id: 'u1' },
        retryable: true,
        remainingMicrodollars: balance,
        minimumRequiredMicrodollars: 5_000_000,
      })
    ).toBe(`Available: ${available} · Need at least $5.00`);
  });

  it('makes an equal balance threshold unambiguous', () => {
    expect(
      billingBalanceCopy({
        code: 'INSUFFICIENT_CREDITS',
        payer: { type: 'user', id: 'u1' },
        retryable: false,
        remainingMicrodollars: 5_000_000,
        minimumRequiredMicrodollars: 5_000_000,
      })
    ).toBe('Available: $5.00 · Need at least $5.00');
  });
});

describe('CloudAgentBillingError hidden session dollars', () => {
  it('hides balance amounts while keeping the message and action', () => {
    const html = renderToStaticMarkup(
      createElement(SessionDollarVisibilityProvider, {
        hideDollarValues: true,
        children: createElement(CloudAgentBillingError, {
          failure: {
            code: 'INSUFFICIENT_CREDITS',
            payer: { type: 'user', id: 'u1' },
            retryable: false,
            remainingMicrodollars: 1_250_000,
            minimumRequiredMicrodollars: 2_000_000,
          },
          presentation: personal,
        }),
      })
    );

    expect(html).toContain(
      'Your account needs more credits for Cloud Agent compute. Add credits, then send a new message.'
    );
    expect(html).toContain('Add credits');
    expect(html).not.toContain('$');
    expect(html).not.toContain('Available:');
    expect(html).not.toContain('Need at least');
  });
});
