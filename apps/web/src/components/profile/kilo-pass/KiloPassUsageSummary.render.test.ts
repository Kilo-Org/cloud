jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, jest, test } from '@jest/globals';
import type * as KiloPassUsageSummaryModule from './KiloPassUsageSummary';
import type { KiloPassSubscription } from './kiloPassSubscription';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type BonusClarificationSubscription = Pick<
  KiloPassSubscription,
  | 'cadence'
  | 'status'
  | 'isBonusUnlocked'
  | 'isBonusAvailableToUnlock'
  | 'refillAt'
  | 'nextBillingAt'
>;

function buildSubscription(
  overrides: Partial<BonusClarificationSubscription> = {}
): BonusClarificationSubscription {
  return {
    cadence: KiloPassCadence.Monthly,
    status: 'active',
    isBonusUnlocked: true,
    isBonusAvailableToUnlock: false,
    refillAt: '2026-03-15',
    nextBillingAt: '2026-04-20',
    ...overrides,
  };
}

async function renderBonusClarification(
  subscription: BonusClarificationSubscription,
  props: { isEnded?: boolean; includeWillExpireWithoutDate?: boolean } = {}
) {
  const { KiloPassBonusClarification } =
    (await import('./KiloPassUsageSummary')) as typeof KiloPassUsageSummaryModule;
  return renderToStaticMarkup(
    createElement(KiloPassBonusClarification, {
      subscription,
      isEnded: props.isEnded,
      includeWillExpireWithoutDate: props.includeWillExpireWithoutDate,
    })
  );
}

describe('KiloPassBonusClarification', () => {
  test('prefers refillAt over nextBillingAt', async () => {
    const html = await renderBonusClarification(
      buildSubscription({ refillAt: '2026-03-15', nextBillingAt: '2026-04-20' })
    );

    expect(html).toContain('and will expire on Mar 15, 2026.');
    expect(html).not.toContain('Apr 20, 2026');
  });

  test('falls back to nextBillingAt when refillAt is null', async () => {
    const html = await renderBonusClarification(
      buildSubscription({ refillAt: null, nextBillingAt: '2026-04-20' })
    );

    expect(html).toContain('and will expire on Apr 20, 2026.');
  });

  test('renders without a date by default when both dates are null', async () => {
    const html = await renderBonusClarification(
      buildSubscription({ refillAt: null, nextBillingAt: null })
    );

    expect(html).toContain('do not roll over and will expire.');
    expect(html).not.toContain(' on ');
  });

  test('omits will-expire when includeWillExpireWithoutDate is false and both dates are null', async () => {
    const html = await renderBonusClarification(
      buildSubscription({ refillAt: null, nextBillingAt: null }),
      { includeWillExpireWithoutDate: false }
    );

    expect(html).toContain('do not roll over.');
    expect(html).not.toContain('and will expire');
  });

  test('returns empty markup when the subscription is ended', async () => {
    const html = await renderBonusClarification(buildSubscription(), { isEnded: true });

    expect(html).toBe('');
  });

  test('returns empty markup for yearly cadence', async () => {
    const html = await renderBonusClarification(
      buildSubscription({ cadence: KiloPassCadence.Yearly })
    );

    expect(html).toBe('');
  });

  test('returns empty markup when bonus is neither unlocked nor available', async () => {
    const html = await renderBonusClarification(
      buildSubscription({ isBonusUnlocked: false, isBonusAvailableToUnlock: false })
    );

    expect(html).toBe('');
  });

  test('renders when bonus is available to unlock but not yet unlocked', async () => {
    const html = await renderBonusClarification(
      buildSubscription({ isBonusUnlocked: false, isBonusAvailableToUnlock: true })
    );

    expect(html).toContain('and will expire on Mar 15, 2026.');
  });

  test('renders the paused notice instead of an expiry date when paused', async () => {
    const html = await renderBonusClarification(
      buildSubscription({ status: 'paused', refillAt: '2026-03-15', nextBillingAt: '2026-04-20' })
    );

    expect(html).toContain('Free bonus credits are not renewed while your subscription is paused');
    expect(html).not.toContain('and will expire');
    expect(html).not.toContain('Mar 15, 2026');
  });
});
