declare const toast: { error: (message: string) => void };
declare const announcingToast: { error: (message: string) => void };
declare const t: (key: string) => string;
declare function options(callback: { onError: (error: Failure) => void }): unknown;
interface Failure {
  message: string;
}
declare const failure: Failure;

export const simple = options({ onError: error => toast.error(error.message) }); // reported

export const blockBody = options({
  onError: (error: Failure) => {
    toast.error(error.message); // reported
  },
});

export const optionalChain = options({
  onError: (error?: Failure) => toast.error(error?.message ?? t('k')), // reported
});

export const conditional = options({
  onError: (error: Failure) => toast.error(error.message.length > 0 ? error.message : t('k')), // reported
});

export const conditionalAlternate = options({
  onError: (error: Failure) => toast.error(error.message ? t('k') : error.message), // reported
});

export const logical = options({
  onError: (error: Failure) => toast.error(error.message || t('k')), // reported
});

export const template = options({
  onError: (error: Failure) => toast.error(`Failed: ${error.message}`), // reported
});

export const announcing = options({
  onError: (error: Failure) => announcingToast.error(error.message), // reported
});

export const computedMember = options({
  onError: (error: Failure) => toast.error(error['message']), // reported
});

export const nestedRead = options({
  onError: (error: Failure) => {
    const show = () => toast.error(error.message); // reported
    show();
  },
});

export const otherFailure = options({
  onError: (error: Failure) => toast.error(failure !== error ? failure.message : error.message), // reported
});
