import { afterEach, describe, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';

type MockEntry = {
  source: 'kilo_marketplace' | 'mcp_registry';
  sourceId: string;
  identityKey: string;
  name: string;
  isPackage: boolean;
  versionSpec: string;
  key: string;
};

const mockPickerEntries: MockEntry[] = [];
const mockMutationInputs: unknown[] = [];
let mockMutationResult: unknown = [];
let mockMutationError: unknown;
const mockInvalidateQueries = jest.fn(async (_options: unknown) => undefined);
const mockOnClose = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
let mockDialogContentFocusProps:
  | {
      onOpenAutoFocus?: () => void;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }
  | undefined;
let mockActiveElement: Element | undefined;

const mockMutateAsync = jest.fn(async (input: unknown) => {
  mockMutationInputs.push(input);
  if (mockMutationError !== undefined) throw mockMutationError;
  return mockMutationResult;
});

jest.mock('@tanstack/react-query', () => ({
  useMutation: () => ({ mutateAsync: mockMutateAsync, isPending: false }),
  useQueryClient: () => ({ invalidateQueries: mockInvalidateQueries }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      mcpGuardrails: {
        add: { mutationOptions: (options: unknown) => options },
        addMany: { mutationOptions: (options: unknown) => options },
        list: {
          queryKey: (input: unknown) => ['organizations', 'mcpGuardrails', 'list', input],
        },
        listConnections: {
          pathKey: () => ['organizations', 'mcpGuardrails', 'listConnections'],
        },
        browse: {
          pathKey: () => ['organizations', 'mcpGuardrails', 'browse'],
          infiniteQueryOptions: () => ({}),
        },
      },
    },
  }),
}));

jest.mock('sonner', () => ({
  toast: { success: mockToastSuccess, error: mockToastError },
}));

jest.mock('@/components/ui/dialog', () => {
  const wrapper = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return {
    Dialog: wrapper,
    DialogContent: ({
      children,
      onOpenAutoFocus,
      onCloseAutoFocus,
    }: {
      children?: React.ReactNode;
      onOpenAutoFocus?: () => void;
      onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    }) => {
      mockDialogContentFocusProps = { onOpenAutoFocus, onCloseAutoFocus };
      return createElement('div', null, children);
    },
    DialogDescription: wrapper,
    DialogFooter: wrapper,
    DialogHeader: wrapper,
    DialogTitle: wrapper,
  };
});

jest.mock('@/components/ui/tabs', () => {
  const wrapper = ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children);
  return { Tabs: wrapper, TabsContent: wrapper, TabsList: wrapper, TabsTrigger: wrapper };
});

jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', props, children),
}));

jest.mock('@/components/organizations/guardrails/mcp-and-skills/CustomMcpForm', () => ({
  CustomMcpForm: () => null,
}));

jest.mock('@/components/organizations/guardrails/mcp-and-skills/McpRegistryPicker', () => ({
  selectionKey: (source: string, sourceId: string, identityKey: string) =>
    `${source}|${sourceId}|${identityKey}`,
  McpRegistryPicker: ({
    source,
    selection,
    onToggle,
  }: {
    source: 'kilo_marketplace' | 'mcp_registry';
    selection: Record<string, MockEntry>;
    onToggle: (item: unknown, variant: unknown, checked: boolean) => void;
  }) =>
    createElement(
      'div',
      null,
      mockPickerEntries
        .filter(entry => entry.source === source)
        .map(entry =>
          createElement(
            'button',
            {
              key: entry.key,
              type: 'button',
              'data-testid': `select-${entry.sourceId}`,
              onClick: () =>
                onToggle(
                  {
                    source: entry.source,
                    sourceId: entry.sourceId,
                    name: entry.name,
                  },
                  {
                    identityKey: entry.identityKey,
                    versionSpecHint: entry.versionSpec,
                    target: entry.isPackage
                      ? { kind: 'package', ecosystem: 'npm', identifier: entry.sourceId }
                      : { kind: 'remote', url: entry.sourceId },
                  },
                  !selection[entry.key]
                ),
            },
            entry.name
          )
        )
    ),
}));

function makeEntry(
  sourceId: string,
  name: string,
  options: { isPackage?: boolean; versionSpec?: string } = {}
): MockEntry {
  const source = 'kilo_marketplace' as const;
  const identityKey = `identity-${sourceId}`;
  return {
    source,
    sourceId,
    identityKey,
    name,
    isPackage: options.isPackage ?? false,
    versionSpec: options.versionSpec ?? '',
    key: `${source}|${sourceId}|${identityKey}`,
  };
}

function mutationItem(entry: MockEntry) {
  return {
    type: 'mcp',
    source: entry.source,
    sourceId: entry.sourceId,
    identityKey: entry.identityKey,
    ...(entry.isPackage ? { versionSpec: entry.versionSpec } : {}),
  };
}

let root: Root | undefined;
let previousGlobals: Map<string, PropertyDescriptor | undefined> | undefined;

async function renderDialog() {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = {
    window: window as unknown,
    document,
    React,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  previousGlobals = new Map();
  for (const [name, value] of Object.entries(globals)) {
    previousGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  const { createRoot } = await import('react-dom/client');
  const { AddMcpGuardrailDialog } = await import('./AddMcpGuardrailDialog');
  const container = document.getElementById('root');
  if (!container) throw new Error('Missing root');
  mockActiveElement = undefined;
  const setActive = (element: Element) => {
    mockActiveElement = element;
  };
  Object.defineProperty(document, 'activeElement', {
    configurable: true,
    get: () => mockActiveElement ?? document.body,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'focus', {
    configurable: true,
    value(this: Element) {
      setActive(this);
    },
  });
  root = createRoot(container);
  await act(async () => {
    root?.render(
      createElement(AddMcpGuardrailDialog, { organizationId: 'org-1', onClose: mockOnClose })
    );
  });
  return container;
}

async function cleanupDialog() {
  if (root) {
    await act(async () => root?.unmount());
    root = undefined;
  }
  if (previousGlobals) {
    for (const [name, descriptor] of previousGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    previousGlobals = undefined;
  }
}

function findButton(container: Element, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find(
    element => element.textContent === text
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button as HTMLButtonElement;
}

async function selectEntries(container: Element, entries: MockEntry[]) {
  await act(async () => {
    for (const entry of entries) {
      const button = container.querySelector(`[data-testid="select-${entry.sourceId}"]`);
      if (!button) throw new Error(`Missing selection button: ${entry.sourceId}`);
      (button as HTMLButtonElement).click();
    }
  });
}

async function flush() {
  await act(async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
  });
}

async function selectAndAdd(container: Element, entries: MockEntry[]) {
  await selectEntries(container, entries);
  const label = entries.length > 1 ? `Add ${entries.length} MCP servers` : 'Add MCP server';
  await act(async () => {
    findButton(container, label).click();
  });
}

afterEach(async () => {
  await cleanupDialog();
  mockPickerEntries.length = 0;
  mockMutationInputs.length = 0;
  mockMutationResult = [];
  mockMutationError = undefined;
  mockInvalidateQueries.mockClear();
  mockOnClose.mockClear();
  mockToastSuccess.mockClear();
  mockToastError.mockClear();
  mockMutateAsync.mockClear();
  mockDialogContentFocusProps = undefined;
  mockActiveElement = undefined;
});

describe('AddMcpGuardrailDialog', () => {
  test('adds selected MCP servers in one batched mutation', async () => {
    const entries = [
      makeEntry('a', 'Alpha', { versionSpec: '^9.9.9' }),
      makeEntry('b', 'Beta', { isPackage: true, versionSpec: '^1.2.3' }),
      makeEntry('c', 'Gamma'),
      makeEntry('d', 'Delta'),
      makeEntry('e', 'Epsilon'),
      makeEntry('f', 'Zeta', { isPackage: true, versionSpec: '2.0.0' }),
      makeEntry('g', 'Eta'),
      makeEntry('h', 'Theta'),
    ];
    mockPickerEntries.push(...entries);
    mockMutationResult = entries.map(entry => ({
      ok: true,
      guardrail: { id: `id-${entry.sourceId}` },
    }));

    const container = await renderDialog();
    await selectAndAdd(container, entries);
    await flush();

    expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockMutationInputs).toEqual([
      { organizationId: 'org-1', items: entries.map(mutationItem) },
    ]);
    expect((mockMutationInputs[0] as { items: unknown[] }).items[0]).not.toHaveProperty(
      'versionSpec'
    );
    expect((mockMutationInputs[0] as { items: unknown[] }).items[1]).toHaveProperty(
      'versionSpec',
      '^1.2.3'
    );
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(3);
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
    expect(mockToastSuccess).toHaveBeenCalledWith('Added 8 allowed MCP servers.');
    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  test('reports failures in selection order and keeps only failed entries selected', async () => {
    const entries = [makeEntry('a', 'Alpha'), makeEntry('b', 'Beta'), makeEntry('c', 'Gamma')];
    mockPickerEntries.push(...entries);
    mockMutationResult = [
      { ok: true, guardrail: { id: 'id-a' } },
      { ok: false, code: 'CONFLICT', message: 'b broke' },
      { ok: false, code: 'BAD_REQUEST', message: 'c broke' },
    ];

    const container = await renderDialog();
    await selectAndAdd(container, entries);
    await flush();

    expect(mockToastSuccess).toHaveBeenCalledWith('Added 1 allowed MCP server.');
    expect(mockToastError).toHaveBeenCalledWith('Beta: b broke\nGamma: c broke');
    expect(mockOnClose).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(3);

    const retryButton = findButton(container, 'Add 2 MCP servers');
    expect(retryButton.disabled).toBe(false);

    mockMutationResult = [
      { ok: false, code: 'CONFLICT', message: 'still failing' },
      { ok: true, guardrail: { id: 'id-c' } },
    ];
    await act(async () => {
      retryButton.click();
    });
    await flush();

    expect(mockMutationInputs).toHaveLength(2);
    expect(mockMutationInputs[1]).toEqual({
      organizationId: 'org-1',
      items: [mutationItem(entries[1]), mutationItem(entries[2])],
    });
  });

  test('keeps all entries selected when the batch request fails', async () => {
    const entries = [makeEntry('a', 'Alpha'), makeEntry('b', 'Beta')];
    mockPickerEntries.push(...entries);
    mockMutationError = new Error('network down');

    const container = await renderDialog();
    await selectAndAdd(container, entries);
    await flush();

    expect(mockMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith('Alpha: network down\nBeta: network down');
    expect(mockOnClose).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(3);

    const retryButton = findButton(container, 'Add 2 MCP servers');
    expect(retryButton.disabled).toBe(false);
  });

  test('restores focus to the connected opener and skips stale, detached, or body openers', async () => {
    const container = await renderDialog();
    const opener = document.createElement('button');
    const other = document.createElement('button');
    document.body.append(opener, other);

    opener.focus();
    act(() => mockDialogContentFocusProps?.onOpenAutoFocus?.());
    const restoreEvent = { preventDefault: jest.fn() };
    act(() => mockDialogContentFocusProps?.onCloseAutoFocus?.(restoreEvent));
    expect(restoreEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);

    other.focus();
    const staleEvent = { preventDefault: jest.fn() };
    act(() => mockDialogContentFocusProps?.onCloseAutoFocus?.(staleEvent));
    expect(staleEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);

    opener.focus();
    act(() => mockDialogContentFocusProps?.onOpenAutoFocus?.());
    opener.parentNode?.removeChild(opener);
    other.focus();
    const detachedEvent = { preventDefault: jest.fn() };
    act(() => mockDialogContentFocusProps?.onCloseAutoFocus?.(detachedEvent));
    expect(detachedEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(other);

    (document.body as HTMLElement).focus();
    act(() => mockDialogContentFocusProps?.onOpenAutoFocus?.());
    const bodyEvent = { preventDefault: jest.fn() };
    act(() => mockDialogContentFocusProps?.onCloseAutoFocus?.(bodyEvent));
    expect(bodyEvent.preventDefault).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
    expect(container).toBeTruthy();
  });
});
