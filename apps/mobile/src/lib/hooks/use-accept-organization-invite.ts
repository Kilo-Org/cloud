import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import {
  type AcceptInviteResult,
  acceptOrganizationInvite,
} from '@/lib/organization/accept-invite-client';

/** The invitation acceptance mutation; a failed token mint still toasts the server message. */
export function useAcceptOrganizationInvite() {
  return useMutation({
    mutationFn: (token: string): Promise<AcceptInviteResult> => acceptOrganizationInvite(token),
    networkMode: 'always',
    onError: (error: { message: string }) => {
      toast.error(error.message);
    },
  });
}
