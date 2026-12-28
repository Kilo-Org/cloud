import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, skipToken } from '@tanstack/react-query';
import type { PreviewTarget } from '@cloud-agent-shared/preview-target';
import type {
  usePreviewServices as UsePreviewServices,
  usePreviewUrlTemplate as UsePreviewUrlTemplate,
} from './use-preview';

type PreviewResult = {
  services: Array<{ port: number; name: string; description?: string }>;
  status: 'running' | 'not_running' | 'not_ready' | 'unsupported';
};

const sessionId = 'workspace_00000000-0000-4000-8000-000000000001' as const;
const worktreeId = 'worktree_00000000-0000-4000-8000-000000000001' as const;
const sessionTarget = { cloudAgentSessionId: sessionId } satisfies PreviewTarget;
const worktreeTarget = { worktreeId } satisfies PreviewTarget;

const mockPersonalList = jest.fn<() => Promise<PreviewResult>>();
const mockOrganizationList = jest.fn<() => Promise<PreviewResult>>();
const mockPreviewOptions =
  jest.fn<() => Promise<{ enabled: false } | { enabled: true; urlTemplate: string }>>();

function listOptions(
  kind: 'personal' | 'organization',
  input: unknown,
  queryFn: () => Promise<PreviewResult>
) {
  if (input === skipToken) {
    return { queryKey: ['preview-services', kind, 'skip'], queryFn: skipToken };
  }
  return { queryKey: ['preview-services', kind, input], queryFn };
}

const mockTrpc = {
  cloudAgentNext: {
    listPreviewServices: {
      queryOptions: jest.fn((input: unknown) => listOptions('personal', input, mockPersonalList)),
    },
    getPreviewOptions: {
      queryOptions: jest.fn((input: unknown) =>
        input === skipToken
          ? { queryKey: ['preview-options', 'skip'], queryFn: skipToken }
          : { queryKey: ['preview-options', input], queryFn: mockPreviewOptions }
      ),
    },
  },
  organizations: {
    cloudAgentNext: {
      listPreviewServices: {
        queryOptions: jest.fn((input: unknown) =>
          listOptions('organization', input, mockOrganizationList)
        ),
      },
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

let usePreviewServices: typeof UsePreviewServices;
let usePreviewUrlTemplate: typeof UsePreviewUrlTemplate;

beforeAll(async () => {
  ({ usePreviewServices, usePreviewUrlTemplate } = await import('./use-preview'));
});

type ObservedOptions = {
  queryKey: readonly unknown[];
  queryFn?: unknown;
  staleTime?: number;
  retry?: unknown;
  refetchOnWindowFocus?: unknown;
  refetchOnReconnect?: unknown;
  refetchInterval?: unknown;
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { parseHTML } = requireFromNext('linkedom') as {
    parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const replacements = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [name, value] of Object.entries(replacements)) {
    previous.set(name, globals[name]);
    globals[name] = value;
  }
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

describe('usePreviewServices', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let latest: ReturnType<typeof usePreviewServices> | undefined;

  function Harness({ target, organizationId }: { target: PreviewTarget; organizationId?: string }) {
    latest = usePreviewServices(target, organizationId);
    return null;
  }

  function render(target: PreviewTarget, organizationId?: string) {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Harness, { target, organizationId })
        )
      )
    );
  }

  async function settle() {
    for (let index = 0; index < 5; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  function optionsFor(kind: 'personal' | 'organization'): ObservedOptions {
    const query = queryClient
      .getQueryCache()
      .getAll()
      .find(candidate => candidate.options.queryKey?.[1] === kind);
    if (!query) throw new Error(`${kind} preview query was not registered`);
    return query.options as unknown as ObservedOptions;
  }

  beforeEach(() => {
    dom = installDom();
    root = createRoot(dom.container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retryDelay: 0 } },
    });
    latest = undefined;
    mockPersonalList
      .mockReset()
      .mockResolvedValue({ status: 'running', services: [{ name: 'Vite', port: 5173 }] });
    mockOrganizationList
      .mockReset()
      .mockResolvedValue({ status: 'running', services: [{ name: 'API', port: 3000 }] });
    mockTrpc.cloudAgentNext.listPreviewServices.queryOptions.mockClear();
    mockTrpc.organizations.cloudAgentNext.listPreviewServices.queryOptions.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  it('uses the personal query with no focus, reconnect or polling refetches', async () => {
    render(sessionTarget);
    await settle();

    expect(mockPersonalList).toHaveBeenCalledTimes(1);
    expect(mockOrganizationList).not.toHaveBeenCalled();
    expect(mockTrpc.cloudAgentNext.listPreviewServices.queryOptions).toHaveBeenCalledWith(
      sessionTarget
    );
    expect(
      mockTrpc.organizations.cloudAgentNext.listPreviewServices.queryOptions
    ).toHaveBeenCalledWith(skipToken);
    expect(latest?.data).toEqual({ status: 'running', services: [{ name: 'Vite', port: 5173 }] });

    const options = optionsFor('personal');
    expect(options).toMatchObject({
      staleTime: 0,
      retry: 1,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    });
    expect(options.refetchInterval).toBeFalsy();
    expect(options.queryFn).not.toBe(skipToken);
  });

  it('uses the organization query and skips the personal one when an organization is selected', async () => {
    render(sessionTarget, 'organization-1');
    await settle();

    expect(mockOrganizationList).toHaveBeenCalledTimes(1);
    expect(mockPersonalList).not.toHaveBeenCalled();
    expect(
      mockTrpc.organizations.cloudAgentNext.listPreviewServices.queryOptions
    ).toHaveBeenCalledWith({ ...sessionTarget, organizationId: 'organization-1' });
    expect(mockTrpc.cloudAgentNext.listPreviewServices.queryOptions).toHaveBeenCalledWith(
      skipToken
    );
    expect(latest?.data).toEqual({ status: 'running', services: [{ name: 'API', port: 3000 }] });

    const options = optionsFor('organization');
    expect(options).toMatchObject({
      staleTime: 0,
      retry: 1,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    });
    expect(options.refetchInterval).toBeFalsy();
    expect(options.queryFn).not.toBe(skipToken);
  });

  it('forwards a worktree target to personal and organization discovery', async () => {
    render(worktreeTarget);
    await settle();

    expect(mockTrpc.cloudAgentNext.listPreviewServices.queryOptions).toHaveBeenCalledWith(
      worktreeTarget
    );
    expect(
      mockTrpc.organizations.cloudAgentNext.listPreviewServices.queryOptions
    ).toHaveBeenCalledWith(skipToken);

    render(worktreeTarget, 'organization-1');
    await settle();

    expect(
      mockTrpc.organizations.cloudAgentNext.listPreviewServices.queryOptions
    ).toHaveBeenCalledWith({ ...worktreeTarget, organizationId: 'organization-1' });
    expect(mockTrpc.cloudAgentNext.listPreviewServices.queryOptions).toHaveBeenCalledWith(
      skipToken
    );
  });
});

type PreviewOptionsQueryOptions = {
  staleTime?: number;
  retry?: (failureCount: number, error: unknown) => boolean;
  refetchOnWindowFocus?: (query: { state: { error: unknown } }) => boolean;
  refetchOnReconnect?: (query: { state: { error: unknown } }) => boolean;
};

describe('usePreviewUrlTemplate', () => {
  let root: Root;
  let dom: ReturnType<typeof installDom>;
  let queryClient: QueryClient;
  let latest: string | null | undefined;

  function Harness({ target }: { target: PreviewTarget }) {
    latest = usePreviewUrlTemplate(target, undefined);
    return null;
  }

  function render(target: PreviewTarget) {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Harness, { target })
        )
      )
    );
  }

  async function settle() {
    for (let index = 0; index < 5; index++) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  function options(): PreviewOptionsQueryOptions {
    const query = queryClient
      .getQueryCache()
      .getAll()
      .find(candidate => candidate.options.queryKey?.[0] === 'preview-options');
    if (!query) throw new Error('preview options query was not registered');
    return query.options as unknown as PreviewOptionsQueryOptions;
  }

  beforeEach(() => {
    dom = installDom();
    root = createRoot(dom.container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retryDelay: 0 } },
    });
    latest = undefined;
    mockPreviewOptions.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
    dom.cleanup();
  });

  it('retries and refetches only a retryable service failure, never a terminal refusal', async () => {
    render(sessionTarget);
    await settle();

    const observed = options();
    const retryable = { data: { code: 'SERVICE_UNAVAILABLE' } };
    const shapedRetryable = { shape: { data: { code: 'SERVICE_UNAVAILABLE' } } };
    expect(observed.staleTime).toBe(Infinity);
    for (const error of [retryable, shapedRetryable]) {
      expect(observed.retry?.(0, error)).toBe(true);
      expect(observed.retry?.(1, error)).toBe(true);
      expect(observed.retry?.(2, error)).toBe(false);
    }
    for (const code of ['UNAUTHORIZED', 'FORBIDDEN']) {
      expect(observed.retry?.(0, { data: { code } })).toBe(false);
      expect(observed.retry?.(0, { shape: { data: { code } } })).toBe(false);
    }
    expect(observed.retry?.(0, new Error('network down'))).toBe(false);

    const focus = (error: unknown) =>
      observed.refetchOnWindowFocus?.({ state: { error } }) ?? false;
    const reconnect = (error: unknown) =>
      observed.refetchOnReconnect?.({ state: { error } }) ?? false;
    for (const read of [focus, reconnect]) {
      expect(read(retryable)).toBe(true);
      expect(read(shapedRetryable)).toBe(true);
      expect(read({ data: { code: 'FORBIDDEN' } })).toBe(false);
      expect(read({ shape: { data: { code: 'FORBIDDEN' } } })).toBe(false);
      expect(read(undefined)).toBe(false);
    }
  });

  it('returns the Worker answer only when preview is enabled', async () => {
    mockPreviewOptions.mockResolvedValue({
      enabled: true,
      urlTemplate: 'https://w{port}.preview.test',
    });
    render(sessionTarget);
    await settle();
    expect(latest).toBe('https://w{port}.preview.test');

    mockPreviewOptions.mockResolvedValue({ enabled: false });
    render(worktreeTarget);
    await settle();
    expect(latest).toBeNull();
  });
});
