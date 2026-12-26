declare const toast: { error: (message: string) => void };
declare const announcingToast: { error: (message: string) => void };
declare const t: (key: string) => string;
declare const knownServerErrorMessage: (error: unknown) => string | null;
declare const organizationErrorMessage: (error: unknown) => string;
declare const failureToast: (message: string, fallback: string) => string;
declare const i18n: { t: (key: string) => string };
declare function options(callback: { onError: (error: Failure) => void }): unknown;
interface Failure {
  message: string;
}
declare const failure: Failure;

export const helperCopy = options({
  onError: error => toast.error(knownServerErrorMessage(error) ?? t('k')),
});

export const organizationCopy = options({
  onError: error => toast.error(organizationErrorMessage(error)),
});

export const localizedCopy = options({
  onError: (_error: Failure) => toast.error(t('k')),
});

export const i18nCopy = options({
  onError: (_error: Failure) => announcingToast.error(i18n.t('k')),
});

export const helperWrapped = options({
  onError: (error: Failure) => toast.error(failureToast(error.message, t('k'))),
});

export const nonToastRead = options({
  onError: (error: Failure) => {
    console.error(error.message);
  },
});

export const otherParam = options({
  onError: (_error: Failure) => toast.error(failure.message),
});

export const outsideOnError = (error: Failure) => toast.error(error.message);

export const ternaryWithHelper = options({
  onError: (error: Failure) => toast.error(error ? knownServerErrorMessage(error) : t('k')),
});

export const templateWithLocalizedCopy = options({
  onError: (error: Failure) => toast.error(`${t('k')}: ${String(error)}`),
});
