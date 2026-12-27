import { useMutation as useQueryMutation } from '@tanstack/react-query';
import * as query from '@tanstack/react-query';

declare const queryClient: {
  invalidateQueries: (filters?: unknown) => Promise<void>;
  refetchQueries: (filters?: unknown) => Promise<void>;
  resetQueries: (filters?: unknown) => Promise<void>;
  cancelQueries: (filters?: unknown) => Promise<void>;
};
declare const mutationFn: () => Promise<unknown>;

export const directInvalidate = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    await queryClient.invalidateQueries(); // reported
  },
});

export const directRefetch = query.useMutation({
  mutationFn,
  onError: async () => {
    await queryClient.refetchQueries(); // reported
  },
});

export const directReset = useQueryMutation({
  mutationFn,
  onSettled: async () => {
    await queryClient.resetQueries(); // reported
  },
});

export const returned = useQueryMutation({
  mutationFn,
  onSuccess: () => {
    return queryClient.invalidateQueries(); // reported
  },
});

export const implicitReturn = useQueryMutation({
  mutationFn,
  onSuccess: () => queryClient.refetchQueries(), // reported
});

export const implicitPromiseAll = useQueryMutation({
  mutationFn,
  onSuccess: () => Promise.all([queryClient.invalidateQueries(), queryClient.refetchQueries()]), // reported
});

export const awaitedAll = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    await Promise.all([queryClient.invalidateQueries(), queryClient.refetchQueries()]); // reported
  },
});

export const awaitedAllSettled = useQueryMutation({
  mutationFn,
  onError: async () => {
    await Promise.allSettled([queryClient.resetQueries()]); // reported
  },
});

export const returnedRace = useQueryMutation({
  mutationFn,
  onSettled: () => {
    return Promise.race([queryClient.invalidateQueries()]); // reported
  },
});

async function refreshCaches() {
  await Promise.all([queryClient.invalidateQueries(), queryClient.refetchQueries()]);
}

function syncRefresh() {
  return queryClient.refetchQueries();
}

const arrowRefresh = async () => {
  await queryClient.resetQueries();
};

export const awaitedHelper = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    await refreshCaches(); // reported
  },
});

export const returnedSyncHelper = useQueryMutation({
  mutationFn,
  onError: () => syncRefresh(), // reported
});

export const awaitedArrowHelper = useQueryMutation({
  mutationFn,
  onSettled: async () => {
    await arrowRefresh(); // reported
  },
});

export const awaitedHelperInPromiseAll = useQueryMutation({
  mutationFn,
  onSuccess: async () => {
    await Promise.all([refreshCaches(), queryClient.cancelQueries()]); // reported
  },
});

export const callbackReference = useQueryMutation({
  mutationFn,
  onSuccess: refreshCaches, // reported
});

export const callbackArrowReference = useQueryMutation({
  mutationFn,
  onError: arrowRefresh, // reported
});

const options = {
  mutationFn,
  onSuccess: async () => {
    await queryClient.invalidateQueries(); // reported
  },
};

export const optionsIdentifier = useQueryMutation(options);
