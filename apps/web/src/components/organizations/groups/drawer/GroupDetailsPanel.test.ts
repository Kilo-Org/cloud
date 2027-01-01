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
import { parseHTML } from 'linkedom';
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

const mockQueries: QueryOptions[] = [];
const mockInputs: Array<Record<string, unknown>> = [];
const mockCheckboxes: Array<Record<string, unknown>> = [];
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
let mockGroupGetResult: {
  isLoading: boolean;
  isError: boolean;
  data: {
    group: {
      id: string;
      name: string;
      description: string | null;
      memberIds: string[];
      policies: [];
    };
    policyRevision?: number;
  };
};
let mockUpdateDetailsMutateAsync: jest.Mock<(input: unknown) => Promise<void>>;
let mockInvalidateQueries: jest.Mock<(input: unknown) => Promise<void>>;
const mockToastError = jest.fn();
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
      return mockGroupGetResult;
    }
    if (options.__name === 'groups.getPolicySettings') {
      return { isLoading: false, data: { defaultPolicies: [] } };
    }
    if (options.__name === 'groups.adminPermissionPolicy.list') {
      return { data: { policies: [] } };
    }
    return { data: undefined };
  },
  useMutation: (options?: { __name?: string }) => {
    if (options?.__name === 'updateDetails') {
      return { mutateAsync: mockUpdateDetailsMutateAsync, isPending: false };
    }
    return { mutateAsync: jest.fn(), isPending: false };
  },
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
        create: { mutationOptions: () => ({}) },
        updateDetails: {
          mutationOptions: (options: Record<string, unknown>) => ({
            __name: 'updateDetails',
            ...options,
          }),
        },
        adminUpdateDefaultPolicies: { mutationOptions: () => ({}) },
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
  toast: { success: jest.fn(), error: (...args: unknown[]) => mockToastError(...args) },
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) => {
    const ReactActual = jest.requireActual<typeof React>('react');
    return ReactActual.createElement('button', { type: 'button', onClick }, children);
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
    Select: Wrapper,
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

const previousReact = Reflect.get(globalThis, 'React');

let mounted: { root?: Root; cleanup: () => void } | undefined;

function installDom() {
  const { window, document } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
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

function mountPanel(entry: Entry) {
  const dom = installDom();
  const entryState = {
    root: undefined as Root | undefined,
    cleanup: () => {
      if (entryState.root) act(() => entryState.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entryState;
  act(() => {
    entryState.root = createRoot(dom.container);
    entryState.root.render(
      createElement(GroupDetailsPanel, {
        organizationId: 'org-123',
        entry,
        helpers,
      })
    );
  });
  return dom;
}

async function clickSave(container: HTMLElement) {
  const button = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === 'Save changes'
  );
  if (!button) throw new Error('Save changes button missing');
  await act(async () => {
    button.dispatchEvent(new Event('click', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();
  });
}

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

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockQueries.length = 0;
  mockInputs.length = 0;
  mockCheckboxes.length = 0;
  mockSearchMembersResult = {
    isLoading: false,
    isError: false,
    data: { members: [], hasMore: false },
  };
  mockGroupGetResult = {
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
  mockUpdateDetailsMutateAsync = jest
    .fn<(input: unknown) => Promise<void>>()
    .mockResolvedValue(undefined);
  mockInvalidateQueries = jest.fn<(input: unknown) => Promise<void>>().mockResolvedValue(undefined);
  mockUseOrganizationWithMembers.mockReturnValue({ data: { members: [] } });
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

describe('GroupDetailsPanel edit saves', () => {
  const editEntry: Entry = {
    type: 'group-details',
    mode: 'edit',
    groupId: 'group-1',
    showNamedPolicies: false,
  };

  function rerenderPanel(entry: Entry) {
    act(() => {
      mounted?.root?.render(
        createElement(GroupDetailsPanel, {
          organizationId: 'org-123',
          entry,
          helpers,
        })
      );
    });
  }

  it('submits the captured revision and member snapshot even after a refetch', async () => {
    mockGroupGetResult = {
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
    const dom = mountPanel(editEntry);

    mockGroupGetResult = {
      isLoading: false,
      isError: false,
      data: {
        group: {
          id: 'group-1',
          name: 'Engineering Updated',
          description: 'Changed elsewhere',
          memberIds: ['visible-1'],
          policies: [],
        },
        policyRevision: 9,
      },
    };
    rerenderPanel({ ...editEntry });

    await clickSave(dom.container);

    expect(mockUpdateDetailsMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-123',
        groupId: 'group-1',
        name: 'Engineering',
        description: null,
        userIds: ['visible-1', 'outside-2'],
        expectedPolicyRevision: 0,
      })
    );
  });

  it('invalidates groups and keeps the drawer open with the same revision after CONFLICT', async () => {
    mockGroupGetResult = {
      isLoading: false,
      isError: false,
      data: {
        group: {
          id: 'group-1',
          name: 'Engineering',
          description: null,
          memberIds: ['visible-1'],
          policies: [],
        },
        policyRevision: 5,
      },
    };
    mockUpdateDetailsMutateAsync.mockRejectedValueOnce(
      Object.assign(new Error('This group changed since it was opened.'), {
        data: { code: 'CONFLICT' },
      })
    );
    const dom = mountPanel(editEntry);

    await clickSave(dom.container);

    expect(mockUpdateDetailsMutateAsync).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ expectedPolicyRevision: 5 })
    );
    expect(mockInvalidateQueries).toHaveBeenCalledWith({
      queryKey: ['organizations', 'groups'],
    });
    expect(helpers.pop).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('This group changed since it was opened.');

    mockGroupGetResult = {
      isLoading: false,
      isError: false,
      data: {
        group: {
          id: 'group-1',
          name: 'Engineering Updated',
          description: null,
          memberIds: [],
          policies: [],
        },
        policyRevision: 12,
      },
    };
    rerenderPanel({ ...editEntry });

    await clickSave(dom.container);

    expect(mockUpdateDetailsMutateAsync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ expectedPolicyRevision: 5 })
    );
  });
});
