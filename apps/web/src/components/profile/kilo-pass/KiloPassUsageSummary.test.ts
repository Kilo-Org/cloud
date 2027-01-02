jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, jest, test } from '@jest/globals';
import { KiloPassCadence } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { KiloPassBonusClarification } from './KiloPassUsageSummary';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function renderBonusClarification({
  isBonusUnlocked,
  isBonusAvailableToUnlock,
}: {
  isBonusUnlocked: boolean;
  isBonusAvailableToUnlock: boolean;
}): string {
  return renderToStaticMarkup(
    createElement(KiloPassBonusClarification, {
      subscription: {
        cadence: KiloPassCadence.Monthly,
        status: 'active',
        isBonusUnlocked,
        isBonusAvailableToUnlock,
        refillAt: '2026-02-01',
        nextBillingAt: '2026-02-01',
      },
    })
  );
}

describe('KiloPassBonusClarification', () => {
  test.each([
    { isBonusUnlocked: true, isBonusAvailableToUnlock: false },
    { isBonusUnlocked: false, isBonusAvailableToUnlock: true },
    { isBonusUnlocked: true, isBonusAvailableToUnlock: true },
  ])(
    'renders clarification for unlocked=$isBonusUnlocked available=$isBonusAvailableToUnlock',
    flags => {
      const html = renderBonusClarification(flags);

      expect(html).toContain('Free bonus credits are earned after using');
      expect(html).toContain('expire on Feb 1, 2026.');
    }
  );

  test('renders nothing when the bonus is neither unlocked nor available to unlock', () => {
    const html = renderBonusClarification({
      isBonusUnlocked: false,
      isBonusAvailableToUnlock: false,
    });

    expect(html).toBe('');
  });
});
