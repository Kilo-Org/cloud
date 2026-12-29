import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { OrganizationAdminHierarchyManagement as OrganizationAdminHierarchyManagementComponent } from './OrganizationAdminHierarchyManagement';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const organizationId = '00000000-0000-4000-8000-000000000001';
const childOrganizationId = '00000000-0000-4000-8000-000000000002';

const enabledSearchCalls: string[] = [];
let activeSearchKey: string | null = null;
let searchResults: { id: string; name: string }[] = [];
let searchIsFetching = false;
let latestButtons: { props: { children?: React.ReactNode; onClick?: () => void } }[] = [];
let latestSearchInputProps: {
  value?: string;
  onChange?: (event: { target: { value: string } }) => void;
} = {};
let latestDialogSetOpen: ((open: boolean) => void) | undefined;

jest.mock('@/app/admin/api/organizations/hooks', () => ({
  useAdminOrganizationHierarchy: () => ({
    data: { parent: null, children: [], directory_id: null },
    isFetching: false,
  }),
  useAdminOrganizationDetails: () => ({ data: { name: 'Parent Org' } }),
  useBindDirectoryGroup: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateAdminOrganization: () => ({ mutate: jest.fn(), isPending: false }),
  useSearchAdminOrganizations: (
    search: string,
    _limit = 10,
    _childOfOrganizationId?: string,
    enabled = true
  ) => {
    const isEnabled = enabled && search.trim().length > 0;
    if (isEnabled) {
      if (activeSearchKey !== search) {
        enabledSearchCalls.push(search);
        activeSearchKey = search;
      }
    } else {
      activeSearchKey = null;
    }
    return { data: searchResults, isFetching: searchIsFetching };
  },
  useSetParentOrganization: () => ({ mutate: jest.fn(), isPending: false }),
  useUnbindDirectoryGroup: () => ({ mutate: jest.fn(), isPending: false }),
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    children?: React.ReactNode;
  }) => {
    if (!open) return null;
    latestDialogSetOpen = onOpenChange;
    return createElement('div', null, children);
  },
  DialogContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogFooter: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  DialogTitle: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));

jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  AlertDialogAction: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  AlertDialogCancel: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  AlertDialogContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  AlertDialogDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  AlertDialogFooter: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  AlertDialogHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  AlertDialogTitle: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));

jest.mock('@/components/ui/button', () => ({
  Button: (props: { children?: React.ReactNode; onClick?: () => void }) => {
    latestButtons.push({ props });
    return createElement('button', { onClick: props.onClick }, props.children);
  },
}));

jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  CardContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardDescription: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardHeader: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  CardTitle: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: {
    id?: string;
    value?: string;
    onChange?: (event: { target: { value: string } }) => void;
  }) => {
    if (props.id === 'child-organization-search') {
      latestSearchInputProps = props;
    }
    return null;
  },
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
}));

jest.mock('@/components/ui/confirm', () => ({
  useConfirm: () => jest.fn(),
}));

jest.mock('lucide-react', () => ({
  Building2: () => null,
  Link2: () => null,
  Loader2: () => createElement('span', { 'data-testid': 'loader' }),
  Plus: () => null,
  Search: () => null,
  Unlink: () => null,
}));

jest.mock('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => createElement('a', null, children),
}));

let OrganizationAdminHierarchyManagement: typeof OrganizationAdminHierarchyManagementComponent;

beforeAll(async () => {
  ({ OrganizationAdminHierarchyManagement } =
    await import('./OrganizationAdminHierarchyManagement'));
});

function buttonText(children: React.ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number') return String(children);
  if (Array.isArray(children)) return children.map(buttonText).join('');
  if (children && typeof children === 'object' && 'props' in children) {
    return buttonText((children as { props?: { children?: React.ReactNode } }).props?.children);
  }
  return '';
}

describe('OrganizationAdminHierarchyManagement child organization search', () => {
  let root: Root;
  let cleanup: () => void;

  beforeEach(async () => {
    enabledSearchCalls.length = 0;
    activeSearchKey = null;
    searchResults = [];
    searchIsFetching = false;
    latestButtons = [];
    latestSearchInputProps = {};
    latestDialogSetOpen = undefined;

    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };

    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(element);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
    jest.useRealTimers();
  });

  function renderHarness() {
    act(() => {
      root.render(
        createElement(OrganizationAdminHierarchyManagement, {
          organizationId,
        })
      );
    });
  }

  function clickButton(label: string) {
    const match = [...latestButtons]
      .reverse()
      .find(button => buttonText(button.props.children).includes(label));
    expect(match).toBeDefined();
    act(() => {
      match?.props.onClick?.();
    });
  }

  function openAddExistingDialog() {
    clickButton('Add Existing');
    expect(latestDialogSetOpen).toBeDefined();
  }

  function typeSearch(value: string) {
    act(() => {
      latestSearchInputProps.onChange?.({ target: { value } });
    });
  }

  function advance(ms: number) {
    act(() => {
      jest.advanceTimersByTime(ms);
    });
  }

  function pageText(): string {
    return document.body.textContent ?? '';
  }

  it('collapses rapid keystrokes into one enabled search after the debounce settles', () => {
    jest.useFakeTimers();
    renderHarness();
    openAddExistingDialog();

    typeSearch('ac');
    advance(100);
    typeSearch('acm');
    advance(100);
    typeSearch('acme');
    advance(299);
    expect(enabledSearchCalls).toEqual([]);

    advance(1);
    expect(enabledSearchCalls).toEqual(['acme']);
  });

  it('does not search for empty, whitespace-only, or single-character input', () => {
    jest.useFakeTimers();
    renderHarness();
    openAddExistingDialog();

    typeSearch('   ');
    advance(500);
    typeSearch('a');
    advance(500);
    expect(enabledSearchCalls).toEqual([]);
    expect(pageText()).toContain('Type at least 2 characters to search');

    typeSearch('  a  ');
    advance(500);
    expect(enabledSearchCalls).toEqual([]);
  });

  it('hides stale results and empty state while debouncing and below minimum length', () => {
    jest.useFakeTimers();
    searchResults = [{ id: childOrganizationId, name: 'Target Org' }];
    renderHarness();
    openAddExistingDialog();

    typeSearch('ac');
    advance(300);
    expect(enabledSearchCalls).toEqual(['ac']);
    expect(pageText()).toContain('Target Org');

    typeSearch('acm');
    expect(document.querySelector('[data-testid="loader"]')).not.toBeNull();
    expect(pageText()).not.toContain('Target Org');
    expect(pageText()).not.toContain('No matching organizations found.');

    searchResults = [];
    typeSearch('zz');
    expect(pageText()).not.toContain('No matching organizations found.');
    advance(300);
    expect(enabledSearchCalls).toEqual(['ac', 'zz']);
    expect(pageText()).toContain('No matching organizations found.');

    searchResults = [{ id: childOrganizationId, name: 'Stale Org' }];
    typeSearch('z');
    expect(pageText()).toContain('Type at least 2 characters to search');
    expect(pageText()).not.toContain('Stale Org');
    expect(pageText()).not.toContain('No matching organizations found.');
  });

  it('does not reset the debounce timer for whitespace-only changes', () => {
    jest.useFakeTimers();
    renderHarness();
    openAddExistingDialog();

    typeSearch('ac');
    advance(200);
    typeSearch('ac ');
    advance(100);
    expect(enabledSearchCalls).toEqual(['ac']);

    typeSearch('ac   ');
    advance(500);
    expect(enabledSearchCalls).toEqual(['ac']);
  });

  it('disables search when the dialog closes with a pending debounce timer', () => {
    jest.useFakeTimers();
    renderHarness();
    openAddExistingDialog();

    typeSearch('acme');
    advance(100);
    act(() => {
      latestDialogSetOpen?.(false);
    });
    advance(500);
    expect(enabledSearchCalls).toEqual([]);
  });

  it('disables search after selecting a child and ignores pending timers while closed', () => {
    jest.useFakeTimers();
    searchResults = [{ id: childOrganizationId, name: 'Target Org' }];
    renderHarness();
    openAddExistingDialog();

    typeSearch('ac');
    advance(300);
    expect(enabledSearchCalls).toEqual(['ac']);

    const resultButton = [...document.querySelectorAll('button')].find(button =>
      (button.textContent ?? '').includes('Target Org')
    );
    expect(resultButton).toBeDefined();
    act(() => {
      resultButton?.click();
    });

    typeSearch('another');
    advance(500);
    expect(enabledSearchCalls).toEqual(['ac']);
  });
});
