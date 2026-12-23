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

type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
  reject: (reason: unknown) => void;
};

const mockPickerEntries: MockEntry[] = [];
const mockMutationInputs: unknown[] = [];
const mockDeferreds: Deferred[] = [];
let mockActive = 0;
let mockPeak = 0;
const mockInvalidateQueries = jest.fn(async (_options: unknown) => undefined);
const mockOnClose = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

const mockMutateAsync = jest.fn((input: unknown) => {
  mockMutationInputs.push(input);
  mockActive += 1;
  if (mockActive > mockPeak) mockPeak = mockActive;
  let resolveDeferred!: () => void;
  let rejectDeferred!: (reason: unknown) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolveDeferred = () => {
      mockActive -= 1;
      resolve();
    };
    rejectDeferred = reason => {
      mockActive -= 1;
      reject(reason);
    };
  });
  mockDeferreds.push({ promise, resolve: resolveDeferred, reject: rejectDeferred });
  return promise;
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
        list: {
          queryKey: (input: unknown) => ['organizations', 'mcpGuardrails', 'list', input],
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
    DialogContent: wrapper,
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
  mockDeferreds.length = 0;
  mockActive = 0;
  mockPeak = 0;
  mockInvalidateQueries.mockClear();
  mockOnClose.mockClear();
  mockToastSuccess.mockClear();
  mockToastError.mockClear();
  mockMutateAsync.mockClear();
});

describe('AddMcpGuardrailDialog', () => {
  test('adds selected MCP servers concurrently within a bounded pool', async () => {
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

    const container = await renderDialog();
    await selectAndAdd(container, entries);

    expect(mockMutationInputs).toHaveLength(6);
    expect(mockPeak).toBeGreaterThan(1);
    expect(mockPeak).toBeLessThanOrEqual(6);
    expect(mockInvalidateQueries).not.toHaveBeenCalled();

    await act(async () => {
      for (const index of [5, 0, 4, 1, 3, 2]) {
        mockDeferreds[index].resolve();
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    });

    expect(mockMutationInputs).toHaveLength(8);
    expect(mockPeak).toBe(6);

    await act(async () => {
      mockDeferreds[6].resolve();
      mockDeferreds[7].resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    await flush();

    expect(mockMutationInputs).toEqual(
      entries.map(entry => ({
        organizationId: 'org-1',
        type: 'mcp',
        source: entry.source,
        sourceId: entry.sourceId,
        identityKey: entry.identityKey,
        ...(entry.isPackage ? { versionSpec: entry.versionSpec } : {}),
      }))
    );
    expect(mockMutationInputs[0]).not.toHaveProperty('versionSpec');
    expect(mockMutationInputs[1]).toHaveProperty('versionSpec', '^1.2.3');

    expect(mockInvalidateQueries).toHaveBeenCalledTimes(2);
    expect(mockInvalidateQueries.mock.calls).toEqual([
      [
        {
          queryKey: ['organizations', 'mcpGuardrails', 'list', { organizationId: 'org-1' }],
        },
      ],
      [{ queryKey: ['organizations', 'mcpGuardrails', 'browse'] }],
    ]);
    expect(mockToastSuccess).toHaveBeenCalledWith('Added 8 allowed MCP servers.');
    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  test('reports failures in selection order and keeps failed entries selected', async () => {
    const entries = [makeEntry('a', 'Alpha'), makeEntry('b', 'Beta'), makeEntry('c', 'Gamma')];
    mockPickerEntries.push(...entries);

    const container = await renderDialog();
    await selectAndAdd(container, entries);

    expect(mockMutationInputs).toHaveLength(3);
    expect(mockPeak).toBeGreaterThan(1);
    expect(mockInvalidateQueries).not.toHaveBeenCalled();

    await act(async () => {
      mockDeferreds[2].reject('not an error');
      mockDeferreds[1].reject(new Error('b broke'));
      mockDeferreds[0].resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
    });
    await flush();

    expect(mockToastSuccess).toHaveBeenCalledWith('Added 1 allowed MCP server.');
    expect(mockToastError).toHaveBeenCalledWith('Beta: b broke\nGamma: It couldn’t be added.');
    expect(mockOnClose).not.toHaveBeenCalled();
    expect(mockInvalidateQueries).toHaveBeenCalledTimes(2);

    const retryButton = findButton(container, 'Add 2 MCP servers');
    expect(retryButton.disabled).toBe(false);
  });
});
