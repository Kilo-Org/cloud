import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AvailableModelsDialog as AvailableModelsDialogComponent } from './AvailableModelsDialog';

let AvailableModelsDialog: typeof AvailableModelsDialogComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

type Pricing = {
  prompt: string;
  completion: string;
  display_pricing?: Array<{
    kind: string;
    sku_label?: string;
    unitLabel?: string;
    displayMultiplier?: number;
    price?: string;
  }>;
};

type Model = {
  id: string;
  pricing: Pricing;
  architecture: { output_modalities: string[] };
};

let mockModelsState: {
  data?: { data: Model[] };
  isLoading: boolean;
  error?: Error | null;
};

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationAvailableModels: () => mockModelsState,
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
jest.mock('@/components/ErrorCard', () => ({ ErrorCard: () => null }));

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
              pricing: { prompt, completion, display_pricing: displayPricing },
              architecture: { output_modalities: outputs },
            },
          ],
        },
        isLoading: false,
        error: null,
      };

      expect(renderDialog()).toContain(expected);
    }
  );

  it('keeps the empty state and close action', () => {
    const html = renderDialog();
    expect(html).toContain('No models available');
    expect(html).toContain('Close');
  });
});
