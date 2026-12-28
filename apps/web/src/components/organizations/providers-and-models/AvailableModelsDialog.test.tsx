import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AvailableModelsDialog as AvailableModelsDialogComponent } from './AvailableModelsDialog';

let AvailableModelsDialog: typeof AvailableModelsDialogComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

type DisplayPricing = Array<{
  kind: string;
  sku_label?: string;
  unitLabel?: string;
  displayMultiplier?: number;
  price?: string;
}>;

type Pricing = {
  prompt: string;
  completion: string;
};

type Model = {
  id: string;
  pricing: Pricing;
  architecture: { output_modalities: string[] };
};

type ProviderModel = {
  slug: string;
  endpoint: {
    variant?: string | null;
    pricing: Pricing & { display_pricing?: DisplayPricing };
  } | null;
};

let mockModelsState: {
  data?: { data: Model[] };
  isLoading: boolean;
  error?: Error | null;
  refetch?: () => void;
};

let mockErrorCardRetry: (() => void) | undefined;

let mockProviderModelsState: { providers: Array<{ models: ProviderModel[] }> };

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationAvailableModels: () => mockModelsState,
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useOpenRouterModelsAndProviders: () => mockProviderModelsState,
}));

jest.mock('@/components/ui/dialog', () => {
  const container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Dialog: container,
    DialogContent: container,
    DialogDescription: container,
    DialogFooter: container,
    DialogHeader: container,
    DialogTitle: container,
  };
});

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) =>
    createElement('button', props, children),
}));

jest.mock('@/components/LoadingCard', () => ({ LoadingCard: () => null }));
jest.mock('@/components/ErrorCard', () => ({
  ErrorCard: ({ onRetry }: { onRetry: () => void }) => {
    mockErrorCardRetry = onRetry;
    return null;
  },
}));

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ AvailableModelsDialog } = await import('./AvailableModelsDialog'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

function renderDialog() {
  return renderToStaticMarkup(
    createElement(AvailableModelsDialog, {
      open: true,
      onOpenChange: () => undefined,
      organizationId: 'org_123',
    })
  );
}

describe('AvailableModelsDialog pricing', () => {
  beforeEach(() => {
    mockModelsState = { data: { data: [] }, isLoading: false, error: null };
    mockProviderModelsState = { providers: [] };
    mockErrorCardRetry = undefined;
  });

  it('formats catalog token prices per million tokens', () => {
    mockModelsState = {
      data: {
        data: [
          {
            id: 'vendor/paid',
            pricing: { prompt: '0.000001', completion: '0.000005' },
            architecture: { output_modalities: ['text'] },
          },
        ],
      },
      isLoading: false,
      error: null,
    };

    expect(renderDialog()).toContain('$1.00/1M prompt, $5.00/1M completion');
  });

  it.each([
    {
      name: 'free models',
      prompt: '0',
      completion: '0',
      outputs: ['text'],
      displayPricing: undefined,
      expected: 'Free prompt, Free completion',
    },
    {
      name: 'variable-price routers',
      prompt: '-1',
      completion: '-1',
      outputs: ['text'],
      displayPricing: undefined,
      expected: 'Varies prompt, Varies completion',
    },
    {
      name: 'image models',
      prompt: '0',
      completion: '0',
      outputs: ['image'],
      displayPricing: [
        {
          kind: 'unit',
          sku_label: 'Image Input',
          price: '0.001',
          unitLabel: '/image',
          displayMultiplier: 1,
        },
        {
          kind: 'unit',
          sku_label: 'Image Output',
          price: '0.014',
          unitLabel: '/image',
          displayMultiplier: 1,
        },
      ],
      expected: '$0.001/image prompt, $0.014/image completion',
    },
    {
      name: 'transcription models without a rate unit',
      prompt: '0.1',
      completion: '0',
      outputs: ['transcription'],
      displayPricing: undefined,
      expected: '— prompt, — completion',
    },
    {
      name: 'flat-rate models',
      prompt: '0',
      completion: '0',
      outputs: ['decisions'],
      displayPricing: [
        {
          kind: 'unit',
          sku_label: 'Request',
          price: '0.001',
          unitLabel: '/K requests',
          displayMultiplier: 1000,
        },
      ],
      expected: '— prompt, $1.00/K requests completion',
    },
  ])(
    'uses shared formatting for $name',
    ({ prompt, completion, outputs, displayPricing, expected }) => {
      mockModelsState = {
        data: {
          data: [
            {
              id: 'vendor/model',
              pricing: { prompt, completion },
              architecture: { output_modalities: outputs },
            },
          ],
        },
        isLoading: false,
        error: null,
      };
      mockProviderModelsState = {
        providers: [
          {
            models: [
              {
                slug: 'vendor/model',
                endpoint: {
                  pricing: { prompt, completion, display_pricing: displayPricing },
                },
              },
            ],
          },
        ],
      };

      expect(renderDialog()).toContain(expected);
    }
  );

  it('matches provider display rates across model variants', () => {
    mockModelsState = {
      data: {
        data: [
          {
            id: 'vendor/image:free',
            pricing: { prompt: '0', completion: '0' },
            architecture: { output_modalities: ['image'] },
          },
        ],
      },
      isLoading: false,
      error: null,
    };
    mockProviderModelsState = {
      providers: [
        {
          models: [
            {
              slug: 'vendor/image',
              endpoint: {
                variant: 'free',
                pricing: {
                  prompt: '0',
                  completion: '0',
                  display_pricing: [
                    {
                      kind: 'unit',
                      sku_label: 'Image Output',
                      price: '0.014',
                      unitLabel: '/image',
                      displayMultiplier: 1,
                    },
                  ],
                },
              },
            },
          ],
        },
      ],
    };

    expect(renderDialog()).toContain('— prompt, $0.014/image completion');
  });

  it('falls back to catalog pricing when the provider listing has no display rates', () => {
    mockModelsState = {
      data: {
        data: [
          {
            id: 'vendor/image',
            pricing: { prompt: '0', completion: '0' },
            architecture: { output_modalities: ['image'] },
          },
        ],
      },
      isLoading: false,
      error: null,
    };

    expect(renderDialog()).toContain('— prompt, — completion');
  });

  it('keeps the empty state and close action', () => {
    const html = renderDialog();
    expect(html).toContain('No models available');
    expect(html).toContain('Close');
  });

  it('retries the available models query from the error state', () => {
    const refetch = jest.fn();
    mockModelsState = {
      isLoading: false,
      error: new Error('Failed to load'),
      refetch,
    };

    const html = renderDialog();
    expect(html).toContain('Available Models');
    expect(mockErrorCardRetry).toBeDefined();

    mockErrorCardRetry?.();

    expect(refetch).toHaveBeenCalledTimes(1);
  });
});
