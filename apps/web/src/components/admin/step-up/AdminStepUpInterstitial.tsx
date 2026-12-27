'use client';

import React, { useEffect, useState } from 'react';
import { DEFAULT_ADMIN_RETURN_PATH } from '@kilocode/uts-contracts';
import { StepUpCeremonyContent } from './StepUpDialog';
import {
  StepUpSignInAgainButton,
  reauthRequiredFromSearch,
  scrubbedReauthUrl,
} from './StepUpSignInAgainButton';
import { safeAdminReturnPath } from './admin-return-path';
import { setStepUpInterstitialVisible } from './step-up-interstitial-state';
import type { StepUpRequirement } from './step-up-error';

export function AdminStepUpInterstitial({
  requirement,
  variant = 'embedded',
  expectedUserId,
}: {
  requirement: StepUpRequirement;
  variant?: 'page' | 'embedded';
  expectedUserId?: string;
}) {
  const [recoveryPath, setRecoveryPath] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    setStepUpInterstitialVisible(true);
    const { pathname, search, hash } = window.location;
    if (reauthRequiredFromSearch(search)) {
      const returnPath = scrubbedReauthUrl(pathname, search, '');
      setRecoveryPath(safeAdminReturnPath(returnPath) ?? DEFAULT_ADMIN_RETURN_PATH);
      try {
        window.history.replaceState(window.history.state, '', `${returnPath}${hash}`);
      } catch {
        // Keep the recovery control if history cannot be updated.
      }
    } else {
      setRecoveryPath(current => current ?? null);
    }
    return () => setStepUpInterstitialVisible(false);
  }, []);

  const headingLevel = variant === 'page' ? 'h1' : 'h2';
  const Heading = headingLevel;

  return (
    <section className="flex min-h-[70vh] items-center justify-center p-6">
      <div className="w-full max-w-md rounded-xl border bg-card p-6 shadow-sm">
        {recoveryPath === undefined ? (
          <p role="status" className="text-sm text-muted-foreground">
            Checking verification...
          </p>
        ) : recoveryPath === null ? (
          <StepUpCeremonyContent
            requirement={requirement}
            onVerified={() => window.location.reload()}
            onCancel={() => {}}
            dismissible={false}
            headings="plain"
            headingLevel={headingLevel}
          />
        ) : (
          <div className="space-y-3">
            <Heading className="text-lg font-semibold">Sign in again to continue</Heading>
            <p className="text-sm text-muted-foreground">
              Sign out of this browser, then sign in again to continue. Your other browsers stay
              signed in.
            </p>
            <StepUpSignInAgainButton
              size="default"
              callbackPath={recoveryPath}
              expectedUserId={expectedUserId}
              utsRecovery
            />
          </div>
        )}
      </div>
    </section>
  );
}
