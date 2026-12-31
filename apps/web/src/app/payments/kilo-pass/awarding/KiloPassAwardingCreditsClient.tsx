'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Circle, Loader2 } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';

import BigLoader from '@/components/BigLoader';
import { PageContainer } from '@/components/layouts/PageContainer';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useTRPC } from '@/lib/trpc/utils';
import {
  getKiloPassHostingRecoveryCopy,
  type KiloPassHostingRecoveryReason,
} from '@/lib/kilo-pass/hosting-recovery';

const POLL_INTERVAL_MS = 1000;
const MAX_POLL_INTERVAL_MS = 10_000;
const TIMEOUT_MS = 90_000;
const REDIRECT_SECONDS = 5;

type ActivationStep = 'payment' | 'credits' | 'hosting' | 'done';

function StepIcon({ status }: { status: 'done' | 'active' | 'pending' }) {
  switch (status) {
    case 'done':
      return <CheckCircle2 className="h-5 w-5 text-green-500" />;
    case 'active':
      return <Loader2 className="h-5 w-5 animate-spin text-blue-500" />;
    case 'pending':
      return <Circle className="text-muted-foreground h-5 w-5" />;
  }
}

function stepStatus(step: ActivationStep, current: ActivationStep): 'done' | 'active' | 'pending' {
  const order: ActivationStep[] = ['payment', 'credits', 'hosting', 'done'];
  const stepIndex = order.indexOf(step);
  const currentIndex = order.indexOf(current);
  if (stepIndex < currentIndex) return 'done';
  if (stepIndex === currentIndex) return 'active';
  return 'pending';
}

type CheckoutReturnPollQuery = {
  state: {
    data?: { creditsAwarded?: boolean } | null;
    status: string;
    dataUpdateCount?: number;
  };
};

type PollTimeoutControllerOptions = {
  timeoutMs: number;
  onTimeout: () => void;
  isHidden: () => boolean;
  subscribeVisibilityChange: (listener: () => void) => () => void;
  now?: () => number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (timer: unknown) => void;
};

export function startPollTimeoutController({
  timeoutMs,
  onTimeout,
  isHidden,
  subscribeVisibilityChange,
  now = Date.now,
  setTimer = (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer = timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
}: PollTimeoutControllerOptions): () => void {
  let remainingMs = timeoutMs;
  let visibleSince: number | null = null;
  let scheduledTimer: unknown = null;
  let stopped = false;

  function clearScheduledTimer() {
    if (scheduledTimer !== null) {
      clearTimer(scheduledTimer);
      scheduledTimer = null;
    }
  }

  function expire() {
    clearScheduledTimer();
    visibleSince = null;
    remainingMs = 0;
    stopped = true;
    onTimeout();
  }

  function pause() {
    if (visibleSince !== null) {
      remainingMs = Math.max(0, remainingMs - (now() - visibleSince));
      visibleSince = null;
    }
    clearScheduledTimer();
  }

  function schedule() {
    if (stopped || visibleSince === null || scheduledTimer !== null) return;
    scheduledTimer = setTimer(() => {
      scheduledTimer = null;
      if (stopped || visibleSince === null) return;
      if (isHidden()) {
        pause();
        return;
      }
      remainingMs = Math.max(0, remainingMs - (now() - visibleSince));
      visibleSince = null;
      if (remainingMs <= 0) {
        expire();
      } else {
        resume();
      }
    }, remainingMs);
  }

  function resume() {
    if (stopped || visibleSince !== null) return;
    if (remainingMs <= 0) {
      expire();
      return;
    }
    visibleSince = now();
    schedule();
  }

  function handleVisibilityChange() {
    if (stopped) return;
    if (isHidden()) {
      pause();
    } else {
      resume();
    }
  }

  if (isHidden()) {
    pause();
  } else {
    resume();
  }
  const unsubscribe = subscribeVisibilityChange(handleVisibilityChange);

  return () => {
    stopped = true;
    clearScheduledTimer();
    unsubscribe();
  };
}

export function getCheckoutReturnPollInterval(
  query: CheckoutReturnPollQuery,
  didTimeout: boolean
): number | false {
  if (didTimeout) return false;
  if (query.state.data?.creditsAwarded === true) return false;
  if (query.state.status === 'error') return false;
  const updateCount = query.state.dataUpdateCount ?? 0;
  if (updateCount <= 0) return POLL_INTERVAL_MS;
  if (updateCount >= 4) return MAX_POLL_INTERVAL_MS;
  return POLL_INTERVAL_MS * (1 << updateCount);
}

function WelcomePromoIneligibleNotice() {
  return (
    <Alert variant="warning">
      <AlertTriangle />
      <AlertTitle>Introductory bonus not available</AlertTitle>
      <AlertDescription>
        This payment method has already been used for the introductory Kilo Pass bonus. Your
        subscription remains active and standard monthly bonus terms apply.
      </AlertDescription>
    </Alert>
  );
}

export function KiloPassAwardingCreditsClient() {
  const trpc = useTRPC();
  const router = useRouter();
  const searchParams = useSearchParams();
  const [didTimeout, setDidTimeout] = useState(false);
  const [redirectSecondsRemaining, setRedirectSecondsRemaining] = useState<number | null>(null);

  const checkoutSessionId = searchParams.get('session_id') ?? '';

  const [activationStep, setActivationStep] = useState<ActivationStep>('payment');
  const [activationFailureReason, setActivationFailureReason] =
    useState<KiloPassHostingRecoveryReason | null>(null);

  const activateCheckoutHosting = useMutation(
    trpc.kiloPass.activateCheckoutHosting.mutationOptions({
      onSuccess: result => {
        if (result.outcome === 'activated') {
          setActivationStep('done');
          return;
        }
        if (result.outcome === 'not_requested') {
          setActivationFailureReason('invalid_intent');
          return;
        }
        setActivationFailureReason(result.reason);
      },
      onError: () => {
        setActivationFailureReason('unexpected_error');
      },
    })
  );

  // Track whether we've already triggered enrollment to prevent double-fire
  const enrollmentTriggered = useRef(false);

  useEffect(() => {
    return startPollTimeoutController({
      timeoutMs: TIMEOUT_MS,
      onTimeout: () => setDidTimeout(true),
      isHidden: () => document.visibilityState === 'hidden',
      subscribeVisibilityChange: listener => {
        document.addEventListener('visibilitychange', listener);
        return () => document.removeEventListener('visibilitychange', listener);
      },
    });
  }, []);

  const {
    data: checkoutState,
    isError: checkoutStateIsError,
    isFetching: checkoutStateIsFetching,
    refetch: refetchCheckoutState,
  } = useQuery({
    ...trpc.kiloPass.getCheckoutReturnState.queryOptions({ sessionId: checkoutSessionId }),
    enabled: checkoutSessionId.length > 0,
    refetchInterval: query => getCheckoutReturnPollInterval(query, didTimeout),
    refetchIntervalInBackground: false,
    retry: false,
  });

  const isReady = checkoutState?.creditsAwarded === true;
  const isClawAutoActivation =
    checkoutState?.hostingIntent !== 'none' && checkoutState?.hostingIntent != null;
  const hasSubscription = checkoutState?.subscription != null;
  const showWelcomePromoIneligibleNotice =
    checkoutState?.welcomePromoIneligibleDueToReusedFingerprint === true;
  const visibleActivationStep =
    activationStep === 'done'
      ? activationStep
      : isClawAutoActivation && isReady
        ? 'hosting'
        : activationStep;

  useEffect(() => {
    if (!isClawAutoActivation || !isReady || enrollmentTriggered.current) return;

    enrollmentTriggered.current = true;
    activateCheckoutHosting.mutate({ sessionId: checkoutSessionId });
  }, [isClawAutoActivation, isReady, activateCheckoutHosting.mutate, checkoutSessionId]);

  // Standard (non-KiloClaw) flow: redirect to /profile when ready
  useEffect(() => {
    if (isClawAutoActivation) return;
    if (!isReady) return;

    setRedirectSecondsRemaining(REDIRECT_SECONDS);

    const intervalId = setInterval(() => {
      setRedirectSecondsRemaining(previous => {
        if (previous == null) return previous;
        if (previous <= 0) return 0;
        return previous - 1;
      });
    }, 1000);

    const timeoutId = setTimeout(() => {
      router.replace('/profile');
    }, REDIRECT_SECONDS * 1000);

    return () => {
      clearInterval(intervalId);
      clearTimeout(timeoutId);
    };
  }, [isClawAutoActivation, isReady, router]);

  // KiloClaw flow: redirect to /claw when activation is done
  useEffect(() => {
    if (!isClawAutoActivation || activationStep !== 'done') return;

    setRedirectSecondsRemaining(REDIRECT_SECONDS);

    const intervalId = setInterval(() => {
      setRedirectSecondsRemaining(previous => {
        if (previous == null) return previous;
        if (previous <= 0) return 0;
        return previous - 1;
      });
    }, 1000);

    const timeoutId = setTimeout(() => {
      router.replace('/claw');
    }, REDIRECT_SECONDS * 1000);

    return () => {
      clearInterval(intervalId);
      clearTimeout(timeoutId);
    };
  }, [isClawAutoActivation, activationStep, router]);

  const fallbackDestination = isClawAutoActivation ? '/claw' : '/profile';
  const fallbackLabel = isClawAutoActivation ? 'Go to KiloClaw' : 'Go to profile';
  const hostingRecovery = activationFailureReason
    ? getKiloPassHostingRecoveryCopy(activationFailureReason)
    : null;

  function retryCreditFundedHostingActivation() {
    setActivationFailureReason(null);
    activateCheckoutHosting.mutate({ sessionId: checkoutSessionId });
  }

  let politeAnnouncement = '';
  let alertAnnouncement = '';
  let content: React.ReactNode;

  if (checkoutStateIsError) {
    alertAnnouncement = "Something went wrong. We couldn't confirm your subscription status.";
    content = (
      <div className="flex min-h-[70vh] items-center justify-center">
        <Card className="w-full max-w-xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5" />
              Something went wrong
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="text-muted-foreground text-sm">
              We couldn't confirm your subscription status. This is usually temporary.
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={checkoutStateIsFetching}
                onClick={() => {
                  void refetchCheckoutState();
                }}
              >
                {checkoutStateIsFetching ? 'Retrying…' : 'Try again'}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => router.replace(fallbackDestination)}
              >
                {fallbackLabel}
              </Button>
            </div>

            <div className="text-muted-foreground text-sm">
              If this keeps happening, contact support at{' '}
              <a href="https://kilo.ai/support" className="text-primary underline">
                https://kilo.ai/support
              </a>
              .
            </div>
          </CardContent>
        </Card>
      </div>
    );
  } else if (didTimeout && !isReady) {
    politeAnnouncement = "Still processing. We haven't finished awarding your credits yet.";
    content = (
      <div className="flex min-h-[70vh] items-center justify-center">
        <Card className="w-full max-w-xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertTriangle className="h-5 w-5" />
              Still processing
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="text-muted-foreground text-sm">
              We haven't finished awarding your credits yet. Your payment may still be processing on
              Stripe.
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => router.replace(fallbackDestination)}
              >
                {fallbackLabel}
              </Button>
            </div>

            <div className="text-muted-foreground text-sm">
              If your credits don't show up, contact support at{' '}
              <a href="https://kilo.ai/support" className="text-primary underline">
                https://kilo.ai/support
              </a>
              .
            </div>
          </CardContent>
        </Card>
      </div>
    );
  } else if (isClawAutoActivation) {
    // KiloClaw auto-activation: show progress steps
    if (hostingRecovery) {
      // Enrollment error: show fallback with manual activation option
      alertAnnouncement = `${hostingRecovery.title}. ${hostingRecovery.description}`;
      content = (
        <div className="flex min-h-[70vh] items-center justify-center">
          <Card className="w-full max-w-xl">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <AlertTriangle className="h-5 w-5" />
                {hostingRecovery.title}
              </CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4">
              <div className="text-muted-foreground text-sm">{hostingRecovery.description}</div>
              {showWelcomePromoIneligibleNotice ? <WelcomePromoIneligibleNotice /> : null}
              <div className="flex flex-wrap gap-2">
                {hostingRecovery.canRetry ? (
                  <Button
                    type="button"
                    disabled={activateCheckoutHosting.isPending}
                    onClick={retryCreditFundedHostingActivation}
                  >
                    {activateCheckoutHosting.isPending
                      ? 'Retrying credit activation…'
                      : 'Retry credit-funded activation'}
                  </Button>
                ) : null}
                {hostingRecovery.destination && hostingRecovery.destinationLabel ? (
                  <Button
                    type="button"
                    variant={hostingRecovery.canRetry ? 'outline' : 'default'}
                    onClick={() => {
                      if (hostingRecovery.destination) {
                        router.replace(hostingRecovery.destination);
                      }
                    }}
                  >
                    {hostingRecovery.destinationLabel}
                  </Button>
                ) : null}
              </div>
              {hostingRecovery.showSupport ? (
                <div className="text-muted-foreground text-sm">
                  If this keeps happening, contact support at{' '}
                  <a href="https://kilo.ai/support" className="text-primary underline">
                    https://kilo.ai/support
                  </a>
                  .
                </div>
              ) : null}
            </CardContent>
          </Card>
        </div>
      );
    } else if (activationStep === 'done') {
      // Activation complete
      const secondsToShow = redirectSecondsRemaining ?? REDIRECT_SECONDS;
      politeAnnouncement = `Hosting activated. Redirecting in ${REDIRECT_SECONDS} seconds.`;
      content = (
        <div className="flex min-h-[70vh] items-center justify-center">
          <Card className="w-full max-w-xl">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <CheckCircle2 className="h-5 w-5 text-green-500" />
                Hosting activated
              </CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4">
              <ActivationSteps current="done" />
              {showWelcomePromoIneligibleNotice ? <WelcomePromoIneligibleNotice /> : null}
              <div className="flex flex-wrap items-center gap-3">
                <Button type="button" onClick={() => router.replace('/claw')}>
                  Continue to KiloClaw
                </Button>
                <div className="text-muted-foreground text-sm">
                  Redirecting in {secondsToShow} seconds.
                </div>
              </div>
            </CardContent>
          </Card>
        </div>
      );
    } else {
      // In-progress activation steps
      politeAnnouncement = 'Setting up your hosting';
      content = (
        <div className="flex min-h-[70vh] items-center justify-center">
          <Card className="w-full max-w-xl">
            <CardHeader>
              <CardTitle>Setting up your hosting</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4">
              <ActivationSteps current={visibleActivationStep} />
              <div className="text-muted-foreground text-sm">
                This can take a few seconds while we finalize your setup.
              </div>
            </CardContent>
          </Card>
        </div>
      );
    }
  } else if (isReady) {
    // Standard (non-KiloClaw) flow: credits awarded
    const secondsToShow = redirectSecondsRemaining ?? REDIRECT_SECONDS;
    politeAnnouncement = `Credits awarded. Redirecting to profile in ${REDIRECT_SECONDS} seconds.`;
    content = (
      <div className="flex min-h-[70vh] items-center justify-center">
        <Card className="w-full max-w-xl">
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 className="h-5 w-5" />
              Credits awarded
            </CardTitle>
          </CardHeader>
          <CardContent className="grid gap-4">
            <div className="text-muted-foreground text-sm">
              Your Kilo Pass is active and your credits are ready.
            </div>

            {showWelcomePromoIneligibleNotice ? <WelcomePromoIneligibleNotice /> : null}

            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" onClick={() => router.replace('/profile')}>
                Continue to profile
              </Button>
              <div className="text-muted-foreground text-sm">
                Redirecting to profile in {secondsToShow} seconds.
              </div>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  } else {
    const loaderTitle = hasSubscription ? 'Awarding your credits' : 'Finalizing your subscription';
    const loaderDescription = hasSubscription
      ? 'This can take a few seconds while we confirm payment and issue credits.'
      : 'This can take a few seconds while Stripe confirms your checkout.';

    content = (
      <div className="flex min-h-screen flex-col items-center justify-center gap-6">
        <BigLoader title={loaderTitle} />
        <div className="text-muted-foreground max-w-xl text-center text-sm">
          {loaderDescription}
        </div>
      </div>
    );
  }

  return (
    <PageContainer>
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {politeAnnouncement}
      </div>
      <div role="alert" aria-atomic="true" className="sr-only">
        {alertAnnouncement}
      </div>
      {content}
    </PageContainer>
  );
}

const ACTIVATION_STEPS = [
  { key: 'payment', label: 'Payment received' },
  { key: 'credits', label: 'Credits added to balance' },
  { key: 'hosting', label: 'Activating hosting...' },
  { key: 'done', label: 'Hosting activated!' },
] as const;

function ActivationSteps({ current }: { current: ActivationStep }) {
  return (
    <div className="space-y-3">
      {ACTIVATION_STEPS.map(({ key, label }) => {
        const status = stepStatus(key, current);
        return (
          <div key={key} className="flex items-center gap-3">
            <StepIcon status={status} />
            <span
              className={
                status === 'pending' ? 'text-muted-foreground text-sm' : 'text-foreground text-sm'
              }
            >
              {label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
