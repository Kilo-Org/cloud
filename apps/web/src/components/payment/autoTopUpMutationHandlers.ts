import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { toast } from 'sonner';

export function createAutoTopUpRedirectMutationCallbacks() {
  return {
    onSuccess: (result: { redirectUrl: string }) => {
      toast.info('Redirecting to update payment method...');
      window.location.href = result.redirectUrl;
    },
    onError: () => {
      toast.error('Failed to create checkout session');
    },
  };
}

export function createAutoTopUpInvalidationMutationCallbacks({
  queryClient,
  getQueryKey,
  successMessage,
  errorMessage,
}: {
  queryClient: QueryClient;
  getQueryKey: () => QueryKey;
  successMessage: string;
  errorMessage: string;
}) {
  return {
    onSuccess: () => {
      toast.success(successMessage);
      void queryClient.invalidateQueries({ queryKey: getQueryKey() });
    },
    onError: () => {
      toast.error(errorMessage);
    },
  };
}
