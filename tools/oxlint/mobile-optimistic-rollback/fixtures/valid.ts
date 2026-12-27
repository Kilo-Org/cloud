declare const queryClient: {
  setQueryData: (key: unknown, data: unknown) => void;
  setQueriesData: (filter: unknown, updater: (old: unknown) => unknown) => void;
  removeQueries: (filter: unknown) => void;
};
declare const isLatestMutationGeneration: (key: string, generation: number) => boolean;
declare const toast: { error: (message: string) => void };
declare const rollback: (context: { previous: string; generation: number }) => void;
declare const flag: boolean;

export const guardedWrite = {
  mutationFn: async () => undefined,
  onMutate: async () => ({ previous: 'before', generation: 1 }),
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    if (context && isLatestMutationGeneration('key', context.generation)) {
      queryClient.setQueryData(['key'], context.previous);
    }
    toast.error('failed');
  },
};

export const earlyReturnGuard = {
  onError: (
    _error: unknown,
    _input: unknown,
    context?: { previous: string; generation: number }
  ) => {
    if (!isLatestMutationGeneration('key', context?.generation ?? 0)) {
      return;
    }
    queryClient.setQueriesData({ queryKey: ['key'] }, () => context?.previous);
  },
};

export const compoundEarlyReturnGuard = {
  onError: (
    _error: unknown,
    _input: unknown,
    context?: { previous: string; generation: number }
  ) => {
    if (!context || !isLatestMutationGeneration('key', context.generation)) {
      return;
    }
    queryClient.removeQueries({ queryKey: ['key'] });
    queryClient.setQueryData(['key'], context.previous);
  },
};

export const negatedBranchElseIsGuarded = {
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    if (!isLatestMutationGeneration('key', context.generation)) {
      toast.error('stale');
    } else {
      queryClient.setQueryData(['key'], context.previous);
    }
  },
};

export const ternaryGuard = {
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    isLatestMutationGeneration('key', context.generation)
      ? queryClient.setQueryData(['key'], context.previous)
      : toast.error('stale');
  },
};

export const logicalGuard = {
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    context &&
      isLatestMutationGeneration('key', context.generation) &&
      queryClient.setQueryData(['key'], context.previous);
  },
};

export const onlyReportsErrors = {
  onError: (error: unknown, _input: unknown, _context: unknown) => {
    toast.error(String(error));
  },
};

export const senderOwnershipWithoutContextParameter = {
  onError: (_error: unknown, input: { id: string }) => {
    if (input.id === 'mine') {
      queryClient.setQueryData(['key'], 'previous');
    }
  },
};

export const optimisticWrite = {
  onMutate: async () => {
    queryClient.setQueryData(['key'], 'optimistic');
  },
  onError: (_error: unknown, _input: unknown, _context: unknown) => {
    toast.error('failed');
  },
};

export const successWrite = {
  onSuccess: (_data: unknown, _input: unknown, _context: unknown) => {
    queryClient.setQueryData(['key'], 'success');
  },
};

export const helperRollback = {
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    rollback(context);
    toast.error('failed');
  },
};

export const unrelatedFunction = (error: unknown, input: unknown, context: unknown) => {
  void error;
  void input;
  void context;
  queryClient.setQueryData(['key'], 'unrelated');
};
