'use client';

import { Toaster } from '@/components/ui/sonner';
import { ConfirmProvider } from '@/components/ui/confirm';
import { TRPCContext } from '@/lib/trpc/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PropsWithChildren } from 'react';
import { useState } from 'react';
import { SignInHintEmailSyncer } from '@/components/auth/SignInHintEmailSyncer';
import { stepUpRequirementFromError } from '@/components/admin/step-up/step-up-error';
import { AdminStepUpRoot } from '@/components/admin/step-up/AdminStepUpRoot';
import { UtsSessionProvider } from '@/components/auth/UtsSessionProvider';

export function Providers({
  children,
  stepUpEnabled = false,
  staffFederationEnabled = false,
  browserSessionServed = true,
}: PropsWithChildren<{
  stepUpEnabled?: boolean;
  staffFederationEnabled?: boolean;
  browserSessionServed?: boolean;
}>) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 60 * 1000, // 1 minute
            // Step-up refusals are handled by the tRPC link/dialog. Retrying
            // one here would re-open the dialog after the user cancelled.
            retry: (failureCount, error) =>
              stepUpRequirementFromError(error) === null && failureCount < 1,
          },
        },
      })
  );

  const contents = (
    <UtsSessionProvider served={browserSessionServed}>
      <AdminStepUpRoot enabled={stepUpEnabled} staffFederationEnabled={staffFederationEnabled}>
        <SignInHintEmailSyncer />
        <ConfirmProvider>{children}</ConfirmProvider>
      </AdminStepUpRoot>
    </UtsSessionProvider>
  );

  return (
    <>
      <QueryClientProvider client={queryClient}>
        <TRPCContext>{contents}</TRPCContext>
      </QueryClientProvider>

      <Toaster />
    </>
  );
}
