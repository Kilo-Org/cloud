import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type OssSponsorshipPageComponent from './page';

const mockSearchQueryStates: Array<{ query?: string; enabled?: boolean }> = [];
const mockSearchOptionsCalls: Array<{ query?: string }> = [];
let mockStaleSearchLoading = false;

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}));
jest.mock('next/link', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: ({ children, ...props }: React.ComponentProps<'a'>) =>
      react.createElement('a', props, children),
  };
});
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey?: unknown[]; enabled?: boolean; input?: { query?: string } }) => {
    if (options.queryKey?.[0] === 'oss-search') {
      mockSearchQueryStates.push({ enabled: options.enabled, query: options.input?.query });
    }
    return {
      data:
        options.input?.query === 'acme'
          ? [
              {
                id: 'org_1234567890',
                name: 'Acme Corp',
                plan: 'enterprise',
                requireSeats: true,
                suppressTrialMessaging: false,
              },
            ]
          : [],
      isLoading: options.input?.query === 'acme' && mockStaleSearchLoading,
    };
  },
  useMutation: (options: { onSuccess?: (value?: unknown) => void }) => ({
    isPending: false,
    mutate: (value?: unknown) => options?.onSuccess?.(value),
    mutateAsync: async (value?: unknown) => options?.onSuccess?.(value),
  }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      ossSponsorship: {
        searchOrganizations: {
          queryOptions: (input: { query?: string }, options?: { enabled?: boolean }) => {
            mockSearchOptionsCalls.push(input);
            return { queryKey: ['oss-search'], input, ...options };
          },
        },
        listOssSponsorships: {
          queryOptions: () => ({ queryKey: ['oss-list'] }),
          queryKey: () => ['oss-list'],
        },
        processOssCsv: { mutationOptions: (options: object) => options },
        addExistingOrgToOss: { mutationOptions: (options: object) => options },
      },
    },
  }),
}));
jest.mock('@/components/ui/input', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Input: ({ onChange, ...props }: React.ComponentProps<'input'>) =>
      react.createElement('input', { ...props, onInput: onChange }),
  };
});
jest.mock('@/components/ui/checkbox', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Checkbox: ({ checked }: { checked?: boolean }) =>
      react.createElement('input', { type: 'checkbox', checked, readOnly: true }),
  };
});
jest.mock('@/components/ui/dialog', () => {
  const react = jest.requireActual<typeof React>('react');
  const block =
    (tag: string) =>
    ({ children }: { children?: React.ReactNode }) =>
      react.createElement(tag, null, children);
  return {
    Dialog: ({ children, open }: { children?: React.ReactNode; open?: boolean }) =>
      open ? react.createElement(react.Fragment, null, children) : null,
    DialogContent: block('div'),
    DialogDescription: block('div'),
    DialogFooter: block('div'),
    DialogHeader: block('div'),
    DialogTitle: block('div'),
  };
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('OssSponsorshipPage organization search', () => {
  let root: Root;
  let container: HTMLElement;
  let cleanup: () => void;
  let Page: typeof OssSponsorshipPageComponent;

  beforeEach(async () => {
    mockSearchQueryStates.length = 0;
    mockSearchOptionsCalls.length = 0;
    mockStaleSearchLoading = false;
    const requireFromNext = createRequire(require.resolve('next/package.json'));
    const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
      '<!doctype html><html><body><div id="root"></div></body></html>'
    );
    const DocumentFragment = function DocumentFragment() {
      return document.createDocumentFragment();
    };
    const replacements = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      HTMLSelectElement: window.HTMLSelectElement,
      DocumentFragment,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(replacements).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, replacements);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot }: { createRoot: typeof createReactRoot } = await import('react-dom/client');
    const {
      default: OssSponsorshipPage,
    }: {
      default: typeof OssSponsorshipPageComponent;
    } = await import('./page');
    Page = OssSponsorshipPage;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() => root.render(createElement(Page)));
  }

  it('debounces organization search until input settles and hides stale results', () => {
    jest.useFakeTimers();
    try {
      render();

      const input = container.querySelector<HTMLInputElement>(
        'input[placeholder="Search by organization name or ID..."]'
      );
      if (!input) throw new Error('Organization search input missing');
      const setValue = (value: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (!setter) throw new Error('Input value setter missing');
        act(() => {
          setter.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      };

      setValue('ac');
      setValue('acme');

      expect(mockSearchQueryStates.some(state => state.enabled)).toBe(false);
      expect(container.textContent).toContain('Searching...');
      expect(container.textContent).not.toContain('No organizations found matching');
      expect(container.textContent).not.toContain('Acme Corp');

      act(() => {
        jest.advanceTimersByTime(299);
      });
      expect(mockSearchQueryStates.some(state => state.enabled)).toBe(false);

      act(() => {
        jest.advanceTimersByTime(1);
      });
      expect(mockSearchOptionsCalls.at(-1)?.query).toBe('acme');
      expect(mockSearchQueryStates.at(-1)).toEqual({ enabled: true, query: 'acme' });
      expect(container.textContent).toContain('Acme Corp');
      expect(container.textContent).toContain('Add to OSS');

      // Clearing below the minimum length while the previous query is still
      // loading must hide both the stale rows and the Searching indicator.
      mockStaleSearchLoading = true;
      setValue('a');
      expect(mockSearchQueryStates.at(-1)).toEqual({ enabled: false, query: 'acme' });
      expect(container.textContent).not.toContain('No organizations found matching');
      expect(container.textContent).not.toContain('Acme Corp');
      expect(container.textContent).not.toContain('Searching...');
      expect(container.textContent).toContain('Type at least 2 characters to search');

      // A new debouncing query hides the previous query's results even while
      // they are still returned as stale data.
      setValue('acm');
      expect(container.textContent).not.toContain('Acme Corp');
      expect(container.textContent).toContain('Searching...');

      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(mockSearchOptionsCalls.at(-1)?.query).toBe('acm');
      expect(container.textContent).toContain('No organizations found matching "acm"');
      expect(container.textContent).not.toContain('Acme Corp');
      expect(container.textContent).not.toContain('Organization Name');

      setValue('   ');
      expect(mockSearchQueryStates.at(-1)?.enabled).toBe(false);
      expect(container.textContent).not.toContain('No organizations found matching');
      expect(container.textContent).not.toContain('Acme Corp');
      expect(container.textContent).not.toContain('Searching...');
      expect(container.textContent).not.toContain('Type at least 2 characters to search');
    } finally {
      jest.useRealTimers();
    }
  });
});
