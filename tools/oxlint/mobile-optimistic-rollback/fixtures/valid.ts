declare const useMutation: (options: Record<string, unknown>) => unknown;
declare const useQueryClient: () => {
  setQueryData: (key: unknown, data: unknown) => void;
  setQueriesData: (filter: unknown, data: unknown) => void;
  invalidateQueries: (filter: unknown) => void;
};
declare const trpc: {
  item: { update: { mutationOptions: (options: Record<string, unknown>) => object } };
};
declare const isLatestMutationGeneration: (key: string, generation: number) => boolean;
declare const nextMutationGeneration: (key: string) => number;
declare const rollbackOptimisticMutation: (queryClient: unknown, context: unknown) => void;
declare const revertBriefingDismissalUpdate: (current: unknown, reverts: unknown) => unknown;

type MutationContext = {
  previous?: [unknown, unknown][];
  generation: number;
  previousValue?: unknown;
  reverts?: unknown;
};

export const guardedLoop = useMutation({
  onMutate: async () => {
    const queryClient = useQueryClient();
    const generation = nextMutationGeneration('item');
    const previous = [];
    return { previous, generation };
  },
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    if (context?.previous && isLatestMutationGeneration('item', context.generation)) {
      for (const [key, data] of context.previous) {
        queryClient.setQueryData(key, data);
      }
    }
  },
});

export const earlyReturnGuard = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    if (!context || !isLatestMutationGeneration('item', context.generation)) {
      return;
    }
    for (const [key, data] of context.previous ?? []) {
      queryClient.setQueryData(key, data);
    }
  },
});

export const shortCircuitGuard = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    isLatestMutationGeneration('item', context?.generation ?? -1) &&
      queryClient.setQueryData('key', context?.previous);
  },
});

export const neggedElseGuard = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    if (!context || !isLatestMutationGeneration('item', context.generation)) {
      queryClient.invalidateQueries({ queryKey: ['item'] });
    } else {
      queryClient.setQueriesData({ queryKey: ['item'] }, context.previous);
    }
  },
});

export const guardedTrpcOptions = useMutation(
  trpc.item.update.mutationOptions({
    onError: (_error, _input, context?: MutationContext) => {
      const queryClient = useQueryClient();
      if (isLatestMutationGeneration('item', context?.generation ?? -1)) {
        queryClient.setQueryData('key', context?.previous);
      }
    },
  })
);

export const helperDelegated = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    rollbackOptimisticMutation(queryClient, context);
  },
});

export const reconcileOnly = useMutation({
  onError: () => {
    const queryClient = useQueryClient();
    queryClient.invalidateQueries({ queryKey: ['item'] });
  },
});

export const onSuccessWrite = useMutation({
  onSuccess: (_data, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    queryClient.setQueryData('key', context?.previous);
  },
});

export const deltaRevert = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    const current = queryClient.getQueryData('key');
    queryClient.setQueryData('key', revertBriefingDismissalUpdate(current, context?.reverts));
  },
});

export const unrelatedDataRestore = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    queryClient.setQueryData('key', context?.previousValue);
  },
});

export const nonMutationCallback = {
  onError: (_error: unknown, _input: unknown, context?: MutationContext) => {
    const queryClient = useQueryClient();
    queryClient.setQueryData('key', context?.previous);
  },
};
