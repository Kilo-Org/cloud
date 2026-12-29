import React, { isValidElement, type ReactElement, type ReactNode } from 'react';

const mockIsAdminStepUpEnabled = jest.fn(() => false);

jest.mock('next/font/google', () => ({
  Inter: () => ({ variable: '--font-sans-loaded' }),
  Roboto_Mono: () => ({ variable: '--font-mono-loaded' }),
  JetBrains_Mono: () => ({ variable: '--font-jetbrains' }),
}));
jest.mock('./globals.css', () => ({}));
jest.mock('next/script', () => ({
  __esModule: true,
  default: 'script',
}));
jest.mock('../components/PostHogProvider', () => ({
  PostHogProvider: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('../components/Providers', () => ({
  Providers: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('../components/DataLayerProvider', () => ({ DataLayerProvider: () => null }));
jest.mock('@/components/ImpactIdentify', () => ({ ImpactIdentify: () => null }));
jest.mock('@/lib/smart-app-banner', () => ({ smartAppBannerItunes: () => ({}) }));
jest.mock('@kilocode/web-shared/lib/constants', () => ({ APP_URL: 'https://app.kilo.ai' }));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isAdminStepUpEnabled: () => mockIsAdminStepUpEnabled(),
}));

const originalImpactUttId = process.env.NEXT_PUBLIC_IMPACT_UTT_ID;
const originalGtmId = process.env.NEXT_PUBLIC_GTM_ID;

function findElements(
  node: ReactNode,
  predicate: (element: ReactElement<Record<string, unknown>>) => boolean,
  found: ReactElement<Record<string, unknown>>[] = []
): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) {
    for (const child of node) {
      findElements(child, predicate, found);
    }
    return found;
  }
  if (!isValidElement<Record<string, unknown>>(node)) {
    return found;
  }
  if (predicate(node)) {
    found.push(node);
  }
  findElements(node.props.children as ReactNode, predicate, found);
  return found;
}

async function renderRootLayout() {
  const { default: RootLayout } = await import('./layout');
  return RootLayout({ children: React.createElement('div', null, 'content') });
}

describe('RootLayout marketing scripts', () => {
  afterEach(() => {
    if (originalImpactUttId === undefined) {
      delete process.env.NEXT_PUBLIC_IMPACT_UTT_ID;
    } else {
      process.env.NEXT_PUBLIC_IMPACT_UTT_ID = originalImpactUttId;
    }
    if (originalGtmId === undefined) {
      delete process.env.NEXT_PUBLIC_GTM_ID;
    } else {
      process.env.NEXT_PUBLIC_GTM_ID = originalGtmId;
    }
  });

  it('loads the Impact UTT bootstrap after hydration so it cannot block interactivity', async () => {
    process.env.NEXT_PUBLIC_IMPACT_UTT_ID = 'A-KILO-PASS-UTT';
    delete process.env.NEXT_PUBLIC_GTM_ID;

    const tree = await renderRootLayout();
    const scripts = findElements(tree, element => element.type === 'script');

    const impactScripts = scripts.filter(script => script.props.id === 'impact-utt');
    expect(impactScripts).toHaveLength(1);
    expect(impactScripts[0]?.props).toMatchObject({
      id: 'impact-utt',
      src: '/api/marketing-tags/impact',
      strategy: 'afterInteractive',
    });
    expect(scripts.every(script => script.props.strategy !== 'beforeInteractive')).toBe(true);
  });

  it('keeps Google Tag Manager afterInteractive and unchanged alongside the Impact script', async () => {
    process.env.NEXT_PUBLIC_IMPACT_UTT_ID = 'A-KILO-PASS-UTT';
    process.env.NEXT_PUBLIC_GTM_ID = 'GTM-TEST';

    const tree = await renderRootLayout();
    const scripts = findElements(tree, element => element.type === 'script');

    const gtmScripts = scripts.filter(script => script.props.id === 'google-tag-manager');
    expect(gtmScripts).toHaveLength(1);
    expect(gtmScripts[0]?.props).toMatchObject({
      id: 'google-tag-manager',
      src: '/api/marketing-tags/gtm',
      strategy: 'afterInteractive',
    });
    expect(scripts.every(script => script.props.strategy !== 'beforeInteractive')).toBe(true);
  });

  it('does not emit the Impact bootstrap when the public UTT id is unconfigured', async () => {
    delete process.env.NEXT_PUBLIC_IMPACT_UTT_ID;
    delete process.env.NEXT_PUBLIC_GTM_ID;

    const tree = await renderRootLayout();
    const scripts = findElements(tree, element => element.type === 'script');

    expect(scripts).toHaveLength(0);
  });
});
