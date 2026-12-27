import {
  useMutation as useQueryMutation,
  type useMutation as typeOnlyUseMutation,
} from '@tanstack/react-query';

declare const queryClient: {
  invalidateQueries: (filters?: unknown) => Promise<void>;
  refetchQueries: (filters?: unknown) => Promise<void>;
  resetQueries: (filters?: unknown) => Promise<void>;
  cancelQueries: (filters?: unknown) => Promise<void>;
};
declare const mutationFn: () => Promise<unknown>;
declare function unrelatedUseMutation(options: Record<string, unknown>): unknown;
declare const useMutationFromElsewhere: (options: Record<string, unknown>) => unknown;

async function refreshFireAndForget() {
  void queryClient.invalidateQueries();
}

function refreshSync() {
  void queryClient.invalidateQueries();
}

async function cancelOnly() {
  await queryClient.cancelQueries();
}

async function unrelatedWork() {
  await Promise.resolve();
}

export const voidSync = useQueryMutation({
  mutationFn,
  onSuccess: () => {
    void queryClient.invalidateQueries();
  },
});

export const bareSync = useQueryMutation({
  mutationFn,
  onSuccess: () => {
    queryClient.invalidateQueries();
  },
});

export const voidAsync = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    void queryClient.invalidateQueries();
  },
});

export const bareAsync = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    queryClient.invalidateQueries();
  },
});

export const voidReturn = useQueryMutation({
  mutationFn,
  onError: () => {
    return void queryClient.invalidateQueries();
  },
});

export const voidPromiseAll = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    void Promise.all([queryClient.invalidateQueries(), queryClient.refetchQueries()]);
  },
});

export const voidHelper = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    void refreshFireAndForget();
  },
});

export const syncHelper = useQueryMutation({
  mutationFn,
  onSuccess: refreshSync,
});

export const cancelAwaited = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    await cancelOnly();
  },
});

export const cancelAllAwaited = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    await Promise.all([queryClient.cancelQueries(), unrelatedWork()]);
  },
});

export const cancelImplicitReturn = useQueryMutation({
  mutationFn,
  onSuccess: () => Promise.all([queryClient.cancelQueries()]),
});

export const unrelatedAwaited = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    await unrelatedWork();
  },
});

export const onMutateAwaited = useQueryMutation({
  mutationFn,
  onMutate: async () => {
    await queryClient.invalidateQueries();
  },
});

export const mutationFnAwaited = useQueryMutation({
  mutationFn: async () => {
    await queryClient.invalidateQueries();
  },
});

export const nestedCallback = useQueryMutation({
  mutationFn,
  onSuccess: () => {
    void Promise.resolve().then(async () => {
      await queryClient.invalidateQueries();
    });
  },
});

export const nestedFunction = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    const later = async () => {
      await queryClient.invalidateQueries();
    };
    void later;
  },
});

export const unrelated = unrelatedUseMutation({
  onSuccess: async () => {
    await queryClient.invalidateQueries();
  },
});

export const localUnrelated = useMutationFromElsewhere({
  onSuccess: async () => {
    await queryClient.invalidateQueries();
  },
});

export const typeOnly = typeOnlyUseMutation({
  onSuccess: async () => {
    await queryClient.invalidateQueries();
  },
});

export function shadowed() {
  const useQueryMutation = (options: Record<string, unknown>) => options;
  return useQueryMutation({
    onSuccess: async () => {
      await queryClient.invalidateQueries();
    },
  });
}
