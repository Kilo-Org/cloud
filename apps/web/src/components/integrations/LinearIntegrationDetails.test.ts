import React, { act } from 'react';
import { createRequire } from 'node:module';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as LinearIntegrationDetailsModule from './LinearIntegrationDetails';

// The jest transform compiles JSX with the classic runtime, and the card imports
// no React binding, so the global stands in for it exactly as in
// `PrStatus.test.ts` and `SubOrganizationSections.test.ts`.
globalThis.React = React;

let mockInstallationData: unknown;
const mockComboboxProps: Array<{
  disabled?: boolean;
  value?: string;
  onValueChange?: (value: string) => void;
}> = [];
const mockButtons: Array<{ children?: React.ReactNode }> = [];
const mockModelSelectorCalls: Array<{ organizationId?: string; enabled?: boolean }> = [];
const mockMutate = jest.fn();

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    linear: {
      getInstallation: { queryOptions: () => ({}), queryKey: () => [] },
      uninstallApp: { mutationOptions: () => ({}) },
      updateModel: { mutationOptions: () => ({}) },
      devRemoveDbRowOnly: { mutationOptions: () => ({}) },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mockInstallationData, isLoading: false, refetch: jest.fn() }),
  useMutation: () => ({ mutate: mockMutate, isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (organizationId: string | undefined, enabled?: boolean) => {
    mockModelSelectorCalls.push({ organizationId, enabled });
    return { data: { data: [] }, isLoading: false };
  },
}));
jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => jest.fn() }));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: (props: {
    disabled?: boolean;
    value?: string;
    onValueChange?: (value: string) => void;
  }) => {
    mockComboboxProps.push(props);
    const createElement = jest.requireActual<typeof React>('react').createElement;
    return createElement(
      'button',
      {
        'data-model-selector': 'true',
        onClick: () => props.onValueChange?.('synthetic/optimistic-selection'),
      },
      props.value
    );
  },
}));
jest.mock('@/components/ui/button', () => ({
  Button: (props: { children?: React.ReactNode }) => {
    mockButtons.push(props);
    return jest.requireActual<typeof React>('react').createElement('button', null, props.children);
  },
}));

// The mocks above must be registered before the card and its imports load, so
// the card is required here rather than imported.
let LinearIntegrationDetails: typeof LinearIntegrationDetailsModule.LinearIntegrationDetails;
let readOnlyNote: string;

beforeAll(() => {
  const actual = jest.requireActual<typeof LinearIntegrationDetailsModule>(
    './LinearIntegrationDetails'
  );
  LinearIntegrationDetails = actual.LinearIntegrationDetails;
  // The card renders this exact constant, so the assertion follows the copy
  // rather than restating it.
  readOnlyNote = actual.LINEAR_MANAGEMENT_REQUIRED_MESSAGE;
  expect(readOnlyNote).toMatch(/Only organization owners and admins/);
});

const activeInstallation = {
  installed: true,
  installation: {
    organizationId: 'synthetic-linear-workspace',
    workspaceName: 'Synthetic Workspace',
    status: 'active',
    suspendedAt: null,
    suspendedBy: null,
    scopes: ['read', 'write'],
    installedAt: '2026-01-01T00:00:00.000Z',
    modelSlug: 'synthetic/model',
  },
};

const suspendedInstallation = {
  ...activeInstallation,
  installed: false,
  installation: { ...activeInstallation.installation, status: 'suspended' },
};

const timestampSuspendedInstallation = {
  ...activeInstallation,
  installed: false,
  installation: {
    ...activeInstallation.installation,
    status: 'active',
    suspendedAt: '2026-06-25T18:00:00.000Z',
  },
};

const notConnectedInstallation = { installed: false, installation: null };

function renderCard(props: React.ComponentProps<typeof LinearIntegrationDetails>) {
  mockComboboxProps.length = 0;
  mockButtons.length = 0;
  mockModelSelectorCalls.length = 0;
  return renderToStaticMarkup(React.createElement(LinearIntegrationDetails, props));
}

/**
 * Renders every captured button's children, so a label is matched against what
 * the card actually asked the button to show rather than against class names.
 */
function rendersButtonLabel(label: string): boolean {
  return mockButtons.some(button =>
    renderToStaticMarkup(React.createElement(React.Fragment, null, button.children)).includes(label)
  );
}

describe('LinearIntegrationDetails organization authority', () => {
  beforeEach(() => {
    mockInstallationData = activeInstallation;
  });

  test('gives a viewer without authority a read-only organization card', () => {
    const markup = renderCard({ organizationId: 'organization-id', canManage: false });

    expect(markup).toContain(readOnlyNote);
    expect(rendersButtonLabel('Re-install')).toBe(false);
    expect(rendersButtonLabel('Disconnect')).toBe(false);
    expect(mockComboboxProps.at(-1)?.disabled).toBe(true);
  });

  // A caller that forgets the prop must still get the read-only view: the
  // default is the protection, so a case that omits the prop pins it.
  test('falls back to the read-only organization card when the prop is omitted', () => {
    const markup = renderCard({ organizationId: 'organization-id' });

    expect(markup).toContain(readOnlyNote);
    expect(rendersButtonLabel('Re-install')).toBe(false);
    expect(rendersButtonLabel('Disconnect')).toBe(false);
    expect(mockComboboxProps.at(-1)?.disabled).toBe(true);
  });

  test('withholds the connect action when the prop is omitted on an unconnected organization', () => {
    mockInstallationData = notConnectedInstallation;
    const markup = renderCard({ organizationId: 'organization-id' });

    expect(markup).toContain(readOnlyNote);
    expect(rendersButtonLabel('Connect Linear')).toBe(false);
  });

  test('keeps the controls for an authorized manager', () => {
    const markup = renderCard({ organizationId: 'organization-id', canManage: true });

    expect(markup).not.toContain(readOnlyNote);
    expect(rendersButtonLabel('Re-install')).toBe(true);
    expect(rendersButtonLabel('Disconnect')).toBe(true);
    expect(mockComboboxProps.at(-1)?.disabled).toBe(false);
  });

  test('states the suspension when suspendedAt is set on an active row', () => {
    mockInstallationData = timestampSuspendedInstallation;
    const markup = renderCard({ organizationId: 'organization-id', canManage: true });

    expect(markup).toContain('Linear integration suspended');
    expect(markup).toContain('Suspended');
    expect(markup).not.toMatch(/>\s*Connected\s*</);
    expect(rendersButtonLabel('Re-install Linear')).toBe(true);
  });

  test('states the suspension without offering the re-install action to a viewer', () => {
    mockInstallationData = suspendedInstallation;
    // The alert paragraph itself says "Re-install Linear to restore the
    // connection", so the action is identified by the button, not that phrase.
    const viewerMarkup = renderCard({ organizationId: 'organization-id', canManage: false });

    expect(viewerMarkup).toContain('Linear integration suspended');
    expect(viewerMarkup).toContain(readOnlyNote);
    expect(rendersButtonLabel('Re-install Linear')).toBe(false);

    const managerMarkup = renderCard({ organizationId: 'organization-id', canManage: true });

    expect(managerMarkup).toContain('Linear integration suspended');
    expect(rendersButtonLabel('Re-install Linear')).toBe(true);
  });

  test('withholds the connect action from a viewer while keeping the explanation', () => {
    mockInstallationData = notConnectedInstallation;
    const viewerMarkup = renderCard({ organizationId: 'organization-id', canManage: false });

    expect(viewerMarkup).toContain('Connect Linear to have Kilo respond');
    expect(viewerMarkup).toContain(readOnlyNote);
    expect(rendersButtonLabel('Connect Linear')).toBe(false);

    const managerMarkup = renderCard({ organizationId: 'organization-id', canManage: true });

    expect(rendersButtonLabel('Connect Linear')).toBe(true);
    expect(managerMarkup).not.toContain(readOnlyNote);
  });

  test('keeps every control on a personal connection that takes no authority prop', () => {
    const markup = renderCard({});

    expect(markup).not.toContain(readOnlyNote);
    expect(rendersButtonLabel('Re-install')).toBe(true);
    expect(rendersButtonLabel('Disconnect')).toBe(true);
    expect(mockComboboxProps.at(-1)?.disabled).toBe(false);
  });

  test('lets a personal connection start from the connect action', () => {
    mockInstallationData = notConnectedInstallation;
    const markup = renderCard({});

    expect(markup).not.toContain(readOnlyNote);
    expect(rendersButtonLabel('Connect Linear')).toBe(true);
  });
});

describe('LinearIntegrationDetails model selection state', () => {
  beforeEach(() => {
    mockMutate.mockReset();
  });

  test('renders the saved server model synchronously and reflects a cleared modelSlug', () => {
    mockInstallationData = activeInstallation;
    renderCard({ organizationId: 'organization-id', canManage: true });
    expect(mockComboboxProps.at(-1)?.value).toBe('synthetic/model');

    mockInstallationData = {
      ...activeInstallation,
      installation: { ...activeInstallation.installation, modelSlug: null },
    };
    renderCard({ organizationId: 'organization-id', canManage: true });
    expect(mockComboboxProps.at(-1)?.value).toBe('');
  });

  test('keeps the server model displayed when the update mutation fails', () => {
    mockInstallationData = activeInstallation;
    mockMutate.mockImplementation(
      (_input: unknown, options?: { onError?: (error: Error) => void }) => {
        options?.onError?.(new Error('synthetic update failure'));
      }
    );
    const dom = installInteractiveDom();
    try {
      const root = createRoot(dom.container);
      try {
        act(() => {
          root.render(
            React.createElement(LinearIntegrationDetails, {
              organizationId: 'organization-id',
              canManage: true,
            })
          );
        });
        const selector = dom.container.querySelector<HTMLButtonElement>('[data-model-selector]');
        expect(selector?.textContent).toBe('synthetic/model');

        act(() => selector?.click());

        expect(mockMutate).toHaveBeenCalledTimes(1);
        expect(selector?.textContent).toBe('synthetic/model');
      } finally {
        act(() => root.unmount());
      }
    } finally {
      dom.cleanup();
    }
  });
});

describe('LinearIntegrationDetails model catalog query gating', () => {
  test('enables the catalog when an installation renders the model picker', () => {
    mockInstallationData = activeInstallation;
    renderCard({ organizationId: 'organization-id' });

    expect(mockModelSelectorCalls).toEqual([{ organizationId: 'organization-id', enabled: true }]);
  });

  test('enables the catalog for a suspended installation that still renders the picker', () => {
    mockInstallationData = suspendedInstallation;
    renderCard({ organizationId: 'organization-id' });

    expect(mockModelSelectorCalls).toEqual([{ organizationId: 'organization-id', enabled: true }]);
  });

  test('skips the catalog while installation status is loading or disconnected', () => {
    mockInstallationData = undefined;
    renderCard({ organizationId: 'organization-id' });
    expect(mockModelSelectorCalls.at(-1)?.enabled).toBe(false);

    mockInstallationData = notConnectedInstallation;
    renderCard({ organizationId: 'organization-id' });
    expect(mockModelSelectorCalls.at(-1)?.enabled).toBe(false);
  });
});

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: Record<string, unknown> & {
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
    };
    document: Document;
  };
};

function installInteractiveDom() {
  const requireFromHere = createRequire(__filename);
  const { window, document } = (requireFromHere('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}
