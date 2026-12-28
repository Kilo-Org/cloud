declare const useMutation: (options: Record<string, unknown>) => unknown;
declare const useQuery: (options: Record<string, unknown>) => unknown;
declare const toast: { error: (message: string) => void };
declare const announcingToast: { error: (message: string) => void };
declare const trpc: {
  item: { update: { mutationOptions: (options: Record<string, unknown>) => object } };
};
declare const error: { message: string };
declare const knownServerErrorMessage: (error: unknown) => string | null;
declare const organizationErrorMessage: (error: unknown) => string;
declare const readTrpcServerMessage: (error: unknown) => string | undefined;
declare const t: (key: string) => string;
declare const classifyFailure: (error: unknown) => { message: string };
declare const localFailureMessage: (message: string) => string;

export const knownRefusal = useMutation({
  onError: failure =>
    toast.error(knownServerErrorMessage(failure) ?? t('common.somethingWentWrong')),
});
export const organizationRefusal = useMutation({
  onError: failure => {
    announcingToast.error(organizationErrorMessage(failure));
  },
});
export const authoredRefusal = useMutation(
  trpc.item.update.mutationOptions({
    onError: failure => toast.error(readTrpcServerMessage(failure) ?? ''),
  })
);
export const localizedCopy = useMutation({
  onError: () => toast.error(t('common.somethingWentWrong')),
});
export const classifiedFailure = useMutation({
  onError: failure => toast.error(classifyFailure(failure).message),
});
export const localFailureCopy = useMutation({
  onError: failure => toast.error(localFailureMessage(failure.message)),
});
export const unrelatedMessageProperty = useMutation({
  onError: failure => {
    const classified = classifyFailure(failure);
    toast.error(classified.message);
  },
});
export const shadowedCatch = useMutation({
  onError: failure => {
    const { message } = classifyFailure(failure);
    toast.error(message);
  },
});
export const noParameter = useMutation({
  onError: () => toast.error(error.message),
});
export const queryHandler = useQuery({
  onError: failure => toast.error(failure.message),
});
export const nonHandler = () => {
  try {
    throw new Error('failed');
  } catch (failure) {
    toast.error(failure instanceof Error ? failure.message : t('common.somethingWentWrong'));
  }
};
const safeHandler = (failure: { message: string }) => {
  announcingToast.error(knownServerErrorMessage(failure) ?? t('common.somethingWentWrong'));
};
export const sharedSafeHandler = useMutation({ onError: safeHandler });
const safeWrapper = (failure: unknown) =>
  toast.error(knownServerErrorMessage(failure) ?? t('common.somethingWentWrong'));
export const wrappedSafe = useMutation({ onError: failure => safeWrapper(failure) });
export const safeDestructured = useMutation({
  onError: ({ message }) => toast.error(localFailureMessage(message)),
});
export const safeAliasedClassification = useMutation({
  onError: failure => {
    const classified = classifyFailure(failure);
    const alias = classified;
    toast.error(alias.message);
  },
});
const safeCycleA = {
  ...safeCycleB,
  onError: failure => toast.error(knownServerErrorMessage(failure) ?? ''),
};
const safeCycleB = { ...safeCycleA };
export const safeCycle = useMutation(safeCycleA);
const unrelatedRawHelper = (error: { message: string }) => toast.error(error.message);
export const unrelatedRawHelperValue = unrelatedRawHelper;
export const destructuredParameterLocalCopy = useMutation({
  onError: ({ message }) => {
    const copy = { message: t('common.somethingWentWrong') };
    toast.error(copy.message);
  },
});
const notifyMixedFields = ({ detail, localized }: { detail: string; localized: string }) => {
  toast.error(localized);
};
export const mixedObjectArgumentSafe = useMutation({
  onError: error => {
    notifyMixedFields({ detail: error.message, localized: t('common.somethingWentWrong') });
  },
});
const notifyMixedArray = ([detail, localized]: [string, string]) => {
  toast.error(localized);
};
export const mixedArrayArgumentSafe = useMutation({
  onError: error => {
    notifyMixedArray([error.message, t('common.somethingWentWrong')]);
  },
});
const notifyLocalizedField = (payload: { detail: string; localized: string }) => {
  toast.error(payload.localized);
};
export const mixedPayloadPropertySafe = useMutation({
  onError: error => {
    notifyLocalizedField({ detail: error.message, localized: t('common.somethingWentWrong') });
  },
});
const notifyLocalizedDestructure = (payload: { detail: string; localized: string }) => {
  const { localized } = payload;
  toast.error(localized);
};
export const mixedLocalDestructureSafe = useMutation({
  onError: error => {
    notifyLocalizedDestructure({
      detail: error.message,
      localized: t('common.somethingWentWrong'),
    });
  },
});
const showFirstRestValue = (...values: string[]) => {
  toast.error(values[0]);
};
export const mixedRestArgumentSafe = useMutation({
  onError: error => {
    showFirstRestValue(t('common.somethingWentWrong'), error.message);
  },
});
const showLocalizedValue = (value: string) => {
  toast.error(value);
};
export const castCalleeSafeUse = useMutation({
  onError: () => {
    (showLocalizedValue as (value: string) => void)(t('common.somethingWentWrong'));
  },
});
export const overriddenErrorMessageRest = useMutation({
  onError: error => {
    const { ...rest } = { ...error, message: t('common.somethingWentWrong') };
    toast.error(rest.message);
  },
});
