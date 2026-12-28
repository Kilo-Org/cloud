import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntegrationsPageClient } from './IntegrationsPageClient';
import { metadata } from './page';

Object.assign(globalThis, { React });

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    children,
    href,
    className,
  }: {
    children?: React.ReactNode;
    href: string;
    className?: string;
  }) => React.createElement('a', { href, className }, children),
}));

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

jest.mock('@/components/integrations/IntegrationsHub', () => ({
  IntegrationsHub: () => React.createElement('div', { 'data-testid': 'integrations-hub' }),
}));

jest.mock('@/components/SetPageTitle', () => ({
  SetPageTitle: () => null,
}));

jest.mock('@/components/integrations/PrefetchedIntegrations', () => ({
  PrefetchedIntegrations: ({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children),
}));

jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: jest.fn(async () => ({
    auth: { user: { id: 'user-1' } },
    user: { id: 'user-1' },
  })),
}));

function renderPage(): string {
  return renderToStaticMarkup(React.createElement(IntegrationsPageClient));
}

describe('IntegrationsPageClient header', () => {
  test('renders exactly one semantic title heading with the 24px type-title token', () => {
    const html = renderPage();

    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toContain('<h1 class="type-title text-foreground">Integrations</h1>');
  });

  test('uses corrected Kilo Code brand copy in the subtitle', () => {
    const html = renderPage();

    expect(html).toContain('Connect your development tools and workflows with Kilo Code');
    expect(html).not.toContain('Kilocode');
  });

  test('links to Webhooks / Triggers with focus-visible styling and a mobile touch target', () => {
    const html = renderPage();
    const linkTag = html.match(/<a\b[^>]*>Webhooks \/ Triggers/)?.[0] ?? '';
    const linkClasses = linkTag.match(/class="([^"]*)"/)?.[1] ?? '';

    expect(linkTag).toContain('href="/cloud/triggers"');
    expect(linkClasses).toContain('text-link');
    expect(linkClasses).toContain('min-h-11');
    expect(linkClasses).toContain('sm:min-h-0');
    expect(linkClasses).toContain('focus-visible:ring-[3px]');
    expect(linkClasses).toContain('focus-visible:outline-none');
  });

  test('keeps header rhythm inside PageContainer without extra stacked margins', () => {
    const html = renderPage();

    expect(html).toContain('gap-6');
    expect(html).not.toContain('mb-8');
    expect(html).not.toContain('mt-2');
    expect(html).toContain('data-testid="integrations-hub"');
  });

  test('exports route metadata with the document title', () => {
    expect(metadata.title).toBe('Integrations | Kilo Code');
  });
});
