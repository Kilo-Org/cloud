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
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { GroupDetailsPanel as GroupDetailsPanelComponent } from './GroupDetailsPanel';

type QueryOptions = {
  __name: string;
  input?: unknown;
  enabled?: boolean;
  placeholderData?: unknown;
};

type SelectRecord = {
  id?: string;
  value?: string;
  onValueChange?: (value: string) => void;
};
type MutationCall = { mutation: string; input: unknown };

const mockQueries: QueryOptions[] = [];
const mockInputs: Array<Record<string, unknown>> = [];
const mockCheckboxes: Array<Record<string, unknown>> = [];
const mockSelects: SelectRecord[] = [];
const mockMutationCalls: MutationCall[] = [];
const mockInvalidateQueries = jest.fn();
const mockToastError = jest.fn();
const mockToastSuccess = jest.fn();
let mockGroupQueryResult: {
  isLoading: boolean;
  isError: boolean;
  data?: {
    group: {
      id: string;
      name: string;
      description: string | null;
      memberIds: string[];
      policies: unknown[];
    };
    policyRevision?: number;
  };
};
let mockMutationError: unknown;
let mockNamedPoliciesResult: { data: Record<string, unknown> };
let mounted: { root?: Root; cleanup: () => void } | undefined;
const mockUseOrganizationWithMembers = jest.fn();
const mockKeepPreviousData = jest.fn((previous: unknown) => previous);
const mockSearchMembersQueryOptions = jest.fn((input: unknown) => ({
  __name: 'groups.searchMembers',
  input,
}));
let mockSearchMembersResult: {
  data?: { members: Array<{ id: string; name: string; email: string }>; hasMore: boolean };
  isLoading?: boolean;
  isError?: boolean;
  isPlaceholderData?: boolean;
  isFetching?: boolean;
};
let GroupDetailsPanel: typeof GroupDetailsPanelComponent;
let toggleVisibleMemberSelection: (
  current: string[],
  visibleMemberIds: string[],
  checked: boolean
) => string[];

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptions) => {
    mockQueries.push(options);
    if (options.__name === 'groups.searchMembers') return mockSearchMembersResult;
    if (options.__name === 'groups.get') {
      return mockGroupQueryResult;
    }
    if (options.__name === 'groups.getPolicySettings') {
      return { isLoading: false, data: { defaultPolicies: [] } };
    }
    if (options.__name === 'groups.adminPermissionPolicy.list') {
      return mockNamedPoliciesResult;
    }
    return { data: undefined };
  },
  useMutation: (options?: { __name?: string }) => ({
    mutateAsync: async (input: unknown) => {
      mockMutationCalls.push({ mutation: options?.__name ?? 'unknown', input });
      if (mockMutationError !== undefined) throw mockMutationError;
    },
    isPending: false,
  }),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
  keepPreviousData: mockKeepPreviousData,
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      groups: {
        searchMembers: { queryOptions: mockSearchMembersQueryOptions },
        get: { queryOptions: (input: unknown) => ({ __name: 'groups.get', input }) },
        getPolicySettings: {
          queryOptions: (input: unknown) => ({ __name: 'groups.getPolicySettings', input }),
        },
        adminPermissionPolicy: {
          list: {
            queryOptions: (input: unknown) => ({
              __name: 'groups.adminPermissionPolicy.list',
              input,
            }),
          },
        },
        create: { mutationOptions: () => ({ __name: 'groups.create' }) },
        updateDetails: { mutationOptions: () => ({ __name: 'groups.updateDetails' }) },
        adminUpdateDefaultPolicies: {
          mutationOptions: () => ({ __name: 'groups.adminUpdateDefaultPolicies' }),
        },
        pathKey: () => ['organizations', 'groups'],
      },
    },
    models: {
      selectorList: { pathKey: () => ['model-selector-list'] },
    },
  }),
}));

jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));

jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/organization-group-policies',
  () => ({
    findOrganizationGroupPolicy: () => undefined,
  })
);

jest.mock(
  '@/components/organizations/groups/policies/model-access/model-access.definition.client',
  () => ({
    modelAccessModeLabels: () => ({}),
  })
);

jest.mock(
  '@/components/organizations/groups/policies/permission-policy/PermissionPolicySupportNotice',
  () => ({
    PermissionPolicySupportNotice: () => null,
  })
);

jest.mock('sonner', () => ({
  toast: { success: mockToastSuccess, error: mockToastError },
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    disabled,
    'aria-label': ariaLabel,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    'aria-label'?: string;
  }) => {
    const ReactActual = jest.requireActual<typeof React>('react');
    return ReactActual.createElement(
      'button',
      { type: 'button', onClick, disabled, 'aria-label': ariaLabel },
      children
    );
  },
}));

jest.mock('@/components/ui/checkbox', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    Checkbox: (props: Record<string, unknown>) => {
      mockCheckboxes.push(props);
      return ReactActual.createElement('input', {
        type: 'checkbox',
        'aria-label': props['aria-label'] as string | undefined,
        disabled: props.disabled as boolean | undefined,
      });
    },
  };
});

jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    Input: (props: Record<string, unknown>) => {
      mockInputs.push(props);
      return ReactActual.createElement('input', {
        value: props.value as string | undefined,
        placeholder: props.placeholder as string | undefined,
        'aria-label': props['aria-label'] as string | undefined,
        maxLength: props.maxLength as number | undefined,
      });
    },
  };
});

jest.mock('@/components/ui/label', () => ({
  Label: ({ children }: { children?: React.ReactNode }) => {
    const ReactActual = jest.requireActual<typeof React>('react');
    return ReactActual.createElement('label', null, children);
  },
}));

jest.mock('@/components/ui/select', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  const Wrapper = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement('div', null, children);
  return {
    Select: ({
      children,
      onValueChange,
      value,
    }: {
      children?: React.ReactNode;
      onValueChange?: (value: string) => void;
      value?: string;
    }) => {
      const trigger = ReactActual.Children.toArray(children).find(
        element =>
          ReactActual.isValidElement(element) && (element.props as { id?: string }).id !== undefined
      );
      mockSelects.push({
        id:
          trigger && ReactActual.isValidElement(trigger)
            ? (trigger.props as { id?: string }).id
            : undefined,
        value,
        onValueChange,
      });
      return ReactActual.createElement('div', null, children);
    },
    SelectContent: Wrapper,
    SelectItem: () => null,
    SelectSeparator: () => null,
    SelectTrigger: Wrapper,
    SelectValue: () => null,
  };
});

jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: () => null,
}));

jest.mock('@/components/ui/textarea', () => {
  const ReactActual = jest.requireActual<typeof React>('react');
  return {
    Textarea: (props: Record<string, unknown>) =>
      ReactActual.createElement('textarea', {
        value: props.value as string | undefined,
        'aria-label': props['aria-label'] as string | undefined,
      }),
  };
});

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

const previousReact = Reflect.get(globalThis, 'React');

beforeAll(async () => {
  Object.assign(globalThis, { React });
  const importedModule = await import('./GroupDetailsPanel');
  GroupDetailsPanel = importedModule.GroupDetailsPanel;
  toggleVisibleMemberSelection = importedModule.toggleVisibleMemberSelection;
});

afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

beforeEach(() => {
  jest.clearAllMocks();
  mockQueries.length = 0;
  mockInputs.length = 0;
  mockCheckboxes.length = 0;
  mockSelects.length = 0;
  mockMutationCalls.length = 0;
  mockMutationError = undefined;
  mockGroupQueryResult = {
    isLoading: false,
    isError: false,
    data: {
      group: {
        id: 'group-1',
        name: 'Engineering',
        description: null,
        memberIds: ['visible-1', 'outside-2'],
        policies: [],
      },
      policyRevision: 0,
    },
  };
  mockNamedPoliciesResult = {
    data: { managed: false, writesEnabled: false, organizationLocksEnabled: false, policies: [] },
  };
  mockSearchMembersResult = {
    isLoading: false,
    isError: false,
    data: { members: [], hasMore: false },
  };
  mockUseOrganizationWithMembers.mockReturnValue({ data: { members: [] } });
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

type Entry = Parameters<typeof GroupDetailsPanelComponent>[0]['entry'];
const helpers = {
  closeAll: jest.fn(),
  push: jest.fn(),
  pop: jest.fn(),
} as unknown as Parameters<typeof GroupDetailsPanelComponent>[0]['helpers'];

const createEntry: Entry = {
  type: 'group-details',
  mode: 'create',
  showNamedPolicies: false,
};

function renderPanel(entry: Entry = createEntry) {
  return renderToStaticMarkup(
    createElement(GroupDetailsPanel, {
      organizationId: 'org-123',
      entry,
      helpers,
    })
  );
}

function installDom() {
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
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

async function clickAndFlush(element: HTMLElement) {
  await act(async () => {
    element.dispatchEvent(new Event('click', { bubbles: true }));
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  });
}

function searchMembersQuery(): QueryOptions {
  const query = mockQueries.find(candidate => candidate.__name === 'groups.searchMembers');
  if (!query) throw new Error('groups.searchMembers query was not rendered');
  return query;
}

describe('GroupDetailsPanel member picker', () => {
  it('uses the bounded searchMembers query with a 100 character search input', () => {
    renderPanel();

    expect(mockSearchMembersQueryOptions).toHaveBeenCalledWith({
      organizationId: 'org-123',
      query: '',
    });
    const query = searchMembersQuery();
    expect(query.input).toEqual({ organizationId: 'org-123', query: '' });
    expect(query.enabled).toBe(true);
    expect(query.placeholderData).toBe(mockKeepPreviousData);
    expect(mockUseOrganizationWithMembers).not.toHaveBeenCalled();

    const searchInput = mockInputs.find(input => input['aria-label'] === 'Search members');
    expect(searchInput).toMatchObject({ maxLength: 100, value: '' });
  });

  it('labels bulk selection as visible matches when more matches exist', () => {
    mockSearchMembersResult = {
      isLoading: false,
      isError: false,
      data: {
        members: [{ id: 'member-1', name: 'Ada Lovelace', email: 'ada@example.com' }],
        hasMore: true,
      },
    };

    const html = renderPanel();

    expect(html).toContain('Ada Lovelace');
    expect(html).toContain('ada@example.com');
    expect(html).toContain('Showing first 50 matches. Refine your search to see more.');
    expect(html).toContain('Select visible matches');
    expect(html).not.toContain('Select all matches');
  });

  it('shows loading instead of retained placeholder rows while a new search is fetching', () => {
    mockSearchMembersResult = {
      isLoading: false,
      isPlaceholderData: true,
      isFetching: true,
      isError: false,
      data: {
        members: [{ id: 'member-1', name: 'Ada Lovelace', email: 'ada@example.com' }],
        hasMore: false,
      },
    };

    const html = renderPanel();

    expect(html).toContain('Loading members...');
    expect(html).not.toContain('Ada Lovelace');
    expect(html).not.toContain('Select all');
  });

  it('disables member selection while a refetch is in flight', () => {
    mockSearchMembersResult = {
      isLoading: false,
      isFetching: true,
      isError: false,
      data: {
        members: [{ id: 'member-1', name: 'Ada Lovelace', email: 'ada@example.com' }],
        hasMore: false,
      },
    };

    renderPanel();

    expect(mockCheckboxes.length).toBeGreaterThan(0);
    for (const checkbox of mockCheckboxes) {
      expect(checkbox.disabled).toBe(true);
    }
  });

  it('hides the select-all header when a refetch error retains previous results', () => {
    mockSearchMembersResult = {
      isLoading: false,
      isError: true,
      data: {
        members: [{ id: 'member-1', name: 'Ada Lovelace', email: 'ada@example.com' }],
        hasMore: false,
      },
    };

    const html = renderPanel();

    expect(html).toContain('Unable to load members.');
    expect(html).not.toContain('Ada Lovelace');
    expect(html).not.toContain('Select all');
  });

  it.each([
    {
      label: 'loading',
      result: { isLoading: true, isError: false, data: undefined },
      expected: 'Loading members...',
    },
    {
      label: 'error',
      result: { isLoading: false, isError: true, data: undefined },
      expected: 'Unable to load members.',
    },
    {
      label: 'empty',
      result: { isLoading: false, isError: false, data: { members: [], hasMore: false } },
      expected: 'No members match your search.',
    },
  ])('renders the $label member state explicitly', ({ result, expected }) => {
    mockSearchMembersResult = result;

    const html = renderPanel();

    expect(html).toContain(expected);
  });

  it('does not query members in defaults mode', () => {
    const html = renderPanel({
      type: 'group-details',
      mode: 'defaults',
      canEdit: false,
      showNamedPolicies: false,
    });

    expect(searchMembersQuery().enabled).toBe(false);
    expect(html).not.toContain('Search members');
  });
});

type NamedPolicyEditorEntry = {
  type: 'named-policy-draft';
  policyId: string;
  policy?: Record<string, unknown> & { id: string };
  onApply: (
    policy: {
      kind: string;
      name: string;
      schema_version: number;
      document: Record<string, unknown>;
    },
    expectedPolicyRevision?: number
  ) => void;
};

function mountPanel(entry: Entry) {
  return mountPanelWithRerender(entry).container;
}

function mountPanelWithRerender(entry: Entry) {
  const dom = installDom();
  const holder: { root?: Root; cleanup: () => void } = {
    cleanup: () => {
      if (holder.root) act(() => holder.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = holder;
  const render = () => {
    act(() => {
      holder.root ??= createRoot(dom.container);
      holder.root.render(
        createElement(GroupDetailsPanel, {
          organizationId: 'org-123',
          entry,
          helpers,
        })
      );
    });
  };
  render();
  return { container: dom.container, rerender: render };
}

function configureButton(container: HTMLElement, label: string) {
  const result = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.getAttribute('aria-label') === label
  );
  if (!result) throw new Error(`Button missing: ${label}`);
  return result as HTMLElement;
}

function pushedEntries(): NamedPolicyEditorEntry[] {
  return (helpers.push as unknown as jest.Mock).mock.calls.map(
    call => call[0] as NamedPolicyEditorEntry
  );
}

function saveButton(container: HTMLElement) {
  const result = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === 'Save changes'
  );
  if (!result) throw new Error('Save button missing');
  return result as HTMLElement;
}

describe('GroupDetailsPanel named policy drafts', () => {
  const entry: Entry = {
    type: 'group-details',
    mode: 'defaults',
    canEdit: true,
    showNamedPolicies: true,
  };
  const agentPolicy = {
    id: 'policy-1',
    kind: 'agent_permissions',
    name: 'Agent',
    schema_version: 2,
    compatible: true,
    attachments: [{ type: 'default' }],
  };

  it('carries expectedPolicyRevision through local draft edits and omits it from create drafts', async () => {
    mockNamedPoliciesResult = {
      data: {
        managed: true,
        writesEnabled: true,
        organizationLocksEnabled: false,
        policies: [agentPolicy],
      },
    };
    const container = mountPanel(entry);

    await clickAndFlush(configureButton(container, 'Configure agent permissions policy'));
    const [firstEntry] = pushedEntries();
    expect(firstEntry).toMatchObject({ type: 'named-policy-draft', policyId: 'policy-1' });
    await act(async () => {
      firstEntry.onApply(
        {
          kind: 'agent_permissions',
          name: 'Agent edited',
          schema_version: 2,
          document: {},
        },
        0
      );
    });

    await clickAndFlush(configureButton(container, 'Configure agent permissions policy'));
    const reopened = pushedEntries()[1];
    expect(reopened.policy).toMatchObject({
      id: 'policy-1',
      name: 'Agent edited',
      expectedPolicyRevision: 0,
    });

    const clientSelect = [...mockSelects]
      .reverse()
      .find(select => select.id === 'group-policy-client_configuration');
    expect(clientSelect?.onValueChange).toBeDefined();
    act(() => {
      clientSelect?.onValueChange?.('create');
    });
    await clickAndFlush(configureButton(container, 'Configure client configuration policy'));
    const createEntry = pushedEntries()[2];
    expect(createEntry.policy?.expectedPolicyRevision).toBeUndefined();
    await act(async () => {
      createEntry.onApply(
        {
          kind: 'client_configuration',
          name: 'New config',
          schema_version: 2,
          document: { disable_telemetry: true },
        },
        undefined
      );
    });

    await clickAndFlush(saveButton(container));
    expect(mockMutationCalls).toHaveLength(1);
    expect(mockMutationCalls[0].mutation).toBe('groups.adminUpdateDefaultPolicies');
    const input = mockMutationCalls[0].input as {
      namedPolicyDrafts: Array<Record<string, unknown>>;
    };
    expect(input.namedPolicyDrafts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'update',
          id: 'policy-1',
          name: 'Agent edited',
          expectedPolicyRevision: 0,
        }),
        expect.objectContaining({
          type: 'create',
          kind: 'client_configuration',
          name: 'New config',
        }),
      ])
    );
    const createDraft = input.namedPolicyDrafts.find(draft => draft.type === 'create');
    expect(createDraft).not.toHaveProperty('expectedPolicyRevision');
  });
});

describe('GroupDetailsPanel edit conflict handling', () => {
  const editEntry: Entry = {
    type: 'group-details',
    mode: 'edit',
    groupId: 'group-1',
    showNamedPolicies: false,
  };

  it('submits the captured revision and snapshot after a background refetch', async () => {
    mockGroupQueryResult = {
      isLoading: false,
      isError: false,
      data: {
        group: {
          id: 'group-1',
          name: 'Engineering',
          description: null,
          memberIds: ['member-1'],
          policies: [],
        },
        policyRevision: 0,
      },
    };
    const { container, rerender } = mountPanelWithRerender(editEntry);

    mockGroupQueryResult = {
      isLoading: false,
      isError: false,
      data: {
        group: {
          id: 'group-1',
          name: 'Engineering',
          description: null,
          memberIds: ['member-2'],
          policies: [],
        },
        policyRevision: 1,
      },
    };
    rerender();

    await clickAndFlush(saveButton(container));

    expect(mockMutationCalls).toHaveLength(1);
    expect(mockMutationCalls[0].mutation).toBe('groups.updateDetails');
    expect(mockMutationCalls[0].input).toMatchObject({
      expectedPolicyRevision: 0,
      userIds: ['member-1'],
    });
  });

  it('keeps the drawer open and invalidates group queries when a stale save conflicts', async () => {
    const { container } = mountPanelWithRerender(editEntry);
    mockMutationError = Object.assign(
      new Error('This group was updated since you opened it. Reload and try again.'),
      { data: { code: 'CONFLICT' } }
    );

    await clickAndFlush(saveButton(container));

    expect(mockMutationCalls).toHaveLength(1);
    expect(helpers.pop).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      'This group was updated since you opened it. Reload and try again.'
    );
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'groups'],
    });
  });
});

describe('toggleVisibleMemberSelection', () => {
  it('keeps selections outside the visible search window on bulk toggle', () => {
    expect(
      toggleVisibleMemberSelection(['outside-2', 'visible-1'], ['visible-1', 'visible-3'], true)
    ).toEqual(['outside-2', 'visible-1', 'visible-3']);
    expect(toggleVisibleMemberSelection(['outside-2', 'visible-1'], ['visible-1'], false)).toEqual([
      'outside-2',
    ]);
  });
});
