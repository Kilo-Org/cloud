import React from 'react';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { Writable } from 'node:stream';
import { parseHTML } from 'linkedom';
import { IntegrationsPageClient } from './IntegrationsPageClient';
import UserIntegrationsPage, { metadata } from './page';
import { PrefetchedIntegrations } from '@/components/integrations/PrefetchedIntegrations';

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
  PrefetchedIntegrations: jest.fn(({ children }: { children?: React.ReactNode }) =>
    React.createElement(React.Fragment, null, children)
  ),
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

beforeEach(() => {
  jest.clearAllMocks();
});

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

describe('UserIntegrationsPage streaming', () => {
  test('streams the shell and skeleton before the server prefetch resolves', async () => {
    let releasePrefetch!: () => void;
    const pendingPrefetch = new Promise<void>(resolve => {
      releasePrefetch = resolve;
    });
    (PrefetchedIntegrations as unknown as jest.Mock).mockImplementationOnce(() => {
      throw pendingPrefetch;
    });

    const pageElement = await UserIntegrationsPage();
    const streamedTree = React.createElement(
      'html',
      null,
      React.createElement('body', null, pageElement)
    );
    const chunks: string[] = [];
    let shellResolved = false;
    let resolveShell!: (html: string) => void;
    let rejectShell!: (error: unknown) => void;
    const shell = new Promise<string>((resolve, reject) => {
      resolveShell = resolve;
      rejectShell = reject;
    });
    let resolveFinal!: (html: string) => void;
    const final = new Promise<string>(resolve => {
      resolveFinal = resolve;
    });
    const writable = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(String(chunk));
        const html = chunks.join('');
        if (!shellResolved && html.includes('<!--/$-->')) {
          shellResolved = true;
          resolveShell(html);
        }
        callback();
      },
      final(callback) {
        resolveFinal(chunks.join(''));
        callback();
      },
    });
    const handle = renderToPipeableStream(streamedTree, {
      onShellReady() {
        handle.pipe(writable);
      },
      onShellError(error) {
        rejectShell(error);
      },
    });

    try {
      const shellHtml = await shell;
      const { document } = parseHTML(shellHtml);
      expect(document.querySelectorAll('h1')).toHaveLength(1);
      expect(document.querySelector('h1')?.textContent).toBe('Integrations');
      expect(document.body.textContent).toContain(
        'Connect your development tools and workflows with Kilo Code'
      );
      expect(document.querySelector('[role="status"]')?.getAttribute('aria-busy')).toBe('true');
      expect(document.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(0);
      expect(document.querySelector('[data-testid="integrations-hub"]')).toBeNull();

      releasePrefetch();
      const finalHtml = await final;
      expect(finalHtml).toContain('data-testid="integrations-hub"');
    } finally {
      releasePrefetch();
      handle.abort();
    }
  });
});
