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

export function directRollback(): void {
  const client = queryClient();
  useMutation({
    onError: (error, input, context) => {
      client.setQueryData(queryKey(), context?.previous); // reported
      client.setQueriesData(queryKey(), context?.previous); // reported
      void error;
      void input;
    },
  });
}

export function loopRollback(): void {
  const client = queryClient();
  useMutation({
    onError: (_error, _input, context) => {
      for (const [key, data] of context?.previous ?? []) {
        client.setQueryData(key, data); // reported
      }
      const previous = context?.previous ?? [];
      for (const [key, data] of previous) {
        client.setQueriesData(key, () => data); // reported
      }
    },
  });
}
