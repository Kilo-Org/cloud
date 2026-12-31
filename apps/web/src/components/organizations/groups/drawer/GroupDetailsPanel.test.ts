import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ORGANIZATION_GROUP_MEMBER_SEARCH_MAX_LENGTH } from '@kilocode/app-shared/organizations';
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
      return {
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
        },
      };
    }
    if (options.__name === 'groups.getPolicySettings') {
      return { isLoading: false, data: { defaultPolicies: [] } };
    }
    if (options.__name === 'groups.adminPermissionPolicy.list') {
      return { data: { policies: [] } };
    }
    return { data: undefined };
  },
  useMutation: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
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
        updateDetails: { mutationOptions: () => ({}) },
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
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({ children }: { children?: React.ReactNode }) => {
    const ReactActual = jest.requireActual<typeof React>('react');
    return ReactActual.createElement('button', { type: 'button' }, children);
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
  mockSearchMembersResult = {
    isLoading: false,
    isError: false,
    data: { members: [], hasMore: false },
  };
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
    expect(searchInput).toMatchObject({
      maxLength: ORGANIZATION_GROUP_MEMBER_SEARCH_MAX_LENGTH,
      value: '',
    });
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
