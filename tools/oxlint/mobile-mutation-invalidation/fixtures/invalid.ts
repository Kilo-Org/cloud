import { useMutation } from '@tanstack/react-query';
import * as query from '@tanstack/react-query';

declare const queryClient: {
  invalidateQueries: (filters?: unknown) => Promise<void>;
};
declare const trpc: {
  item: { update: { mutationOptions: (options?: Record<string, unknown>) => object } };
};
declare function invalidateReviewCaches(): Promise<void>;
declare function invalidate(): Promise<void>;
declare const mutationFn: () => Promise<unknown>;

export const settled = useMutation({
  mutationFn,
  onSettled: async () => {
    await queryClient.invalidateQueries(); // reported
  },
});

export const success = useMutation({
  mutationFn,
  onSuccess: async function () {
    await queryClient?.invalidateQueries(); // reported
  },
});

export const methodShorthand = useMutation({
  mutationFn,
  async onError() {
    await invalidateReviewCaches(); // reported
  },
});

export const allWrapped = query.useMutation({
  mutationFn,
  onSettled: async () => {
    await Promise.all([queryClient.invalidateQueries(), invalidateReviewCaches()]); // reported
  },
});

export const allSettledWrapped = useMutation({
  mutationFn,
  onSuccess: async () => {
    await Promise.allSettled([invalidateReviewCaches()]); // reported
  },
});

export const raceWrapped = trpc.item.update.mutationOptions({
  onError: async () => {
    await Promise.race([queryClient.invalidateQueries()]); // reported
  },
});

export const asserted = useMutation({
  mutationFn,
  onSettled: async () => {
    await (queryClient.invalidateQueries() as Promise<void>); // reported
  },
});

export const nestedBlock = useMutation({
  mutationFn,
  onSuccess: async () => {
    try {
      await invalidateReviewCaches(); // reported
    } finally {
      void queryClient.invalidateQueries();
    }
  },
});

export const computedKey = useMutation({
  mutationFn,
  ['onSettled']: async () => {
    await invalidateReviewCaches(); // reported
  },
});

export const assertedAwaitResult = useMutation({
  mutationFn,
  onSuccess: async () => {
    const result = (await queryClient.invalidateQueries()) as Promise<void>; // reported
    void result;
  },
});

export const nonNullAwaitResult = useMutation({
  mutationFn,
  onSettled: async () => {
    (await invalidateReviewCaches())!; // reported
  },
});

export const allAsConst = useMutation({
  mutationFn,
  onSettled: async () => {
    await Promise.all([queryClient.invalidateQueries()] as const); // reported
  },
});

export const bareInvalidateHelper = useMutation({
  mutationFn,
  onSuccess: async () => {
    await invalidate(); // reported
  },
});

export const returnedBlock = useMutation({
  mutationFn,
  onSettled: () => {
    return queryClient.invalidateQueries(); // reported
  },
});

export const returnedConciseArrow = useMutation({
  mutationFn,
  onSuccess: () => invalidateReviewCaches(), // reported
});

export const returnedCombinator = useMutation({
  mutationFn,
  onError: () => Promise.all([invalidateReviewCaches()]), // reported
});

export const computedNamespaceAccess = query['useMutation']({
  mutationFn,
  onSettled: async () => {
    await invalidateReviewCaches(); // reported
  },
});

export const conciseOptionsInvalidation = trpc.item.update.mutationOptions({
  onSuccess: () => queryClient.invalidateQueries(), // reported
});
