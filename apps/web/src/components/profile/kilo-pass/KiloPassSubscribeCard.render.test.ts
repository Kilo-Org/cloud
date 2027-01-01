jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('posthog-js/react', () => ({
  usePostHog: () => ({ capture: jest.fn() }),
}));

jest.mock('@/components/icons/KiloPassIcon', () => ({ KiloPassIcon: () => null }));
jest.mock('@/components/profile/kilo-pass/KiloPassBonusRampDialog', () => ({
  KiloPassBonusRampDialog: () => null,
}));
jest.mock('@/components/payment/CreditExpiryNotice', () => ({
  CreditExpiryNotice: () => null,
}));
jest.mock('@/components/subscriptions/helpers', () => ({
  ...(jest.requireActual('@/components/subscriptions/helpers') as object),
  formatKiloPassCadenceLabel: () => 'Billed monthly',
}));

import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, jest, test } from '@jest/globals';
import type * as KiloPassSubscribeCardModule from './KiloPassSubscribeCard';
import type * as KiloPassReferralButtonModule from '@/components/referrals/KiloPassReferralButton';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

async function loadSubscribeCard() {
  const { KiloPassSubscribeCard } =
    (await import('./KiloPassSubscribeCard')) as typeof KiloPassSubscribeCardModule;
  return KiloPassSubscribeCard;
}

async function renderSubscribeCard(
  overrides: {
    cadence?: KiloPassCadence;
    pending?: boolean;
    recommendedTier?: KiloPassTier | null;
  } = {}
) {
  const KiloPassSubscribeCard = await loadSubscribeCard();
  return renderToStaticMarkup(
    createElement(KiloPassSubscribeCard, {
      cadence: overrides.cadence ?? KiloPassCadence.Monthly,
      setCadence: () => {},
      pending: overrides.pending ?? false,
      recommendedTier:
        overrides.recommendedTier === undefined ? KiloPassTier.Tier199 : overrides.recommendedTier,
      onSelectTier: () => {},
    })
  );
}

function getButtonByText(html: string, text: string): string {
  const match = html.match(
    new RegExp(`<button[^>]*>(?:(?!</button>).)*${text}(?:(?!</button>).)*</button>`)
  );
  if (!match) {
    throw new Error(`Button not found: ${text}`);
  }
  return match[0];
}

function getButtonClasses(buttonHtml: string): string[] {
  const match = buttonHtml.match(/class="([^"]*)"/);
  return match ? match[1].split(/\s+/) : [];
}

describe('KiloPassSubscribeCard', () => {
  test('renders a single primary CTA and a secondary referral action', async () => {
    const html = await renderSubscribeCard();

    expect(html.match(/Buy now/g)).toHaveLength(3);

    const buttonTags = html.match(/<button[^>]*>/g) ?? [];
    const primaryButtons = buttonTags.filter(tag => getButtonClasses(tag).includes('bg-primary'));
    expect(primaryButtons).toHaveLength(1);
    expect(html).not.toContain('bg-brand-primary');
    expect(html).not.toContain('text-white');

    const { KiloPassReferralButton } =
      (await import('@/components/referrals/KiloPassReferralButton')) as typeof KiloPassReferralButtonModule;
    const referralHtml = renderToStaticMarkup(
      createElement(KiloPassReferralButton, { source: 'profile_kilo_pass_section' })
    );
    expect(referralHtml).toContain('href="/subscriptions/kilo-pass/refer"');
    expect(referralHtml).toContain('bg-secondary');
    expect(referralHtml).toContain('bg-status-success-surface');
    expect(referralHtml).toContain('text-status-success');
    expect(referralHtml).not.toContain('bg-brand-primary');
    expect(referralHtml).not.toContain('bg-primary-foreground');
  });

  test('renders dark-native cadence toggle with group semantics', async () => {
    const html = await renderSubscribeCard({ cadence: KiloPassCadence.Monthly });

    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Billing cadence"');

    const monthlyButton = getButtonByText(html, 'Monthly');
    const yearlyButton = getButtonByText(html, 'Yearly');

    expect(monthlyButton).toContain('aria-pressed="true"');
    expect(monthlyButton).toContain('bg-surface-selected');
    expect(monthlyButton).toContain('text-foreground');
    expect(monthlyButton).toContain('border-border-strong');
    expect(monthlyButton).toContain('h-11');
    expect(monthlyButton).toContain('sm:h-8');
    expect(monthlyButton).toContain('motion-reduce:transition-none');
    expect(monthlyButton).not.toContain('bg-foreground');
    expect(monthlyButton).not.toContain('text-background');

    expect(yearlyButton).toContain('aria-pressed="false"');

    expect(html).not.toContain('bg-muted/20');
    expect(html).not.toContain('border-border/60');
    expect(html).not.toContain('shadow-sm');
  });

  test('flattens tier card nesting and highlights only the recommended tier', async () => {
    const html = await renderSubscribeCard();

    expect(html).toContain('bg-surface-inset');
    expect(html).toContain('ring-border-strong');
    expect(html).toContain('rounded-xl');
    expect(html).toContain('text-foreground text-2xl font-semibold tabular-nums');
    expect(html).toMatch(/>\$\d+\.\d{2}</);
    expect(html).toMatch(/>\/month</);
    expect(html).not.toContain('border-border/60');
    expect(html).not.toContain('shadow-sm');
  });

  test('disables purchase and cadence controls while pending', async () => {
    const html = await renderSubscribeCard({ pending: true });

    expect(html).toContain('cursor-not-allowed opacity-70');
    expect(getButtonByText(html, 'Monthly')).toContain('disabled=""');
    expect(getButtonByText(html, 'Yearly')).toContain('disabled=""');
    expect(getButtonByText(html, 'Buy now')).toContain('disabled=""');
  });

  test('keeps a single primary CTA when no usage recommendation is available', async () => {
    const html = await renderSubscribeCard({ recommendedTier: null });

    const buyButtons =
      html.match(/<button[^>]*>(?:(?!<\/button>).)*Buy now(?:(?!<\/button>).)*<\/button>/g) ?? [];
    expect(buyButtons).toHaveLength(3);

    const buyVariants = buyButtons.map(button =>
      getButtonClasses(button).includes('bg-primary') ? 'primary' : 'secondary'
    );
    expect(buyVariants).toEqual(['secondary', 'primary', 'secondary']);
    expect(html).not.toContain('Recommended');
    expect(html.match(/Most popular/g)).toHaveLength(1);
  });

  test('labels only the computed recommendation as recommended', async () => {
    const html = await renderSubscribeCard({ recommendedTier: KiloPassTier.Tier199 });

    expect(html.match(/Recommended/g)).toHaveLength(1);
    expect(html).not.toContain('Most popular');
    const buyButtons =
      html.match(/<button[^>]*>(?:(?!<\/button>).)*Buy now(?:(?!<\/button>).)*<\/button>/g) ?? [];
    expect(buyButtons.map(button => getButtonClasses(button).includes('bg-primary'))).toEqual([
      false,
      false,
      true,
    ]);
  });

  test('labels the recommended middle tier without a default badge', async () => {
    const html = await renderSubscribeCard({ recommendedTier: KiloPassTier.Tier49 });

    expect(html.match(/Recommended/g)).toHaveLength(1);
    expect(html).not.toContain('Most popular');
  });
});
