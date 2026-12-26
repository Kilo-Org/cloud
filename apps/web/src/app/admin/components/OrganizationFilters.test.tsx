import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { OrganizationFilters as OrganizationFiltersComponent } from './OrganizationFilters';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));

function installDom() {
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<html><body><div id="root"></div></body></html>'
  );
  Object.assign(globalThis as unknown as Record<string, unknown>, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  return { container: container as HTMLElement, window };
}

const dom = installDom();

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.ComponentProps<'label'>) =>
    createElement('label', props, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) =>
    createElement('button', props, children),
}));

jest.mock('@/components/ui/checkbox', () => ({
  Checkbox: (props: React.ComponentProps<'input'>) =>
    createElement('input', { ...props, type: 'checkbox' }),
}));

jest.mock('@/components/ui/select', () => {
  const Container = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Select: Container,
    SelectContent: Container,
    SelectItem: Container,
    SelectTrigger: Container,
    SelectValue: Container,
  };
});

jest.mock('./UserSearchInput', () => ({
  UserSearchInput: (props: React.ComponentProps<'input'>) => createElement('input', props),
}));

jest.mock('lucide-react', () => ({
  X: (props: React.ComponentProps<'svg'>) => createElement('svg', props),
  Filter: (props: React.ComponentProps<'svg'>) => createElement('svg', props),
}));

type FiltersProps = React.ComponentProps<typeof OrganizationFiltersComponent>;

const expectedRemovalButtons = [
  {
    label: 'Remove status filter: Active',
    text: 'Status: Active',
    callback: 'onStripeStatusChange',
    value: '',
  },
  {
    label: 'Remove plan filter: Teams',
    text: 'Plan: Teams',
    callback: 'onPlanChange',
    value: '',
  },
  {
    label: 'Remove includes deleted filter',
    text: 'Includes deleted',
    callback: 'onIncludeDeletedChange',
    value: false,
  },
  {
    label: 'Remove trial active filter',
    text: 'Trial active',
    callback: 'onTrialEndingInFutureChange',
    value: false,
  },
  {
    label: 'Remove usage > 0 filter',
    text: 'Usage > 0',
    callback: 'onHasUsageChange',
    value: false,
  },
  {
    label: 'Remove users > 1 filter',
    text: 'Users > 1',
    callback: 'onHasMultipleUsersChange',
    value: false,
  },
] as const;

describe('OrganizationFilters', () => {
  let Filters: typeof OrganizationFiltersComponent;
  let createRoot: (container: HTMLElement) => Root;
  let root: Root;
  let callbacks: {
    onStripeStatusChange: ReturnType<typeof jest.fn<(value: string) => void>>;
    onPlanChange: ReturnType<typeof jest.fn<(value: string) => void>>;
    onIncludeDeletedChange: ReturnType<typeof jest.fn<(value: boolean) => void>>;
    onTrialEndingInFutureChange: ReturnType<typeof jest.fn<(value: boolean) => void>>;
    onHasUsageChange: ReturnType<typeof jest.fn<(value: boolean) => void>>;
    onHasMultipleUsersChange: ReturnType<typeof jest.fn<(value: boolean) => void>>;
  };

  const renderFilters = async (overrides: Partial<FiltersProps> = {}) => {
    root = createRoot(dom.container);
    await act(async () => {
      root.render(
        createElement(Filters, {
          search: '',
          onSearchChange: () => {},
          isLoading: false,
          includeDeleted: true,
          stripeStatus: 'active',
          plan: 'teams',
          hasUsage: true,
          hasMultipleUsers: true,
          trialEndingInFuture: true,
          showTrialFilters: true,
          onIncludeDeletedChange: callbacks.onIncludeDeletedChange,
          onStripeStatusChange: callbacks.onStripeStatusChange,
          onPlanChange: callbacks.onPlanChange,
          onHasUsageChange: callbacks.onHasUsageChange,
          onHasMultipleUsersChange: callbacks.onHasMultipleUsersChange,
          onTrialEndingInFutureChange: callbacks.onTrialEndingInFutureChange,
          onResetFilters: () => {},
          ...overrides,
        })
      );
      await Promise.resolve();
    });
  };

  beforeEach(async () => {
    callbacks = {
      onStripeStatusChange: jest.fn<(value: string) => void>(),
      onPlanChange: jest.fn<(value: string) => void>(),
      onIncludeDeletedChange: jest.fn<(value: boolean) => void>(),
      onTrialEndingInFutureChange: jest.fn<(value: boolean) => void>(),
      onHasUsageChange: jest.fn<(value: boolean) => void>(),
      onHasMultipleUsersChange: jest.fn<(value: boolean) => void>(),
    };
    const { createRoot: createReactRoot } = await import('react-dom/client');
    createRoot = createReactRoot;
    const { OrganizationFilters } = await import('./OrganizationFilters');
    Filters = OrganizationFilters;
    await renderFilters();
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('gives every active-filter removal button an explicit accessible name, button type, and hidden icon', () => {
    const buttons = [...dom.container.querySelectorAll('button')];
    for (const expected of expectedRemovalButtons) {
      const button = buttons.find(
        candidate => candidate.getAttribute('aria-label') === expected.label
      );
      if (!button) throw new Error(`Missing button for ${expected.label}`);
      expect(button.getAttribute('type')).toBe('button');
      const icon = button.querySelector('svg');
      if (!icon) throw new Error(`Missing icon for ${expected.label}`);
      expect(icon.getAttribute('aria-hidden')).toBe('true');
      expect(button.closest('span')?.textContent).toContain(expected.text);
    }
  });

  it('invokes the matching reset callback when each named removal button is clicked', async () => {
    for (const expected of expectedRemovalButtons) {
      const button = dom.container.querySelector<HTMLButtonElement>(
        `button[aria-label="${expected.label}"]`
      );
      if (!button) throw new Error(`Missing button for ${expected.label}`);
      await act(async () => {
        button.dispatchEvent(new dom.window.Event('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(callbacks[expected.callback]).toHaveBeenCalledTimes(1);
      expect(callbacks[expected.callback] as jest.Mock).toHaveBeenCalledWith(expected.value);
    }
  });

  it('omits trial filter controls and plan badge when their filter conditions are off', async () => {
    act(() => root.unmount());
    await renderFilters({
      plan: 'all',
      hasUsage: false,
      hasMultipleUsers: false,
      trialEndingInFuture: false,
      showTrialFilters: false,
    });

    expect(dom.container.querySelector('button[aria-label^="Remove plan filter:"]')).toBeNull();
    expect(
      dom.container.querySelector('button[aria-label="Remove trial active filter"]')
    ).toBeNull();
    expect(dom.container.querySelector('button[aria-label="Remove usage > 0 filter"]')).toBeNull();
    expect(dom.container.querySelector('button[aria-label="Remove users > 1 filter"]')).toBeNull();
    expect(
      dom.container.querySelector('button[aria-label="Remove includes deleted filter"]')
    ).not.toBeNull();
  });
});
