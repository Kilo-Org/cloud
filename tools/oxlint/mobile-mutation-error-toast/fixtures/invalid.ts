declare const useMutation: (options: Record<string, unknown>) => unknown;
declare const toast: { error: (message: string) => void };
declare const announcingToast: { error: (message: string) => void };
declare const trpc: {
  item: { update: { mutationOptions: (options: Record<string, unknown>) => object } };
};
declare const t: (key: string) => string;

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
const toastUnknownFailure = (value: unknown) => {
  toast.error(value as string); // reported
};
export const upgradedWrapperTaint = useMutation({
  onError: error => {
    toastUnknownFailure(error);
    toastUnknownFailure(error.message);
  },
});
const toastUnknownFailureReverse = (value: unknown) => {
  toast.error(value as string); // reported
};
export const preservedWrapperMessageTaint = useMutation({
  onError: error => {
    toastUnknownFailureReverse(error.message);
    toastUnknownFailureReverse(error);
  },
});
export const restDestructuredParam = useMutation({
  onError: ({ ...rest }: { message: string }) => toast.error(rest.message), // reported
});
const toastObjectRawMessage = ({ detail }: { detail: string }) => {
  toast.error(detail); // reported
};
export const objectRawMessageHelper = useMutation({
  onError: error => {
    toastObjectRawMessage({ detail: error.message });
  },
});
const toastArrayRawMessage = ([detail]: [string]) => {
  toast.error(detail); // reported
};
export const arrayRawMessageHelper = useMutation({
  onError: error => {
    toastArrayRawMessage([error.message]);
  },
});
const toastRestRawMessage = (first: string, ...rest: string[]) => {
  toast.error(rest[0]); // reported
};
export const restRawMessageHelper = useMutation({
  onError: error => {
    toastRestRawMessage('prefix', error.message);
  },
});
const castHandler = (error: { message: string }) => {
  toast.error(error.message); // reported
};
export const castHandlerUse = useMutation({
  onError: castHandler as (error: { message: string }) => void,
});
const showCastFailure = (value: { message: string }) => {
  toast.error(value.message); // reported
};
export const castCalleeUse = useMutation({
  onError: error => {
    (showCastFailure as (value: { message: string }) => void)(error);
  },
});
const showWrappedValue = (value: string) => {
  toast.error(value); // reported
};
export const castCalleeRawMessageUse = useMutation({
  onError: error => {
    (showWrappedValue as (value: string) => void)(error.message);
  },
});
const notifyMixedFieldsRaw = ({ detail }: { detail: string; localized: string }) => {
  toast.error(detail); // reported
};
export const mixedObjectArgumentRaw = useMutation({
  onError: error => {
    notifyMixedFieldsRaw({ detail: error.message, localized: t('common.somethingWentWrong') });
  },
});
const notifyMixedArrayRaw = ([detail]: [string, string]) => {
  toast.error(detail); // reported
};
export const mixedArrayArgumentRaw = useMutation({
  onError: error => {
    notifyMixedArrayRaw([error.message, t('common.somethingWentWrong')]);
  },
});
const notifyDetailField = (payload: { detail: string; localized: string }) => {
  toast.error(payload.detail); // reported
};
export const mixedPayloadPropertyRaw = useMutation({
  onError: error => {
    notifyDetailField({ detail: error.message, localized: t('common.somethingWentWrong') });
  },
});
const notifyLocalDetailDestructure = (payload: { detail: string; localized: string }) => {
  const { detail } = payload;
  toast.error(detail); // reported
};
export const mixedLocalDestructureRaw = useMutation({
  onError: error => {
    notifyLocalDetailDestructure({
      detail: error.message,
      localized: t('common.somethingWentWrong'),
    });
  },
});
const showSecondRestValue = (...values: string[]) => {
  toast.error(values[1]); // reported
};
export const restRawMessageSecondSlot = useMutation({
  onError: error => {
    showSecondRestValue('safe', error.message);
  },
});
const toastObjectRestRaw = ({ ...rest }: { message: string }) => {
  toast.error(rest.message); // reported
};
export const objectRestRawHelper = useMutation({
  onError: error => {
    toastObjectRestRaw({ message: error.message });
  },
});
const buildCastOptions = () => ({
  onError: (error: { message: string }) => {
    toast.error(error.message); // reported
  },
});
export const castOptionsUse = useMutation((buildCastOptions as () => Record<string, unknown>)());
const showMergedPayload = (payload: { message: string; detail?: string }) =>
  toast.error(payload.message); // reported
export const mergedCallSiteMessage = useMutation({
  onError: error => {
    showMergedPayload(error);
    showMergedPayload({ message: t('common.somethingWentWrong'), detail: error.message });
  },
});
