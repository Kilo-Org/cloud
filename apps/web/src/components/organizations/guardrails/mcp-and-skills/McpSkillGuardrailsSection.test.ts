import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import {
  buildGuardrailSearchIndex,
  filterGuardrailSearchIndex,
  normalizeGuardrailSearch,
} from './guardrail-search';

type GuardrailFixture = {
  id: string;
  name: string;
  description: string | null;
  type: 'mcp';
  source: { registry: 'custom' };
  config: { kind: 'remote'; url: string };
};

function makeGuardrail(index: number, overrides: Partial<GuardrailFixture> = {}): GuardrailFixture {
  return {
    id: `guardrail-${index}`,
    name: `Server ${index}`,
    description: `Description ${index}`,
    type: 'mcp',
    source: { registry: 'custom' },
    config: { kind: 'remote', url: `https://server-${index}.example.com/mcp` },
    ...overrides,
  };
}

type ListQueryState = {
  isPending: boolean;
  isError: boolean;
  data?: {
    enforcement: {
      mcp: 'off' | 'shadow' | 'enforce';
      skill: { enabled: boolean; scanBeforeUse: boolean };
    };
    guardrails: GuardrailFixture[];
  };
  error?: Error;
  refetch?: () => Promise<unknown>;
};

const mockListQuery: { current: ListQueryState } = {
  current: { isPending: true, isError: false },
};
let mockCardAuditMode: boolean | undefined;
const mockPrefetchCalls: unknown[] = [];
const mockInfiniteQueryCalls: unknown[] = [];
const mockPrefetchInfiniteQuery = jest.fn(async (options: unknown) => {
  mockPrefetchCalls.push(options);
});
const mockQueryClient = { prefetchInfiniteQuery: mockPrefetchInfiniteQuery };
let mockTableLastGuardrails: GuardrailFixture[] = [];
let mockTableLastOnEdit: ((guardrail: GuardrailFixture) => void) | null = null;

const mockListConnectionsInfiniteQueryOptions = jest.fn((input: unknown, options: unknown) => ({
  kind: 'infinite',
  queryKey: ['organizations', 'mcpGuardrails', 'listConnections', input],
  input,
  options,
}));

const mockTrpc = {
  organizations: {
    mcpGuardrails: {
      list: {
        queryOptions: (input: unknown) => ({ kind: 'list', input }),
      },
      listConnections: {
        infiniteQueryOptions: mockListConnectionsInfiniteQueryOptions,
        pathKey: () => ['organizations', 'mcpGuardrails', 'listConnections'],
      },
      approveConnection: {
        mutationOptions: (options: object) => options,
      },
    },
  },
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockListQuery.current,
  useQueryClient: () => mockQueryClient,
  useInfiniteQuery: (options: unknown) => {
    mockInfiniteQueryCalls.push(options);
    return {
      data: { pages: [{ connections: [], nextCursor: null }] },
      isPending: false,
      isError: false,
      hasNextPage: false,
      isFetchingNextPage: false,
    };
  },
  useMutation: (options: object) => ({ ...options, isPending: false, mutate: jest.fn() }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

jest.mock('@/components/ui/confirm', () => ({
  useConfirm: () => jest.fn(async () => true),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('@/components/ui/select', () => {
  const Box = ({ children }: { children?: React.ReactNode }) => children;
  return {
    Select: Box,
    SelectContent: Box,
    SelectItem: Box,
    SelectTrigger: Box,
    SelectValue: () => null,
  };
});
jest.mock('@/components/organizations/guardrails/mcp-and-skills/McpSkillGuardrailsCards', () => {
  const McpGuardrailsCard = ({
    enforcement,
    children,
  }: {
    enforcement?: string;
    children?: React.ReactNode | ((auditMode: boolean) => React.ReactNode);
  }) =>
    React.createElement(
      'div',
      null,
      typeof children === 'function'
        ? children(mockCardAuditMode ?? enforcement === 'shadow')
        : children
    );
  const Box = ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children);
  return { McpGuardrailsCard, SkillGuardrailsCard: Box };
});
jest.mock('@/components/organizations/guardrails/mcp-and-skills/McpGuardrailsTable', () => ({
  McpGuardrailsTable: (props: {
    guardrails: GuardrailFixture[];
    onEdit: (guardrail: GuardrailFixture) => void;
  }) => {
    mockTableLastGuardrails = props.guardrails;
    mockTableLastOnEdit = props.onEdit;
    return React.createElement(
      'div',
      { 'data-testid': 'table' },
      props.guardrails.map(guardrail =>
        React.createElement('span', { key: guardrail.id }, guardrail.name)
      )
    );
  },
}));
jest.mock('@/components/organizations/guardrails/mcp-and-skills/AddMcpGuardrailDialog', () => ({
  AddMcpGuardrailDialog: () => null,
}));
jest.mock('@/components/organizations/guardrails/mcp-and-skills/EditMcpGuardrailDialog', () => ({
  EditMcpGuardrailDialog: () => null,
}));
jest.mock('@/components/organizations/guardrails/mcp-and-skills/McpConnectionUsersDialog', () => ({
  McpConnectionUsersDialog: () => null,
}));

async function renderSection(organizationId = 'org-1') {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = {
    window,
    document,
    React,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  // linkedom does not expose an `oninput` property, which makes React fall back to
  // legacy value-change polyfills instead of listening for input events.
  if (!('oninput' in document)) {
    (document as Document & { oninput?: unknown }).oninput = null;
  }
  const { createRoot } = await import('react-dom/client');
  const { McpSkillGuardrailsSection } = await import('./McpSkillGuardrailsSection');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing root');
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(McpSkillGuardrailsSection, { organizationId }));
  });
  const setSearch = async (value: string) => {
    const input = container.querySelector('input[type="search"]');
    if (!input) throw new Error('Missing search input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, value);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    // Flush the deferred search render scheduled by useDeferredValue.
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  };
  const clickButton = async (label: string) => {
    const button = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent?.trim() === label
    );
    if (!button) throw new Error(`Missing button: ${label}`);
    await act(async () => {
      button.dispatchEvent(new window.Event('click', { bubbles: true }));
    });
  };
  return {
    container,
    setSearch,
    clickButton,
    async cleanup() {
      await act(async () => root.unmount());
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

afterEach(() => {
  mockListQuery.current = { isPending: true, isError: false };
  mockCardAuditMode = undefined;
  mockPrefetchCalls.length = 0;
  mockInfiniteQueryCalls.length = 0;
  mockTableLastGuardrails = [];
  mockTableLastOnEdit = null;
  mockPrefetchInfiniteQuery.mockClear();
  mockListConnectionsInfiniteQueryOptions.mockClear();
});

describe('McpSkillGuardrailsSection audit-log prefetch', () => {
  test('does not prefetch while the guardrails list is pending', async () => {
    const { cleanup } = await renderSection('org-1');
    try {
      expect(mockListQuery.current.isPending).toBe(true);
      expect(mockPrefetchInfiniteQuery).not.toHaveBeenCalled();
      expect(mockInfiniteQueryCalls).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  test('does not prefetch while pending with stale shadow data', async () => {
    mockListQuery.current = {
      isPending: true,
      isError: false,
      data: {
        enforcement: { mcp: 'shadow', skill: { enabled: false, scanBeforeUse: false } },
        guardrails: [],
      },
    };
    const { cleanup } = await renderSection('org-1');
    try {
      expect(mockPrefetchInfiniteQuery).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  test('does not prefetch when the guardrails list errors', async () => {
    mockListQuery.current = {
      isPending: false,
      isError: true,
      error: new Error('boom'),
      refetch: jest.fn(async () => undefined),
    };
    const { cleanup } = await renderSection('org-1');
    try {
      expect(mockPrefetchInfiniteQuery).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  test('does not prefetch when the guardrails list errors with stale shadow data', async () => {
    mockListQuery.current = {
      isPending: false,
      isError: true,
      error: new Error('boom'),
      refetch: jest.fn(async () => undefined),
      data: {
        enforcement: { mcp: 'shadow', skill: { enabled: false, scanBeforeUse: false } },
        guardrails: [],
      },
    };
    const { cleanup } = await renderSection('org-1');
    try {
      expect(mockPrefetchInfiniteQuery).not.toHaveBeenCalled();
    } finally {
      await cleanup();
    }
  });

  test('prefetches with shared options when enforcement is enforce', async () => {
    mockListQuery.current = {
      isPending: false,
      isError: false,
      data: {
        enforcement: { mcp: 'enforce', skill: { enabled: false, scanBeforeUse: false } },
        guardrails: [],
      },
    };
    const { cleanup } = await renderSection('org-2');
    try {
      expect(mockPrefetchInfiniteQuery).toHaveBeenCalledTimes(1);
      expect(mockPrefetchCalls[0]).toMatchObject({
        kind: 'infinite',
        input: { organizationId: 'org-2' },
      });
      expect(mockInfiniteQueryCalls[0]).toMatchObject({
        queryKey: [
          'organizations',
          'mcpGuardrails',
          'listConnections',
          { organizationId: 'org-2' },
        ],
        input: { organizationId: 'org-2' },
      });
    } finally {
      await cleanup();
    }
  });

  test('shares equivalent infinite query options with the audit log when the list resolves', async () => {
    mockListQuery.current = {
      isPending: false,
      isError: false,
      data: {
        enforcement: { mcp: 'shadow', skill: { enabled: false, scanBeforeUse: false } },
        guardrails: [],
      },
    };
    const { container, cleanup } = await renderSection('org-1');
    try {
      expect(mockPrefetchInfiniteQuery).toHaveBeenCalledTimes(1);
      expect(mockInfiniteQueryCalls).toHaveLength(1);
      expect(mockInfiniteQueryCalls[0]).toMatchObject({
        kind: 'infinite',
        queryKey: [
          'organizations',
          'mcpGuardrails',
          'listConnections',
          { organizationId: 'org-1' },
        ],
        input: { organizationId: 'org-1' },
      });
      const prefetched = mockPrefetchCalls[0] as { queryKey: unknown; input: unknown };
      const mounted = mockInfiniteQueryCalls[0] as { queryKey: unknown; input: unknown };
      expect(mounted.queryKey).toEqual(prefetched.queryKey);
      expect(mounted.input).toEqual(prefetched.input);
      expect(container.textContent).toContain('Allowed MCP servers');
    } finally {
      await cleanup();
    }
  });

  test('skips prefetching when cached enforcement is already off', async () => {
    mockListQuery.current = {
      isPending: false,
      isError: false,
      data: {
        enforcement: { mcp: 'off', skill: { enabled: false, scanBeforeUse: false } },
        guardrails: [],
      },
    };
    const { container, cleanup } = await renderSection('org-1');
    try {
      expect(mockPrefetchInfiniteQuery).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Allowed MCP servers');
    } finally {
      await cleanup();
    }
  });

  test('renders empty-state copy matching the card-supplied auditMode when it differs from cached enforcement', async () => {
    mockListQuery.current = {
      isPending: false,
      isError: false,
      data: {
        enforcement: { mcp: 'enforce', skill: { enabled: false, scanBeforeUse: false } },
        guardrails: [],
      },
    };
    mockCardAuditMode = true;
    const { container, cleanup } = await renderSection('org-1');
    try {
      expect(container.textContent).toContain('Nothing is blocked while audit mode is on.');
      expect(container.textContent).not.toContain('every MCP server is blocked');
    } finally {
      await cleanup();
    }
  });

  test('renders blocked empty-state copy when the card supplies auditMode false for cached shadow enforcement', async () => {
    mockListQuery.current = {
      isPending: false,
      isError: false,
      data: {
        enforcement: { mcp: 'shadow', skill: { enabled: false, scanBeforeUse: false } },
        guardrails: [],
      },
    };
    mockCardAuditMode = false;
    const { container, cleanup } = await renderSection('org-1');
    try {
      expect(container.textContent).toContain('every MCP server is blocked');
      expect(container.textContent).not.toContain('Nothing is blocked while audit mode is on.');
    } finally {
      await cleanup();
    }
  });
});

describe('McpSkillGuardrailsSection search pagination', () => {
  test('renders only the first page and expands through Show more', async () => {
    const guardrails = Array.from({ length: 120 }, (_, index) => makeGuardrail(index));
    mockListQuery.current = {
      isPending: false,
      isError: false,
      data: {
        enforcement: { mcp: 'enforce', skill: { enabled: false, scanBeforeUse: false } },
        guardrails,
      },
    };
    const { container, clickButton, cleanup } = await renderSection('org-1');
    try {
      expect(mockTableLastGuardrails.map(guardrail => guardrail.id)).toEqual(
        guardrails.slice(0, 50).map(guardrail => guardrail.id)
      );
      expect(container.textContent).toContain('Showing 50 of 120 allowed MCP servers');

      await clickButton('Show more');
      expect(mockTableLastGuardrails).toHaveLength(100);
      expect(container.textContent).toContain('Showing 100 of 120 allowed MCP servers');

      await clickButton('Show more');
      expect(mockTableLastGuardrails).toHaveLength(120);
      expect(container.textContent).toContain('Showing 120 of 120 allowed MCP servers');
      const showMoreButton = Array.from(container.querySelectorAll('button')).find(
        candidate => candidate.textContent?.trim() === 'Show more'
      );
      expect(showMoreButton?.disabled).toBe(true);
    } finally {
      await cleanup();
    }
  });

  test('searches all guardrails and normalizes the deferred query', async () => {
    const guardrails = Array.from({ length: 120 }, (_, index) => makeGuardrail(index));
    guardrails[119] = makeGuardrail(119, {
      name: 'Zeta',
      description: 'Remote mirror',
      config: { kind: 'remote', url: 'https://special.example.com/mcp' },
    });
    mockListQuery.current = {
      isPending: false,
      isError: false,
      data: {
        enforcement: { mcp: 'enforce', skill: { enabled: false, scanBeforeUse: false } },
        guardrails,
      },
    };
    const { setSearch, cleanup } = await renderSection('org-1');
    try {
      await setSearch('  SPECIAL.EXAMPLE.COM  ');
      expect(mockTableLastGuardrails).toEqual([guardrails[119]]);
    } finally {
      await cleanup();
    }
  });

  test('resets the visible count to the first page when the query changes', async () => {
    const guardrails = Array.from({ length: 120 }, (_, index) => makeGuardrail(index));
    mockListQuery.current = {
      isPending: false,
      isError: false,
      data: {
        enforcement: { mcp: 'enforce', skill: { enabled: false, scanBeforeUse: false } },
        guardrails,
      },
    };
    const { container, setSearch, clickButton, cleanup } = await renderSection('org-1');
    try {
      await clickButton('Show more');
      await clickButton('Show more');
      expect(mockTableLastGuardrails).toHaveLength(120);
      const initialOnEdit = mockTableLastOnEdit;

      await setSearch('SERVER');
      expect(mockTableLastGuardrails).toHaveLength(50);
      expect(container.textContent).toContain('Showing 50 of 120 allowed MCP servers');
      expect(mockTableLastOnEdit).toBe(initialOnEdit);
    } finally {
      await cleanup();
    }
  });
});

describe('guardrail search index', () => {
  test('precomputes lowercase text once and preserves the original array for empty queries', () => {
    const items = [{ name: 'Alpha' }, { name: 'Beta' }];
    let getTextCalls = 0;
    const index = buildGuardrailSearchIndex(items, item => {
      getTextCalls += 1;
      return `Name\0${item.name}\0Identity`;
    });
    expect(getTextCalls).toBe(2);
    expect(normalizeGuardrailSearch('  ALPHA ')).toBe('alpha');
    expect(filterGuardrailSearchIndex(index, '', items)).toBe(items);
    expect(filterGuardrailSearchIndex(index, 'name\0alpha\0identity', items)).toEqual([items[0]]);
    expect(filterGuardrailSearchIndex(index, 'name\0beta\0', items)).toEqual([items[1]]);
    expect(filterGuardrailSearchIndex(index, 'missing', items)).toEqual([]);
    expect(getTextCalls).toBe(2);
  });
});
