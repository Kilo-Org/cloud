import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
import { parseHTML } from 'linkedom';
import React, { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ModelDetailsDialog as ModelDetailsDialogComponent } from './ModelDetailsDialog';
import type { ProviderDetailsDialog as ProviderDetailsDialogComponent } from './ProviderDetailsDialog';
import type { ProviderModelRow } from './providersAndModels.types';
import { providerLocations } from './providerLocations';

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
  { retainsPrompts: false, safetyRetention: true },
  { retainsPrompts: true, safetyRetention: true },
  { retainsPrompts: false, safetyRetention: false },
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

function expectRetentionStates(document: Document) {
  const retentionCells = [...document.querySelectorAll('tbody tr td:nth-child(6)')];
  expect(retentionCells.map(cell => cell.textContent)).toEqual(['Safety only', 'Yes', 'No']);
  expect(document.body.textContent).toContain('Prompt retention: “Yes”');
  expect(document.body.textContent).toContain('“Safety only”: abuse monitoring.');
  expect(document.body.textContent).toContain(
    '“No”: reported zero retention, with legal exceptions.'
  );
  expect(document.body.textContent).toContain('Based on public sources. Not verified by Anaconda.');
}

function openRouterLabels(document: Document) {
  return [...document.querySelectorAll('tbody tr td:nth-child(2)')].map(cell =>
    cell.textContent?.includes('OpenRouter required')
  );
}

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
        ...providerLocations(
          index === 0
            ? { headquarters: 'SG', datacenters: ['DE', 'FR'] }
            : { headquartersCountries: ['CN', 'SG'], datacenters: ['FR'] }
        ),
        providerSlug: `provider-${index}`,
        providerDisplayName: `Provider ${index}`,
        providerIconUrl: null,
        openRouterRequired: index === 1,
        trains: false,
        inferenceRegions: [],
      })),
    })
  );

  expectRetentionStates(document);
  expect(document.body.textContent).toContain('Provider headquarters: China, Singapore');
  expect(document.body.textContent).toContain('Provider datacenters: France, Germany');
  expect(openRouterLabels(document)).toEqual([false, true, false]);
});

it.each([true, false])(
  'shows retention and gates OpenRouter requirements and regions per model (available: %s)',
  showGatewayAvailability => {
    const document = renderDialog(
      createElement(ProviderDetailsDialog, {
        ...dialogProps,
        showGatewayAvailability,
        infoProvider: {
          ...providerLocations({
            headquarters: 'US',
            headquartersCountries: ['DE', 'FR', 'US'],
            datacenters: ['DE', 'FR'],
          }),
          providerSlug: 'provider-0',
          providerDisplayName: 'Provider 0',
          providerIconUrl: null,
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
          trains: false,
        })),
        isKiloByokOnlyOffering: () => false,
        onSetModelsAllowed: jest.fn(),
      })
    );

    expectRetentionStates(document);
    expect(document.body.textContent).toContain('Headquarters: France, Germany, United States');
    expect(document.body.textContent).toContain('Datacenters: France, Germany');
    expect(openRouterLabels(document)).toEqual([false, showGatewayAvailability, false]);
    expect([...document.querySelectorAll('span[title]')].map(tag => tag.textContent)).toContain(
      'Retains'
    );
    const headers = [...document.querySelectorAll('thead th')].map(cell => cell.textContent);
    expect(headers).toContain('Retains');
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
