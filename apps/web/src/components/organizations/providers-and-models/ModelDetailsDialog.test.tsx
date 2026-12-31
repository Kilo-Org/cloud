import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import type { ModelDetailsDialog as ModelDetailsDialogComponent } from './ModelDetailsDialog';
import type { ProviderOffering } from './providersAndModels.types';

jest.mock('@/components/ui/dialog', () => {
  const renderChildren = ({ children }: { children: ReactNode }) => children;
  return {
    Dialog: renderChildren,
    DialogContent: renderChildren,
    DialogDescription: 'p',
    DialogHeader: renderChildren,
    DialogTitle: 'h2',
  };
});

jest.mock('@/components/security-agent/MarkdownProse', () => ({
  MarkdownProse: () => null,
}));

jest.mock('./PolicyPills', () => ({
  OfferingPriceCells: () => null,
  OfferingSummary: () => null,
  RouteRequirements: () => null,
  DataPrivacyCells: () => null,
  DataPrivacyLegend: () => null,
  RegionalPricingLegend: () => null,
}));

jest.mock('./ProviderLogo', () => ({
  ProviderLogo: () => null,
}));

jest.mock('./InferenceRegionFlags', () => ({
  InferenceRegionFlags: () => null,
}));

let ModelDetailsDialog: typeof ModelDetailsDialogComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ ModelDetailsDialog } = await import('./ModelDetailsDialog'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

const pricing = { promptPrice: '1', completionPrice: '2' };

function makeOffering(providerSlug: string, providerDisplayName: string): ProviderOffering {
  return {
    ...pricing,
    providerSlug,
    providerDisplayName,
    openRouterRequired: false,
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    inferenceRegions: [],
  };
}

describe('ModelDetailsDialog provider checkboxes', () => {
  it('gives each provider checkbox an accessible name identifying its provider', () => {
    const offerings = [
      makeOffering('openrouter', 'OpenRouter'),
      makeOffering('anthropic', 'Anthropic'),
    ];

    const markup = renderToStaticMarkup(
      <ModelDetailsDialog
        showGatewayAvailability={false}
        dataRegion={null}
        open={true}
        canEdit={true}
        infoModel={{
          modelId: 'vendor/model',
          modelName: 'Model',
          providerSlugs: offerings.map(offering => offering.providerSlug),
          preferredIndex: undefined,
        }}
        infoBaseModel={null}
        offerings={offerings}
        allowedModelIds={new Set()}
        enabledProviderSlugs={new Set()}
        onToggleModelAllowed={() => {}}
        onToggleProviderEnabled={() => {}}
        onClose={() => {}}
      />
    );
    const { document } = parseHTML(`<html><body>${markup}</body></html>`);

    const providerCheckboxes = Array.from(
      document.querySelectorAll('tbody input[type="checkbox"]')
    );
    expect(providerCheckboxes).toHaveLength(2);
    expect(providerCheckboxes.map(checkbox => checkbox.getAttribute('aria-label'))).toEqual([
      'OpenRouter enabled',
      'Anthropic enabled',
    ]);
  });
});
