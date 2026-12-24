jest.mock('next/navigation', () => ({ usePathname: () => '/organizations/org-1' }));

import React from 'react';
import { describe, expect, it } from '@jest/globals';
import { renderToStaticMarkup } from 'react-dom/server';
import { FreeTrialWarningBanner } from './FreeTrialWarningBanner';

Object.assign(globalThis, { React });

describe('FreeTrialWarningBanner', () => {
  it('formats the trial expiry date in UTC so server and browser markup match', () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      const html = renderToStaticMarkup(
        React.createElement(FreeTrialWarningBanner, {
          plan: 'teams',
          trialStatus: 'trial_active',
          trialEndsAt: '2026-01-03T00:30:00.000Z',
          daysRemaining: 5,
          contactBilling: 'Contact billing',
        })
      );

      expect(html).toContain('Your trial expires on January 3, 2026.');
      expect(html).not.toContain('January 2, 2026');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });
});
