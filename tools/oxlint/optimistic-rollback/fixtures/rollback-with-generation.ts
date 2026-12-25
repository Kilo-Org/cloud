type MutationContext = {
  previous?: [readonly unknown[], unknown][];
  generation?: number;
};

type MutationOptions = {
  onMutate?: () => Promise<MutationContext>;
  onError?: (error: unknown, input: unknown, context: MutationContext | undefined) => void;
};

type QueryClient = {
  setQueryData: (key: readonly unknown[], value: unknown) => void;
  setQueriesData: (key: readonly unknown[], updater: (old: unknown) => unknown) => void;
};

declare function useMutation(options: MutationOptions): void;
declare function queryClient(): QueryClient;
declare function queryKey(): readonly unknown[];
declare function isLatestMutationGeneration(key: string, generation: number): boolean;
declare function isLatestMutationGenerationForAccount(key: string, generation: number): boolean;
declare function restorePrevious(
  client: QueryClient,
  previous: [readonly unknown[], unknown][] | undefined
): void;

function guardedConditional(): void {
  const client = queryClient();
  useMutation({
    onError: (_error, _input, context) => {
      if (context?.previous && isLatestMutationGeneration('prefs', context.generation ?? 0)) {
        for (const [key, data] of context.previous) {
          client.setQueryData(key, data);
        }
      }
    },
  });
}

function earlyReturnGuard(): void {
  const client = queryClient();
  useMutation({
    onError: (_error, _input, context) => {
      if (!isLatestMutationGeneration('prefs', context?.generation ?? 0)) return;
      for (const [key, data] of context?.previous ?? []) {
        client.setQueryData(key, data);
      }
      client.setQueriesData(queryKey(), context?.previous);
    },
  });
}

function accountGuard(): void {
  const client = queryClient();
  useMutation({
    onError: (_error, _input, context) => {
      if (
        context?.previous &&
        isLatestMutationGenerationForAccount('prefs', context.generation ?? 0)
      ) {
        for (const [key, data] of context.previous) {
          client.setQueryData(key, data);
        }
      } else {
        return;
      }
    },
  });
}

function toastOnly(): void {
  useMutation({
    onError: (error, _input, context) => {
      void context?.previous;
      void error;
    },
  });
}

function helperDelegated(): void {
  const client = queryClient();
  useMutation({
    onError: (_error, _input, context) => {
      restorePrevious(client, context?.previous);
    },
  });
}
