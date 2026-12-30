import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  DataCollection,
  DataCollectionSelect as DataCollectionSelectComponent,
  OrganizationDataCollectionCard as OrganizationDataCollectionCardComponent,
} from './OrganizationDataCollectionCard';

type SelectProps = {
  value?: string;
  onValueChange?: (key: string) => void | Promise<void>;
  disabled?: boolean;
};

const mockMutateAsync = jest.fn<(input: unknown) => Promise<void>>();
let mockIsPending = false;
let mockSelectProps: SelectProps | undefined;
let mockSelectDisabled = false;
let mockWithMembersArgs: unknown[] | undefined;
let mockWithMembersState: {
  data?: { settings?: { data_collection?: DataCollection } };
  isLoading: boolean;
} = { data: undefined, isLoading: true };
let mockReadOnlyArgs: unknown[] | undefined;
let mockReadOnlyValue = false;

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => {
    mockWithMembersArgs = args;
    return mockWithMembersState;
  },
  useUpdateOrganizationDataCollection: () => ({
    isPending: mockIsPending,
    mutateAsync: mockMutateAsync,
  }),
}));
jest.mock('@/lib/organizations/use-organization-read-only', () => ({
  useOrganizationReadOnly: (...args: unknown[]) => {
    mockReadOnlyArgs = args;
    return mockReadOnlyValue;
  },
}));
jest.mock('./OrganizationContext', () => ({ useUserOrganizationRole: () => 'owner' }));
jest.mock('@/components/ui/select', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    Select: (props: SelectProps & { children?: React.ReactNode }) => {
      mockSelectProps = props;
      mockSelectDisabled = Boolean(props.disabled);
      return ReactActual.createElement('div', null, props.children);
    },
    SelectTrigger: (props: { children?: React.ReactNode } & Record<string, unknown>) =>
      ReactActual.createElement(
        'button',
        { ...props, disabled: mockSelectDisabled },
        props.children
      ),
    SelectValue: (props: { children?: React.ReactNode }) =>
      ReactActual.createElement('span', null, props.children),
    // Radix Select does not render its closed popup content during SSR.
    SelectContent: () => null,
    SelectItem: (props: { children?: React.ReactNode }) =>
      ReactActual.createElement('div', null, props.children),
  };
});
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const previousReact = Reflect.get(globalThis, 'React');
let DataCollectionSelect: typeof DataCollectionSelectComponent;
let OrganizationDataCollectionCard: typeof OrganizationDataCollectionCardComponent;
let toastSuccess: jest.Mock;
let toastError: jest.Mock;
let mounted: { root: Root; cleanup: () => void } | undefined;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ DataCollectionSelect, OrganizationDataCollectionCard } =
    await import('./OrganizationDataCollectionCard'));
  const { toast } = await import('sonner');
  toastSuccess = toast.success as unknown as jest.Mock;
  toastError = toast.error as unknown as jest.Mock;
});

afterEach(() => {
  if (mounted) {
    const { root, cleanup } = mounted;
    mounted = undefined;
    act(() => root.unmount());
    cleanup();
  }
  mockMutateAsync.mockReset();
  mockMutateAsync.mockResolvedValue(undefined);
  mockIsPending = false;
  mockSelectProps = undefined;
  mockSelectDisabled = false;
  mockWithMembersArgs = undefined;
  mockWithMembersState = { data: undefined, isLoading: true };
  mockReadOnlyArgs = undefined;
  mockReadOnlyValue = false;
  toastSuccess.mockReset();
  toastError.mockReset();
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

function render(value: DataCollection, disabled = false) {
  mockSelectProps = undefined;
  return renderToStaticMarkup(
    createElement(DataCollectionSelect, { id: 'policy', organizationId: 'org', value, disabled })
  );
}

function getSelectProps(): SelectProps {
  if (!mockSelectProps) throw new Error('Select was not rendered');
  return mockSelectProps;
}

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function mountCard(props: React.ComponentProps<typeof OrganizationDataCollectionCardComponent>) {
  const dom = installDom();
  const root = createRoot(dom.container);
  mounted = { root, cleanup: dom.cleanup };
  act(() => {
    root.render(createElement(OrganizationDataCollectionCard, props));
  });
  return dom.container;
}

const STORED_OPTIONS = [
  [null, 'default', 'Kilo default', ['Allow data collection', 'Deny data collection']],
  ['allow', 'allow', 'Allow data collection', ['Kilo default', 'Deny data collection']],
  ['deny', 'deny', 'Deny data collection', ['Kilo default', 'Allow data collection']],
] as const;

describe('DataCollectionSelect', () => {
  it.each(STORED_OPTIONS)('shows a stored %s as "%s"', (value, key, label, hiddenLabels) => {
    const markup = render(value);
    expect(getSelectProps().value).toBe(key);
    expect(markup).toContain(label);
    for (const hidden of hiddenLabels) {
      expect(markup).not.toContain(hidden);
    }
  });

  it('disables the control for readers who cannot edit', () => {
    expect(render('deny', true)).toContain('disabled=""');
    expect(render('deny')).not.toContain('disabled=""');
  });

  it('disables the control while the update mutation is pending', () => {
    mockIsPending = true;
    const markup = render('allow', false);
    expect(getSelectProps().disabled).toBe(true);
    expect(markup).toContain('disabled=""');
  });

  it.each([
    ['default', null],
    ['allow', 'allow'],
    ['deny', 'deny'],
  ] as const)('maps selecting "%s" to %j and updates the organization', async (key, expected) => {
    render(key === 'default' ? 'allow' : null);
    await getSelectProps().onValueChange?.(key);
    expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockMutateAsync).toHaveBeenCalledWith({
      organizationId: 'org',
      dataCollection: expected,
    });
  });

  it.each([
    [null, 'default'],
    ['allow', 'allow'],
    ['deny', 'deny'],
  ] as const)('ignores selecting an unchanged option for value %j', async (value, key) => {
    render(value);
    await getSelectProps().onValueChange?.(key);
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('ignores unknown option keys', async () => {
    render('allow');
    await getSelectProps().onValueChange?.('unknown');
    expect(mockMutateAsync).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('shows a success toast when the update resolves', async () => {
    render('allow');
    await getSelectProps().onValueChange?.('deny');
    expect(toastSuccess).toHaveBeenCalledWith('Data collection policy updated successfully');
    expect(toastError).not.toHaveBeenCalled();
  });

  it('shows the error message when the update rejects with an Error', async () => {
    mockMutateAsync.mockRejectedValue(new Error('Permission denied'));
    render('allow');
    await getSelectProps().onValueChange?.('deny');
    expect(toastError).toHaveBeenCalledWith('Permission denied');
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('shows a fallback error toast when the update rejects with a non-Error value', async () => {
    mockMutateAsync.mockRejectedValue('unexpected');
    render('allow');
    await getSelectProps().onValueChange?.('deny');
    expect(toastError).toHaveBeenCalledWith('Failed to update data collection policy');
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});

describe('OrganizationDataCollectionCard', () => {
  it('uses server-loaded values without enabling either client query', () => {
    mockWithMembersState = { data: undefined, isLoading: true };
    mockReadOnlyValue = true;

    const markup = renderToStaticMarkup(
      createElement(OrganizationDataCollectionCard, {
        organizationId: 'org',
        initialDataCollection: null,
        initialReadOnly: false,
      })
    );

    expect(mockWithMembersArgs).toEqual(['org', { enabled: false }]);
    expect(mockReadOnlyArgs).toEqual(['org', { enabled: false }]);
    expect(markup).toContain('Kilo default');
    expect(markup).not.toContain('Loading data collection settings');
  });

  it('keeps both client queries enabled when server-loaded values are omitted', () => {
    renderToStaticMarkup(createElement(OrganizationDataCollectionCard, { organizationId: 'org' }));

    expect(mockWithMembersArgs).toEqual(['org', { enabled: true }]);
    expect(mockReadOnlyArgs).toEqual(['org', { enabled: true }]);
  });

  it('updates the displayed policy after a successful mutation with server-loaded data', async () => {
    mockMutateAsync.mockResolvedValue(undefined);
    const container = mountCard({
      organizationId: 'org',
      initialDataCollection: 'allow',
      initialReadOnly: false,
    });
    expect(getSelectProps().value).toBe('allow');

    await act(async () => {
      await getSelectProps().onValueChange?.('deny');
    });

    expect(mockMutateAsync).toHaveBeenCalledWith({
      organizationId: 'org',
      dataCollection: 'deny',
    });
    expect(getSelectProps().value).toBe('deny');
    expect(container.textContent).toContain('Deny data collection');
  });

  it('discards an optimistic policy when the server-loaded prop refreshes', async () => {
    mockMutateAsync.mockResolvedValue(undefined);
    const container = mountCard({
      organizationId: 'org',
      initialDataCollection: 'allow',
      initialReadOnly: false,
    });

    await act(async () => {
      await getSelectProps().onValueChange?.('deny');
    });
    expect(getSelectProps().value).toBe('deny');

    act(() => {
      mounted!.root.render(
        createElement(OrganizationDataCollectionCard, {
          organizationId: 'org',
          initialDataCollection: null,
          initialReadOnly: false,
        })
      );
    });

    expect(getSelectProps().value).toBe('default');
    expect(container.textContent).toContain('Kilo default');
  });

  it('does not resurrect an optimistic policy when the server-loaded prop returns to its old value', async () => {
    mockMutateAsync.mockResolvedValue(undefined);
    const container = mountCard({
      organizationId: 'org',
      initialDataCollection: 'allow',
      initialReadOnly: false,
    });

    await act(async () => {
      await getSelectProps().onValueChange?.('deny');
    });
    expect(getSelectProps().value).toBe('deny');

    act(() => {
      mounted!.root.render(
        createElement(OrganizationDataCollectionCard, {
          organizationId: 'org',
          initialDataCollection: null,
          initialReadOnly: false,
        })
      );
    });
    act(() => {
      mounted!.root.render(
        createElement(OrganizationDataCollectionCard, {
          organizationId: 'org',
          initialDataCollection: 'allow',
          initialReadOnly: false,
        })
      );
    });

    expect(getSelectProps().value).toBe('allow');
    expect(container.textContent).toContain('Allow data collection');
  });

  it('does not resurrect an optimistic policy when switching back to the previous organization', async () => {
    mockMutateAsync.mockResolvedValue(undefined);
    const container = mountCard({
      organizationId: 'org-a',
      initialDataCollection: 'allow',
      initialReadOnly: false,
    });

    await act(async () => {
      await getSelectProps().onValueChange?.('deny');
    });
    act(() => {
      mounted!.root.render(
        createElement(OrganizationDataCollectionCard, {
          organizationId: 'org-b',
          initialDataCollection: 'allow',
          initialReadOnly: false,
        })
      );
    });
    act(() => {
      mounted!.root.render(
        createElement(OrganizationDataCollectionCard, {
          organizationId: 'org-a',
          initialDataCollection: 'allow',
          initialReadOnly: false,
        })
      );
    });

    expect(getSelectProps().value).toBe('allow');
    expect(container.textContent).toContain('Allow data collection');
  });

  it('discards an optimistic policy when the organization changes', async () => {
    mockMutateAsync.mockResolvedValue(undefined);
    const container = mountCard({
      organizationId: 'org-a',
      initialDataCollection: 'allow',
      initialReadOnly: false,
    });

    await act(async () => {
      await getSelectProps().onValueChange?.('deny');
    });
    expect(getSelectProps().value).toBe('deny');

    act(() => {
      mounted!.root.render(
        createElement(OrganizationDataCollectionCard, {
          organizationId: 'org-b',
          initialDataCollection: 'allow',
          initialReadOnly: false,
        })
      );
    });

    expect(getSelectProps().value).toBe('allow');
    expect(container.textContent).toContain('Allow data collection');
  });

  it('keeps the displayed policy unchanged when the mutation fails', async () => {
    mockMutateAsync.mockRejectedValue(new Error('Permission denied'));
    const container = mountCard({
      organizationId: 'org',
      initialDataCollection: 'allow',
      initialReadOnly: false,
    });

    await act(async () => {
      await getSelectProps().onValueChange?.('deny');
    });

    expect(getSelectProps().value).toBe('allow');
    expect(container.textContent).toContain('Allow data collection');
    expect(toastError).toHaveBeenCalledWith('Permission denied');
  });
});
