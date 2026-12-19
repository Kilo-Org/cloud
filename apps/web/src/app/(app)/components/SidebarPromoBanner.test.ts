import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const mockCapture = jest.fn();
let capturedOnClick: (() => void) | undefined;

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('posthog-js/react', () => ({
  usePostHog: () => ({ capture: mockCapture }),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: {
    href: string;
    className?: string;
    onClick?: () => void;
    children?: React.ReactNode;
  }) => {
    capturedOnClick = props.onClick;
    return React.createElement(
      'a',
      { href: props.href, className: props.className },
      props.children
    );
  },
}));

async function renderBanner() {
  const { default: SidebarPromoBanner } = await import('./SidebarPromoBanner');
  return renderToStaticMarkup(React.createElement(SidebarPromoBanner));
}

describe('SidebarPromoBanner', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    capturedOnClick = undefined;
  });

  it('uses the neutral secondary button style instead of a competing primary CTA', async () => {
    const html = await renderBanner();

    expect(html).toContain('bg-secondary');
    expect(html).toContain('text-secondary-foreground');
    expect(html).toContain('hover:bg-accent');
    expect(html).not.toContain('bg-primary');
    expect(html).not.toContain('text-primary-foreground');
  });

  it('keeps the /subscriptions link, touch target, and analytics capture intact', async () => {
    const html = await renderBanner();

    expect(html).toContain('href="/subscriptions"');
    expect(html).toContain('focus-visible:ring-[3px]');
    expect(html).toContain('pointer-coarse:min-h-11');
    expect(html).toContain('h-8');
    expect(capturedOnClick).toBeDefined();

    capturedOnClick?.();

    expect(mockCapture).toHaveBeenCalledWith('kilo_pass_banner_clicked');
  });
});
