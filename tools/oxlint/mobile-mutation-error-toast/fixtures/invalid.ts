declare const useMutation: (options: Record<string, unknown>) => unknown;
declare const toast: { error: (message: string) => void };
declare const announcingToast: { error: (message: string) => void };
declare const trpc: {
  item: { update: { mutationOptions: (options: Record<string, unknown>) => object } };
};

export const direct = useMutation({
  onError: error => toast.error(error.message), // reported
});
export const blockBody = useMutation({
  onError: error => {
    announcingToast.error(error.message); // reported
  },
});
export const trpcOptions = useMutation(
  trpc.item.update.mutationOptions({
    onError: error => toast.error(error.message), // reported
  })
);
const sharedCallbacks = {
  onError: (failure: Error) => {
    toast.error(failure.message); // reported
  },
};
export const shared = useMutation(trpc.item.update.mutationOptions(sharedCallbacks));
const hookCallbacks = {
  onError: error => toast.error(error.message), // reported
};
export const hookShared = useMutation(hookCallbacks);
export const optionalMessage = useMutation({
  onError: error => toast.error(error?.message), // reported
});
export const computedMessage = useMutation({
  onError: error => toast.error(error['message']), // reported
});
export const castMessage = useMutation({
  onError: error => toast.error((error as Error).message), // reported
});
export const fallbackMessage = useMutation({
  onError: error => toast.error(error.message || 'fallback'), // reported
});
export const conditionalMessage = useMutation({
  onError: error => toast.error(error instanceof Error ? error.message : 'fallback'), // reported
});
export const templateMessage = useMutation({
  onError: error => toast.error(`failed: ${error.message}`), // reported
});
export const trimmedMessage = useMutation({
  onError: error => toast.error(error.message.trim()), // reported
});
export const foldedMessage = useMutation({
  onError: error => {
    const message = error.message;
    toast.error(message); // reported
  },
});
export const asyncHandler = useMutation({
  onError: async error => {
    await Promise.resolve();
    toast.error(error.message); // reported
  },
});
