import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { useCreateModel, useModelStatsList, useTriggerStatsUpdate, useUpdateModel } from './hooks';

jest.mock('@tanstack/react-query', () => ({
  useQuery: jest.fn(options => options),
  useMutation: jest.fn(options => options),
  useQueryClient: jest.fn(),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: jest.fn(),
}));

const mockedUseQuery = jest.mocked(useQuery);
const mockedUseMutation = jest.mocked(useMutation);
const mockedUseQueryClient = jest.mocked(useQueryClient);
const mockedUseTRPC = jest.mocked(useTRPC);

type QueryOptions = {
  queryKey: readonly unknown[];
  staleTime?: number;
  refetchOnWindowFocus?: boolean;
};

type MutationOptions = {
  onSuccess?: () => void;
};

const invalidateQueries = jest.fn();
const listQueryOptions = jest.fn((params: unknown) => ({
  queryKey: ['admin', 'modelStats', 'list', params],
}));
const mutationOptions = jest.fn((options: MutationOptions) => options);

beforeEach(() => {
  jest.clearAllMocks();
  mockedUseTRPC.mockReturnValue({
    admin: {
      modelStats: {
        list: { queryOptions: listQueryOptions },
        create: { mutationOptions },
        update: { mutationOptions },
        triggerSync: { mutationOptions },
        bustCache: { mutationOptions },
      },
    },
  } as unknown as ReturnType<typeof useTRPC>);
  mockedUseQueryClient.mockReturnValue({ invalidateQueries } as unknown as ReturnType<
    typeof useQueryClient
  >);
});

describe('useModelStatsList', () => {
  it('forwards list params and applies shared cache staleness settings', () => {
    const params = {
      page: 2,
      limit: 25,
      sortBy: 'name' as const,
      sortOrder: 'asc' as const,
      search: 'model',
      isActive: 'true' as const,
    };

    useModelStatsList(params);

    expect(listQueryOptions).toHaveBeenCalledWith(params);
    const options = mockedUseQuery.mock.calls.at(-1)![0] as unknown as QueryOptions;
    expect(options.queryKey).toEqual(['admin', 'modelStats', 'list', params]);
    expect(options.staleTime).toBe(60 * 1000);
    expect(options.refetchOnWindowFocus).toBe(false);
  });
});

describe.each([
  ['useCreateModel', useCreateModel],
  ['useUpdateModel', useUpdateModel],
  ['useTriggerStatsUpdate', useTriggerStatsUpdate],
])('%s', (_name, useHook) => {
  it('invalidates the cached model stats list after a successful mutation', () => {
    useHook();

    const options = mockedUseMutation.mock.calls.at(-1)![0] as unknown as MutationOptions;
    options.onSuccess?.();

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: [['admin', 'modelStats', 'list']],
    });
  });
});
