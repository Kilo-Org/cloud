import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import { NormalizedProvider, OpenRouterProvider } from '@kilocode/db/schema-types';
import { parseHTML } from 'linkedom';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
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
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ ModelDetailsDialog } = await import('./ModelDetailsDialog'));
  ({ ProviderDetailsDialog } = await import('./ProviderDetailsDialog'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

const policies = [
  { trains: false, retainsPrompts: false, safetyRetention: true },
  { trains: true, retainsPrompts: true, safetyRetention: true },
  { trains: false, retainsPrompts: false, safetyRetention: false },
];

const pricing = { promptPrice: '1', completionPrice: '2' };
const dialogProps = {
  open: true,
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
  const statuses = (column: number) =>
    [...document.querySelectorAll(`tbody tr td:nth-child(${column})`)].map(
      cell => cell.querySelector('span')?.textContent
    );
  expect(statuses(5)).toEqual(['Reported', 'Not guaranteed', 'Reported']);
  expect(statuses(6)).toEqual(['Safety only', 'Not guaranteed', 'Reported']);
  expect(document.body.textContent).toContain('zero data retention (ZDR)');
  expect(document.body.textContent).toContain('unknown or not guaranteed');
  expect(document.body.textContent).toContain('Based on public sources. Not verified by Anaconda.');
}

function openRouterLabels(document: Document) {
  return [...document.querySelectorAll('tbody tr td:nth-child(2)')].map(cell =>
    cell.textContent?.includes('OpenRouter required')
  );
}

it('uses the catalog’s monochrome hint only for trusted provider logos', async () => {
  const { ProviderLogo } = await import('./ProviderLogo');
  const icons = [
    { url: '/images/mono.svg', treatment: 'mono' },
    { url: '/images/color.svg', treatment: 'color' },
    { url: 'https://untrusted.invalid/logo.svg', treatment: 'mono' },
  ];
  const document = renderDialog(
    icons.map(icon => {
      const parsed = OpenRouterProvider.shape.icon.parse(icon);
      return createElement(ProviderLogo, {
        key: icon.url,
        icon: NormalizedProvider.shape.icon.parse(parsed),
        className: 'size-4',
      });
    })
  );
  const logos = [...document.querySelectorAll('img')];
  expect(logos.map(logo => logo.getAttribute('src'))).toEqual([
    'https://openrouter.ai/images/mono.svg',
    'https://openrouter.ai/images/color.svg',
  ]);
  expect(logos[0].classList.contains('invert')).toBe(true);
  expect(logos[1].classList.contains('invert')).toBe(false);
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
        sourceIndex: 0,
      },
      infoBaseModel: null,
      offerings: policies.map((policy, index) => ({
        ...pricing,
        ...policy,
        providerSlug: `provider-${index}`,
        providerDisplayName: `Provider ${index}`,
        openRouterRequired: index === 1,
        inferenceRegions: [],
      })),
    })
  );

  expectPrivacyStates(document);
  expect(openRouterLabels(document)).toEqual([false, true, false]);
});

it.each([
  { showGatewayAvailability: true, datacenters: ['DE', 'FR', 'DE'] },
  { showGatewayAvailability: false, datacenters: [] },
  { showGatewayAvailability: true, datacenters: undefined },
])(
  'shows provider locations and retention, and gates regions (available: $showGatewayAvailability, datacenters: $datacenters)',
  ({ showGatewayAvailability, datacenters }) => {
    const document = renderDialog(
      createElement(ProviderDetailsDialog, {
        ...dialogProps,
        showGatewayAvailability,
        infoProvider: {
          headquarters: 'US',
          datacenters,
          providerSlug: 'provider-0',
          providerDisplayName: 'Provider 0',
          modelCount: policies.length,
          retainsPrompts: true,
          trains: false,
        },
        infoProviderModels: policies.map<ProviderModelRow>((policy, index) => ({
          ...pricing,
          ...policy,
          modelId: `vendor/model-${index}`,
          modelName: `Model ${index}`,
          openRouterRequired: index === 1,
          inferenceRegions: index === 0 ? ['us', 'eu'] : [],
          preferredIndex: undefined,
          sourceIndex: index,
        })),
        isKiloByokOnlyOffering: () => false,
        onSetModelsAllowed: jest.fn(),
      })
    );

    expectPrivacyStates(document);
    expect(document.body.textContent).toContain('Headquarters: 🇺🇸 United States');
    if (datacenters?.length) {
      expect(document.body.textContent).toContain('Datacenters: 🇫🇷 France, 🇩🇪 Germany');
    } else {
      expect(document.body.textContent).not.toContain('Datacenters:');
    }
    expect(openRouterLabels(document)).toEqual([false, showGatewayAvailability, false]);
    expect(document.body.textContent).toContain('Provider default:No training');
    expect(document.body.textContent).not.toContain('Provider default:No trainingZDR');
    const headers = [...document.querySelectorAll('thead th')].map(cell => cell.textContent);
    expect(headers.includes('Regions')).toBe(showGatewayAvailability);
    const regions = [...document.querySelectorAll('tbody tr td:nth-child(7)')];
    expect(regions).toHaveLength(showGatewayAvailability ? policies.length : 0);
    if (showGatewayAvailability) {
      expect([...regions[0].querySelectorAll('li')].map(flag => flag.title)).toEqual([
        'United States',
        'European Union',
      ]);
      expect(regions[1].textContent).toBe('—');
    }
  }
);
