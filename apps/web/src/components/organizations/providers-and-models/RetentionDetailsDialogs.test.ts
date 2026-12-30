import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import { NormalizedProvider, OpenRouterProvider } from '@kilocode/db/schema-types';
import { VERCEL_LOGO_BASE } from '@/lib/providers/vercel-logo-url';
import { parseHTML } from 'linkedom';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelSelectionDialogFooter as ModelSelectionDialogFooterComponent } from '@/components/models/ModelSelectionStatusBar';
import type { ModelDetailsDialog as ModelDetailsDialogComponent } from './ModelDetailsDialog';
import type { ProviderDetailsDialog as ProviderDetailsDialogComponent } from './ProviderDetailsDialog';
import type { ProviderModelRow } from './providersAndModels.types';

jest.mock('@/components/ui/dialog', () => {
  // Render the dialog inline so the retention cells can be tested without a portal.
  const renderChildren = ({ children }: { children: ReactNode }) => children;
  return {
    Dialog: renderChildren,
    DialogContent: renderChildren,
    DialogDescription: 'p',
    DialogHeader: renderChildren,
    DialogTitle: 'h2',
  };
});
jest.mock('@/components/security-agent/MarkdownProse', () => ({ MarkdownProse: () => null }));

let ModelDetailsDialog: typeof ModelDetailsDialogComponent;
let ProviderDetailsDialog: typeof ProviderDetailsDialogComponent;
let ModelSelectionDialogFooter: typeof ModelSelectionDialogFooterComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ ModelDetailsDialog } = await import('./ModelDetailsDialog'));
  ({ ProviderDetailsDialog } = await import('./ProviderDetailsDialog'));
  ({ ModelSelectionDialogFooter } = await import('@/components/models/ModelSelectionStatusBar'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

const policies = [
  { noTraining: true, zdr: true, safetyRetention: true },
  { noTraining: false, zdr: false, safetyRetention: true },
  { noTraining: true, zdr: true, safetyRetention: false },
];

const pricing = { promptPrice: '1', completionPrice: '2' };
const dialogProps = {
  open: true,
  dataRegion: null,
  canEdit: false,
  allowedModelIds: new Set<string>(),
  enabledProviderSlugs: new Set<string>(),
  onToggleModelAllowed: jest.fn(),
  onToggleProviderEnabled: jest.fn(),
  onClose: jest.fn(),
};

function renderDialog(node: ReactNode) {
  return parseHTML(`<html><body>${renderToStaticMarkup(node)}</body></html>`).document;
}

function expectPrivacyStates(document: Document) {
  const headers = [...document.querySelectorAll('thead th')].map(cell => cell.textContent);
  expect(headers.slice(4, 6)).toEqual(['No training', 'ZDR']);
  // BYOK combines the two price cells, so count from the end of the row.
  const statuses = (header: string) =>
    [
      ...document.querySelectorAll(
        `tbody tr td:nth-last-child(${headers.length - headers.indexOf(header)})`
      ),
    ].map(cell => cell.querySelector('span')?.textContent);
  expect(statuses('No training')).toEqual(['Reported', 'Not guaranteed', 'Reported']);
  expect(statuses('ZDR')).toEqual(['Safety only', 'Not guaranteed', 'Reported']);
  expect(document.body.textContent).toContain('ZDR means zero data retention');
  expect(document.body.textContent).toContain('unknown or not guaranteed');
  expect(document.body.textContent).toContain('Based on public sources. Not verified by Anaconda.');
}

function openRouterLabels(document: Document) {
  return [...document.querySelectorAll('tbody tr td:nth-child(2)')].map(cell =>
    Boolean(cell.querySelector('[aria-label="OpenRouter required"]'))
  );
}

it('uses the catalog’s monochrome hint only for trusted provider logos', async () => {
  const { ProviderLogo } = await import('./ProviderLogo');
  const icons = [
    { url: '/images/mono.svg', treatment: 'mono' },
    { url: '/images/color.svg', treatment: 'color', darkUrl: 'https://untrusted.invalid/dark.svg' },
    { url: '/images/light.svg', treatment: 'light-dark', darkUrl: '/images/dark.svg' },
    { url: 'https://untrusted.invalid/logo.svg', treatment: 'mono' },
  ];
  const document = renderDialog(
    icons.map(icon => {
      const parsed = OpenRouterProvider.shape.icon.parse(icon);
      return createElement(ProviderLogo, {
        key: icon.url,
        provider: {
          providerSlug: 'example',
          providerIcon: NormalizedProvider.shape.icon.parse(parsed),
        },
        className: 'size-4',
      });
    })
  );
  const logos = [...document.querySelectorAll('img')];
  expect(logos.map(logo => logo.getAttribute('src'))).toEqual([
    'https://openrouter.ai/images/mono.svg',
    'https://openrouter.ai/images/color.svg',
    'https://openrouter.ai/images/dark.svg',
    'https://placehold.co/100?text=EX&font=roboto',
  ]);
  expect(logos[0].classList.contains('invert')).toBe(true);
  expect(logos[1].classList.contains('invert')).toBe(false);
  expect(logos[3].classList.contains('invert')).toBe(false);
});

it('shows initials without a catalog icon and a built-in logo for Virtual', async () => {
  const { ProviderLogo } = await import('./ProviderLogo');
  const logo = (providerSlug: string) =>
    renderDialog(createElement(ProviderLogo, { provider: { providerSlug }, className: 'size-4' }));
  expect(logo('custom-host').querySelector('img')?.getAttribute('src')).toBe(
    'https://placehold.co/100?text=CU&font=roboto'
  );
  const virtual = logo('virtual');
  expect(virtual.querySelector('img')).toBeNull();
  expect(virtual.querySelector('svg')).not.toBeNull();
});

it('renders synced Vercel URLs without guessing asset names from the slug', async () => {
  const { ProviderLogo } = await import('./ProviderLogo');
  const placeholder = 'https://placehold.co/100?text=SC&font=roboto';
  const logo = (providerSlug: string, url: string) =>
    renderDialog(
      createElement(ProviderLogo, {
        provider: { providerSlug, providerIcon: { url } },
        className: 'size-4',
      })
    )
      .querySelector('img')
      ?.getAttribute('src');
  const synced = `${VERCEL_LOGO_BASE}renamed%20brand.png?v=123`;
  expect(logo('new-provider', synced)).toBe(synced);
  expect(logo('scx-ai', placeholder)).toBe(placeholder);
  expect(logo('unknown', placeholder)).toBe(placeholder);
  expect(logo('scx-ai', '/images/custom.svg')).toBe('https://openrouter.ai/images/custom.svg');
});

it.each([
  [{ noTraining: true, zdr: false }, ['No training']],
  [{ noTraining: true, zdr: true }, ['ZDR']],
  [{ noTraining: true, zdr: true, safetyRetention: true }, ['Safety only']],
  [{ noTraining: false, zdr: false }, []],
])('leaves out the no-training tag that ZDR implies: %j', async (provider, tags) => {
  const { ProviderPolicyTags } = await import('./PolicyPills');
  const document = renderDialog(createElement(ProviderPolicyTags, { provider }));
  expect([...document.querySelectorAll('span')].map(tag => tag.textContent)).toEqual(tags);
});

it.each([
  ['stealth', 'Early-access models'],
  ['virtual', 'Routers that pick a model and provider'],
  ['openai', undefined],
])('describes %s in provider details only when needed', (providerSlug, description) => {
  const document = renderDialog(
    createElement(ProviderDetailsDialog, {
      ...dialogProps,
      showGatewayAvailability: false,
      infoProvider: {
        providerSlug,
        providerDisplayName: providerSlug,
        modelCount: 0,
        noTraining: true,
        zdr: true,
      },
      infoProviderModels: [],
      onSetModelsAllowed: jest.fn(),
    })
  );
  const text = document.querySelector('p.text-sm')?.textContent;
  if (description) expect(text).toContain(description);
  else expect(text).toBeUndefined();
});

it('shows retention and OpenRouter requirements per provider in model details', () => {
  const document = renderDialog(
    createElement(ModelDetailsDialog, {
      ...dialogProps,
      showGatewayAvailability: true,
      infoModel: {
        modelId: 'vendor/model-0',
        modelName: 'Model 0',
        providerSlugs: policies.map((_, index) => `provider-${index}`),
        preferredIndex: undefined,
      },
      infoBaseModel: null,
      offerings: policies.map((policy, index) => ({
        ...pricing,
        ...policy,
        providerSlug: `provider-${index}`,
        providerDisplayName: `Provider ${index}`,
        openRouterRequired: index === 1,
        byokOnly: index === 1,
        inferenceRegions: [],
      })),
    })
  );

  expectPrivacyStates(document);
  expect(openRouterLabels(document)).toEqual([false, true, false]);
  expect(
    document.querySelector('tbody tr:nth-child(2) [aria-label="BYOK required"]')
  ).not.toBeNull();
  expect(document.querySelector('tbody tr:nth-child(2) td:nth-child(3)')?.textContent).toBe(
    'Billed by provider'
  );
});

it.each([{ showGatewayAvailability: true }, { showGatewayAvailability: false }])(
  'shows provider headquarters and retention, and gates regions (available: $showGatewayAvailability)',
  ({ showGatewayAvailability }) => {
    const document = renderDialog(
      createElement(ProviderDetailsDialog, {
        ...dialogProps,
        showGatewayAvailability,
        infoProvider: {
          headquarters: 'US',
          providerSlug: 'provider-0',
          providerDisplayName: 'Provider 0',
          modelCount: policies.length,
          zdr: false,
          noTraining: true,
        },
        infoProviderModels: policies.map<ProviderModelRow>((policy, index) => ({
          ...pricing,
          ...policy,
          modelId: `vendor/model-${index}`,
          variantId: `vendor/model-${index}`,
          modelName: `Model ${index}`,
          openRouterRequired: index === 1,
          inferenceRegions: index === 0 ? ['us', 'eu'] : [],
          kiloByokOnly: index === 1,
          preferredIndex: undefined,
        })),
        onSetModelsAllowed: jest.fn(),
      })
    );

    expectPrivacyStates(document);
    expect(document.body.textContent).toContain('Headquarters: 🇺🇸 United States');
    expect(openRouterLabels(document)).toEqual([false, showGatewayAvailability, false]);
    expect(
      document.querySelector('tbody tr:nth-child(2) [aria-label="BYOK required"]')
    ).not.toBeNull();
    expect(document.body.textContent).toContain('Enabled models:No training');
    expect(document.body.textContent).not.toContain('Enabled models:No trainingZDR');
    const headers = [...document.querySelectorAll('thead th')].map(cell => cell.textContent);
    expect(headers.includes('Regions')).toBe(showGatewayAvailability);
    const regions = [...document.querySelectorAll('tbody tr td:last-child')];
    if (showGatewayAvailability) {
      expect([...regions[0].querySelectorAll('li')].map(flag => flag.title)).toEqual([
        'United States',
        'European Union',
      ]);
      expect(regions[1].textContent).toBe('—');
    }
  }
);

it.each([
  {
    dataRegion: null,
    prices: ['$3.00/1M', '$15.00/1M', '$1.00/1M', '$2.00/1M', 'Billed by provider'],
    legend: 'Prices: for global inference.',
  },
  {
    dataRegion: 'eu' as const,
    prices: ['$3.30/1M', '$16.50/1M', 'Not available in European Union', 'Billed by provider'],
    legend: 'Prices: for your organization’s inference region, European Union.',
  },
])(
  'shows the prices and surcharges of the inference region $dataRegion',
  ({ dataRegion, prices, legend }) => {
    const offering = {
      ...policies[0],
      openRouterRequired: false,
      promptPrice: '$3.00/1M',
      completionPrice: '$15.00/1M',
      inferenceRegions: ['us' as const, 'eu' as const],
      regionalPrices: {
        us: { promptPrice: '$3.00/1M', completionPrice: '$15.00/1M', surchargePercent: 0 },
        eu: { promptPrice: '$3.30/1M', completionPrice: '$16.50/1M', surchargePercent: 10 },
      },
    };
    const document = renderDialog(
      createElement(ModelDetailsDialog, {
        ...dialogProps,
        dataRegion,
        showGatewayAvailability: true,
        infoModel: null,
        infoBaseModel: null,
        offerings: [
          { ...offering, providerSlug: 'regional', providerDisplayName: 'Regional' },
          {
            ...offering,
            providerSlug: 'global',
            providerDisplayName: 'Global',
            promptPrice: '$1.00/1M',
            completionPrice: '$2.00/1M',
            inferenceRegions: ['us'],
          },
          { ...offering, providerSlug: 'byok', providerDisplayName: 'BYOK', byokOnly: true },
        ],
      })
    );

    expect([...document.querySelectorAll('tbody td.text-right')].map(c => c.textContent)).toEqual(
      prices
    );
    expect(document.body.textContent).toContain(legend);
    const surcharges = [...document.querySelectorAll('tbody tr td:last-child')].map(cell =>
      [...cell.querySelectorAll('li')].map(item => item.textContent?.match(/\+\d+%/)?.[0])
    );
    expect(surcharges).toEqual([[undefined, '+10%'], [undefined], [undefined, undefined]]);
  }
);

it('lists each variant under its exact ID in provider details', () => {
  const modelId = '~vendor/model-latest';
  const document = renderDialog(
    createElement(ProviderDetailsDialog, {
      ...dialogProps,
      showGatewayAvailability: false,
      infoProvider: {
        providerSlug: 'provider-0',
        providerDisplayName: 'Provider 0',
        modelCount: 2,
        zdr: true,
        noTraining: true,
      },
      infoProviderModels: [modelId, `${modelId}:tee`].map<ProviderModelRow>(variantId => ({
        ...pricing,
        ...policies[0],
        modelId,
        variantId,
        modelName: 'Model Latest',
        openRouterRequired: false,
        inferenceRegions: [],
        kiloByokOnly: false,
        preferredIndex: undefined,
      })),
      onSetModelsAllowed: jest.fn(),
    })
  );

  const ids = [...document.querySelectorAll('tbody tr td:nth-child(2) > div:nth-child(2)')];
  expect(ids.map(id => id.textContent)).toEqual([modelId, `${modelId}:tee`]);
});

const footerCases = [
  {
    name: 'ModelDetailsDialog',
    render: (footer?: ReactNode) =>
      createElement(ModelDetailsDialog, {
        ...dialogProps,
        showGatewayAvailability: false,
        infoModel: null,
        infoBaseModel: null,
        offerings: [],
        ...(footer === undefined ? {} : { footer }),
      }),
  },
  {
    name: 'ProviderDetailsDialog',
    render: (footer?: ReactNode) =>
      createElement(ProviderDetailsDialog, {
        ...dialogProps,
        showGatewayAvailability: false,
        infoProvider: null,
        infoProviderModels: [],
        onSetModelsAllowed: jest.fn(),
        ...(footer === undefined ? {} : { footer }),
      }),
  },
];

it.each(footerCases)(
  '$name renders the selection footer inside the dialog outside the scrollable body',
  ({ render }) => {
    const footer = createElement(
      'div',
      { 'data-testid': 'dialog-footer' },
      createElement(ModelSelectionDialogFooter, {
        hasUnsavedChanges: false,
        selectedProvidersCount: 2,
        selectedModelsCount: 3,
        onSave: jest.fn(),
        onCancel: jest.fn(),
      })
    );
    const document = renderDialog(render(footer));
    const scrollable = document.querySelector('.overflow-y-auto');
    const renderedFooter = document.querySelector('[data-testid="dialog-footer"]');

    expect(scrollable).not.toBeNull();
    expect(renderedFooter).not.toBeNull();
    expect(scrollable?.contains(renderedFooter)).toBe(false);
    expect(renderedFooter?.textContent).toContain('2 Providers enabled and 3 models enabled');
    const buttons = [...(renderedFooter?.querySelectorAll('button') ?? [])];
    expect(buttons.map(button => button.textContent)).toEqual(['Discard changes', 'Save changes']);
    expect(buttons.map(button => button.hasAttribute('disabled'))).toEqual([true, true]);
  }
);

it.each(footerCases)(
  '$name enables footer actions only when there are unsaved changes',
  ({ render }) => {
    const document = renderDialog(
      render(
        createElement(
          'div',
          { 'data-testid': 'dialog-footer' },
          createElement(ModelSelectionDialogFooter, {
            hasUnsavedChanges: true,
            selectedProvidersCount: 1,
            selectedModelsCount: 1,
            onSave: jest.fn(),
            onCancel: jest.fn(),
          })
        )
      )
    );
    const buttons = [...document.querySelectorAll('[data-testid="dialog-footer"] button')];
    expect(buttons.map(button => button.textContent)).toEqual(['Discard changes', 'Save changes']);
    expect(buttons.map(button => button.hasAttribute('disabled'))).toEqual([false, false]);
  }
);

it.each(footerCases)('$name renders no save or discard controls without a footer', ({ render }) => {
  const document = renderDialog(render());

  expect(document.body.textContent).not.toContain('Discard changes');
  expect(document.body.textContent).not.toContain('Save changes');
});
