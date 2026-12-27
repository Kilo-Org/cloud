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
export const cyclicA = { ...cyclicB, onError: error => toast.error(error.message) }; // reported
const cyclicB = { ...cyclicA };
useMutation(cyclicA);
const sharedHandler = (error: { message: string }) => {
  toast.error(error.message); // reported
};
export const sharedHandlerUse = useMutation(
  trpc.item.update.mutationOptions({ onError: sharedHandler })
);
const onError = (error: { message: string }) => {
  announcingToast.error(error.message); // reported
};
export const shorthandHandlerUse = useMutation({ onError });
const toastFailure = (error: { message: string }) => {
  toast.error(error.message); // reported
};
export const wrappedHandler = useMutation({
  onError: error => {
    toastFailure(error);
  },
});
const toastBuiltFailure = (error: { message: string }) => {
  toast.error(error.message); // reported
};
const buildOptions = () => ({
  onError: (error: { message: string }) => {
    toastBuiltFailure(error);
  },
});
export const builtOptions = useMutation(trpc.item.update.mutationOptions(buildOptions()));
export const destructuredParam = useMutation({
  onError: ({ message }) => toast.error(message), // reported
});
export const renamedDestructuredParam = useMutation({
  onError: ({ message: detail }) => toast.error(detail), // reported
});
export const destructuredLocal = useMutation({
  onError: error => {
    const { message } = error;
    toast.error(message); // reported
  },
});
export const aliasedError = useMutation({
  onError: error => {
    const e = error;
    toast.error(e.message); // reported
  },
});
export const aliasedMessage = useMutation({
  onError: error => {
    const { message } = error;
    const detail = message;
    toast.error(detail); // reported
  },
});
