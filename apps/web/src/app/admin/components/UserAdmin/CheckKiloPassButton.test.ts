import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryClientProvider, type UseMutationOptions } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type CheckKiloPassButtonComponent from './CheckKiloPassButton';

type KiloPassThresholds = { kilo_pass_threshold: number | null };
type CheckKiloPassInput = { userId: string };
type CheckKiloPassResult = {
  before: KiloPassThresholds;
  after: KiloPassThresholds | null;
};
type CheckKiloPassMutationOptions = UseMutationOptions<
  CheckKiloPassResult,
  Error,
  CheckKiloPassInput
>;

const mockCheckKiloPass = jest.fn<(input: CheckKiloPassInput) => Promise<CheckKiloPassResult>>();
const mockToast = { message: jest.fn(), success: jest.fn(), error: jest.fn() };

function queryKey(input?: unknown) {
  const path = ['admin', 'users', 'getKiloPassState'];
  return input === undefined ? [path, { type: 'query' }] : [path, { input, type: 'query' }];
}

const mockTrpc = {
  admin: {
    users: {
      checkKiloPass: {
        mutationOptions: (options?: CheckKiloPassMutationOptions) => ({
          ...options,
          mutationFn: mockCheckKiloPass,
        }),
      },
      getKiloPassState: {
        queryKey,
      },
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));
jest.mock('sonner', () => ({ toast: mockToast }));

async function settle(action: () => void) {
  await act(async () => {
    action();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });
}

const targetUserId = '00000000-0000-4000-8000-000000000001';
const otherUserId = '00000000-0000-4000-8000-000000000002';

describe('CheckKiloPassButton', () => {
  let dom: ReturnType<typeof installLinkedom>;
  let root: Root;
  let queryClient: QueryClient;
  let createRoot: typeof createReactRoot;
  let CheckKiloPassButton: typeof CheckKiloPassButtonComponent;
  let targetKey: readonly unknown[];
  let otherKey: readonly unknown[];

  function button() {
    const found = dom.container.querySelector('button');
    if (!found) throw new Error('Check bonus button missing');
    return found;
  }

  function seedQueries() {
    targetKey = queryKey({ userId: targetUserId });
    otherKey = queryKey({ userId: otherUserId });
    queryClient.setQueryData(targetKey, { subscription: null });
    queryClient.setQueryData(otherKey, { subscription: null });
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCheckKiloPass.mockReset();
    dom = installLinkedom({ location: new URL('https://example.test/') });
    ({ createRoot } = await import('react-dom/client'));
    ({ default: CheckKiloPassButton } = await import('./CheckKiloPassButton'));
    queryClient = new QueryClient({
      defaultOptions: { mutations: { retry: false, gcTime: Infinity } },
    });
    seedQueries();
    act(() => {
      root = createRoot(dom.container);
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CheckKiloPassButton, { userId: targetUserId })
        )
      );
    });
  });

  afterEach(() => {
    try {
      act(() => root?.unmount());
      queryClient?.clear();
    } finally {
      dom?.cleanup();
    }
  });

  it.each([
    {
      name: 'no threshold set',
      result: { before: { kilo_pass_threshold: null }, after: null },
      toastKind: 'message' as const,
      expectedToast: 'Kilo Pass: no threshold set',
    },
    {
      name: 'threshold cleared',
      result: { before: { kilo_pass_threshold: 100 }, after: null },
      toastKind: 'success' as const,
      expectedToast: 'Kilo Pass: bonus check ran (threshold cleared)',
    },
    {
      name: 'not yet eligible',
      result: { before: { kilo_pass_threshold: 100 }, after: { kilo_pass_threshold: 100 } },
      toastKind: 'message' as const,
      expectedToast: 'Kilo Pass: bonus check ran (not yet eligible)',
    },
  ])(
    'invalidates only the target user state on success: $name',
    async ({ result, toastKind, expectedToast }) => {
      mockCheckKiloPass.mockResolvedValueOnce(result);

      await settle(() => button().click());

      expect(mockCheckKiloPass.mock.calls[0]?.[0]).toEqual({ userId: targetUserId });
      expect(queryClient.getQueryState(targetKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false);
      expect(mockToast[toastKind]).toHaveBeenCalledWith(expectedToast);
    }
  );

  it('keeps cached state valid and shows error toast on mutation failure', async () => {
    mockCheckKiloPass.mockRejectedValueOnce(new Error('Kilo Pass unavailable'));

    await settle(() => button().click());

    expect(queryClient.getQueryState(targetKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false);
    expect(mockToast.error).toHaveBeenCalledWith('Kilo Pass unavailable');
  });
});
