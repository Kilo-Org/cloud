'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Loader2, ShieldCheck } from 'lucide-react';
import { startAuthentication } from '@simplewebauthn/browser';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import {
  PasskeyEnrollmentSteps,
  usePasskeyEnrollment,
} from '@/components/profile/PasskeyEnrollment';
import { useTRPC } from '@/lib/trpc/utils';
import {
  stepUpDialogDescription,
  stepUpDialogTitle,
  type StepUpRequirement,
} from './step-up-error';
import {
  PasskeyOptionsResponseSchema,
  runStepUpCeremony,
  StepUpRefusalSchema,
  StepUpVerifiedSchema,
  type StepUpCeremonyResult,
  type StepUpOptions,
} from './step-up-ceremony';
import { StepUpSignInAgainButton } from './StepUpSignInAgainButton';
import { isUtsStepUpAdminPath } from './admin-return-path';
import {
  buildUtsPasskeyStepUpUrl,
  currentAdminReturnPath,
  interpretStepUpStatus,
  navigateToUtsStepUp,
} from './UtsStepUpButton';
import {
  ADMIN_NETWORK_DENIED_CODE,
  ADMIN_NETWORK_DENIED_MESSAGE,
  ADMIN_NETWORK_NOT_CONFIGURED_CODE,
  ADMIN_NETWORK_NOT_CONFIGURED_MESSAGE,
} from '@kilocode/web-shared/lib/admin/admin-network-messages';
import { PASSKEY_STEP_UP_ERROR_CODES } from '@kilocode/web-shared/lib/auth/passkey-step-up-error-codes';

function requestBody(
  action: 'options' | 'verify',
  requirement: StepUpRequirement | null,
  extra?: Record<string, unknown>
): string {
  // The dialog echoes exactly the operation the refusal named. It never invents
  // one: a refusal without a binding is the plain session step-up.
  const binding = requirement?.binding;
  return JSON.stringify({
    action,
    ...(requirement?.actionClass ? { actionClass: requirement.actionClass } : {}),
    ...(binding ? { binding } : {}),
    ...extra,
  });
}

/** The refusal a non-2xx step-up answer names; an unreadable body names none. */
function refusal(body: unknown): { ok: false; code?: string } {
  const parsed = StepUpRefusalSchema.safeParse(body);
  return parsed.success ? { ok: false, code: parsed.data.error } : { ok: false };
}

async function requestOptions(requirement: StepUpRequirement | null): Promise<StepUpOptions> {
  const response = await fetch('/api/auth/step-up', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: requestBody('options', requirement),
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) return refusal(body);
  const parsed = PasskeyOptionsResponseSchema.safeParse(body);
  return parsed.success ? { ok: true, ...parsed.data } : { ok: false };
}

async function submitAssertion(
  requirement: StepUpRequirement | null,
  challengeId: string,
  response: unknown
): Promise<StepUpCeremonyResult> {
  const verify = await fetch('/api/auth/step-up', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: requestBody('verify', requirement, { challengeId, response }),
  });
  const body: unknown = await verify.json().catch(() => null);
  if (!verify.ok) return refusal(body);
  return StepUpVerifiedSchema.safeParse(body).success ? { ok: true } : { ok: false };
}

/** The enrollment step's description. The dialog's own description already names the dialog. */
function StepDescription({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

function errorMessage(code?: string): string {
  switch (code) {
    case PASSKEY_STEP_UP_ERROR_CODES.notEnrolled:
      return 'No passkey is enrolled for this account.';
    case PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound:
      return 'This session can no longer be verified. Sign in again.';
    case 'REAUTH_REQUIRED':
      return 'Sign in again before verifying.';
    case PASSKEY_STEP_UP_ERROR_CODES.challengeAlreadyUsed:
    case PASSKEY_STEP_UP_ERROR_CODES.challengeExpired:
      return 'That verification expired. Try again.';
    case PASSKEY_STEP_UP_ERROR_CODES.invalidBinding:
      return 'That verification was for a different action. Retry the action to verify again.';
    case 'STEP_UP_UNAVAILABLE':
      return 'Verification is temporarily unavailable. Try again shortly.';
    case ADMIN_NETWORK_DENIED_CODE:
      return ADMIN_NETWORK_DENIED_MESSAGE;
    case ADMIN_NETWORK_NOT_CONFIGURED_CODE:
      return ADMIN_NETWORK_NOT_CONFIGURED_MESSAGE;
    default:
      return 'Could not verify with a passkey. Try again.';
  }
}

/**
 * The verification UI itself. Rendered inside the global Dialog on admin
 * pages and inline in the full-page interstitial.
 */
export function StepUpCeremonyContent({
  requirement,
  onVerified,
  onCancel,
  dismissible = true,
  headings = 'dialog',
  headingLevel = 'h2',
  onRunningChange,
}: {
  requirement: StepUpRequirement | null;
  onVerified: () => void;
  onCancel: () => void;
  dismissible?: boolean;
  headings?: 'dialog' | 'plain';
  headingLevel?: 'h1' | 'h2';
  onRunningChange?: (running: boolean) => void;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [isRunning, setIsRunning] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const currentPathname = usePathname() ?? '';
  // A verification the server refused because this session must sign in again first.
  const [signInRefusal, setSignInRefusal] = useState<
    typeof PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound | 'REAUTH_REQUIRED' | null
  >(null);
  const errorRef = useRef<HTMLParagraphElement | null>(null);
  const statusQueryOptions = trpc.stepUp.getStatus.queryOptions();
  const statusQuery = useQuery({
    ...statusQueryOptions,
    staleTime: 0,
  });
  const current = requirement ?? { code: 'MFA_REQUIRED' as const };
  const status = interpretStepUpStatus(statusQuery);
  const { statusKnown, statusFailed, unavailable } = status;
  const sessionUnbound =
    current.code === PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound ||
    signInRefusal === PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound ||
    status.sessionUnbound;
  const needsSignIn =
    sessionUnbound ||
    current.code === 'BEARER_NOT_ALLOWED' ||
    current.code === 'REAUTH_REQUIRED' ||
    signInRefusal === 'REAUTH_REQUIRED';
  const description = sessionUnbound
    ? stepUpDialogDescription({ code: PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound })
    : stepUpDialogDescription(current);

  // An account without a passkey adds one first, with a code from its email,
  // then verifies with it. The dialog stays busy from the enrollment through
  // the status refresh, so its button can not send a second code meanwhile.
  const enrollment = usePasskeyEnrollment(async () => {
    setIsRunning(true);
    setError(null);
    try {
      // Registration just confirmed a passkey: publish that fact to the status cache so the
      // verification below runs against the enrolled state without a status round-trip.
      // Cancel any in-flight status fetch first, so a delayed pre-enrollment response cannot
      // overwrite the enrolled fact this publish records.
      await queryClient.cancelQueries({ queryKey: statusQueryOptions.queryKey });
      queryClient.setQueryData(statusQueryOptions.queryKey, prev =>
        prev !== undefined
          ? { ...prev, enrolled: true, passkeyCount: Math.max(1, prev.passkeyCount ?? 1) }
          : prev
      );
      await verifyWithPasskey();
    } finally {
      setIsRunning(false);
    }
  });
  const enrolling = enrollment.phase.step !== 'idle';

  const utsStepUp = requirement?.binding == null ? status.utsStepUp : null;

  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setIsRunning(false);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  async function runCeremony(options?: { preferUts?: boolean }) {
    if (isRunning) return;
    if (utsStepUp !== null) {
      const currentPathname =
        typeof window !== 'undefined' ? (window.location?.pathname ?? '') : '';
      if (options?.preferUts || isUtsStepUpAdminPath(currentPathname)) {
        setIsRunning(true);
        setError(null);
        try {
          navigateToUtsStepUp(
            buildUtsPasskeyStepUpUrl(
              utsStepUp.issuer,
              currentAdminReturnPath(),
              utsStepUp.sessionId
            )
          );
        } catch {
          setIsRunning(false);
          setError('Could not open passkey verification. Try again.');
        }
        return;
      }
    }
    setIsRunning(true);
    setError(null);
    try {
      await verifyWithPasskey();
    } finally {
      setIsRunning(false);
    }
  }

  async function verifyWithPasskey() {
    try {
      const result = await runStepUpCeremony({
        requestOptions: () => requestOptions(requirement),
        startAuthentication: options => startAuthentication({ optionsJSON: options }),
        submitAssertion: (challengeId, response) =>
          submitAssertion(requirement, challengeId, response),
      });
      if (result.ok) {
        onVerified();
        return;
      }
      if (result.code === PASSKEY_STEP_UP_ERROR_CODES.notEnrolled) {
        if (utsStepUp !== null) {
          await queryClient.cancelQueries({ queryKey: statusQueryOptions.queryKey });
          queryClient.setQueryData(statusQueryOptions.queryKey, prev =>
            prev !== undefined ? { ...prev, enrolled: false, passkeyCount: 0 } : prev
          );
          setError(errorMessage(result.code));
        } else {
          enrollment.start();
        }
      } else if (
        result.code === PASSKEY_STEP_UP_ERROR_CODES.sessionUnbound ||
        result.code === 'REAUTH_REQUIRED'
      ) {
        setSignInRefusal(result.code);
        setError(errorMessage(result.code));
      } else if (result.code === 'CANCELLED') {
        setError('Passkey verification was cancelled. No verification was recorded.');
      } else {
        setError(errorMessage(result.code));
      }
    } catch {
      setError('Passkey verification did not complete. Try again.');
    }
  }

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  const running = isRunning || enrollment.phase.step === 'registering';
  useEffect(() => {
    onRunningChange?.(running);
  }, [running, onRunningChange]);

  async function retryStatus() {
    if (isRetrying) return;
    setIsRetrying(true);
    try {
      await statusQuery.refetch();
    } finally {
      setIsRetrying(false);
    }
  }

  const enrolled = statusQuery.data?.enrolled ?? false;
  const retrying = isRetrying;
  const actionLabel = !statusKnown
    ? statusFailed
      ? retrying
        ? 'Checking...'
        : 'Retry status check'
      : 'Checking your passkeys...'
    : unavailable
      ? retrying
        ? 'Checking...'
        : 'Retry status check'
      : enrolled
        ? 'Verify with passkey'
        : 'Add a passkey';
  const actionDisabled = isRunning || (!statusKnown && !statusFailed) || retrying;

  return (
    <div className="min-w-0 wrap-anywhere">
      <div className="mb-2 flex items-center gap-2 pe-8">
        <span className="flex size-8 items-center justify-center rounded-full bg-muted">
          {needsSignIn ? (
            <KeyRound className="size-4" aria-hidden="true" />
          ) : (
            <ShieldCheck className="size-4" aria-hidden="true" />
          )}
        </span>
        {headings === 'dialog' ? (
          <DialogTitle>{stepUpDialogTitle(current)}</DialogTitle>
        ) : headingLevel === 'h1' ? (
          <h1 className="text-lg font-semibold">{stepUpDialogTitle(current)}</h1>
        ) : (
          <h2 className="text-lg font-semibold">{stepUpDialogTitle(current)}</h2>
        )}
      </div>
      {headings === 'dialog' ? (
        <DialogDescription>{description}</DialogDescription>
      ) : (
        <p className="text-sm text-muted-foreground">{description}</p>
      )}

      {!statusKnown && !statusFailed ? (
        <p className="mt-4 text-sm text-muted-foreground" role="status">
          Checking your passkeys...
        </p>
      ) : statusFailed || unavailable ? (
        <p className="mt-4 text-sm text-muted-foreground" role="alert">
          Could not check verification status. Try again.
        </p>
      ) : null}

      {error ? (
        <p ref={errorRef} tabIndex={-1} className="mt-4 text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      {enrolling ? (
        <div className="mt-6">
          <PasskeyEnrollmentSteps enrollment={enrollment} Description={StepDescription} />
        </div>
      ) : (
        <div className="mt-6 flex flex-wrap justify-end gap-2">
          {needsSignIn ? (
            <StepUpSignInAgainButton size="default" revokeAllBrowsers={sessionUnbound} />
          ) : (
            <>
              {utsStepUp !== null &&
              (!enrolled || (error !== null && !isUtsStepUpAdminPath(currentPathname))) ? (
                <Button
                  variant="outline"
                  onClick={() => void runCeremony({ preferUts: true })}
                  disabled={actionDisabled}
                >
                  {enrolled ? 'Verify with UTS passkey' : 'Verify with existing passkey'}
                </Button>
              ) : null}
              <Button
                onClick={() =>
                  statusFailed || unavailable
                    ? void retryStatus()
                    : enrolled
                      ? void runCeremony()
                      : enrollment.start()
                }
                disabled={actionDisabled}
              >
                {isRunning || retrying ? (
                  <>
                    <Loader2 className="mr-2 size-4 animate-spin" />
                    {retrying ? 'Checking...' : 'Waiting for your passkey...'}
                  </>
                ) : (
                  actionLabel
                )}
              </Button>
            </>
          )}
          {dismissible ? (
            <Button variant="outline" onClick={onCancel} disabled={isRunning}>
              Cancel
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function StepUpDialog({
  open,
  requirement,
  onVerified,
  onCancel,
  dismissible = true,
}: {
  open: boolean;
  requirement: StepUpRequirement | null;
  onVerified: () => void;
  onCancel: () => void;
  dismissible?: boolean;
}) {
  const [running, setRunning] = useState(false);
  const openerRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      openerRef.current = active;
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!next && dismissible && !running) onCancel();
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto"
        onCloseAutoFocus={event => {
          event.preventDefault();
          const opener = openerRef.current;
          openerRef.current = null;
          if (opener?.isConnected) opener.focus();
        }}
      >
        <StepUpCeremonyContent
          requirement={requirement}
          onVerified={onVerified}
          onCancel={onCancel}
          dismissible={dismissible}
          headings="dialog"
          onRunningChange={setRunning}
        />
      </DialogContent>
    </Dialog>
  );
}
