import React, { act } from 'react';
import { createRequire } from 'node:module';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as SlackIntegrationDetailsModule from './SlackIntegrationDetails';

globalThis.React = React;

let mockInstallationData: unknown;
const mockModelSelectorCalls: Array<{ organizationId?: string; enabled?: boolean }> = [];
const mockComboboxProps: Array<{
  value?: string;
  onValueChange?: (value: string) => void;
}> = [];
const mockMutate = jest.fn();

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    slack: {
      getInstallation: { queryOptions: () => ({}), queryKey: () => [] },
      uninstallApp: { mutationOptions: () => ({}) },
      testConnection: { mutationOptions: () => ({}) },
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
  ModelCombobox: (props: { value?: string; onValueChange?: (value: string) => void }) => {
    mockComboboxProps.push(props);
    return React.createElement(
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
  Button: (props: { children?: React.ReactNode }) =>
    React.createElement('button', null, props.children),
}));

let SlackIntegrationDetails: typeof SlackIntegrationDetailsModule.SlackIntegrationDetails;

beforeAll(() => {
  const actual = jest.requireActual<typeof SlackIntegrationDetailsModule>(
    './SlackIntegrationDetails'
  );
  SlackIntegrationDetails = actual.SlackIntegrationDetails;
});

const activeInstallation = {
  installed: true,
  installation: {
    organizationId: 'synthetic-slack-workspace',
    teamName: 'Synthetic Workspace',
    status: 'active',
    suspendedAt: null,
    suspendedBy: null,
    scopes: ['chat:write'],
    missingScopes: [],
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

function renderCard(props: React.ComponentProps<typeof SlackIntegrationDetails>) {
  mockModelSelectorCalls.length = 0;
  return renderToStaticMarkup(React.createElement(SlackIntegrationDetails, props));
}

describe('SlackIntegrationDetails model selection state', () => {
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
            React.createElement(SlackIntegrationDetails, {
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

describe('SlackIntegrationDetails model catalog query gating', () => {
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

  test('renders the Suspended state when suspendedAt is set on an active row', () => {
    mockInstallationData = timestampSuspendedInstallation;
    const markup = renderCard({ organizationId: 'organization-id', canManage: true });

    expect(markup).toContain('Slack integration suspended');
    expect(markup).toContain('Suspended');
    expect(markup).not.toMatch(/>\s*Connected\s*</);
    expect(markup).not.toContain('Not Connected');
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
