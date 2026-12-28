/* eslint-disable @typescript-eslint/no-require-imports -- Jest mocks must be registered before the component loads. */
import { jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    createElement('a', { href }, children),
}));

jest.mock('./CreditExpiryNotice', () => ({
  CreditExpiryNotice: () => createElement('p', { 'data-testid': 'expiry-notice' }, 'EXPIRY_NOTICE'),
}));

const { default: CreditPurchaseOptions, DEFAULT_ORG_AMOUNTS } =
  require('./CreditPurchaseOptions') as {
    default: (props: Record<string, unknown>) => React.ReactElement;
    DEFAULT_ORG_AMOUNTS: number[];
  };

function render(props: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(createElement(CreditPurchaseOptions, props));
}

describe('CreditPurchaseOptions', () => {
  it('renders selectable amount tiles and a single primary purchase CTA', () => {
    const html = render();

    expect(html).toContain('role="radiogroup"');
    expect(html.match(/role="radio"/g)).toHaveLength(3);
    // The radiogroup owns only the preset radios; the custom-amount dialog
    // trigger is a sibling so assistive tech sees a valid radio group.
    const radioGroup = html.match(/<div[^>]*role="radiogroup"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';
    expect(radioGroup.match(/role="radio"/g)).toHaveLength(3);
    expect(radioGroup).not.toContain('Custom amount');
    expect(html).toContain('Custom amount');
    // Presets sit in one balanced three-column row on mobile with the custom
    // amount control full-width beneath them; all four fit one row from sm up.
    const radioGroupTag = html.match(/<div[^>]*role="radiogroup"[^>]*>/)?.[0] ?? '';
    expect(radioGroupTag).toContain('col-span-2');
    expect(radioGroupTag).toContain('grid-cols-3');
    expect(radioGroupTag).toContain('sm:col-span-3');
    const customAmountButton =
      html.match(/<button[^>]*class="([^"]*)"[^>]*>\s*<span>Custom amount<\/span>/)?.[1] ?? '';
    expect(customAmountButton).toContain('col-span-2');
    expect(customAmountButton).toContain('sm:col-span-1');
    // The first preset is selected by default and is the only focusable tile.
    expect(html).toContain('aria-checked="true"');
    expect(html.match(/aria-checked="false"/g)).toHaveLength(2);

    // Exactly one brand-primary CTA: the preset submit, not the tiles.
    expect(html.match(/bg-primary text-primary-foreground/g)).toHaveLength(1);
    expect(html).toContain('Buy $20 in credits');
    expect(html).toContain('Custom amount');

    // Amount tiles use tabular monospace figures and 44px touch targets.
    expect(html).toContain('font-mono');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('min-h-control-touch');
  });

  it('builds the top-up POST target with amount, organization, and redirect parameters', () => {
    const html = render({ organizationId: 'org_123', redirectUrl: '/billing?x=1' });
    const actionMatch = html.match(/<form[^>]*action="([^"]*\/payments\/topup[^"]*)"/);

    expect(actionMatch).not.toBeNull();
    const action = actionMatch?.[1] ?? '';
    expect(action).toContain('/payments/topup');
    expect(action).toContain('amount=20');
    expect(action).toContain('organization-id=org_123');
    expect(action).toContain('redirect=%2Fbilling%3Fx%3D1');
    expect(html).toContain('method="post"');
  });

  it('shows the expiry notice by default and hides it when disabled', () => {
    expect(render()).toContain('EXPIRY_NOTICE');
    expect(render({ showExpiryNotice: false })).not.toContain('EXPIRY_NOTICE');
  });

  it('uses sentence-case headings and removes decorative copy', () => {
    const html = render({ showOrganizationWarning: true });

    expect(html).toContain('Buy personal credits');
    expect(html).not.toContain('Buy Personal Credits');
    expect(html).not.toContain('Buy Credits');
    expect(html).not.toContain('🎉');
    expect(html).not.toContain('border-gray-700');
  });

  it('exports the shared organization credit purchase presets', () => {
    expect(DEFAULT_ORG_AMOUNTS).toEqual([100, 500, 1000]);
  });
});
