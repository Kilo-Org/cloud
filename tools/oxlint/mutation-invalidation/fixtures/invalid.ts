declare const useMutation: (options: Record<string, unknown>) => unknown;
declare const mutationOptions: (options: Record<string, unknown>) => unknown;
declare const trpc: {
  items: { save: { mutationOptions: (options: Record<string, unknown>) => unknown } };
};
declare const queryClient: {
  invalidateQueries: (options: Record<string, unknown>) => Promise<void>;
};
declare const invalidateReviewCaches: (queryClient: unknown, keys: unknown) => Promise<void>;
declare const reconcileFirstPage: (queryClient: unknown, keys: unknown) => Promise<void>;
declare const keys: unknown;

export const directInvalidate = useMutation({
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: ['items'] }); // reported
  },
});

export const helperInvalidate = useMutation({
  onSettled: async () => {
    await invalidateReviewCaches(queryClient, keys); // reported
  },
});

export const errorCallback = useMutation({
  onError: async () => {
    if (queryClient) {
      await queryClient.invalidateQueries({ queryKey: ['items'] }); // reported
    }
  },
});

export const trpcOptions = useMutation(
  trpc.items.save.mutationOptions({
    onSuccess: async () => {
      await Promise.all([queryClient.invalidateQueries(), reconcileFirstPage()]); // reported
    },
  })
);

export const standaloneOptions = mutationOptions({
  onSettled: async () => {
    await Promise.allSettled([invalidateReviewCaches(queryClient, keys)]); // reported
  },
});

export const raceInvalidation = useMutation({
  onSuccess: async () => {
    await Promise.race([queryClient.invalidateQueries({ queryKey: ['items'] })]); // reported
  },
});

export const anyInvalidation = useMutation({
  onError: async () => {
    await Promise.any([invalidateReviewCaches(queryClient, keys)]); // reported
  },
});
