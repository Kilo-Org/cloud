import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { parseHTML } from 'linkedom';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { OpenRouterProvider } from './util';
import type { ProviderCard as ProviderCardComponent } from './ProviderCard';

jest.mock('motion/react', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    AnimatePresence: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
    motion: {
      div: ({ children }: { children?: React.ReactNode }) =>
        ReactActual.createElement('div', null, children),
    },
  };
});

jest.mock('lucide-react', () => ({
  ChevronRight: () => createElement('span', { 'data-chevron': 'true' }),
}));

jest.mock('@/components/ui/tooltip', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Tooltip: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
    TooltipTrigger: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement(ReactActual.Fragment, null, children),
    TooltipContent: ({ children }: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', null, children),
  };
});

jest.mock('@/components/organizations/providers-and-models/PolicyPills', () => ({
  RETAINS_PROMPTS_DESCRIPTION: 'Retains prompts',
}));

jest.mock('./ModelCard', () => ({ ModelCard: () => null }));

const provider = {
  slug: 'anthropic',
  displayName: 'Anthropic',
  icon: null,
  models: [],
  dataPolicy: { noTraining: true, zdr: true, canPublish: false },
} as unknown as OpenRouterProvider;

let ProviderCard: typeof ProviderCardComponent;
const previousReact = Object.getOwnPropertyDescriptor(globalThis, 'React');

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', { configurable: true, writable: true, value: React });
  ({ ProviderCard } = await import('./ProviderCard'));
});

afterAll(() => {
  if (previousReact) Object.defineProperty(globalThis, 'React', previousReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

function renderCheckbox(props: { readonly?: boolean } = {}) {
  const html = renderToStaticMarkup(
    createElement(ProviderCard, {
      provider,
      isExpanded: false,
      isFullySelected: false,
      isPartiallySelected: false,
      onToggleExpansion: jest.fn(),
      onToggleProvider: jest.fn(),
      onToggleModel: jest.fn(),
      isModelSelected: () => false,
      readonly: props.readonly ?? false,
    })
  );
  const { document } = parseHTML(`<html><body>${html}</body></html>`);
  return document.querySelector<HTMLInputElement>('input[type="checkbox"]');
}

describe('ProviderCard provider checkbox', () => {
  it('exposes an accessible name that identifies the provider', () => {
    const checkbox = renderCheckbox();

    expect(checkbox).not.toBeNull();
    expect(checkbox?.getAttribute('aria-label')).toBe('Select provider Anthropic');
    expect(checkbox?.hasAttribute('disabled')).toBe(false);
  });

  it('keeps the provider checkbox disabled when read only', () => {
    const checkbox = renderCheckbox({ readonly: true });

    expect(checkbox).not.toBeNull();
    expect(checkbox?.getAttribute('aria-label')).toBe('Select provider Anthropic');
    expect(checkbox?.hasAttribute('disabled')).toBe(true);
  });
});
