import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TriggerFormData, TriggerFormProps } from '@/components/webhook-triggers/TriggerForm';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';
import type { EditWebhookTriggerContent as EditWebhookTriggerContentComponent } from './EditWebhookTriggerContent';

const MODEL_CATALOG_CACHE_OPTIONS = {
  staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
  gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
};

let formProps: TriggerFormProps | undefined;
let targetType = 'cloud_agent';
let triggerQuery: {
  data?: Record<string, unknown>;
  isLoading?: boolean;
  error?: Error;
};
let retryCapabilitiesData: Record<string, unknown> | undefined;
let capabilitiesFetching = false;
const queryCalls: Array<{
  kind: string;
  input?: Record<string, unknown>;
  enabled?: boolean;
}> = [];
const mockUseModelSelectorList = jest.fn(
  (
    ..._args: unknown[]
  ): {
    data: { data: { id: string; name: string }[] };
    isLoading: boolean;
  } => ({ data: { data: [] }, isLoading: false })
);
const mockRefetchCapabilities =
  jest.fn<() => Promise<{ data?: Record<string, unknown> } | undefined>>();
const updateMutation = jest.fn<(input: unknown) => Promise<unknown>>();
const invokeTrigger = jest.fn<(triggerId: string) => Promise<unknown>>();
const invalidateQueries = jest.fn();
const refetchTrigger = jest.fn();
const savedEnvironmentId = '00000000-0000-4000-8000-000000000006';

function defaultTriggerData() {
  return {
    triggerId: 'daily-report',
    activationMode: 'scheduled',
    cronExpression: '0 9 * * *',
    cronTimezone: 'UTC',
    githubRepo: 'kilo/cloud',
    mode: 'ask',
    model: 'alpha',
    promptTemplate: 'Saved prompt',
    profileId: 'profile-1',
    environmentId: savedEnvironmentId,
    isActive: true,
    updatedAt: '2026-01-01T00:00:00.000000Z',
    targetType,
    canEdit: true,
    canEditReason: null,
    canRun: true,
    canSetSandboxAllocation: true,
    capabilitiesError: false,
  };
}

triggerQuery = { data: defaultTriggerData() };

jest.mock('@/components/webhook-triggers/TriggerForm', () => ({
  TriggerForm: (props: TriggerFormProps) => {
    formProps = props;
    return null;
  },
}));
jest.mock('@/components/webhook-triggers', () => ({
  useInvokeWebhookTrigger: () => ({ invokeTrigger, isInvoking: false, invokingTriggerId: null }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { kind: string; enabled?: boolean }) => {
    queryCalls.push(options);
    if (options.kind === 'capabilities') {
      return {
        data: retryCapabilitiesData,
        isPending: retryCapabilitiesData === undefined,
        isFetching: options.enabled === true && capabilitiesFetching,
        isError: false,
        refetch: mockRefetchCapabilities,
      };
    }
    if (options.kind === 'trigger') {
      return {
        data: triggerQuery.data,
        isLoading: triggerQuery.isLoading ?? false,
        error: triggerQuery.error,
        refetch: refetchTrigger,
      };
    }
    return { data: { repositories: [] }, isLoading: false };
  },
  useMutation: (options: {
    kind: string;
    onSuccess?: () => void;
    onError?: (error: Error) => void;
  }) => ({
    mutateAsync: async (input: unknown) => {
      try {
        const result = await updateMutation(input);
        options.onSuccess?.();
        return result;
      } catch (error) {
        options.onError?.(error as Error);
        throw error;
      }
    },
    isPending: false,
  }),
  useQueryClient: () => ({ invalidateQueries }),
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    webhookTriggers: {
      capabilities: {
        queryOptions: (input: Record<string, unknown>, options?: Record<string, unknown>) => ({
          kind: 'capabilities',
          input,
          ...options,
        }),
      },
      get: {
        queryOptions: (input: Record<string, unknown>, options?: Record<string, unknown>) => ({
          kind: 'trigger',
          input,
          ...options,
        }),
      },
      update: { mutationOptions: (options: object) => ({ kind: 'update', ...options }) },
      delete: { mutationOptions: (options: object) => ({ kind: 'delete', ...options }) },
      list: { queryKey: () => ['list'] },
    },
    cloudAgentNext: { listGitHubRepositories: { queryOptions: () => ({ kind: 'repos' }) } },
    organizations: {
      cloudAgentNext: { listGitHubRepositories: { queryOptions: () => ({ kind: 'repos' }) } },
    },
  }),
}));
jest.mock('@/lib/hooks/use-openrouter-models', () => ({
  useModelSelectorList: (...args: unknown[]) => mockUseModelSelectorList(...args),
}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('sonner', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));
jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));
jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    asChild,
    onClick,
  }: React.ComponentProps<'button'> & { asChild?: boolean }) =>
    asChild ? children : createElement('button', { onClick }, children),
}));
jest.mock('@/components/ui/skeleton', () => ({ Skeleton: () => null }));
jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children: React.ReactNode }) => children,
  CardContent: ({ children }: { children: React.ReactNode }) => children,
  CardDescription: ({ children }: { children: React.ReactNode }) => children,
  CardHeader: ({ children }: { children: React.ReactNode }) => children,
  CardTitle: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/components/ui/badge', () => ({
  Badge: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('@/lib/webhook-routes', () => ({
  getWebhookRoutes: () => ({ list: '/', requests: () => '/' }),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const parsed = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    React,
    window: parsed.window,
    document: parsed.document,
    HTMLElement: (parsed.window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (parsed.window as { Element: typeof Element }).Element,
    Node: (parsed.window as { Node: typeof Node }).Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById('root');
  if (!container) throw new Error('root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let EditWebhookTriggerContent!: typeof EditWebhookTriggerContentComponent;

beforeAll(
  async () => ({ EditWebhookTriggerContent } = await import('./EditWebhookTriggerContent'))
);

describe('EditWebhookTriggerContent save and invoke', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;
  const data: TriggerFormData = {
    triggerId: 'daily-report',
    activationMode: 'scheduled',
    cronExpression: '0 9 * * *',
    cronTimezone: 'UTC',
    githubRepo: 'kilo/cloud',
    mode: 'ask',
    model: 'alpha',
    promptTemplate: 'Current prompt',
    profileId: 'profile-1',
    webhookAuth: { enabled: false },
    isActive: true,
  };

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    formProps = undefined;
    targetType = 'cloud_agent';
    triggerQuery = { data: defaultTriggerData() };
    retryCapabilitiesData = undefined;
    capabilitiesFetching = false;
    queryCalls.length = 0;
    mockUseModelSelectorList.mockClear();
    mockRefetchCapabilities.mockReset();
    updateMutation.mockReset();
    invokeTrigger.mockReset();
  });

  async function renderForm() {
    const dom = installDom();
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    await act(async () => {
      root?.render(
        createElement(EditWebhookTriggerContent, {
          params: Promise.resolve({ triggerId: 'daily-report' }),
          organizationId: 'org-1',
        })
      );
      await Promise.resolve();
    });
    if (!formProps) throw new Error('form props missing');
    return formProps;
  }

  async function render() {
    const props = await renderForm();
    if (!props.onSaveAndInvoke) throw new Error('save and invoke callback missing');
    return props.onSaveAndInvoke;
  }

  it('pauses an existing-chat trigger without submitting the form configuration', async () => {
    targetType = 'cloud_agent_chat';
    triggerQuery = { data: defaultTriggerData() };
    updateMutation.mockResolvedValue(undefined);
    await render();
    const button = [...container.querySelectorAll('button')].find(
      element => element.textContent === 'Pause trigger'
    );
    if (!button) throw new Error('Pause trigger button missing');
    const confirm = jest.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const originalConfirm = Object.getOwnPropertyDescriptor(window, 'confirm');
    Object.defineProperty(window, 'confirm', { configurable: true, value: confirm });
    try {
      await act(async () => button.click());
      expect(updateMutation).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledWith(
        'Pause this trigger? Unsaved changes will be discarded.'
      );
      await act(async () => button.click());
    } finally {
      if (originalConfirm) Object.defineProperty(window, 'confirm', originalConfirm);
      else Reflect.deleteProperty(window, 'confirm');
    }
    expect(updateMutation).toHaveBeenCalledWith({
      triggerId: 'daily-report',
      organizationId: 'org-1',
      isActive: false,
    });
    expect(invokeTrigger).not.toHaveBeenCalled();
  });

  it('awaits the saved current configuration before invoking in the organization namespace', async () => {
    let resolveUpdate: () => void = () => undefined;
    updateMutation.mockReturnValue(
      new Promise<void>(resolve => {
        resolveUpdate = resolve;
      })
    );
    const onSaveAndInvoke = await render();
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = onSaveAndInvoke(data);
    });
    expect(invokeTrigger).not.toHaveBeenCalled();
    expect(updateMutation).toHaveBeenCalledWith(
      expect.objectContaining({ promptTemplate: 'Current prompt', organizationId: 'org-1' })
    );
    await act(async () => {
      resolveUpdate();
      await pending;
    });
    expect(invokeTrigger).toHaveBeenCalledWith('daily-report');
  });

  it('does not invoke when saving fails and permits retry after either failure', async () => {
    updateMutation.mockRejectedValueOnce(new Error('save failed')).mockResolvedValue(undefined);
    invokeTrigger
      .mockRejectedValueOnce(new Error('invoke failed'))
      .mockResolvedValueOnce({ requestId: 'request-1' });
    const onSaveAndInvoke = await render();
    await act(async () => {
      await onSaveAndInvoke(data);
    });
    expect(invokeTrigger).not.toHaveBeenCalled();
    await act(async () => {
      await onSaveAndInvoke(data);
    });
    expect(updateMutation).toHaveBeenCalledTimes(2);
    expect(invokeTrigger).toHaveBeenCalledTimes(1);
    await act(async () => {
      await onSaveAndInvoke(data);
    });
    expect(updateMutation).toHaveBeenCalledTimes(3);
    expect(invokeTrigger).toHaveBeenCalledTimes(2);
  });

  it('initializes the saved environment and forwards changes, clears, and omissions', async () => {
    updateMutation.mockResolvedValue(undefined);
    await render();

    expect(formProps?.initialData?.environmentId).toBe(savedEnvironmentId);
    const onSubmit = formProps?.onSubmit;
    if (!onSubmit) throw new Error('submit callback missing');

    await act(async () => {
      await onSubmit({ ...data, environmentId: savedEnvironmentId });
    });
    expect(updateMutation).toHaveBeenLastCalledWith(
      expect.objectContaining({ environmentId: savedEnvironmentId })
    );

    await act(async () => {
      await onSubmit({ ...data, environmentId: null });
    });
    expect(updateMutation).toHaveBeenLastCalledWith(
      expect.objectContaining({ environmentId: null })
    );

    await act(async () => {
      await onSubmit({ ...data, environmentId: undefined });
    });
    const [omitted] = updateMutation.mock.calls.at(-1) ?? [];
    expect((omitted as { environmentId?: string | null }).environmentId).toBeUndefined();
  });

  it('forwards a selected environment when saving and invoking', async () => {
    updateMutation.mockResolvedValue(undefined);
    const onSaveAndInvoke = await render();

    await act(async () => {
      await onSaveAndInvoke({ ...data, environmentId: savedEnvironmentId });
    });

    expect(updateMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: savedEnvironmentId,
        expectedUpdatedAt: '2026-01-01T00:00:00.000000Z',
        expectedIsActive: true,
      })
    );
    expect(invokeTrigger).toHaveBeenCalledWith('daily-report');
  });

  it('forwards concurrency preconditions and refetches when the save conflicts', async () => {
    refetchTrigger.mockClear();
    updateMutation.mockResolvedValue(undefined);
    await render();
    const onSubmit = formProps?.onSubmit;
    if (!onSubmit) throw new Error('submit callback missing');

    await act(async () => {
      await onSubmit(data);
    });
    expect(updateMutation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        expectedUpdatedAt: '2026-01-01T00:00:00.000000Z',
        expectedIsActive: true,
      })
    );

    const conflict = Object.assign(new Error('Trigger changed since it was loaded.'), {
      data: { code: 'CONFLICT' },
    });
    refetchTrigger.mockClear();
    updateMutation.mockRejectedValueOnce(conflict);
    await act(async () => {
      await expect(onSubmit(data)).rejects.toBe(conflict);
    });
    expect(refetchTrigger).toHaveBeenCalledTimes(1);
  });

  it('omits webhookAuth when an unauthenticated trigger keeps authentication disabled', async () => {
    updateMutation.mockResolvedValue(undefined);
    triggerQuery = {
      data: {
        ...defaultTriggerData(),
        activationMode: 'webhook',
        webhookAuthConfigured: false,
      },
    };
    const onSubmit = (await renderForm()).onSubmit;
    if (!onSubmit) throw new Error('submit callback missing');

    await act(async () => {
      await onSubmit({
        ...data,
        activationMode: 'webhook',
        webhookAuth: { enabled: false },
      });
    });

    const [input] = updateMutation.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(input as object, 'webhookAuth')).toBe(false);
  });

  it('omits webhookAuth when the form does not provide it', async () => {
    updateMutation.mockResolvedValue(undefined);
    triggerQuery = {
      data: {
        ...defaultTriggerData(),
        activationMode: 'webhook',
        webhookAuthConfigured: false,
      },
    };
    const onSubmit = (await renderForm()).onSubmit;
    if (!onSubmit) throw new Error('submit callback missing');

    await act(async () => {
      await onSubmit({
        ...data,
        activationMode: 'webhook',
        webhookAuth: undefined,
      });
    });

    const [input] = updateMutation.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(input as object, 'webhookAuth')).toBe(false);
  });

  it('omits webhookAuth for scheduled trigger edits', async () => {
    updateMutation.mockResolvedValue(undefined);
    triggerQuery = { data: defaultTriggerData() };
    await render();
    const onSubmit = formProps?.onSubmit;
    if (!onSubmit) throw new Error('submit callback missing');

    await act(async () => {
      await onSubmit({
        ...data,
        webhookAuth: { enabled: false },
      });
    });

    const [input] = updateMutation.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(input as object, 'webhookAuth')).toBe(false);
  });

  it('omits unchanged enabled webhookAuth using normalized header comparison', async () => {
    updateMutation.mockResolvedValue(undefined);
    triggerQuery = {
      data: {
        ...defaultTriggerData(),
        activationMode: 'webhook',
        webhookAuthConfigured: true,
        webhookAuthHeader: 'X-Webhook-Secret',
      },
    };
    const onSubmit = (await renderForm()).onSubmit;
    if (!onSubmit) throw new Error('submit callback missing');

    await act(async () => {
      await onSubmit({
        ...data,
        activationMode: 'webhook',
        webhookAuth: { enabled: true, header: ' x-webhook-secret ' },
      });
    });

    const [input] = updateMutation.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(input as object, 'webhookAuth')).toBe(false);
  });

  it('sends explicit disable only when disabling configured webhook authentication', async () => {
    updateMutation.mockResolvedValue(undefined);
    triggerQuery = {
      data: {
        ...defaultTriggerData(),
        activationMode: 'webhook',
        webhookAuthConfigured: true,
        webhookAuthHeader: 'x-webhook-secret',
      },
    };
    const onSubmit = (await renderForm()).onSubmit;
    if (!onSubmit) throw new Error('submit callback missing');

    await act(async () => {
      await onSubmit({
        ...data,
        activationMode: 'webhook',
        webhookAuth: { enabled: false },
      });
    });

    expect(updateMutation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        webhookAuth: { header: null, secret: null },
      })
    );
  });

  it('sends webhookAuth when enabling authentication on a disabled trigger', async () => {
    updateMutation.mockResolvedValue(undefined);
    triggerQuery = {
      data: {
        ...defaultTriggerData(),
        activationMode: 'webhook',
        webhookAuthConfigured: false,
      },
    };
    const onSubmit = (await renderForm()).onSubmit;
    if (!onSubmit) throw new Error('submit callback missing');
    const secret = '0123456789abcdef';

    await act(async () => {
      await onSubmit({
        ...data,
        activationMode: 'webhook',
        webhookAuth: { enabled: true, header: 'x-new-header', secret },
      });
    });

    expect(updateMutation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        webhookAuth: { header: 'x-new-header', secret },
      })
    );
  });

  it('sends webhookAuth for header changes and secret rotation', async () => {
    updateMutation.mockResolvedValue(undefined);
    triggerQuery = {
      data: {
        ...defaultTriggerData(),
        activationMode: 'webhook',
        webhookAuthConfigured: true,
        webhookAuthHeader: 'x-webhook-secret',
      },
    };
    const onSubmit = (await renderForm()).onSubmit;
    if (!onSubmit) throw new Error('submit callback missing');

    await act(async () => {
      await onSubmit({
        ...data,
        activationMode: 'webhook',
        webhookAuth: { enabled: true, header: 'x-rotated-header' },
      });
    });
    expect(updateMutation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        webhookAuth: { header: 'x-rotated-header' },
      })
    );

    const secret = 'fedcba9876543210';
    await act(async () => {
      await onSubmit({
        ...data,
        activationMode: 'webhook',
        webhookAuth: { enabled: true, header: 'X-Webhook-Secret', secret },
      });
    });
    expect(updateMutation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        webhookAuth: { header: 'X-Webhook-Secret', secret },
      })
    );
  });
});

describe('EditWebhookTriggerContent query gating', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    formProps = undefined;
    targetType = 'cloud_agent';
    triggerQuery = { data: defaultTriggerData() };
    retryCapabilitiesData = undefined;
    capabilitiesFetching = false;
    queryCalls.length = 0;
    mockUseModelSelectorList.mockClear();
    mockRefetchCapabilities.mockReset();
  });

  async function renderContent(organizationId: string | null = 'org-1') {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    await act(async () => {
      root?.render(
        createElement(EditWebhookTriggerContent, {
          params: Promise.resolve({ triggerId: 'daily-report' }),
          organizationId: organizationId ?? undefined,
        })
      );
      await Promise.resolve();
    });
  }

  it.each([
    ['organization route', 'org-1'],
    ['personal route', null],
  ])(
    'starts the model catalog in parallel while the trigger is loading on the %s',
    async (_, routeOrganizationId) => {
      triggerQuery = { data: undefined, isLoading: true };
      await renderContent(routeOrganizationId);

      expect(mockUseModelSelectorList).toHaveBeenCalledWith(
        routeOrganizationId ?? undefined,
        true,
        'shared_services',
        MODEL_CATALOG_CACHE_OPTIONS
      );
      expect(queryCalls.find(call => call.kind === 'capabilities')?.enabled).toBe(false);
      expect(formProps).toBeUndefined();
    }
  );

  it('disables the model catalog once a pending trigger resolves to a non-editable or error state', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const renderWith = async () => {
      await act(async () => {
        root?.render(
          createElement(EditWebhookTriggerContent, {
            params: Promise.resolve({ triggerId: 'daily-report' }),
            organizationId: 'org-1',
          })
        );
        await Promise.resolve();
      });
    };

    triggerQuery = { data: undefined, isLoading: true };
    await renderWith();
    expect(mockUseModelSelectorList).toHaveBeenLastCalledWith(
      'org-1',
      true,
      'shared_services',
      MODEL_CATALOG_CACHE_OPTIONS
    );

    const resolvedStates: Array<typeof triggerQuery> = [
      { data: { ...defaultTriggerData(), canEdit: false, canEditReason: 'role' } },
      { data: { ...defaultTriggerData(), targetType: 'kiloclaw_chat' } },
      { data: undefined, isLoading: false, error: new Error('boom') },
    ];
    for (const state of resolvedStates) {
      triggerQuery = state;
      await renderWith();
      expect(mockUseModelSelectorList).toHaveBeenLastCalledWith(
        'org-1',
        false,
        'shared_services',
        MODEL_CATALOG_CACHE_OPTIONS
      );
      expect(queryCalls.filter(call => call.kind === 'capabilities').at(-1)?.enabled).toBe(false);
    }
  });

  it.each([
    ['read-only role', { canEdit: false, canEditReason: 'role' }],
    ['creator-run lock', { canEdit: false, canEditReason: 'creator_run' }],
  ])('skips repositories, models, and capabilities for a %s trigger', async (_, state) => {
    triggerQuery = { data: { ...defaultTriggerData(), ...state } };
    await renderContent();

    expect(queryCalls.some(call => call.kind === 'repos')).toBe(false);
    expect(mockUseModelSelectorList).toHaveBeenCalledWith(
      'org-1',
      false,
      'shared_services',
      MODEL_CATALOG_CACHE_OPTIONS
    );
    expect(queryCalls.find(call => call.kind === 'capabilities')?.enabled).toBe(false);
    expect(formProps).toBeUndefined();
  });

  it('skips repositories and models when the trigger failed to load', async () => {
    triggerQuery = { data: undefined, isLoading: false, error: new Error('boom') };
    await renderContent();

    expect(queryCalls.some(call => call.kind === 'repos')).toBe(false);
    expect(mockUseModelSelectorList).toHaveBeenCalledWith(
      'org-1',
      false,
      'shared_services',
      MODEL_CATALOG_CACHE_OPTIONS
    );
    expect(queryCalls.find(call => call.kind === 'capabilities')?.enabled).toBe(false);
    expect(formProps).toBeUndefined();
  });

  it('keeps capabilities disabled for a read-only trigger with a degraded read', async () => {
    triggerQuery = {
      data: {
        ...defaultTriggerData(),
        canEdit: false,
        canEditReason: 'creator_run',
        capabilitiesError: true,
      },
    };
    await renderContent();

    expect(mockUseModelSelectorList).toHaveBeenCalledWith(
      'org-1',
      false,
      'shared_services',
      MODEL_CATALOG_CACHE_OPTIONS
    );
    expect(queryCalls.find(call => call.kind === 'capabilities')?.enabled).toBe(false);
    expect(formProps).toBeUndefined();
  });

  it('skips repositories, models, and capabilities for a kiloclaw_chat trigger', async () => {
    triggerQuery = { data: { ...defaultTriggerData(), targetType: 'kiloclaw_chat' } };
    await renderContent();

    expect(queryCalls.some(call => call.kind === 'repos')).toBe(false);
    expect(mockUseModelSelectorList).toHaveBeenCalledWith(
      'org-1',
      false,
      'shared_services',
      MODEL_CATALOG_CACHE_OPTIONS
    );
    expect(queryCalls.find(call => call.kind === 'capabilities')?.enabled).toBe(false);
    expect(formProps).toBeUndefined();
  });

  it('requests capabilities with the trigger and does not fire a separate capabilities query', async () => {
    retryCapabilitiesData = {
      canSetSandboxAllocation: false,
      sandboxSelection: { enabled: false, options: [] },
    };
    triggerQuery = {
      data: {
        ...defaultTriggerData(),
        canSetSandboxAllocation: true,
        sandboxSelection: { enabled: true, options: [] },
      },
    };
    mockUseModelSelectorList.mockReturnValueOnce({
      data: { data: [{ id: 'alpha', name: 'Alpha' }] },
      isLoading: false,
    });
    await renderContent();

    expect(queryCalls.find(call => call.kind === 'trigger')?.input).toMatchObject({
      triggerId: 'daily-report',
      organizationId: 'org-1',
      includeCapabilities: true,
    });
    expect(queryCalls.find(call => call.kind === 'capabilities')?.enabled).toBe(false);
    expect(mockUseModelSelectorList).toHaveBeenCalledWith(
      'org-1',
      true,
      'shared_services',
      MODEL_CATALOG_CACHE_OPTIONS
    );
    expect(formProps?.canSetSandboxAllocation).toBe(true);
    expect(formProps?.sandboxSelection).toEqual({ enabled: true, options: [] });
    expect(formProps?.hasCapabilitiesError).toBe(false);
    expect(formProps?.models?.[0]).toMatchObject({ id: 'alpha', name: 'Alpha' });
  });

  it('keeps the retry query disabled and adopts capabilities after a manual retry', async () => {
    triggerQuery = {
      data: { ...defaultTriggerData(), canSetSandboxAllocation: false, capabilitiesError: true },
    };
    await renderContent();

    const capsCall = queryCalls.find(call => call.kind === 'capabilities');
    expect(capsCall?.enabled).toBe(false);
    expect(formProps?.hasCapabilitiesError).toBe(true);
    expect(formProps?.canSetSandboxAllocation).toBe(false);

    const retriedCapabilities = {
      canSetSandboxAllocation: true,
      sandboxSelection: { enabled: true, options: [] },
    };
    retryCapabilitiesData = retriedCapabilities;
    mockRefetchCapabilities.mockResolvedValue({ data: retriedCapabilities });
    await act(async () => {
      await Promise.resolve(formProps?.onRetryCapabilities?.());
      root?.render(
        createElement(EditWebhookTriggerContent, {
          params: Promise.resolve({ triggerId: 'daily-report' }),
          organizationId: 'org-1',
        })
      );
    });
    expect(mockRefetchCapabilities).toHaveBeenCalledTimes(1);
    expect(formProps?.hasCapabilitiesError).toBe(false);
    expect(formProps?.canSetSandboxAllocation).toBe(true);
    expect(formProps?.sandboxSelection).toEqual(retriedCapabilities.sandboxSelection);

    triggerQuery = {
      data: { ...defaultTriggerData(), canSetSandboxAllocation: false, capabilitiesError: true },
    };
    await act(async () => {
      root?.render(
        createElement(EditWebhookTriggerContent, {
          params: Promise.resolve({ triggerId: 'daily-report' }),
          organizationId: 'org-1',
        })
      );
    });
    expect(formProps?.hasCapabilitiesError).toBe(false);
    expect(formProps?.canSetSandboxAllocation).toBe(true);
    expect(formProps?.sandboxSelection).toEqual(retriedCapabilities.sandboxSelection);

    triggerQuery = {
      data: { ...defaultTriggerData(), canSetSandboxAllocation: false, capabilitiesError: false },
    };
    await act(async () => {
      root?.render(
        createElement(EditWebhookTriggerContent, {
          params: Promise.resolve({ triggerId: 'daily-report' }),
          organizationId: 'org-1',
        })
      );
    });
    expect(formProps?.hasCapabilitiesError).toBe(false);
    expect(formProps?.canSetSandboxAllocation).toBe(false);
  });
});
