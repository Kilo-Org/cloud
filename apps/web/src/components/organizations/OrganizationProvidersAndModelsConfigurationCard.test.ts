import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OrganizationProvidersAndModelsConfigurationCard as CardComponent } from './OrganizationProvidersAndModelsConfigurationCard';

const mockUseOrganizationWithMembers = jest.fn();
const mockUseOrganizationProvidersAndModelsSummary = jest.fn();
const mockUseOrganizationAvailableModels = jest.fn();
const mockUseOpenRouterModelsAndProviders = jest.fn();

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
  useOrganizationProvidersAndModelsSummary: (...args: unknown[]) =>
    mockUseOrganizationProvidersAndModelsSummary(...args),
  useOrganizationAvailableModels: (...args: unknown[]) =>
    mockUseOrganizationAvailableModels(...args),
}));

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useOpenRouterModelsAndProviders: (...args: unknown[]) =>
    mockUseOpenRouterModelsAndProviders(...args),
}));

jest.mock('@/components/ui/card.client', () => ({
  CardLinkFooter: () => null,
}));

jest.mock('./providers-and-models/DefaultModelDialog', () => ({
  DefaultModelDialog: () => null,
}));

jest.mock('./providers-and-models/AvailableModelsDialog', () => ({
  AvailableModelsDialog: () => null,
}));

const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
let Card: typeof CardComponent;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  const loadedModule = await import('./OrganizationProvidersAndModelsConfigurationCard');
  Card = loadedModule.OrganizationProvidersAndModelsConfigurationCard;
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUseOpenRouterModelsAndProviders.mockImplementation(() => {
    throw new Error('useOpenRouterModelsAndProviders must not be called by the summary card');
  });
  mockUseOrganizationWithMembers.mockReturnValue({
    data: { settings: { default_model: 'openai/gpt-4o' }, plan: 'teams' },
    isLoading: false,
    error: null,
    refetch: jest.fn(),
  });
});

function renderCard() {
  return renderToStaticMarkup(
    createElement(Card, {
      organizationId: 'org-1',
      readonly: false,
    })
  );
}

describe('OrganizationProvidersAndModelsConfigurationCard', () => {
  it('renders compact summary counts without fetching the catalog or eager model list', () => {
    mockUseOrganizationProvidersAndModelsSummary.mockReturnValue({
      data: {
        modelCount: 3,
        providers: [
          { slug: 'anthropic', displayName: 'Anthropic', modelCount: 2 },
          { slug: 'openai', displayName: 'OpenAI', modelCount: 1 },
        ],
        providersAvailable: true,
      },
      isLoading: false,
      isError: false,
    });

    const html = renderCard();

    expect(mockUseOrganizationProvidersAndModelsSummary).toHaveBeenCalledWith('org-1');
    expect(mockUseOpenRouterModelsAndProviders).not.toHaveBeenCalled();
    expect(mockUseOrganizationAvailableModels).not.toHaveBeenCalled();
    expect(html).toContain('2 providers and');
    expect(html).toContain('3 models');
    expect(html).toContain('Anthropic');
    expect(html).toContain('OpenAI');
    expect(html).toContain('2 models');
    expect(html).toContain('1 model');
    expect(html).toContain('openai/gpt-4o');
  });

  it('degrades to the provider fallback while keeping the available model count', () => {
    mockUseOrganizationProvidersAndModelsSummary.mockReturnValue({
      data: {
        modelCount: 2,
        providers: [],
        providersAvailable: false,
      },
      isLoading: false,
      isError: false,
    });

    const html = renderCard();

    expect(mockUseOpenRouterModelsAndProviders).not.toHaveBeenCalled();
    expect(mockUseOrganizationAvailableModels).not.toHaveBeenCalled();
    expect(html).toContain('Could not load providers.');
    expect(html).toContain('2 models');
    expect(html).toContain('available to you');
  });
});
