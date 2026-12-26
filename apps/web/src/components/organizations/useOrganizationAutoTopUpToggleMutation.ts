import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';

export function useOrganizationAutoTopUpToggleMutation(organizationId: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  return useMutation(
    trpc.organizations.autoTopUp.toggle.mutationOptions({
      onSuccess: result => {
        if ('redirectUrl' in result) {
          toast.info('Redirecting to set up payment method...');
          window.location.href = result.redirectUrl;
          return;
        }

        toast.success(`Automatic top up ${result.enabled ? 'enabled' : 'disabled'}`);
        void queryClient.invalidateQueries({
          queryKey: trpc.organizations.autoTopUp.getConfig.queryKey({ organizationId }),
        });
      },
      onError: () => {
        toast.error('Failed to update settings');
      },
    })
  );
}
