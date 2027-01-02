import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

type MutationOptions = { onSuccess?: () => unknown };

const mockUseQuery = jest.fn();
const mockUseMutation = jest.fn((_options?: MutationOptions) => ({
  isPending: false,
  mutateAsync: jest.fn(async () => {}),
}));
const mockUseQueryClient = jest.fn(() => ({ invalidateQueries: jest.fn() }));
const mockToastSuccess = jest.fn();

jest.mock('sonner', () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: jest.fn(),
  },
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => mockUseQuery(options),
  useMutation: (options: MutationOptions) => mockUseMutation(options),
  useQueryClient: () => mockUseQueryClient(),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      groups: {
        adminPermissionPolicy: {
          pathKey: () => ['list'],
          list: { queryOptions: () => ({ queryKey: ['list'], __name: 'list' }) },
          get: {
            queryOptions: ({ policyId }: { policyId: string }) => ({
              queryKey: ['get', policyId],
              __name: 'get',
            }),
          },
          create: { mutationOptions: (options: unknown) => options },
          update: { mutationOptions: (options: unknown) => options },
        },
      },
    },
  }),
}));

import type {
  NamedPolicyDraftEditorPanel as NamedPolicyDraftEditorPanelComponent,
  NamedPolicyEditorPanel as NamedPolicyEditorPanelComponent,
} from './NamedPolicyPanels';

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireHere = createRequire(__filename);
const linkedom = (() => {
  try {
    return requireHere('linkedom') as LinkedomModule;
  } catch {
    return requireHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }
})();

let NamedPolicyEditorPanel: typeof NamedPolicyEditorPanelComponent;
let NamedPolicyDraftEditorPanel: typeof NamedPolicyDraftEditorPanelComponent;
const originalReact = Object.getOwnPropertyDescriptor(globalThis, 'React');
let mutationError: Error | null = null;
let mutates: jest.Mock[] = [];
let mounted: { root?: Root; cleanup: () => void } | undefined;

beforeAll(async () => {
  Object.defineProperty(globalThis, 'React', {
    configurable: true,
    writable: true,
    value: { createElement },
  });
  ({ NamedPolicyEditorPanel, NamedPolicyDraftEditorPanel } = await import('./NamedPolicyPanels'));
});

afterAll(() => {
  if (originalReact) Object.defineProperty(globalThis, 'React', originalReact);
  else Reflect.deleteProperty(globalThis, 'React');
});

beforeEach(() => {
  jest.clearAllMocks();
  mockToastSuccess.mockClear();
  mutationError = null;
  mutates = [];
  mockUseQuery.mockReset();
  mockUseMutation.mockReset();
  mockUseMutation.mockImplementation((options?: MutationOptions) => {
    const mutateAsync = jest.fn(async () => {
      if (mutationError) throw mutationError;
      await options?.onSuccess?.();
    });
    mutates.push(mutateAsync);
    return { isPending: false, mutateAsync };
  });
  mockUseQueryClient.mockReturnValue({ invalidateQueries: jest.fn() });
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

function installDom() {
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  if (!window.HTMLInputElement.prototype.select) {
    window.HTMLInputElement.prototype.select = () => {};
  }
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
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
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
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

function button(container: HTMLElement, label: string) {
  const result = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === label
  );
  if (!result) throw new Error(`Button missing: ${label}`);
  return result;
}

async function clickAndFlush(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new Event('click', { bubbles: true }));
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
}

describe('NamedPolicyPanels supported clients notice', () => {
  const policy = {
    id: 'policy-id',
    kind: 'client_configuration',
    name: 'Client configuration',
    schema_version: 2,
    compatible: true,
    document: {},
    restrict_to_organization: false,
  };
  const editorResponse = (managed: boolean, extra: Record<string, unknown> = {}) => ({
    data: {
      managed,
      activeSchemaVersion: 2,
      organizationLocksEnabled: false,
      writesEnabled: true,
      ...extra,
    },
  });

  it('shows the notice while creating a policy for a managed organization', () => {
    mockUseQuery.mockReturnValue(editorResponse(true, { policies: [] }));
    const html = renderToStaticMarkup(
      createElement(NamedPolicyEditorPanel, {
        organizationId: 'organization-id',
        policyId: null,
        defaultKind: 'client_configuration',
        onClose: jest.fn(),
      })
    );

    expect(html).toContain('aria-label="Supported clients"');
    expect(html).toContain('Kilo Code for VS Code');
    expect(html).toContain('7.11.3+');
    expect(html).toContain('Kilo for JetBrains');
    expect(html).toContain('7.2.1-rc.27+');
    expect(html).toContain('bundled Core 7.11.3');
    expect(html).toContain('Cloud Agents are not supported yet.');
  });

  it('shows the notice while editing a policy for a managed organization', () => {
    mockUseQuery.mockReturnValue(
      editorResponse(true, {
        policy: {
          ...policy,
          name: 'Client configuration',
        },
      })
    );
    const html = renderToStaticMarkup(
      createElement(NamedPolicyEditorPanel, {
        organizationId: 'organization-id',
        policyId: 'policy-id',
        defaultKind: 'client_configuration',
        onClose: jest.fn(),
      })
    );

    expect(html).toContain('aria-label="Supported clients"');
    expect(html).toContain('Cloud Agents are not supported yet.');
  });

  it('shows the notice while authoring a policy draft for a managed organization', () => {
    mockUseQuery.mockReturnValue(editorResponse(true, { policy }));
    const html = renderToStaticMarkup(
      createElement(NamedPolicyDraftEditorPanel, {
        organizationId: 'organization-id',
        policyId: 'policy-id',
        onApply: jest.fn(),
        onClose: jest.fn(),
      })
    );

    expect(html).toContain('aria-label="Supported clients"');
    expect(html).toContain('Kilo for JetBrains');
  });

  it('hides the notice while authoring for an unmanaged organization', () => {
    mockUseQuery.mockReturnValue(editorResponse(false, { policies: [], policy }));
    const createHtml = renderToStaticMarkup(
      createElement(NamedPolicyEditorPanel, {
        organizationId: 'organization-id',
        policyId: null,
        defaultKind: 'client_configuration',
        onClose: jest.fn(),
      })
    );
    const editHtml = renderToStaticMarkup(
      createElement(NamedPolicyEditorPanel, {
        organizationId: 'organization-id',
        policyId: 'policy-id',
        defaultKind: 'client_configuration',
        onClose: jest.fn(),
      })
    );

    expect(createHtml).not.toContain('Supported clients');
    expect(editHtml).not.toContain('Supported clients');
  });
});

describe('NamedPolicyEditorPanel invalid policy message', () => {
  const renderPanel = () =>
    renderToStaticMarkup(
      createElement(NamedPolicyEditorPanel, {
        organizationId: 'organization-id',
        policyId: 'policy-id',
        defaultKind: 'agent_permissions',
        onClose: jest.fn(),
      })
    );
  const get = (policy: Record<string, unknown>) => ({
    data: {
      activeSchemaVersion: 2,
      organizationLocksEnabled: false,
      writesEnabled: true,
      policy,
    },
  });

  it('fetches a single policy through get when editing', () => {
    mockUseQuery.mockReturnValue(
      get({
        id: 'policy-id',
        kind: 'client_configuration',
        name: 'Fetched policy',
        schema_version: 2,
        compatible: true,
        document: { disable_telemetry: true },
        restrict_to_organization: false,
      })
    );
    const html = renderPanel();
    expect(html).toContain('Fetched policy');
    const queries = mockUseQuery.mock.calls.map(([options]) => options as { __name?: string });
    expect(queries.some(options => options.__name === 'get')).toBe(true);
    expect(queries.some(options => options.__name === 'list')).toBe(true);
    expect(
      queries.find(options => options.__name === 'list' && 'enabled' in options) as {
        enabled?: boolean;
      }
    ).toMatchObject({ enabled: false });
  });

  it('does not say an invalid active-schema document is incompatible with the active schema', () => {
    mockUseQuery.mockReturnValue(get({ id: 'policy-id', schema_version: 2, compatible: false }));
    const html = renderPanel();
    expect(html).toContain(
      'This schema 2 policy cannot be edited because its document is invalid.'
    );
    expect(html).not.toContain('cannot be edited while schema 2 is active');
  });

  it('keeps the schema mismatch message for inactive schema records', () => {
    mockUseQuery.mockReturnValue(get({ id: 'policy-id', schema_version: 1, compatible: false }));
    const html = renderPanel();
    expect(html).toContain('This schema 1 policy cannot be edited while schema 2 is active.');
  });
});

describe('NamedPolicyEditorPanel save invalidation', () => {
  const existingPolicy = {
    id: 'policy-id',
    kind: 'client_configuration',
    name: 'Client configuration',
    schema_version: 2,
    compatible: true,
    document: {},
    restrict_to_organization: false,
  };

  function mountPanel({
    policyId,
    policies,
    onClose,
  }: {
    policyId: string | null;
    policies: unknown[];
    onClose: () => void;
  }) {
    mockUseQuery.mockReturnValue(
      policyId
        ? {
            data: {
              activeSchemaVersion: 2,
              organizationLocksEnabled: false,
              writesEnabled: true,
              policyRevision: 3,
              policy: policies.find(policy => (policy as { id?: string }).id === policyId),
            },
          }
        : {
            data: {
              activeSchemaVersion: 2,
              organizationLocksEnabled: false,
              writesEnabled: true,
              policies,
            },
          }
    );
    const dom = installDom();
    const entry: { root?: Root; cleanup: () => void } = {
      cleanup: () => {
        if (entry.root) act(() => entry.root?.unmount());
        dom.cleanup();
      },
    };
    mounted = entry;
    act(() => {
      entry.root = createRoot(dom.container);
      entry.root.render(
        createElement(NamedPolicyEditorPanel, {
          organizationId: 'organization-id',
          policyId,
          defaultKind: 'client_configuration',
          onClose,
        })
      );
    });
    return dom.container;
  }

  it('toasts and closes while list invalidation is pending for update saves', async () => {
    const invalidateQueries = jest.fn((_options?: unknown) => new Promise<void>(() => {}));
    mockUseQueryClient.mockReturnValue({ invalidateQueries });
    const onClose = jest.fn();
    const container = mountPanel({
      policyId: 'policy-id',
      policies: [existingPolicy],
      onClose,
    });

    await clickAndFlush(button(container, 'Save changes'));

    expect(mutates).toHaveLength(2);
    expect(mutates[1]).toHaveBeenCalledWith({
      organizationId: 'organization-id',
      policyId: 'policy-id',
      name: 'Client configuration',
      document: {},
      expectedPolicyRevision: 3,
    });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['list'] });
    expect(mockToastSuccess).toHaveBeenCalledWith('Policy saved.');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('toasts and closes while list invalidation is pending for create saves', async () => {
    const invalidateQueries = jest.fn((_options?: unknown) => new Promise<void>(() => {}));
    mockUseQueryClient.mockReturnValue({ invalidateQueries });
    const onClose = jest.fn();
    const container = mountPanel({ policyId: null, policies: [], onClose });

    await clickAndFlush(button(container, 'Create policy'));

    expect(mutates).toHaveLength(2);
    expect(mutates[0]).toHaveBeenCalledWith({
      organizationId: 'organization-id',
      kind: 'client_configuration',
      name: 'Client configuration',
      document: {},
    });
    expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['list'] });
    expect(mockToastSuccess).toHaveBeenCalledWith('Policy saved.');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('submits the revision captured when the editor opened after a background refresh', async () => {
    let policyRevision = 3;
    mockUseQuery.mockImplementation(() => ({
      data: {
        activeSchemaVersion: 2,
        organizationLocksEnabled: false,
        writesEnabled: true,
        policyRevision,
        policy: existingPolicy,
      },
    }));
    const dom = installDom();
    const entry: { root?: Root; cleanup: () => void } = {
      cleanup: () => {
        if (entry.root) act(() => entry.root?.unmount());
        dom.cleanup();
      },
    };
    mounted = entry;
    const onClose = jest.fn();
    const props = {
      organizationId: 'organization-id',
      policyId: 'policy-id',
      defaultKind: 'client_configuration' as const,
      onClose,
    };
    act(() => {
      entry.root = createRoot(dom.container);
      entry.root.render(createElement(NamedPolicyEditorPanel, { ...props }));
    });
    const queriesBeforeRefresh = mockUseQuery.mock.calls.length;
    policyRevision = 4;
    act(() => {
      entry.root?.render(createElement(NamedPolicyEditorPanel, { ...props }));
    });
    expect(mockUseQuery.mock.calls.length).toBeGreaterThan(queriesBeforeRefresh);

    await clickAndFlush(button(dom.container, 'Save changes'));

    expect(mutates[mutates.length - 1]).toHaveBeenCalledWith({
      organizationId: 'organization-id',
      policyId: 'policy-id',
      name: 'Client configuration',
      document: {},
      expectedPolicyRevision: 3,
    });
  });

  it('passes the revision captured by the draft editor through apply after a background refresh', async () => {
    let policyRevision = 3;
    mockUseQuery.mockImplementation((options: unknown) => {
      if ((options as { __name?: string }).__name === 'get') {
        return {
          data: {
            activeSchemaVersion: 2,
            organizationLocksEnabled: false,
            writesEnabled: true,
            policyRevision,
            policy: existingPolicy,
          },
        };
      }
      return {
        data: {
          managed: false,
          activeSchemaVersion: 2,
          organizationLocksEnabled: false,
          writesEnabled: true,
          policyRevision,
          policies: [existingPolicy],
        },
      };
    });
    const dom = installDom();
    const entry: { root?: Root; cleanup: () => void } = {
      cleanup: () => {
        if (entry.root) act(() => entry.root?.unmount());
        dom.cleanup();
      },
    };
    mounted = entry;
    const onApply = jest.fn();
    const onClose = jest.fn();
    const props = {
      organizationId: 'organization-id',
      policyId: 'policy-id',
      onApply,
      onClose,
    };
    act(() => {
      entry.root = createRoot(dom.container);
      entry.root.render(createElement(NamedPolicyDraftEditorPanel, { ...props }));
    });
    const queriesBeforeRefresh = mockUseQuery.mock.calls.length;
    policyRevision = 4;
    act(() => {
      entry.root?.render(createElement(NamedPolicyDraftEditorPanel, { ...props }));
    });
    expect(mockUseQuery.mock.calls.length).toBeGreaterThan(queriesBeforeRefresh);

    await clickAndFlush(button(dom.container, 'Apply'));

    expect(onApply).toHaveBeenCalledWith(
      {
        kind: 'client_configuration',
        name: 'Client configuration',
        schema_version: 2,
        document: {},
      },
      3
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('passes the stored draft revision through apply when reopening a local draft', async () => {
    mockUseQuery.mockReturnValue({
      data: {
        managed: false,
        activeSchemaVersion: 2,
        organizationLocksEnabled: false,
        writesEnabled: true,
        policyRevision: 4,
        policies: [existingPolicy],
      },
    });
    const dom = installDom();
    const entry: { root?: Root; cleanup: () => void } = {
      cleanup: () => {
        if (entry.root) act(() => entry.root?.unmount());
        dom.cleanup();
      },
    };
    mounted = entry;
    const onApply = jest.fn();
    const onClose = jest.fn();
    const props = {
      organizationId: 'organization-id',
      policyId: 'policy-id',
      policy: {
        ...existingPolicy,
        kind: 'client_configuration' as const,
        schema_version: 2 as const,
        expectedPolicyRevision: 3,
      },
      onApply,
      onClose,
    };
    act(() => {
      entry.root = createRoot(dom.container);
      entry.root.render(createElement(NamedPolicyDraftEditorPanel, props));
    });

    await clickAndFlush(button(dom.container, 'Apply'));

    expect(onApply).toHaveBeenCalledWith(
      {
        kind: 'client_configuration',
        name: 'Client configuration',
        schema_version: 2,
        document: {},
      },
      3
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('surfaces a conflict error without toasting, closing, or invalidating', async () => {
    const conflict = Object.assign(
      new Error('This policy was updated since you opened it. Reload and try again.'),
      { code: 'CONFLICT' }
    );
    mutationError = conflict;
    const invalidateQueries = jest.fn();
    mockUseQueryClient.mockReturnValue({ invalidateQueries });
    const onClose = jest.fn();
    const container = mountPanel({
      policyId: 'policy-id',
      policies: [existingPolicy],
      onClose,
    });

    await clickAndFlush(button(container, 'Save changes'));

    expect(container.querySelector('[role="alert"]')?.textContent).toBe(conflict.message);
    expect(invalidateQueries).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows the mutation error without toasting, closing, or invalidating', async () => {
    mutationError = new Error('Policy write failed');
    const invalidateQueries = jest.fn();
    mockUseQueryClient.mockReturnValue({ invalidateQueries });
    const onClose = jest.fn();
    const container = mountPanel({
      policyId: 'policy-id',
      policies: [existingPolicy],
      onClose,
    });

    await clickAndFlush(button(container, 'Save changes'));

    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Policy write failed');
    expect(invalidateQueries).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
