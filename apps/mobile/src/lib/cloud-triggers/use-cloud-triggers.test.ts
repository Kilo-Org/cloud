import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useTriggerMutations } from './use-cloud-triggers';

type MutationOptions = {
  onError?: (error: Error, input: unknown, context: unknown) => void;
};

// useTriggerMutations registers its mutations in this order:
// setActive, remove, invoke.
const capturedMutations: MutationOptions[] = [];
const invalidateQueriesMock = vi.fn();
const toastErrorMock = vi.hoisted(() => vi.fn());
const announceMock = vi.hoisted(() => vi.fn());

const queryClientMock = {
  invalidateQueries: (...args: unknown[]) => invalidateQueriesMock(...args),
  cancelQueries: vi.fn(),
  getQueryData: vi.fn(),
  setQueryData: vi.fn(),
  removeQueries: vi.fn(),
};

vi.mock('@tanstack/react-query', () => ({
  useMutation: (options: MutationOptions) => {
    capturedMutations.push(options);
    return options;
  },
  useInfiniteQuery: vi.fn(),
  useQuery: vi.fn(),
  useQueryClient: () => queryClientMock,
}));

vi.mock('sonner-native', () => ({
  toast: { error: toastErrorMock },
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: announceMock },
}));

vi.mock('@/lib/trpc', () => ({
  trpcClient: {
    webhookTriggers: {
      list: { query: vi.fn() },
    },
  },
  useTRPC: () => ({
    webhookTriggers: {
      list: {
        queryKey: (input: unknown) => ['webhookTriggers', 'list', input],
        pathFilter: () => ({ queryKey: ['webhookTriggers', 'list'] }),
      },
      get: {
        queryKey: (input: unknown) => ['webhookTriggers', 'get', input],
      },
      listRequests: {
        pathFilter: () => ({ queryKey: ['webhookTriggers', 'listRequests'] }),
      },
      update: { mutationOptions: (options: MutationOptions) => options },
      delete: { mutationOptions: (options: MutationOptions) => options },
      invoke: { mutationOptions: (options: MutationOptions) => options },
    },
  }),
}));

describe('useTriggerMutations error announcements', () => {
  beforeEach(() => {
    capturedMutations.length = 0;
    invalidateQueriesMock.mockReset();
    toastErrorMock.mockReset();
    announceMock.mockReset();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shows and announces a failed active toggle', () => {
    useTriggerMutations(null, undefined);
    const message = 'Could not update trigger';

    capturedMutations[0]?.onError?.(new Error(message), {}, undefined);

    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(message);
    expect(announceMock).toHaveBeenCalledWith(message);
  });

  it('shows and announces a failed delete', () => {
    useTriggerMutations(null, undefined);
    const message = 'Could not delete trigger';

    capturedMutations[1]?.onError?.(new Error(message), undefined, undefined);

    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(message);
    expect(announceMock).toHaveBeenCalledWith(message);
  });

  it('shows and announces a failed invoke', () => {
    useTriggerMutations(null, undefined);
    const message = 'Could not run trigger';

    capturedMutations[2]?.onError?.(new Error(message), undefined, undefined);

    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(message);
    expect(announceMock).toHaveBeenCalledWith(message);
  });
});
