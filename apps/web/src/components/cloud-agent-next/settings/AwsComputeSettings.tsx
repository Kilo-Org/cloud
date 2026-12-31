'use client';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Check, Copy, ExternalLink, Info, Loader2 } from 'lucide-react';
import type { AwsUpdateInstructions } from '@kilocode/worker-utils/aws-onboarding-api';
import { useAwsComputeData } from '@/hooks/useAwsComputeData';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { cn } from '@/lib/utils';
import { useAwsAccessPortal } from './AwsAccessPortalFields';
import {
  getAwsDraftStepHint,
  hasOtherDraftStepHint,
  recordAwsDraftStepHint,
} from './aws-draft-step-hint';
import { AwsComputeArchitecture } from './AwsComputeArchitecture';
import { AwsConnectStep } from './AwsConnectStep';
import { AwsLaunchStep } from './AwsLaunchStep';
import { AwsSignInStep } from './AwsSignInStep';
import {
  getCachedAwsLaunchInstructions,
  setCachedAwsLaunchInstructions,
} from './aws-launch-instructions-cache';
import {
  canContinueToLaunch,
  draftStep,
  isRetryableCheckFailure,
  portalLaunchUrlFor,
  stepAfterNavigation,
  type AwsSetupStep,
  type AwsSignInMode,
} from './aws-compute-setup';

/** Kilo checks a launched stack this often, for this long, before it asks the user to check again. */
const POLL_INTERVAL_MS = 15_000;
const MAX_RETRY_BACKOFF_MS = 120_000;
const POLL_WINDOW_MS = 20 * 60_000;

function documentIsHidden(): boolean {
  if (typeof document === 'undefined') return false;
  return document.hidden === true || document.visibilityState === 'hidden';
}

/** The check window: a deadline while Kilo polls, `expired` once it ends, `null` before it opens. */
type CheckWindow = number | 'expired' | null;

const SETUP_STEPS: { step: AwsSetupStep; label: string }[] = [
  { step: 1, label: '1. Account' },
  { step: 2, label: '2. Sign-in' },
  { step: 3, label: '3. Launch' },
  { step: 4, label: '4. Connect' },
];

export function AwsComputeSettings({
  organizationId,
  currentUserId,
}: {
  organizationId?: string;
  currentUserId?: string;
}) {
  return (
    <AwsComputeForm
      key={JSON.stringify([currentUserId ?? null, organizationId ?? null])}
      organizationId={organizationId}
      currentUserId={currentUserId}
    />
  );
}

function AwsComputeForm({
  organizationId,
  currentUserId,
}: {
  organizationId?: string;
  currentUserId?: string;
}) {
  const id = useId();
  const [accountId, setAccountId] = useState('');
  const [accountTouched, setAccountTouched] = useState(false);
  const [signInMode, setSignInMode] = useState<AwsSignInMode | null>(null);
  const [signInSubmitted, setSignInSubmitted] = useState(false);
  const [stepSelection, setStepSelection] = useState<{
    step: AwsSetupStep;
    generation: string;
  } | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const queryClient = useQueryClient();
  const data = useAwsComputeData(organizationId);
  const status = data.status.data;
  const draft = status?.state === 'pending' ? status : null;
  const pending = draft !== null;
  const draftGeneration = draft?.generation ?? null;
  const step = stepSelection?.generation === draftGeneration ? stepSelection.step : null;
  // A background poll of a pending draft must not disable the setup controls every 15 seconds.
  const busy =
    data.prepare.isPending ||
    data.instructions.isPending ||
    (data.validate.isPending && !pending) ||
    data.discard.isPending ||
    data.updateInstructions.isPending ||
    data.disconnect.isPending;
  const enrolled = data.enrollment.data?.enrolled === true;
  const available = data.enrollment.data?.available === true;
  // Discard resets the validate and instructions mutations before the status refresh completes.
  // While it runs, the old draft is still pending, so its automatic requests must stay paused.
  const discardPending = data.discard.isPending;
  const actionError = [
    data.prepare,
    data.instructions,
    data.discard,
    data.updateInstructions,
    data.disconnect,
  ].sort((a, b) => b.submittedAt - a.submittedAt)[0]?.error;
  const validateError = data.validate.error;
  const validAccount = /^\d{12}$/.test(accountId.trim());
  const accountError = accountTouched && !validAccount ? 'Enter a 12-digit AWS account ID.' : null;
  const liveInstructions = data.instructions.data;
  const cachedInstructions =
    draftGeneration !== null
      ? getCachedAwsLaunchInstructions(queryClient, organizationId, draftGeneration)
      : null;
  const candidate = liveInstructions ?? cachedInstructions;
  const launch =
    draft !== null && candidate
      ? candidate.stackName === draft.stackName && candidate.accountId === draft.accountId
        ? candidate
        : undefined
      : undefined;
  const [portal, setPortal] = useAwsAccessPortal({ currentUserId, organizationId });
  const portalLaunchUrl = portalLaunchUrlFor({ mode: signInMode, portal, launch });

  // Poll a pending draft until its stack completes. The check window opens when the user launches
  // the stack or opens Connect, so time spent on sign-in never spends it. A check that cannot pass
  // stops polling on Connect, where its message and retry live; earlier steps retry quietly.
  const [checkWindow, setCheckWindow] = useState<CheckWindow>(null);
  const [retryableFailureCount, setRetryableFailureCount] = useState(0);
  const failureObservedRef = useRef(false);
  const [documentHidden, setDocumentHidden] = useState(() => documentIsHidden());
  /** Launch and retry both clear the last result and start a fresh 20-minute window. */
  const checkAgain = () => {
    data.validate.reset();
    failureObservedRef.current = false;
    setRetryableFailureCount(0);
    setCheckWindow(Date.now() + POLL_WINDOW_MS);
  };
  const validateMutate = data.validate.mutate;
  const validateIdle = data.validate.isIdle;
  const validatePending = data.validate.isPending;
  const validateFailed = data.validate.isError;
  // Kilo's own setup outage is worth another poll; every other failure needs the customer to act.
  const retryableFailure = validateFailed && isRetryableCheckFailure(data.validate.error);
  const checkFailed = validateFailed && !retryableFailure;
  const draftAccountId = draft?.accountId;
  const draftStackName = draft?.stackName;
  useEffect(() => {
    if (
      draftGeneration === null ||
      draftAccountId === undefined ||
      draftStackName === undefined ||
      !liveInstructions
    ) {
      return;
    }
    if (
      liveInstructions.accountId !== draftAccountId ||
      liveInstructions.stackName !== draftStackName
    ) {
      return;
    }
    setCachedAwsLaunchInstructions(queryClient, organizationId, draftGeneration, liveInstructions);
  }, [
    queryClient,
    organizationId,
    draftGeneration,
    draftAccountId,
    draftStackName,
    liveInstructions,
  ]);
  // Keep the launch link ready, so Launch stack never needs an extra click. A cached link for the
  // same draft generation is reused after a panel remount without another instructions request.
  const instructionsMutate = data.instructions.mutate;
  const instructionsBlocked = data.instructions.isPending || data.instructions.isError;
  const needsLaunchLink = candidate == null;
  useEffect(() => {
    if (discardPending || !pending || !enrolled || !needsLaunchLink || instructionsBlocked) return;
    instructionsMutate();
  }, [discardPending, pending, enrolled, needsLaunchLink, instructionsBlocked, instructionsMutate]);
  const waitingReason = data.validate.data?.state === 'waiting' ? data.validate.data.reason : null;
  const validateSubmittedAt = data.validate.submittedAt;
  // The step-selection hint lives in a module-level WeakMap keyed by QueryClient, so query eviction
  // does not remove it and a remount of the Compute panel keeps Connect open while a poll is
  // pending. A submission from an earlier draft is never used.
  const draftHint = getAwsDraftStepHint(queryClient, organizationId, draftGeneration);
  const otherDraftHint = hasOtherDraftStepHint(queryClient, organizationId, draftGeneration);
  const draftChecksStarted = draftHint?.checksStarted === true;
  const liveReasonIsForDraft = otherDraftHint
    ? false
    : draftHint === null || validateSubmittedAt >= draftHint.since;
  // The remembered hint is selected by draft generation only; the timestamp guards live results.
  const lastWaitingReason =
    (liveReasonIsForDraft ? waitingReason : null) ?? draftHint?.reason ?? null;
  useEffect(() => {
    if (!draftGeneration) return;
    recordAwsDraftStepHint(
      queryClient,
      organizationId,
      draftGeneration,
      validateSubmittedAt,
      waitingReason ?? undefined,
      checkWindow !== null
    );
  }, [
    waitingReason,
    draftGeneration,
    validateSubmittedAt,
    organizationId,
    queryClient,
    checkWindow,
  ]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => setDocumentHidden(documentIsHidden());
    setDocumentHidden(documentIsHidden());
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);
  // A fresh check window or draft generation starts a fresh retry-backoff streak.
  useEffect(() => {
    failureObservedRef.current = false;
    setRetryableFailureCount(0);
  }, [draftGeneration, checkWindow]);
  const validateSuccess = data.validate.isSuccess;
  useEffect(() => {
    if (retryableFailure) {
      if (!failureObservedRef.current) {
        failureObservedRef.current = true;
        setRetryableFailureCount(count => count + 1);
      }
      return;
    }
    failureObservedRef.current = false;
    if (validateSuccess) setRetryableFailureCount(0);
  }, [retryableFailure, validateSuccess]);
  const retryBackoffMs = retryableFailure
    ? Math.min(POLL_INTERVAL_MS * 2 ** Math.max(0, retryableFailureCount - 1), MAX_RETRY_BACKOFF_MS)
    : POLL_INTERVAL_MS;

  const pollExpired = checkWindow === 'expired';

  // The flow has one current step. A saved draft resumes at Connect while AWS works on the stack
  // or after checks started, and otherwise at the sign-in choice before launching.
  const currentStep: AwsSetupStep = !pending
    ? 1
    : draftStep({
        selected: step,
        enrolled,
        lastWaitingReason,
        checksStarted: draftChecksStarted,
        checkFailed,
        pollExpired,
      });
  // A failed check is actionable only on Connect. Earlier steps never present one or navigate.
  const checkFailedOnConnect = checkFailed && currentStep === 4;

  // The window starts at launch or when Connect opens, never at draft creation: a user can spend
  // longer than the window on sign-in, and background checks must not consume it.
  useEffect(() => {
    if (!pending || !enrolled || currentStep !== 4 || checkWindow !== null) return;
    setCheckWindow(Date.now() + POLL_WINDOW_MS);
  }, [pending, enrolled, currentStep, checkWindow]);
  // A draft that ends closes the check window; a replacement waits for Connect before it opens.
  useEffect(() => {
    if (pending) return;
    setCheckWindow(null);
  }, [pending]);
  useEffect(() => {
    if (discardPending || !pending || !enrolled || typeof checkWindow !== 'number') return;
    if (documentHidden || validatePending || checkFailed) return;
    const deadline = checkWindow;
    const remaining = Math.max(0, deadline - Date.now());
    const timer = setTimeout(
      () => {
        if (documentIsHidden()) return;
        if (Date.now() >= deadline) setCheckWindow('expired');
        else validateMutate();
      },
      validateIdle ? 0 : Math.min(retryBackoffMs, remaining)
    );
    return () => clearTimeout(timer);
  }, [
    discardPending,
    pending,
    enrolled,
    checkWindow,
    checkFailed,
    validateIdle,
    validatePending,
    validateSubmittedAt,
    validateMutate,
    documentHidden,
    retryBackoffMs,
  ]);

  function selectStep(next: AwsSetupStep) {
    if (draftGeneration === null) return;
    const target = stepAfterNavigation(next, { mode: signInMode, portal });
    if (next === 3 && target === 2) setSignInSubmitted(true);
    setStepSelection({ step: target, generation: draftGeneration });
  }

  async function prepare(event: FormEvent) {
    event.preventDefault();
    setAccountTouched(true);
    if (!validAccount) return;
    try {
      // The pending draft fetches its launch link by itself.
      await data.prepare.mutateAsync(accountId.trim());
    } catch {
      /* The mutation displays the fixed server error. */
    }
  }

  function continueToLaunch() {
    setSignInSubmitted(true);
    if (!canContinueToLaunch({ mode: signInMode, portal })) return;
    selectStep(3);
  }

  function enterConnect() {
    selectStep(4);
    checkAgain();
  }

  const signInLabel =
    signInMode === 'portal'
      ? `Portal · ${portal.roleName.trim() || 'role not set'}`
      : signInMode === 'console'
        ? 'AWS Console'
        : 'Not set';

  return (
    <Card className="min-w-0">
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <CardTitle className="text-base" role="heading" aria-level={4}>
                AWS compute
              </CardTitle>
              <Badge variant="beta">Beta</Badge>
              <Badge variant={status?.state === 'ready' ? 'new' : 'secondary'}>
                {status?.state === 'ready'
                  ? 'Connected'
                  : status
                    ? 'Setup pending'
                    : 'Not connected'}
              </Badge>
            </div>
            <CardDescription>One private EC2 VM per workspace in your AWS account.</CardDescription>
          </div>
          <HowAwsComputeWorks />
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {data.status.isPending || data.enrollment.isPending ? (
          <p className="text-muted-foreground text-sm" role="status">
            Loading AWS settings…
          </p>
        ) : data.status.isError || data.enrollment.isError ? (
          <Alert variant="destructive">
            <AlertDescription className="flex flex-wrap items-center gap-2">
              AWS settings could not be loaded.
              <Button
                className="min-h-11 sm:min-h-9"
                variant="outline"
                size="sm"
                onClick={() => {
                  void data.status.refetch();
                  void data.enrollment.refetch();
                }}
              >
                Retry
              </Button>
            </AlertDescription>
          </Alert>
        ) : (
          <>
            {actionError && (
              <Alert variant="destructive">
                <AlertDescription>{actionError.message}</AlertDescription>
              </Alert>
            )}
            {!enrolled && !pending && (
              <p className="text-muted-foreground text-sm">
                {status
                  ? 'This connection remains saved. Contact Kilo to enable AWS compute.'
                  : 'AWS compute is not enabled. Contact Kilo.'}
              </p>
            )}
            {status?.state === 'ready' ? (
              <>
                {validateError && (
                  <Alert variant="destructive">
                    <AlertDescription>{validateError.message}</AlertDescription>
                  </Alert>
                )}
                <ConnectedSummary
                  status={status}
                  busy={busy}
                  enrolled={enrolled}
                  checking={data.validate.isPending}
                  checked={
                    data.validate.data?.state === 'ready' &&
                    data.validate.data.stackId === status.stackId
                  }
                  loadingUpdate={data.updateInstructions.isPending}
                  updateInstructions={data.updateInstructions.data}
                  disconnecting={data.disconnect.isPending}
                  disconnectOpen={disconnectOpen}
                  onDisconnectOpenChange={setDisconnectOpen}
                  onCheck={() => data.validate.mutate()}
                  onLoadUpdate={() => data.updateInstructions.mutate()}
                  onDisconnect={() =>
                    data.disconnect.mutate(undefined, {
                      onSettled: () => setDisconnectOpen(false),
                    })
                  }
                />
              </>
            ) : pending && draft ? (
              <div className="space-y-4">
                <SetupProgress current={currentStep} enabled onSelect={selectStep} />
                {currentStep >= 2 && (
                  <SetupBreadcrumbs
                    current={currentStep}
                    accountId={draft.accountId}
                    signInLabel={signInLabel}
                    onSelect={selectStep}
                  />
                )}
                {currentStep === 1 && (
                  <div className="space-y-3">
                    <StepHeading
                      title="AWS account"
                      description="Cloud Agent runs sandboxes in the account of this saved setup."
                    />
                    <p className="bg-background rounded-md border px-3 py-2 font-mono text-sm break-all">
                      {draft.accountId}
                    </p>
                    <p className="text-muted-foreground text-xs">
                      To use a different account, discard this setup and start again.
                    </p>
                    <Button
                      className="min-h-11 sm:min-h-9"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setDiscardOpen(true)}
                    >
                      Discard setup
                    </Button>
                  </div>
                )}
                {currentStep === 2 && (
                  <AwsSignInStep
                    accountId={draft.accountId}
                    mode={signInMode}
                    onModeChange={mode => {
                      setSignInMode(mode);
                      setSignInSubmitted(false);
                    }}
                    portal={portal}
                    onPortalChange={setPortal}
                    showPortalErrors={signInSubmitted}
                    disabled={busy}
                    onContinue={continueToLaunch}
                  />
                )}
                {currentStep === 3 && (
                  <AwsLaunchStep
                    accountId={draft.accountId}
                    launch={launch}
                    portalLaunchUrl={portalLaunchUrl}
                    enrolled={enrolled}
                    instructionsFailed={data.instructions.isError}
                    instructionsPending={data.instructions.isPending}
                    busy={busy}
                    onLaunch={enterConnect}
                    onCreatedStack={enterConnect}
                    onRetry={() => data.instructions.mutate()}
                  />
                )}
                {currentStep === 4 && (
                  <AwsConnectStep
                    accountId={draft.accountId}
                    enrolled={enrolled}
                    checking={data.validate.isPending}
                    checkFailed={checkFailedOnConnect}
                    pollExpired={pollExpired}
                    errorMessage={validateError?.message}
                    busy={busy}
                    onCheckAgain={enterConnect}
                    onReopenLaunch={() => selectStep(3)}
                    onDiscard={() => setDiscardOpen(true)}
                  />
                )}
                <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Discard AWS setup?</AlertDialogTitle>
                      <AlertDialogDescription>
                        This removes the saved setup draft. Any AWS stack remains in your account.
                        Delete unused resources in AWS.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        disabled={data.discard.isPending}
                        onClick={() =>
                          data.discard.mutate(draft.generation, {
                            onSettled: () => setDiscardOpen(false),
                          })
                        }
                      >
                        Discard setup
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
            ) : enrolled && available ? (
              <div className="space-y-4">
                <SetupProgress current={1} enabled={false} onSelect={selectStep} />
                <form onSubmit={prepare} className="space-y-4">
                  <StepHeading
                    title="Enter your AWS account ID"
                    description="Identify the AWS account where Cloud Agent will run your sandboxes."
                  />
                  <div className="max-w-sm space-y-1.5">
                    <Label htmlFor={`${id}-account`}>AWS account ID</Label>
                    <Input
                      id={`${id}-account`}
                      className="min-h-11 font-mono sm:min-h-9"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={12}
                      value={accountId}
                      onChange={event => {
                        setAccountId(event.target.value.replace(/\D/g, '').slice(0, 12));
                        data.prepare.reset();
                      }}
                      onBlur={() => setAccountTouched(true)}
                      placeholder="123456789012"
                      disabled={busy}
                      required
                      aria-invalid={Boolean(accountError)}
                      aria-describedby={
                        accountError
                          ? `${id}-account-hint ${id}-account-error`
                          : `${id}-account-hint`
                      }
                    />
                    <p id={`${id}-account-hint`} className="text-muted-foreground text-xs">
                      12 digits, no dashes. Find it in the top-right account menu of the AWS
                      Console.
                    </p>
                    {accountError && (
                      <p id={`${id}-account-error`} className="text-destructive text-sm">
                        {accountError}
                      </p>
                    )}
                  </div>
                  <p className="bg-background text-muted-foreground rounded-md border px-3 py-2 text-xs">
                    Your setup progress is saved automatically. You can close settings and come back
                    to Compute anytime.
                  </p>
                  <Button className="min-h-11 sm:min-h-9" type="submit" disabled={busy}>
                    {data.prepare.isPending && <Loader2 className="size-4 animate-spin" />}
                    {data.prepare.isPending ? 'Preparing setup…' : 'Continue'}
                  </Button>
                </form>
              </div>
            ) : enrolled ? (
              <p className="text-muted-foreground text-sm">
                AWS setup is unavailable. Try again later.
              </p>
            ) : null}
            <p className="text-muted-foreground text-xs">
              Cloud Agent keeps your workspace disk when the instance stops. When enabled, workspace
              snapshots can restore files if Cloud Agent replaces the disk.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function StepHeading({ title, description }: { title: string; description: string }) {
  return (
    <div className="space-y-1">
      <h5 className="text-sm font-medium">{title}</h5>
      <p className="text-muted-foreground text-sm">{description}</p>
    </div>
  );
}

function SetupProgress({
  current,
  enabled,
  onSelect,
}: {
  current: AwsSetupStep;
  enabled: boolean;
  onSelect: (step: AwsSetupStep) => void;
}) {
  return (
    <nav aria-label="AWS setup progress" className="grid grid-cols-4 gap-2">
      {SETUP_STEPS.map(({ step, label }) => {
        const state = step === current ? 'active' : step < current ? 'done' : 'todo';
        return (
          <button
            key={step}
            type="button"
            aria-current={step === current ? 'step' : undefined}
            disabled={!enabled || step === current}
            onClick={() => onSelect(step)}
            className="flex flex-col gap-1.5 text-left disabled:cursor-default pointer-coarse:min-h-11 pointer-coarse:justify-end"
          >
            <span
              aria-hidden
              className={cn(
                'h-0.5 rounded-full',
                state === 'active' ? 'bg-primary' : state === 'done' ? 'bg-primary/60' : 'bg-muted'
              )}
            />
            <span
              className={cn(
                'text-xs font-medium',
                state === 'active'
                  ? 'text-foreground'
                  : state === 'done'
                    ? 'text-muted-foreground'
                    : 'text-muted-foreground/60'
              )}
            >
              {label}
            </span>
          </button>
        );
      })}
    </nav>
  );
}

function SetupBreadcrumbs({
  current,
  accountId,
  signInLabel,
  onSelect,
}: {
  current: AwsSetupStep;
  accountId: string;
  signInLabel: string;
  onSelect: (step: AwsSetupStep) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <BreadcrumbPill onClick={() => onSelect(1)}>
        Account <span className="text-foreground font-mono font-medium">{accountId}</span>
      </BreadcrumbPill>
      {current >= 3 && (
        <BreadcrumbPill onClick={() => onSelect(2)}>
          Sign-in <span className="text-foreground font-medium">{signInLabel}</span>
        </BreadcrumbPill>
      )}
    </div>
  );
}

function BreadcrumbPill({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="bg-background text-muted-foreground hover:text-foreground hover:border-border-strong focus-visible:ring-ring/50 pointer-coarse:min-h-11 inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs outline-none focus-visible:ring-[3px]"
    >
      {children}
    </button>
  );
}

function ConnectedSummary({
  status,
  busy,
  enrolled,
  checking,
  checked,
  loadingUpdate,
  updateInstructions: loadedUpdate,
  disconnecting,
  disconnectOpen,
  onDisconnectOpenChange,
  onCheck,
  onLoadUpdate,
  onDisconnect,
}: {
  status: {
    accountId: string;
    roleArn: string;
    region: string;
    egressIp: string;
    lastVerifiedAt: string;
    stackId: string;
  };
  busy: boolean;
  enrolled: boolean;
  checking: boolean;
  checked: boolean;
  loadingUpdate: boolean;
  updateInstructions?: AwsUpdateInstructions;
  disconnecting: boolean;
  disconnectOpen: boolean;
  onDisconnectOpenChange: (open: boolean) => void;
  onCheck: () => void;
  onLoadUpdate: () => void;
  onDisconnect: () => void;
}) {
  const [copiedField, setCopiedField] = useState<'command' | 'template' | null>(null);
  const templateInput = useRef<HTMLInputElement>(null);
  const commandDetails = useRef<HTMLDetailsElement>(null);
  const matchingStack =
    loadedUpdate?.stackId === status.stackId &&
    loadedUpdate.region === status.region &&
    loadedUpdate.accountId === status.accountId;
  const updateInstructions = matchingStack ? loadedUpdate : undefined;
  const changeSetCommand = updateInstructions?.changeSetCommand;
  const cloudShellUrl = `https://${status.region}.console.aws.amazon.com/cloudshell/home?region=${status.region}`;
  const stackUrl = `https://${status.region}.console.aws.amazon.com/cloudformation/home?region=${status.region}#/stacks/stackinfo?stackId=${encodeURIComponent(status.stackId)}`;

  async function copyValue(field: 'command' | 'template', value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField(current => (current === field ? null : current)), 2_000);
    } catch {
      if (field === 'template') {
        const input = templateInput.current;
        const details = input?.closest('details');
        if (details) details.open = true;
        input?.focus();
        input?.select();
      } else if (commandDetails.current) {
        commandDetails.current.open = true;
      }
    }
  }

  return (
    <>
      <div className="@container space-y-2">
        <dl className="bg-border grid grid-cols-2 gap-px overflow-hidden rounded-lg border @xl:grid-cols-4">
          <div className="bg-muted min-w-0 px-3 py-2.5">
            <dt className="text-muted-foreground text-xs">Account</dt>
            <dd className="mt-1 font-mono text-sm break-all">{status.accountId}</dd>
          </div>
          <div className="bg-muted min-w-0 px-3 py-2.5">
            <dt className="text-muted-foreground text-xs">Region</dt>
            <dd className="mt-1 font-mono text-sm break-all">{status.region}</dd>
          </div>
          <div className="bg-muted min-w-0 px-3 py-2.5">
            <dt className="text-muted-foreground text-xs">Egress IP</dt>
            <dd className="mt-1 font-mono text-sm break-all">{status.egressIp}</dd>
          </div>
          <div className="bg-muted min-w-0 px-3 py-2.5">
            <dt className="text-muted-foreground text-xs">Last checked</dt>
            <dd className="mt-1 text-sm">
              <time dateTime={status.lastVerifiedAt}>
                {new Date(status.lastVerifiedAt).toLocaleString()}
              </time>
            </dd>
          </div>
        </dl>
        <details className="space-y-2 text-xs">
          <summary className="text-muted-foreground cursor-pointer">Connection details</summary>
          <dl className="bg-background space-y-1 rounded-md border p-3">
            <dt className="text-muted-foreground">Role ARN</dt>
            <dd className="font-mono break-all">{status.roleArn}</dd>
          </dl>
        </details>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          className="min-h-11 sm:min-h-9"
          variant="outline"
          disabled={busy || !enrolled}
          onClick={onCheck}
        >
          {checking && <Loader2 className="size-4 animate-spin" />}
          {checking ? 'Checking connection…' : 'Check connection'}
        </Button>
        <Button
          className="min-h-11 sm:min-h-9"
          variant="outline"
          disabled={busy || !enrolled}
          onClick={onLoadUpdate}
        >
          {loadingUpdate && <Loader2 className="size-4 animate-spin" />}
          {loadingUpdate ? 'Checking for updates…' : 'Check stack for updates'}
        </Button>
        <Button className="min-h-11 sm:min-h-9" asChild variant="ghost">
          <a href={stackUrl} target="_blank" rel="noopener noreferrer">
            Open AWS stack
            <ExternalLink className="size-4" />
          </a>
        </Button>
        <Button
          className="text-destructive hover:text-destructive min-h-11 sm:min-h-9"
          variant="ghost"
          disabled={busy || !enrolled}
          onClick={() => onDisconnectOpenChange(true)}
        >
          Disconnect AWS compute
        </Button>
      </div>
      {loadedUpdate && !matchingStack && (
        <Alert>
          <AlertDescription>
            The connected stack changed. Select <strong>Check stack for updates</strong> again.
          </AlertDescription>
        </Alert>
      )}
      {updateInstructions && (
        <div className="bg-background space-y-3 rounded-lg border p-4 text-sm">
          <h5 className="font-medium">
            {updateInstructions.requiresStagedMigration
              ? 'Migration not available yet'
              : updateInstructions.updateAvailable
                ? changeSetCommand
                  ? 'Stack update available'
                  : 'In-place update not offered'
                : 'No image or tier update detected'}
          </h5>
          {updateInstructions.rolledBack && (
            <Alert variant="destructive">
              <AlertDescription>
                The last CloudFormation update rolled back. Confirm the proxy is connected before
                executing a new Change Set.
              </AlertDescription>
            </Alert>
          )}
          {updateInstructions.requiresStagedMigration ? (
            <Alert variant="destructive">
              <AlertDescription>
                Updating a Template v1 stack to v2 is not available yet. Kilo has not shipped the
                migration, so this stack must stay as it is. Do not release or change its v1 proxy
                network interface or static egress IP{' '}
                <span className="font-mono">{updateInstructions.egressIp}</span> (
                <span className="font-mono">{updateInstructions.egressAllocationId}</span>).
              </AlertDescription>
            </Alert>
          ) : !updateInstructions.updateAvailable ? null : !changeSetCommand ? (
            <Alert variant="destructive">
              <AlertDescription>
                Kilo does not offer a Change Set for this stack. In-place updates need Template v2
                on both the connected stack and the published release. Your static egress IP{' '}
                <span className="font-mono">{updateInstructions.egressIp}</span> (
                <span className="font-mono">{updateInstructions.egressAllocationId}</span>) stays
                unchanged.
              </AlertDescription>
            </Alert>
          ) : (
            <>
              <p>
                Run the command in AWS CloudShell for account <code>{status.accountId}</code>. It
                creates a change set and keeps your stack settings.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => void copyValue('command', changeSetCommand)}
                >
                  {copiedField === 'command' ? (
                    <Check className="size-4" />
                  ) : (
                    <Copy className="size-4" />
                  )}
                  {copiedField === 'command' ? 'Command copied' : 'Copy update command'}
                </Button>
                <Button className="min-h-11 sm:min-h-9" asChild size="sm" variant="outline">
                  <a href={cloudShellUrl} target="_blank" rel="noopener noreferrer">
                    Open CloudShell
                    <ExternalLink className="size-4" />
                  </a>
                </Button>
                <Button className="min-h-11 sm:min-h-9" asChild size="sm" variant="ghost">
                  <a href={updateInstructions.consoleUrl} target="_blank" rel="noopener noreferrer">
                    Open AWS change sets
                    <ExternalLink className="size-4" />
                  </a>
                </Button>
              </div>
              <p className="text-muted-foreground text-xs">
                If the command fails, stop. Review only the change set it returns. Stop if AWS will
                remove or replace <code>EgressAddress</code>.
              </p>
              <p className="text-muted-foreground text-xs">
                After the update, select <strong>Check connection</strong>, then{' '}
                <strong>Check stack for updates</strong>. Open <strong>Stack details</strong> to
                verify the images and proxy release. Confirm the egress IP is{' '}
                <code>{updateInstructions.egressIp}</code>.
              </p>
              <details ref={commandDetails} className="space-y-2 text-xs">
                <summary className="text-muted-foreground cursor-pointer">
                  Show update command
                </summary>
                <pre className="bg-muted/40 overflow-x-auto rounded-md border p-2.5 font-mono whitespace-pre-wrap break-all">
                  {changeSetCommand}
                </pre>
              </details>
              <details className="space-y-2 text-xs">
                <summary className="text-muted-foreground cursor-pointer">
                  Manual AWS console steps
                </summary>
                <ol className="text-muted-foreground list-decimal space-y-2 pl-4">
                  <li>
                    In the AWS stack, select <strong>Stack actions → Create a change set</strong>.
                  </li>
                  <li>
                    Select <strong>Replace existing template</strong>. Paste the template URL into{' '}
                    <strong>Amazon S3 URL</strong>.
                  </li>
                  <li>
                    Keep <code>EgressAllocationId</code> and the other parameters as-is. Set{' '}
                    <code>ProxyRelease</code> to <code>baked</code> only to replace the configured
                    release with the one built into the image.
                  </li>
                  <li>Acknowledge the IAM capabilities. Review and execute the change set.</li>
                </ol>
                <div className="flex flex-wrap items-center gap-2">
                  <Button className="min-h-11 sm:min-h-9" asChild size="sm" variant="outline">
                    <a href={stackUrl} target="_blank" rel="noopener noreferrer">
                      Open AWS stack
                      <ExternalLink className="size-4" />
                    </a>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-9"
                    onClick={() => void copyValue('template', updateInstructions.templateUrl)}
                  >
                    {copiedField === 'template' ? 'Template URL copied' : 'Copy template URL'}
                  </Button>
                </div>
                <Input
                  ref={templateInput}
                  aria-label="CloudFormation template URL"
                  value={updateInstructions.templateUrl}
                  onFocus={event => event.currentTarget.select()}
                  readOnly
                />
              </details>
            </>
          )}
          <details className="space-y-2 text-xs">
            <summary className="text-muted-foreground cursor-pointer">Stack details</summary>
            {!updateInstructions.updateAvailable && (
              <p className="text-muted-foreground">
                This check compares AMIs and sandbox tier support. An AMI override can differ from
                the published AMI.
              </p>
            )}
            <dl className="text-muted-foreground grid gap-x-3 gap-y-1 sm:grid-cols-[auto_minmax(0,1fr)]">
              <dt>CloudFormation status</dt>
              <dd className="font-mono">{updateInstructions.stackStatus}</dd>
              <dt>Template (current → published)</dt>
              <dd className="font-mono">
                {updateInstructions.currentTemplateVersion} →{' '}
                {updateInstructions.latestTemplateVersion}
              </dd>
              <dt>Proxy</dt>
              <dd>
                {updateInstructions.proxy.unavailable
                  ? 'Status unavailable'
                  : updateInstructions.proxy.connected
                    ? 'Connected'
                    : 'Disconnected'}
                {updateInstructions.proxy.proxyVersion && (
                  <span className="ml-2 font-mono">{updateInstructions.proxy.proxyVersion}</span>
                )}
              </dd>
              <dt>Host AMI (current → published)</dt>
              <dd className="font-mono break-all">
                {updateInstructions.currentHostAmiId} → {updateInstructions.latestHostAmiId}
              </dd>
              {updateInstructions.currentProxyAmiId && updateInstructions.latestProxyAmiId && (
                <>
                  <dt>Proxy AMI (current → published)</dt>
                  <dd className="font-mono break-all">
                    {updateInstructions.currentProxyAmiId} → {updateInstructions.latestProxyAmiId}
                  </dd>
                </>
              )}
            </dl>
          </details>
        </div>
      )}
      {checked && (
        <p role="status" className="text-muted-foreground text-sm">
          Connection check passed.
        </p>
      )}
      <AlertDialog open={disconnectOpen} onOpenChange={onDisconnectOpenChange}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect AWS compute?</AlertDialogTitle>
            <AlertDialogDescription>
              Kilo will stop launching sandboxes in account {status.accountId} and close the stack
              proxy link. Your CloudFormation stack and Elastic IP ({status.egressIp}) stay in your
              AWS account. You can reuse that Elastic IP by passing its allocation ID if you
              reconnect later.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={disconnecting} onClick={onDisconnect}>
              Disconnect AWS compute
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
function HowAwsComputeWorks() {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="link"
          size="sm"
          className="min-h-11 shrink-0 px-0 sm:min-h-8"
        >
          <Info className="size-4" />
          How AWS compute works
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={16}
        className="max-h-[min(36rem,var(--radix-popover-content-available-height))] w-[min(40rem,calc(100vw-2rem))] space-y-3 overflow-y-auto p-4"
        aria-label="How AWS compute works"
      >
        <div className="space-y-1">
          <p className="text-sm font-medium">How AWS compute works</p>
          <p className="text-muted-foreground text-xs">
            Kilo is the control plane. Sandboxes, network secrets and disks stay in your AWS
            account.
          </p>
        </div>
        <AwsComputeArchitecture />
      </PopoverContent>
    </Popover>
  );
}
