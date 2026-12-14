import { afterAll, beforeAll, expect, it, jest } from '@jest/globals';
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
jest.mock('./GatewayAvailabilityList', () => ({ GatewayAvailabilityList: () => null }));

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
  formatPriceCompact: (raw: string) => raw,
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

it('shows model retention by provider in the model details dialog', () => {
  const document = renderDialog(
    createElement(ModelDetailsDialog, {
      ...dialogProps,
      organizationId: 'org-1',
      showGatewayAvailability: false,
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
        providerIconUrl: null,
        trains: false,
        inferenceRegions: [],
      })),
    })
  );

  expectRetentionStates(document);
});

it.each([true, false])(
  'shows model retention and gates inference regions (available: %s)',
  showGatewayAvailability => {
    const document = renderDialog(
      createElement(ProviderDetailsDialog, {
        ...dialogProps,
        showGatewayAvailability,
        infoProvider: {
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
