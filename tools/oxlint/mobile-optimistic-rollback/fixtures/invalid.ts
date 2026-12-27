declare const useMutation: (options: Record<string, unknown>) => unknown;
declare const useQueryClient: () => {
  setQueryData: (key: unknown, data: unknown) => void;
  setQueriesData: (filter: unknown, data: unknown) => void;
};
declare const trpc: {
  item: { update: { mutationOptions: (options: Record<string, unknown>) => object } };
};

type MutationContext = { previous?: [unknown, unknown][]; generation: number };

export const loopRollback = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    for (const [key, data] of context?.previous ?? []) {
      queryClient.setQueryData(key, data); // reported
    }
  },
});

export const directRollback = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    if (context?.previous) {
      queryClient.setQueryData('key', context.previous); // reported
    }
  },
});

export const trpcOptionsRollback = useMutation(
  trpc.item.update.mutationOptions({
    onError: (_error, _input, context?: MutationContext) => {
      const queryClient = useQueryClient();
      for (const [key, data] of context?.previous ?? []) {
        queryClient.setQueryData(key, data); // reported
      }
    },
  })
);

export const setQueriesDataRollback = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    const previous = context?.previous;
    queryClient.setQueriesData({ queryKey: ['item'] }, previous); // reported
  },
});

export const aliasedContextRollback = useMutation({
  onError: (_error, _input, ctx?: MutationContext) => {
    const queryClient = useQueryClient();
    const snapshot = ctx?.previous;
    queryClient.setQueryData('key', snapshot); // reported
  },
});

export const unrelatedGuard = useMutation({
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    if (context?.previous && isCurrentAccount()) {
      queryClient.setQueryData('key', context.previous); // reported
    }
  },
});

export const sharedCallbacks = {
  onError: (_error, _input, context?: MutationContext) => {
    const queryClient = useQueryClient();
    for (const [key, data] of context?.previous ?? []) {
      queryClient.setQueryData(key, data); // reported
    }
  },
};
export const sharedRollback = useMutation(trpc.item.update.mutationOptions(sharedCallbacks));

declare const isCurrentAccount: () => boolean;
