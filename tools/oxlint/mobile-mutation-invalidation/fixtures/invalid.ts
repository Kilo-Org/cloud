import { useCallback } from 'react';
import { useMutation } from '@tanstack/react-query';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';

declare const queryClient: {
  invalidateQueries: (options?: unknown) => Promise<void>;
  refetchQueries: (options?: unknown) => Promise<void>;
  resetQueries: (options?: unknown) => Promise<void>;
};
declare const trpc: {
  item: {
    update: {
      mutationOptions: (options?: Record<string, unknown>) => object;
    };
  };
};
declare const keys: { overview: readonly unknown[]; threads: readonly unknown[] };

async function invalidateReviewCaches() {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: keys.overview }), // reported
    reconcileFirstPage(queryClient, keys.threads),
  ]);
}

const refreshOverview = async () => {
  await queryClient.invalidateQueries({ queryKey: keys.overview }); // reported
};

const handleSuccess = async () => {
  await queryClient.invalidateQueries({ queryKey: keys.overview }); // reported
};

async function handleFailure() {
  await queryClient.refetchQueries({ queryKey: keys.overview }); // reported
}

const syncRefresh = () => queryClient.invalidateQueries({ queryKey: keys.overview }); // reported

export const awaitedSuccess = useMutation({
  mutationFn: async () => undefined,
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: keys.overview }); // reported
  },
});

export const awaitedError = useMutation({
  mutationFn: async () => undefined,
  onError: async () => {
    await queryClient.refetchQueries({ queryKey: keys.overview }); // reported
  },
});

export const awaitedSettled = useMutation({
  mutationFn: async () => undefined,
  onSettled: async () => {
    await queryClient.resetQueries({ queryKey: keys.overview }); // reported
  },
});

export const returnedInvalidation = useMutation({
  mutationFn: async () => undefined,
  onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.overview }), // reported
});

export const awaitedReconcile = useMutation({
  mutationFn: async () => undefined,
  onSuccess: async () => {
    await reconcileFirstPage(queryClient, keys.threads); // reported
  },
});

export const awaitedPromiseAll = useMutation({
  mutationFn: async () => undefined,
  onSuccess: async () => {
    await Promise.all([queryClient.invalidateQueries({ queryKey: keys.overview })]); // reported
  },
});

export const returnedPromiseAllSettled = useMutation({
  mutationFn: async () => undefined,
  onError: () => Promise.allSettled([queryClient.refetchQueries({ queryKey: keys.overview })]), // reported
});

export const awaitedPromiseRace = useMutation({
  mutationFn: async () => undefined,
  onSettled: async () => {
    await Promise.race([queryClient.resetQueries({ queryKey: keys.overview })]); // reported
  },
});

export const awaitedHelper = useMutation({
  mutationFn: async () => undefined,
  onSuccess: async () => {
    await invalidateReviewCaches();
  },
});

export const returnedHelper = useMutation({
  mutationFn: async () => undefined,
  onSuccess: () => refreshOverview(),
});

export const referencedConstCallback = useMutation({
  mutationFn: async () => undefined,
  onSuccess: handleSuccess,
});

export const referencedFunctionCallback = useMutation({
  mutationFn: async () => undefined,
  onError: handleFailure,
});

export const referencedSyncCallback = useMutation({
  mutationFn: async () => undefined,
  onSettled: syncRefresh,
});

export const mutationOptionsAwaited = trpc.item.update.mutationOptions({
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: keys.overview }); // reported
  },
});

export const chainedThen = useMutation({
  mutationFn: async () => undefined,
  onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.overview }).then(() => undefined), // reported
});

const options = {
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: keys.overview }); // reported
  },
};

export const optionsIdentifier = useMutation(options);

export const inlineHelper = useMutation({
  mutationFn: async () => undefined,
  onSuccess: async () => {
    const refresh = async () => {
      await queryClient.refetchQueries({ queryKey: keys.overview }); // reported
    };
    await refresh();
  },
});

const callbackInvalidate = useCallback(async () => {
  await queryClient.invalidateQueries({ queryKey: keys.overview }); // reported
}, [queryClient]);

export const referencedUseCallback = useMutation({
  mutationFn: async () => undefined,
  onSuccess: callbackInvalidate,
});

export const awaitedMappedInvalidation = useMutation({
  mutationFn: async () => undefined,
  onSuccess: async () => {
    await Promise.all(
      keys.threads.map(async queryKey => {
        await queryClient.invalidateQueries({ queryKey }); // reported
      })
    );
  },
});
