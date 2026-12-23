import { afterAll, beforeAll, beforeEach, describe, expect, test, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CondensedProviderAndModelsList as ListComponent } from './CondensedProviderAndModelsList';

const mockUseOpenRouterModelsAndProviders = jest.fn();

jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useOpenRouterModelsAndProviders: (...args: unknown[]) =>
    mockUseOpenRouterModelsAndProviders(...args),
}));

const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
let List: typeof ListComponent;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  const loadedModule = await import('./CondensedProviderAndModelsList');
  List = loadedModule.CondensedProviderAndModelsList;
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

beforeEach(() => {
  jest.clearAllMocks();
  mockUseOpenRouterModelsAndProviders.mockImplementation(() => {
    throw new Error('useOpenRouterModelsAndProviders must not be called by the condensed list');
  });
});

function renderList(providers: Array<{ slug: string; displayName: string; modelCount: number }>) {
  return renderToStaticMarkup(
    createElement(List, {
      providers,
      defaultModel: 'openai/gpt-4o',
      onDefaultModelClick: jest.fn(),
    })
  );
}

describe('CondensedProviderAndModelsList', () => {
  test('renders the first four providers sorted by display name with counts', () => {
    const html = renderList([
      { slug: 'zeta', displayName: 'Zeta', modelCount: 1 },
      { slug: 'anthropic', displayName: 'Anthropic', modelCount: 3 },
      { slug: 'openai', displayName: 'OpenAI', modelCount: 2 },
      { slug: 'google', displayName: 'Google', modelCount: 4 },
      { slug: 'mistral', displayName: 'Mistral', modelCount: 5 },
    ]);

    expect(mockUseOpenRouterModelsAndProviders).not.toHaveBeenCalled();
    expect(html).toContain('openai/gpt-4o');
    expect(html).toContain('Anthropic');
    expect(html).toContain('3 models');
    expect(html).toContain('OpenAI');
    expect(html).toContain('2 models');
    expect(html).toContain('And 1 more provider');
    expect(html).not.toContain('Zeta');
  });

  test('drops providers with no models and hides the remaining count', () => {
    const html = renderList([
      { slug: 'anthropic', displayName: 'Anthropic', modelCount: 1 },
      { slug: 'empty', displayName: 'Empty', modelCount: 0 },
    ]);

    expect(html).toContain('Anthropic');
    expect(html).toContain('1 model');
    expect(html).not.toContain('Empty');
    expect(html).not.toContain('And ');
  });
});
