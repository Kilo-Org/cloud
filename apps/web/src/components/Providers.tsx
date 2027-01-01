'use client';

import { Toaster } from '@/components/ui/sonner';
import { ConfirmProvider } from '@/components/ui/confirm';
import { TRPCContext } from '@/lib/trpc/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PropsWithChildren } from 'react';
import { useEffect, useState } from 'react';
import { SignInHintEmailSyncer } from '@/components/auth/SignInHintEmailSyncer';
import { clearLegacyAwsAccessPortalStorage } from '@/lib/byoc/aws-access-portal';
import { stepUpRequirementFromError } from '@/components/admin/step-up/step-up-error';
import { AdminStepUpRoot } from '@/components/admin/step-up/AdminStepUpRoot';
import { UtsSessionProvider } from '@/components/auth/UtsSessionProvider';
import { SessionBoundary } from '@/components/auth/SessionBoundary';

export function Providers({
  children,
  stepUpEnabled = false,
}: PropsWithChildren<{
  stepUpEnabled?: boolean;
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
  useEffect(() => {
    clearLegacyAwsAccessPortalStorage();
  }, []);

  return (
    <>
      <QueryClientProvider client={queryClient}>
        <TRPCContext>
          <UtsSessionProvider>
            <SessionBoundary>
              <AdminStepUpRoot enabled={stepUpEnabled}>
                <SignInHintEmailSyncer />
                <ConfirmProvider>{children}</ConfirmProvider>
              </AdminStepUpRoot>
            </SessionBoundary>
          </UtsSessionProvider>
        </TRPCContext>
      </QueryClientProvider>

      <Toaster />
    </>
  );
}
