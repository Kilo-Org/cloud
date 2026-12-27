import { useEffect } from 'react';
import { useMutation as tanstackUseMutation } from '@tanstack/react-query';
import { queryOptions } from 'some-other-library';
import { reconcileFirstPage } from '@/lib/query/infinite-retention';

declare const queryClient: {
  invalidateQueries: (filters?: Record<string, unknown>) => Promise<void>;
  refetchQueries: (filters?: Record<string, unknown>) => Promise<void>;
};
declare const trpc: {
  item: { update: { mutationOptions: (options?: Record<string, unknown>) => object } };
};
declare const keys: { readonly threads: readonly unknown[] };
declare const fetchThing: () => Promise<void>;
declare const saveThing: () => Promise<void>;

export const voidFireAndForget = tanstackUseMutation({
  onSuccess: () => {
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
    void reconcileFirstPage(queryClient, keys.threads);
  },
});

export const unreturnedFireAndForget = tanstackUseMutation({
  onSettled: () => {
    queryClient.invalidateQueries({ queryKey: ['overview'] });
    reconcileFirstPage(queryClient, keys.threads);
  },
});

export const asyncUnreturned = tanstackUseMutation({
  onSuccess: async () => {
    queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

export const voidArrow = tanstackUseMutation({
  onError: () => void queryClient.invalidateQueries({ queryKey: ['overview'] }),
});

export const voidReturn = tanstackUseMutation({
  onSuccess: async () => {
    return void queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

export const nonTerminalCallbacks = tanstackUseMutation({
  mutationFn: async () => {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
  onMutate: async () => {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

export const awaitedNonQueryWork = tanstackUseMutation({
  onSuccess: async () => {
    await fetchThing();
    await Promise.all([saveThing(), saveThing()]);
  },
});

async function saveRecord() {
  await saveThing();
}

export const awaitedLocalNonQueryHelper = tanstackUseMutation({
  onSuccess: async () => {
    await saveRecord();
  },
});

async function refreshInBackground() {
  await queryClient.invalidateQueries({ queryKey: ['overview'] });
}

export const helperDefinitionOnly = refreshInBackground;

export const helperCalledFireAndForget = tanstackUseMutation({
  onSuccess: () => {
    void refreshInBackground();
  },
  onError: async () => {
    refreshInBackground();
  },
});

const unawaitedInvalidatingHelper = () => {
  void queryClient.invalidateQueries({ queryKey: ['overview'] });
};

export const shorthandFireAndForgetHelper = tanstackUseMutation({
  onSuccess: unawaitedInvalidatingHelper,
});

function useMutation(options: Record<string, unknown>) {
  return options;
}

export const unrelatedLocalUseMutation = useMutation({
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

const otherApi = {
  useMutation: (options: Record<string, unknown>) => options,
};

export const unrelatedMemberUseMutation = otherApi.useMutation({
  onSuccess: async () => {
    await queryClient.invalidateQueries({ queryKey: ['overview'] });
  },
});

export function notAMutationCall() {
  return queryOptions({
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['overview'] });
    },
  });
}

export function effectOutsideMutation() {
  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  }, []);
  return null;
}

export const mutationOptionsFireAndForget = trpc.item.update.mutationOptions({
  onSettled: () => {
    void reconcileFirstPage(queryClient, keys.threads);
  },
});
