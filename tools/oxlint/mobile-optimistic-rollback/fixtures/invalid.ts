declare const queryClient: {
  setQueryData: (key: unknown, data: unknown) => void;
  setQueriesData: (filter: unknown, updater: (old: unknown) => unknown) => void;
  removeQueries: (filter: unknown) => void;
};
declare const isLatestMutationGeneration: (key: string, generation: number) => boolean;
declare const toast: { error: (message: string) => void };
declare const flag: boolean;

export const directWrite = {
  mutationFn: async () => undefined,
  onMutate: async () => ({ previous: 'before', generation: 1 }),
  onError: (error: unknown, _input: unknown, context: { previous: string; generation: number }) => {
    void context;
    queryClient.setQueryData(['key'], context.previous); // reported
  },
};

export const unguardedQueriesWrite = {
  onError: (
    error: unknown,
    _input: unknown,
    context: { previous: unknown; generation: number }
  ) => {
    void error;
    queryClient.setQueriesData({ queryKey: ['key'] }, () => context.previous); // reported
  },
};

export const unguardedRemove = {
  onError: (_error: unknown, _input: unknown, context: { generation: number }) => {
    void context;
    queryClient.removeQueries({ queryKey: ['key'] }); // reported
  },
};

export const negatedGuardBranch = {
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    if (!isLatestMutationGeneration('key', context.generation)) {
      queryClient.setQueryData(['key'], context.previous); // reported
    }
  },
};

export const elseBranchOfGuard = {
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    if (isLatestMutationGeneration('key', context.generation)) {
      toast.error('stale');
    } else {
      queryClient.setQueryData(['key'], context.previous); // reported
    }
  },
};

export const unrelatedCondition = {
  onError: (
    _error: unknown,
    _input: unknown,
    context?: { previous: string; generation: number }
  ) => {
    if (context) {
      queryClient.setQueryData(['key'], context.previous); // reported
    }
  },
};

export const disjunctiveGuard = {
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    if (isLatestMutationGeneration('key', context.generation) || flag) {
      queryClient.setQueryData(['key'], context.previous); // reported
    }
  },
};

export const guardWithoutExit = {
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    if (isLatestMutationGeneration('key', context.generation)) {
      toast.error('latest');
    }
    queryClient.setQueryData(['key'], context.previous); // reported
  },
};

export const writeBeforeGuard = {
  onError: (
    _error: unknown,
    _input: unknown,
    context: { previous: string; generation: number }
  ) => {
    queryClient.setQueryData(['key'], context.previous); // reported
    if (isLatestMutationGeneration('key', context.generation)) {
      toast.error('ok');
    }
  },
};
