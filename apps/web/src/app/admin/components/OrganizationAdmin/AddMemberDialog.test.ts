import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { AddMemberDialog as AddMemberDialogComponent } from './AddMemberDialog';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const searchCalls: string[] = [];
let latestInputProps: {
  value?: string;
  onChange?: (event: { target: { value: string } }) => void;
} = {};
let latestButtons: { props: { children?: React.ReactNode; onClick?: () => void } }[] = [];
let latestSetOpen: ((open: boolean) => void) | undefined;

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({
    data: {
      parent_organization_id: null,
      members: [],
    },
    isLoading: false,
  }),
}));

jest.mock('@/app/admin/api/organizations/hooks', () => ({
  useAddMember: () => ({ mutate: jest.fn(), isPending: false }),
  useSearchParentMembers: () => ({ data: { users: [] }, isFetching: false }),
}));

jest.mock('@/app/admin/api/users/hooks', () => ({
  useSearchUsers: (searchTerm: string) => {
    searchCalls.push(searchTerm);
    return { data: { users: [] }, isFetching: false };
  },
}));

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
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

jest.mock('@/components/ui/button', () => ({
  Button: (props: { children?: React.ReactNode; onClick?: () => void }) => {
    latestButtons.push({ props });
    return createElement('button', { onClick: props.onClick }, props.children);
  },
}));

jest.mock('@/components/ui/input', () => ({
  Input: (props: { value?: string; onChange?: (event: { target: { value: string } }) => void }) => {
    latestInputProps = props;
    return null;
  },
}));

jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
}));

jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  SelectContent: () => null,
  SelectItem: () => null,
  SelectTrigger: () => null,
  SelectValue: () => null,
}));

jest.mock('lucide-react', () => ({
  Loader2: () => null,
  Search: () => null,
}));

jest.mock('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}));

let AddMemberDialog: typeof AddMemberDialogComponent;

beforeAll(async () => {
  ({ AddMemberDialog } = await import('./AddMemberDialog'));
});

describe('AddMemberDialog', () => {
  let root: Root;
  let cleanup: () => void;

  beforeEach(async () => {
    searchCalls.length = 0;
    latestInputProps = {};
    latestButtons = [];
    latestSetOpen = undefined;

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

  function Harness() {
    const [open, setOpen] = React.useState(true);
    latestSetOpen = setOpen;
    return createElement(AddMemberDialog, {
      open,
      onOpenChange: setOpen,
      organizationId: '00000000-0000-4000-8000-000000000001',
      onMemberAdded: () => {},
    });
  }

  function renderHarness() {
    act(() => {
      root.render(createElement(Harness));
    });
  }

  it('cancels a pending debounce timer when closed and does not restore the stale query on reopen', () => {
    jest.useFakeTimers();
    renderHarness();
    expect(searchCalls.at(-1)).toBe('');

    act(() => {
      latestInputProps.onChange?.({ target: { value: 'alice@example.com' } });
    });

    act(() => {
      jest.advanceTimersByTime(100);
    });

    const cancelButton = latestButtons.find(button => button.props.children === 'Cancel');
    expect(cancelButton).toBeDefined();
    act(() => {
      cancelButton?.props.onClick?.();
    });
    expect(searchCalls.at(-1)).toBe('');

    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(searchCalls.at(-1)).toBe('');

    act(() => {
      latestSetOpen?.(true);
    });
    expect(searchCalls.at(-1)).toBe('');
    expect(searchCalls).not.toContain('alice@example.com');
  });

  it('does not search for a debounced term while the dialog is closed', () => {
    jest.useFakeTimers();
    renderHarness();

    act(() => {
      latestInputProps.onChange?.({ target: { value: 'bob@example.com' } });
    });
    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(searchCalls.at(-1)).toBe('bob@example.com');

    act(() => {
      latestSetOpen?.(false);
    });
    expect(searchCalls.at(-1)).toBe('');
  });
});
