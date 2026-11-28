'use client';

import { Toaster } from '@/components/ui/sonner';
import { ConfirmProvider } from '@/components/ui/confirm';
import { TRPCContext } from '@/lib/trpc/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SessionProvider } from 'next-auth/react';
import type { PropsWithChildren } from 'react';
import { useState } from 'react';
import { SignInHintEmailSyncer } from '@/components/auth/SignInHintEmailSyncer';
import { stepUpRequirementFromError } from '@/components/admin/step-up/step-up-error';
import { AdminStepUpRoot } from '@/components/admin/step-up/AdminStepUpRoot';
import { UtsSessionProvider } from '@/components/auth/UtsSessionProvider';
import { BrowserSessionModeContext, type BrowserSessionMode } from '@/lib/auth/browser-sign-out';

export function Providers({
  children,
  stepUpEnabled = false,
  browserSessions = 'nextauth',
}: PropsWithChildren<{ stepUpEnabled?: boolean; browserSessions?: BrowserSessionMode }>) {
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

  // With UTS browser sessions on, the server decides the session for either family and NextAuth's
  // client never runs, so it renews no NextAuth cookie; otherwise NextAuth's own provider, as before.
  const BrowserSessionProvider = browserSessions === 'uts' ? UtsSessionProvider : SessionProvider;

  return (
    <>
      <QueryClientProvider client={queryClient}>
        <TRPCContext>
          <BrowserSessionModeContext.Provider value={browserSessions}>
            <BrowserSessionProvider>
              <AdminStepUpRoot enabled={stepUpEnabled}>
                <SignInHintEmailSyncer />
                <ConfirmProvider>{children}</ConfirmProvider>
              </AdminStepUpRoot>
            </BrowserSessionProvider>
          </BrowserSessionModeContext.Provider>
        </TRPCContext>
      </QueryClientProvider>

      <Toaster />
    </>
  );
}
