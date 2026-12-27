import { useMutation } from '@tanstack/react-query';
import * as query from '@tanstack/react-query';
import { useMutation as mutateMutation } from '@tanstack/react-query';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';

declare const queryClient: {
  invalidateQueries: (filters?: Record<string, unknown>) => Promise<void>;
  refetchQueries: (filters?: Record<string, unknown>) => Promise<void>;
};
declare const trpc: {
  item: { update: { mutationOptions: (options?: Record<string, unknown>) => object } };
};
declare const keys: { readonly threads: readonly unknown[] };

export const directAwait = useMutation({
  // reported
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

export const promiseAllAwait = useMutation({
  // reported
  onSettled: async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['overview'] }),
      reconcileFirstPage(queryClient, keys.threads),
    ]);
  },
});

export const refetchAwait = useMutation({
  // reported
  onError: async () => {
    await queryClient.refetchQueries({ queryKey: ['threads'] });
  },
});

export const implicitReturnInvalidation = useMutation({
  onSuccess: () => queryClient.invalidateQueries({ queryKey: ['overview'] }), // reported
});

export const explicitReturnRefetch = useMutation({
  // reported
  onSettled: () => {
    return queryClient.refetchQueries({ queryKey: ['threads'] });
  },
});

export const mutationOptionsAwait = useMutation(
  trpc.item.update.mutationOptions({
    // reported
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['overview'] });
    },
  })
);

export const standaloneMutationOptions = trpc.item.update.mutationOptions({
  // reported
  onError: async () => {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

async function invalidateReviewCaches() {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['overview'] }),
    reconcileFirstPage(queryClient, keys.threads),
  ]);
}

export const helperAwait = useMutation({
  // reported
  onSuccess: async () => {
    await invalidateReviewCaches();
  },
});

export const helperPromiseAll = useMutation({
  // reported
  onSettled: async () => {
    await Promise.all([invalidateReviewCaches()]);
  },
});

const refreshOverview = () => queryClient.invalidateQueries({ queryKey: ['overview'] });

export const returnedHelperAwait = useMutation({
  // reported
  onSuccess: async () => {
    await refreshOverview();
  },
});

const shorthandCallback = async () => {
  await queryClient.invalidateQueries({ queryKey: ['overview'] });
};

export const shorthandReference = useMutation({
  onSuccess: shorthandCallback, // reported
});

const onSuccess = async () => {
  await queryClient.invalidateQueries({ queryKey: ['overview'] });
};

export const shorthandProperty = useMutation({ onSuccess }); // reported

export const methodShorthand = useMutation({
  // reported
  async onError() {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

export const namespaceImport = query.useMutation({
  // reported
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

export const aliasedImport = mutateMutation({
  // reported
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

export const functionExpression = useMutation({
  // reported
  onSuccess: async function () {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

export const allSettledAwait = useMutation({
  // reported
  onSuccess: async () => {
    await Promise.allSettled([reconcileFirstPage(queryClient, keys.threads)]);
  },
});
