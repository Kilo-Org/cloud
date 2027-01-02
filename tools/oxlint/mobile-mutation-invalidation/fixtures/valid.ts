import { useMutation } from '@tanstack/react-query';
import type { useMutation as typeOnlyUseMutation } from '@tanstack/react-query';

declare const queryClient: {
  invalidateQueries: (filters?: unknown) => Promise<void>;
};
declare const trpc: {
  item: { update: { mutationOptions: (options?: Record<string, unknown>) => object } };
};
declare function invalidateReviewCaches(): Promise<void>;
declare function otherWork(): Promise<void>;
declare const mutationFn: () => Promise<unknown>;
declare function unrelated(options: Record<string, unknown>): unknown;
declare const useMutationFromElsewhere: (options: Record<string, unknown>) => unknown;

export const fireAndForget = useMutation({
  mutationFn,
  onSettled: () => {
    void queryClient.invalidateQueries();
    void invalidateReviewCaches();
  },
});

export const asyncFireAndForget = useMutation({
  mutationFn,
  onSuccess: async () => {
    void queryClient.invalidateQueries();
  },
});

export const nonInvalidationAwait = useMutation({
  mutationFn,
  onError: async () => {
    await otherWork();
    await Promise.all([otherWork()]);
  },
});

export const nestedFunction = useMutation({
  mutationFn,
  onSettled: async () => {
    const refresh = async () => {
      await queryClient.invalidateQueries();
      await invalidateReviewCaches();
    };
    void refresh();
  },
});

export const onMutateAllowed = useMutation({
  mutationFn,
  onMutate: async () => {
    await queryClient.invalidateQueries();
  },
});

export const mutationFnAllowed = useMutation({
  mutationFn: async () => {
    await queryClient.invalidateQueries();
    await invalidateReviewCaches();
  },
});

export const mutationOptionsFireAndForget = trpc.item.update.mutationOptions({
  onSuccess: () => {
    void invalidateReviewCaches();
  },
});

export const elsewhere = {
  onSettled: async () => {
    await queryClient.invalidateQueries();
  },
  onSuccess: async () => {
    await invalidateReviewCaches();
  },
};

export async function standaloneHelper() {
  await queryClient.invalidateQueries();
  await invalidateReviewCaches();
}

export const callbackOutsideMutation = () => {
  const run = async () => {
    await queryClient.invalidateQueries();
  };
  return run;
};

export const unrelatedCall = unrelated({
  onSettled: async () => {
    await invalidateReviewCaches();
  },
});

export const shadowed = (() => {
  const useMutation = (options: Record<string, unknown>) => options;
  return useMutation({
    onSettled: async () => {
      await invalidateReviewCaches();
    },
  });
})();

export const localUnrelated = useMutationFromElsewhere({
  onSettled: async () => {
    await invalidateReviewCaches();
  },
});

export const typeOnly = typeOnlyUseMutation({
  onSettled: async () => {
    await invalidateReviewCaches();
  },
});

export const assertedNonInvalidationAwait = useMutation({
  mutationFn,
  onSettled: async () => {
    const value = (await otherWork()) as unknown;
    void value;
  },
});

export const computedIdentifierKey = (() => {
  const onSettled = 'onMutate';
  return useMutation({
    mutationFn,
    [onSettled]: async () => {
      await invalidateReviewCaches();
    },
  });
})();

export const voidConciseArrow = useMutation({
  mutationFn,
  onSettled: () => void queryClient.invalidateQueries(),
});

export const conciseOptionsVoidInvalidation = trpc.item.update.mutationOptions({
  onSuccess: () => void queryClient.invalidateQueries(),
});
