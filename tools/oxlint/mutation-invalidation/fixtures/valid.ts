declare const useMutation: (options: Record<string, unknown>) => unknown;
declare const useQuery: (options: Record<string, unknown>) => unknown;
declare const queryClient: {
  invalidateQueries: (options: Record<string, unknown>) => Promise<void>;
  fetchQuery: (options: Record<string, unknown>) => Promise<unknown>;
};
declare const invalidateReviewCaches: (queryClient: unknown, keys: unknown) => Promise<void>;
declare const announceForA11y: () => void;
declare const keys: unknown;
declare const queryKey: readonly unknown[];

export const voidInvalidation = useMutation({
  onSuccess: async () => {
    announceForA11y();
    void queryClient.invalidateQueries({ queryKey });
    void invalidateReviewCaches(queryClient, keys);
    void Promise.all([queryClient.invalidateQueries({ queryKey })]);
  },
});

export const voidInError = useMutation({
  onError: () => {
    void invalidateReviewCaches(queryClient, keys);
  },
});

export const awaitedOutsideCallback = async () => {
  await queryClient.invalidateQueries({ queryKey });
  await invalidateReviewCaches(queryClient, keys);
  await Promise.all([queryClient.invalidateQueries({ queryKey })]);
};

export const queryCallback = useQuery({
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey });
  },
});

export const awaitsNonInvalidation = useMutation({
  onSuccess: async () => {
    await queryClient.fetchQuery({ queryKey });
    await Promise.all([queryClient.fetchQuery({ queryKey })]);
  },
});

export const nonMutationObject = {
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey });
  },
  onError: async () => {
    await invalidateReviewCaches(queryClient, keys);
  },
  onSettled: async () => {
    await queryClient.invalidateQueries({ queryKey });
  },
};

export const nestedFunction = useMutation({
  onSuccess: () => {
    const refresh = async () => {
      await queryClient.invalidateQueries({ queryKey });
    };
    void refresh;
  },
});
