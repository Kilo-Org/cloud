import { useCallback } from 'react';
import { useMutation } from '@tanstack/react-query';
import { settleReviewerWrite } from '@/lib/hooks/reviewer-settled-refresh';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';

declare const queryClient: {
  invalidateQueries: (options?: unknown) => Promise<void>;
  refetchQueries: (options?: unknown) => Promise<void>;
  resetQueries: (options?: unknown) => Promise<void>;
  cancelQueries: (options?: unknown) => Promise<void>;
  setQueryData: (key: unknown, value: unknown) => unknown;
};
declare const trpc: {
  item: {
    update: {
      mutationOptions: (options?: Record<string, unknown>) => object;
    };
  };
};
declare const keys: { overview: readonly unknown[]; threads: readonly unknown[] };
declare const fetchSomething: () => Promise<void>;
declare const log: (value: unknown) => void;

async function backgroundRefresh() {
  await queryClient.invalidateQueries({ queryKey: keys.overview });
}

async function nonQueryRefresh() {
  await fetchSomething();
}

export const fireAndForgetVoid = useMutation({
  mutationFn: async () => undefined,
  onSuccess: () => {
    void queryClient.invalidateQueries({ queryKey: keys.overview });
  },
});

export const fireAndForgetStatement = useMutation({
  mutationFn: async () => undefined,
  onError: () => {
    queryClient.refetchQueries({ queryKey: keys.overview });
    reconcileFirstPage(queryClient, keys.threads);
  },
});

export const fireAndForgetHelper = useMutation({
  mutationFn: async () => undefined,
  onSuccess: () => {
    void backgroundRefresh();
  },
});

export const returnVoidHelper = useMutation({
  mutationFn: async () => undefined,
  onSuccess: () => {
    return void backgroundRefresh();
  },
});

export const fireAndForgetOptions = trpc.item.update.mutationOptions({
  onSettled: () => {
    void queryClient.invalidateQueries({ queryKey: keys.overview });
  },
});

export const awaitedCancel = useMutation({
  mutationFn: async () => undefined,
  onSuccess: async () => {
    await queryClient.cancelQueries({ queryKey: keys.overview });
    queryClient.setQueryData(keys.overview, { fresh: true });
  },
});

export const awaitedNonQuery = useMutation({
  mutationFn: async () => undefined,
  onError: async () => {
    await fetchSomething();
    await nonQueryRefresh();
  },
});

export const awaitedNonQueryPromiseAll = useMutation({
  mutationFn: async () => undefined,
  onSettled: async () => {
    await Promise.all([fetchSomething(), queryClient.cancelQueries({ queryKey: keys.overview })]);
    await Promise.allSettled([nonQueryRefresh()]);
  },
});

export const mutationFnAndOnMutateMayAwait = useMutation({
  mutationFn: async () => {
    await queryClient.invalidateQueries({ queryKey: keys.overview });
  },
  onMutate: async () => {
    await queryClient.refetchQueries({ queryKey: keys.overview });
  },
  onSuccess: () => {
    void queryClient.invalidateQueries({ queryKey: keys.overview });
  },
});

const nonMutationObject = {
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: keys.overview });
  },
  onError: () => queryClient.refetchQueries({ queryKey: keys.overview }),
  onSettled: async () => {
    await queryClient.resetQueries({ queryKey: keys.overview });
  },
};

const regularCallback = async () => {
  await queryClient.invalidateQueries({ queryKey: keys.overview });
};

export const callbackOutsideMutation = regularCallback;
export const objectOutsideMutation = nonMutationObject;

function legacyHandler() {
  return queryClient.invalidateQueries({ queryKey: keys.overview });
}

export const unrelatedCall = fetchSomething().then(() => legacyHandler());

const pendingRefresh = useCallback(async () => {
  await queryClient.refetchQueries({ queryKey: keys.overview });
}, [queryClient]);

export const fireAndForgetUseCallback = useMutation({
  mutationFn: async () => undefined,
  onSuccess: () => {
    void pendingRefresh();
  },
});

export const awaitedMappedNonQuery = useMutation({
  mutationFn: async () => undefined,
  onSettled: async () => {
    await Promise.all(
      keys.threads.map(async queryKey => {
        await queryClient.cancelQueries({ queryKey });
        await fetchSomething();
      })
    );
  },
});

export const fireAndForgetImportedHelper = useMutation({
  mutationFn: async () => undefined,
  onSettled: () => {
    void settleReviewerWrite(queryClient, 'personal', keys.overview);
  },
});

export const continuationBlockFireAndForget = useMutation({
  mutationFn: async () => undefined,
  onSuccess: () => {
    void fetchSomething().then(() => {
      queryClient.invalidateQueries({ queryKey: keys.overview });
    });
  },
});

export const expressionBodyAwaitedNonQuery = useMutation({
  mutationFn: async () => undefined,
  onSuccess: async () => log(await queryClient.cancelQueries({ queryKey: keys.overview })),
});
