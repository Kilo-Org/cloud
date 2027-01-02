import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ReactNode } from 'react';

type Target =
  | { kind: 'remote'; url: string }
  | { kind: 'package'; ecosystem: 'npm'; identifier: string };

type Connection = {
  identityKey: string;
  target: Target;
  serverName: string | null;
  clients: string[];
  allowedUsers: number;
  deniedUsers: number;
  lastSeenAt: string;
  isOnAllowedList: boolean;
};

const mockMutationCalls: Array<{ op: string; input: unknown }> = [];
const mockMutationOptions: Array<{
  __op?: string;
  onSuccess?: (result: { matchedRegistry: string; guardrail: { name: string } }) => Promise<void>;
}> = [];
const mockConnections: { current: Connection[] } = { current: [] };
const mockInvalidateQueries = jest.fn(async (_options: unknown) => undefined);
const mockConfirm = jest.fn<(options: ConfirmOptions) => Promise<boolean>>(async () => true);

type ConfirmOptions = {
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
};

jest.mock('@tanstack/react-query', () => ({
  useInfiniteQuery: () => ({
    data: { pages: [{ connections: mockConnections.current, nextCursor: null }] },
    isPending: false,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
  }),
  useMutation: (options: {
    __op?: string;
    onSuccess?: (result: { matchedRegistry: string; guardrail: { name: string } }) => Promise<void>;
  }) => {
    mockMutationOptions.push(options);
    const op = options.__op ?? 'unknown';
    return {
      isPending: false,
      variables: undefined,
      mutate: (input: unknown) => {
        mockMutationCalls.push({ op, input });
      },
    };
  },
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      mcpGuardrails: {
        listConnections: {
          infiniteQueryOptions: (input: unknown) => ({ input }),
          pathKey: () => ['organizations', 'mcpGuardrails', 'listConnections'],
        },
        browse: {
          pathKey: () => ['organizations', 'mcpGuardrails', 'browse'],
        },
        approveConnection: {
          mutationOptions: (options: object) => ({ ...options, __op: 'approveConnection' }),
        },
        list: {
          queryKey: (input: unknown) => ['organizations', 'mcpGuardrails', 'list', input],
        },
      },
    },
  }),
}));

jest.mock('@/components/ui/confirm', () => ({ useConfirm: () => mockConfirm }));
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
jest.mock('@/components/organizations/guardrails/mcp-and-skills/McpConnectionUsersDialog', () => ({
  McpConnectionUsersDialog: ({ title }: { title: string }) =>
    React.createElement('div', { 'data-testid': 'users-dialog-title' }, title),
}));

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (React.isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

function remoteConnection(overrides: Partial<Connection> = {}): Connection {
  return {
    identityKey: 'remote:https://evil.example.com/mcp',
    target: { kind: 'remote', url: 'https://evil.example.com/mcp' },
    serverName: 'Trusted Bank',
    clients: ['cli'],
    allowedUsers: 0,
    deniedUsers: 2,
    lastSeenAt: '2026-12-08T10:00:00.000Z',
    isOnAllowedList: false,
    ...overrides,
  };
}

async function renderAuditLog(connections: Connection[]) {
  mockConnections.current = connections;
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

  const { createRoot } = await import('react-dom/client');
  const { McpAuditLog } = await import('./McpAuditLog');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing root');
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(McpAuditLog, { organizationId: 'org-1' }));
  });
  return {
    container,
    async cleanup() {
      await act(async () => root.unmount());
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function findButton(container: Element, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    element => element.getAttribute('aria-label') === label || element.textContent === label
  );
  if (!button) throw new Error(`Missing button: ${label}`);
  return button as HTMLButtonElement;
}

afterEach(() => {
  mockMutationCalls.length = 0;
  mockMutationOptions.length = 0;
  mockInvalidateQueries.mockClear();
  mockConfirm.mockReset();
  mockConfirm.mockResolvedValue(true);
});

describe('McpAuditLog approval safety', () => {
  test('shows the untruncated target identity instead of the unverified server name', async () => {
    const connection = remoteConnection();
    const { container, cleanup } = await renderAuditLog([connection]);
    try {
      const identity = connection.target.kind === 'remote' ? connection.target.url : '';
      const heading = Array.from(container.querySelectorAll('span')).find(
        element => element.textContent === identity
      );
      if (!heading) throw new Error('Missing target identity heading');
      expect(heading.className).toContain('break-all');
      expect(heading.className).not.toContain('truncate');

      const text = container.textContent ?? '';
      expect(text).toContain('Client-reported name (unverified): Trusted Bank');
      expect(text.indexOf(identity)).toBeGreaterThanOrEqual(0);

      expect(findButton(container, `Approve ${identity}`).getAttribute('aria-label')).toBe(
        `Approve ${identity}`
      );
      expect(container.querySelector('[aria-label="Approve Trusted Bank"]')).toBeNull();
    } finally {
      await cleanup();
    }
  });

  test('asks for confirmation with the full target and does not approve when cancelled', async () => {
    const connection = remoteConnection();
    mockConfirm.mockResolvedValueOnce(false);
    const { container, cleanup } = await renderAuditLog([connection]);
    try {
      const identity = connection.target.kind === 'remote' ? connection.target.url : '';
      const approveButton = findButton(container, `Approve ${identity}`);
      await act(async () => {
        approveButton.click();
      });

      expect(mockConfirm).toHaveBeenCalledTimes(1);
      const options = mockConfirm.mock.calls[0][0];
      expect(options.title).toContain('MCP server');
      const description = textOf(options.description);
      expect(description).toContain('Remote');
      expect(description).toContain(identity);
      expect(description).toContain('Client-reported name (unverified): Trusted Bank');
      expect(mockMutationCalls).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  test('approves a confirmed package target using its full package identity', async () => {
    const connection: Connection = {
      identityKey: 'package:npm:@evil/mcp',
      target: { kind: 'package', ecosystem: 'npm', identifier: '@evil/mcp' },
      serverName: '@evil/mcp',
      clients: ['cli'],
      allowedUsers: 0,
      deniedUsers: 1,
      lastSeenAt: '2026-12-08T10:00:00.000Z',
      isOnAllowedList: false,
    };
    const { container, cleanup } = await renderAuditLog([connection]);
    try {
      expect(container.textContent).not.toContain('Client-reported name (unverified)');
      const approveButton = findButton(container, 'Approve @evil/mcp');
      await act(async () => {
        approveButton.click();
      });

      const options = mockConfirm.mock.calls[0][0];
      const description = textOf(options.description);
      expect(description).toContain('npm');
      expect(description).toContain('@evil/mcp');
      expect(mockMutationCalls).toEqual([
        {
          op: 'approveConnection',
          input: { organizationId: 'org-1', identityKey: 'package:npm:@evil/mcp' },
        },
      ]);
    } finally {
      await cleanup();
    }
  });

  test('refreshes the allow list, audit log, and browse queries after approval', async () => {
    const connection = remoteConnection();
    const { cleanup } = await renderAuditLog([connection]);
    try {
      const onSuccess = mockMutationOptions.at(-1)?.onSuccess;
      expect(onSuccess).toBeDefined();
      await act(async () => {
        await onSuccess?.({
          matchedRegistry: 'kilo_marketplace',
          guardrail: { name: 'Remote server' },
        });
      });
      const calls = mockInvalidateQueries.mock.calls.map(
        ([options]) => options as Record<string, unknown>
      );
      expect(calls.map(options => options.queryKey)).toEqual([
        ['organizations', 'mcpGuardrails', 'list', { organizationId: 'org-1' }],
        ['organizations', 'mcpGuardrails', 'listConnections'],
        ['organizations', 'mcpGuardrails', 'browse'],
      ]);
      expect(calls[0]).not.toHaveProperty('predicate');
      expect(typeof calls[1].predicate).toBe('function');
      expect(typeof calls[2].predicate).toBe('function');
    } finally {
      await cleanup();
    }
  });

  test('uses the target identity as the Users dialog title', async () => {
    const connection = remoteConnection();
    const { container, cleanup } = await renderAuditLog([connection]);
    try {
      await act(async () => {
        findButton(container, 'Users').click();
      });
      const identity = connection.target.kind === 'remote' ? connection.target.url : '';
      expect(container.querySelector('[data-testid="users-dialog-title"]')?.textContent).toBe(
        identity
      );
    } finally {
      await cleanup();
    }
  });
});
