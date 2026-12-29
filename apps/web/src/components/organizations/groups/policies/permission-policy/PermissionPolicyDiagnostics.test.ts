import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PermissionPolicyDiagnostics as PermissionPolicyDiagnosticsComponent } from './PermissionPolicyDiagnostics';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const diagnosticsData = {
  response: {
    schema_version: 2,
    organization_id: 'organization-id',
    managed: true,
    revision: 7,
    max_age_seconds: 300,
    policy: {
      agent_permissions: {
        layers: [
          { schema_version: 2, tools: { browser_open: 'ask' } },
          { schema_version: 2, tools: { browser_open: 'deny' } },
        ],
      },
      client_configuration: { disable_telemetry: true, hide_session_dollar_values: true },
    },
  },
  organizationLocksEnabled: false,
  restrictsToOrganization: false,
  sources: {
    defaultPolicies: [
      { id: 'default-policy', name: 'Default browser policy', kind: 'agent_permissions' },
    ],
    groups: [
      {
        groupId: 'group-id',
        groupName: 'Engineering',
        policies: [
          { id: 'group-policy', name: 'Group privacy policy', kind: 'client_configuration' },
        ],
      },
    ],
  },
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey?: string[]; enabled?: boolean }) => {
    const key = options.queryKey?.[0];
    if (key === 'modelAccess') {
      return {
        data: [{ id: 'model-id', name: 'Model', allowed: true }],
        isError: false,
        isPending: false,
      };
    }
    if (!options.enabled) return { data: undefined, isError: false, isPending: false };
    return { data: diagnosticsData, isError: false, isPending: false };
  },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      groups: {
        adminPermissionPolicy: {
          modelAccess: { queryOptions: () => ({ queryKey: ['modelAccess'] }) },
          diagnostics: { queryOptions: () => ({ queryKey: ['diagnostics'] }) },
        },
      },
    },
  }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: () => ({
    data: {
      members: [
        {
          id: 'member-id',
          status: 'active',
          name: 'Selected Member',
          email: 'member@example.com',
        },
      ],
    },
    isLoading: false,
    isError: false,
  }),
}));

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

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

function installDom() {
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLSelectElement: window.HTMLSelectElement,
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
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(Date.now());
      return 1;
    },
    cancelAnimationFrame: () => undefined,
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

type Mounted = { root?: Root; cleanup: () => void };

let PermissionPolicyDiagnostics!: typeof PermissionPolicyDiagnosticsComponent;
let mounted: Mounted | undefined;

beforeAll(async () => {
  ({ PermissionPolicyDiagnostics } = await import('./PermissionPolicyDiagnostics'));
});

function mountDiagnostics() {
  const dom = installDom();
  const entry: Mounted = {
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(
      createElement(PermissionPolicyDiagnostics, { organizationId: 'organization-id' })
    );
  });
  return dom;
}

function reactProps<Props>(element: Element): Props {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  if (!key) throw new Error('React element props missing');
  return (element as unknown as Record<string, unknown>)[key] as Props;
}

function changeSelect(container: HTMLElement, label: string, value: string) {
  const select = container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
  if (!select) throw new Error(`Select missing: ${label}`);
  const props = reactProps<{
    onChange: (event: { target: { value: string } }) => void;
  }>(select);
  act(() => {
    props.onChange({ target: { value } });
  });
}

beforeEach(() => {
  diagnosticsData.response.managed = true;
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
  jest.clearAllMocks();
});

describe('PermissionPolicyDiagnostics', () => {
  it('renders Cloud-resolved source names and resolved inputs with runtime disclaimers', () => {
    const { container } = mountDiagnostics();
    changeSelect(container, 'Member', 'member-id');
    changeSelect(container, 'Execution OS', 'windows');

    const text = container.textContent ?? '';
    expect(text).toContain('Cloud-resolved policy input to Core');
    expect(text).toContain('not a final runtime command decision');
    expect(text).toContain('Local, MDM, sandbox and hard-agent restrictions are not represented');
    expect(text).toContain('Execution OS: Windows');
    expect(text).toContain('Revision 7');
    expect(text).toContain('Default browser policy');
    expect(text).toContain('Engineering');
    expect(text).toContain('Group privacy policy');
    expect(text).toContain('Agent permissions');
    expect(text).toContain('Client configuration');
    const supportNotice = container.querySelector('[aria-label="Supported clients"]');
    expect(supportNotice?.textContent).toContain('Kilo Code for VS Code 7.11.3+');
    expect(supportNotice?.textContent).toContain('Kilo CLI/TUI 7.11.3+');
    expect(supportNotice?.textContent).toContain(
      'Kilo for JetBrains 7.2.1-rc.27+ (bundled Core 7.11.3)'
    );
    expect(supportNotice?.textContent).toContain('Cloud Agents are not supported yet.');
    expect(container.querySelector('[aria-label="Agent permissions JSON"]')?.textContent).toContain(
      '"browser_open": "deny"'
    );
  });

  it('hides the supported clients notice for an unmanaged organization', () => {
    diagnosticsData.response.managed = false;
    const { container } = mountDiagnostics();
    changeSelect(container, 'Member', 'member-id');

    expect(container.querySelector('[aria-label="Supported clients"]')).toBeNull();
    expect(container.textContent).toContain(
      'Permission policies are not enabled for this organization.'
    );
  });
});
