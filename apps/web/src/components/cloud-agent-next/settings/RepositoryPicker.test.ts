import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import * as React from 'react';
import type { Root } from 'react-dom/client';

const mockQueryOptions = {
  listGitHubRepositories: jest.fn(),
  listGitLabRepositories: jest.fn(),
  orgListGitHubRepositories: jest.fn(),
  orgListGitLabRepositories: jest.fn(),
};

const mockQueryKey = jest.fn(() => ['repositories']);

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    cloudAgentNext: {
      listGitHubRepositories: {
        queryOptions: mockQueryOptions.listGitHubRepositories,
        queryKey: mockQueryKey,
      },
      listGitLabRepositories: {
        queryOptions: mockQueryOptions.listGitLabRepositories,
        queryKey: mockQueryKey,
      },
    },
    organizations: {
      cloudAgentNext: {
        listGitHubRepositories: {
          queryOptions: mockQueryOptions.orgListGitHubRepositories,
          queryKey: mockQueryKey,
        },
        listGitLabRepositories: {
          queryOptions: mockQueryOptions.orgListGitLabRepositories,
          queryKey: mockQueryKey,
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: undefined, isLoading: false }),
}));

jest.mock('@/hooks/useRefreshRepositories', () => ({
  useRefreshRepositories: () => ({ refresh: jest.fn(), isRefreshing: false }),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('a', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
    React.createElement('button', { ...props, type: 'button' }, children),
}));

const mockPopoverContext = React.createContext<{
  open: boolean;
  onOpenChange?: (open: boolean) => void;
}>({ open: false });

jest.mock('@/components/ui/popover', () => ({
  Popover: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }) =>
    React.createElement(mockPopoverContext.Provider, { value: { open, onOpenChange } }, children),
  PopoverTrigger: ({ children }: { children?: React.ReactNode }) => {
    const context = React.useContext(mockPopoverContext);
    return React.cloneElement(children as React.ReactElement<{ onClick?: () => void }>, {
      onClick: () => context.onOpenChange?.(!context.open),
    });
  },
  PopoverContent: ({ children }: { children?: React.ReactNode }) => {
    const context = React.useContext(mockPopoverContext);
    return context.open ? React.createElement('div', null, children) : null;
  },
}));

jest.mock('@/components/ui/command', () => {
  const Wrapper = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children);
  return {
    Command: Wrapper,
    CommandInput: () => React.createElement('input'),
    CommandEmpty: Wrapper,
    CommandGroup: Wrapper,
    CommandItem: Wrapper,
    CommandList: Wrapper,
  };
});

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

describe('RepositoryPicker', () => {
  let root: Root;
  let container: HTMLElement;
  let restoreGlobals: () => void;

  beforeEach(async () => {
    jest.clearAllMocks();
    for (const fn of Object.values(mockQueryOptions)) {
      fn.mockImplementation((input: unknown, options?: unknown) => ({ input, options }));
    }
    const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = Object.fromEntries(
      Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    restoreGlobals = () => void Object.assign(globalThis, previous);
    const { createRoot } = await import('react-dom/client');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    React.act(() => root.unmount());
    restoreGlobals();
  });

  async function render(organizationId?: string, disabled = false) {
    const { RepositoryPicker } = await import('./RepositoryPicker');
    React.act(() =>
      root.render(
        React.createElement(RepositoryPicker, {
          organizationId,
          listed: [],
          disabled,
          onSelect: () => {},
        })
      )
    );
  }

  function expectEnabled(fns: Array<{ mock: { calls: unknown[][] } }>, enabled: boolean) {
    for (const fn of fns) {
      expect(fn).toHaveBeenCalled();
      expect(fn.mock.calls.at(-1)?.[1]).toEqual({ enabled });
    }
  }

  const personalFns = [
    mockQueryOptions.listGitHubRepositories,
    mockQueryOptions.listGitLabRepositories,
  ];
  const organizationFns = [
    mockQueryOptions.orgListGitHubRepositories,
    mockQueryOptions.orgListGitLabRepositories,
  ];

  it('does not enable personal repository queries while closed', async () => {
    await render();
    expect(mockQueryOptions.listGitHubRepositories).toHaveBeenCalledTimes(1);
    expect(mockQueryOptions.listGitLabRepositories).toHaveBeenCalledTimes(1);
    expect(mockQueryOptions.orgListGitHubRepositories).not.toHaveBeenCalled();
    expect(mockQueryOptions.orgListGitLabRepositories).not.toHaveBeenCalled();
    expectEnabled(personalFns, false);
  });

  it('does not enable organization repository queries while closed', async () => {
    await render('org-1');
    expect(mockQueryOptions.orgListGitHubRepositories).toHaveBeenCalledTimes(1);
    expect(mockQueryOptions.orgListGitLabRepositories).toHaveBeenCalledTimes(1);
    expect(mockQueryOptions.listGitHubRepositories).not.toHaveBeenCalled();
    expect(mockQueryOptions.listGitLabRepositories).not.toHaveBeenCalled();
    expectEnabled(organizationFns, false);
  });

  it('does not enable repository queries while disabled', async () => {
    await render(undefined, true);
    expectEnabled(personalFns, false);
  });

  it('enables personal repository queries when opened', async () => {
    await render();
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Missing trigger');
    React.act(() => trigger.click());
    expectEnabled(personalFns, true);
  });

  it('enables organization repository queries when opened', async () => {
    await render('org-1');
    const trigger = container.querySelector('button');
    if (!trigger) throw new Error('Missing trigger');
    React.act(() => trigger.click());
    expectEnabled(organizationFns, true);
  });
});
