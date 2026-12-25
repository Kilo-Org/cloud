jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('next/link', () => ({ __esModule: true, default: () => null }));

jest.mock('@/lib/utils', () => ({
  cn: (...classes: unknown[]) => classes.filter(Boolean).join(' '),
}));

jest.mock('@/components/payment/CreditExpiryNotice', () => ({
  CreditExpiryNotice: () => null,
  usePaidCreditPolicyReady: () => true,
}));

import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, jest, test } from '@jest/globals';

import {
  KILO_PASS_ORDERED_CADENCES,
  KILO_PASS_ORDERED_TIERS,
} from '@kilocode/web-shared/lib/kilo-pass/constants';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import type * as KiloPassSubscriptionSettingsUpdatePanelModule from './KiloPassSubscriptionSettingsUpdatePanel';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe('KiloPassSubscriptionSettingsUpdatePanel', () => {
  test('renders the shared ordered tier and cadence options', async () => {
    const { UpdatePanel } =
      (await import('./KiloPassSubscriptionSettingsUpdatePanel')) as typeof KiloPassSubscriptionSettingsUpdatePanelModule;

    const html = renderToStaticMarkup(
      createElement(UpdatePanel, {
        currentTierLabel: 'Starter',
        currentCadenceLabel: 'Monthly',
        currentPriceLabel: '$19/month',
        newPriceLabel: '$49/month',
        targetTier: KiloPassTier.Tier49,
        targetCadence: KiloPassCadence.Yearly,
        isMutating: false,
        updateSummary: { title: 'Change plan', body: 'Updates next cycle' },
        planChangeBlockedReason: null,
        onOpenSubscriptionDetails: () => {},
        hasScheduledChange: false,
        effectiveAtLabel: null,
        onSelectTier: () => {},
        onSelectCadence: () => {},
      })
    );

    const tierLabels = ['Starter', 'Pro', 'Expert'];
    let previousTierIndex = -1;
    for (const label of tierLabels) {
      const index = html.indexOf(`<div class="font-semibold">${label}</div>`);
      expect(index).toBeGreaterThan(previousTierIndex);
      previousTierIndex = index;
    }

    let previousCadenceIndex = -1;
    for (const label of ['Monthly', 'Yearly']) {
      const index = html.indexOf(
        `<div class="font-semibold">${label}</div>`,
        previousCadenceIndex + 1
      );
      expect(index).toBeGreaterThan(previousCadenceIndex);
      previousCadenceIndex = index;
    }

    expect(KILO_PASS_ORDERED_TIERS).toEqual([
      KiloPassTier.Tier19,
      KiloPassTier.Tier49,
      KiloPassTier.Tier199,
    ]);
    expect(KILO_PASS_ORDERED_CADENCES).toEqual([KiloPassCadence.Monthly, KiloPassCadence.Yearly]);
  });
});
