let mockPathname = '/organizations/org-1';

jest.mock('next/navigation', () => ({ usePathname: () => mockPathname }));

import React from 'react';
import { beforeEach, describe, expect, it } from '@jest/globals';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationTrialDisplayStatus } from '@kilocode/web-shared/lib/organizations/trial-utils';
import { FreeTrialWarningBanner } from './FreeTrialWarningBanner';

Object.assign(globalThis, { React });

function renderBanner(
  overrides: Partial<React.ComponentProps<typeof FreeTrialWarningBanner>> = {}
) {
  return renderToStaticMarkup(
    React.createElement(FreeTrialWarningBanner, {
      plan: 'teams',
      trialStatus: 'trial_active',
      trialEndsAt: '2026-01-03T00:30:00.000Z',
      daysRemaining: 5,
      contactBilling: 'Contact billing',
      ...overrides,
    })
  );
}

describe('FreeTrialWarningBanner', () => {
  beforeEach(() => {
    mockPathname = '/organizations/org-1';
  });

  it('formats the trial expiry date in UTC so server and browser markup match', () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      const html = renderBanner();

      expect(html).toContain('Your trial expires on January 3, 2026.');
      expect(html).not.toContain('January 2, 2026');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('uses a neutral raised surface aligned to the page container', () => {
    const html = renderBanner();

    expect(html).toContain('bg-surface-raised');
    expect(html).toContain('border-b border-border');
    expect(html).toContain('max-w-[1140px]');
    expect(html).toContain('px-4');
    expect(html).toContain('md:px-6');
    expect(html).not.toContain('bg-blue-500/10');
    expect(html).not.toContain('border-blue-500/50');
  });

  it('stacks content and action on mobile and lays them out horizontally on larger screens', () => {
    const html = renderBanner({ onUpgradeClick: () => {} });

    expect(html).toContain('flex-col');
    expect(html).toContain('sm:flex-row');
    expect(html).toContain('sm:items-center');
    expect(html).toContain('items-start');
    expect(html).toContain('mt-0.5');
    expect(html).toContain('sm:mt-0');
    expect(html).toContain('flex-wrap');
  });

  it('renders the countdown with tabular numerals and wraps alongside the title', () => {
    const html = renderBanner({ daysRemaining: 5 });

    expect(html).toContain('5 days left');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('whitespace-nowrap');
    expect(html).toContain('flex-wrap');

    const singular = renderBanner({ daysRemaining: 1 });
    expect(singular).toContain('1 day left');
    expect(singular).not.toContain('1 days left');

    const today = renderBanner({ daysRemaining: 0 });
    expect(today).toContain('Your trial ends today.');
    expect(today).not.toContain('left');

    const expired = renderBanner({ daysRemaining: -2 });
    expect(expired).toContain('Your trial ended 2 days ago.');
  });

  it('gives the checkout action a 44px minimum touch target and full mobile width', () => {
    const html = renderBanner({ onUpgradeClick: () => {} });

    expect(html).toContain('Checkout Now');
    expect(html).toContain('min-h-11');
    expect(html).toContain('w-full');
    expect(html).toContain('sm:w-auto');
  });

  it('hides the checkout action on the subscriptions page and without a click handler', () => {
    mockPathname = '/organizations/org-1/subscriptions';
    const subscriptionsHtml = renderBanner({ onUpgradeClick: () => {} });
    expect(subscriptionsHtml).not.toContain('Checkout Now');
    expect(subscriptionsHtml).not.toContain('Contact billing');

    mockPathname = '/organizations/org-1';
    const ownerlessHtml = renderBanner();
    expect(ownerlessHtml).not.toContain('Checkout Now');
    expect(ownerlessHtml).toContain('Contact billing');
  });

  it.each<[OrganizationTrialDisplayStatus, string]>([
    ['trial_active', 'Free Kilo Teams Trial Active'],
    ['trial_ending_soon', 'Free Kilo Teams Trial Ending Soon'],
    ['trial_ending_very_soon', 'Free Kilo Teams Trial Ending Very Soon'],
    ['trial_expires_today', 'Free Kilo Teams Trial Ends Today'],
    ['trial_expired_soft', 'Free Kilo Teams Trial Has Ended'],
    ['trial_expired_hard', 'Free Kilo Teams Trial Has Ended'],
    ['subscribed', 'Trial Status'],
  ])('keeps neutral framing and status copy for %s', (trialStatus, expectedTitle) => {
    const html = renderBanner({ trialStatus });

    expect(html).toContain('bg-surface-raised');
    expect(html).toContain('border-b border-border');
    expect(html).toContain(expectedTitle);
    expect(html).not.toMatch(/(?:bg|border)-(?:blue|orange|red|gray)-[0-9]+/);
  });
});
