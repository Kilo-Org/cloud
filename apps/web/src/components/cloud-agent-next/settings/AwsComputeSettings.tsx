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
const POLL_WINDOW_MS = 20 * 60_000;

/** The check window: a deadline while Kilo polls, `expired` once it ends, `null` before it opens. */
type CheckWindow = number | 'expired' | null;

const SETUP_STEPS: { step: AwsSetupStep; label: string }[] = [
  { step: 1, label: '1. Account' },
  { step: 2, label: '2. Sign-in' },
  { step: 3, label: '3. Launch' },
  { step: 4, label: '4. Connect' },
];

export function AwsComputeSettings({ organizationId }: { organizationId?: string }) {
  return <AwsComputeForm key={organizationId ?? 'personal'} organizationId={organizationId} />;
}

function AwsComputeForm({ organizationId }: { organizationId?: string }) {
  const id = useId();
  const [accountId, setAccountId] = useState('');
  const [accountTouched, setAccountTouched] = useState(false);
  const [signInMode, setSignInMode] = useState<AwsSignInMode | null>(null);
  const [signInSubmitted, setSignInSubmitted] = useState(false);
  const [step, setStep] = useState<AwsSetupStep | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const data = useAwsComputeData(organizationId);
  const status = data.status.data;
  const draft = status?.state === 'pending' ? status : null;
  const pending = draft !== null;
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
  const candidate = data.instructions.data;
  const launch =
    status?.state === 'pending' &&
    candidate?.stackName === status.stackName &&
    candidate.accountId === status.accountId
      ? candidate
      : undefined;
  const [portal, setPortal] = useAwsAccessPortal();
  const portalLaunchUrl = portalLaunchUrlFor({ mode: signInMode, portal, launch });

  // Poll a pending draft until its stack completes. The check window opens when the user launches
  // the stack or opens Connect, so time spent on sign-in never spends it. A check that cannot pass
  // stops polling on Connect, where its message and retry live; earlier steps retry quietly.
  const [checkWindow, setCheckWindow] = useState<CheckWindow>(null);
  /** Launch and retry both clear the last result and start a fresh 20-minute window. */
  const checkAgain = () => {
    data.validate.reset();
    setCheckWindow(Date.now() + POLL_WINDOW_MS);
  };
  const validateMutate = data.validate.mutate;
  const validateIdle = data.validate.isIdle;
  const validatePending = data.validate.isPending;
  const validateFailed = data.validate.isError;
  // Kilo's own setup outage is worth another poll; every other failure needs the customer to act.
  const retryableFailure = validateFailed && isRetryableCheckFailure(data.validate.error);
  const checkFailed = validateFailed && !retryableFailure;
  // Keep the launch link ready, so Launch stack never needs an extra click.
  const instructionsMutate = data.instructions.mutate;
  const instructionsBlocked = data.instructions.isPending || data.instructions.isError;
  const needsLaunchLink = data.instructions.data === undefined;
  useEffect(() => {
    if (discardPending || !pending || !enrolled || !needsLaunchLink || instructionsBlocked) return;
    instructionsMutate();
  }, [discardPending, pending, enrolled, needsLaunchLink, instructionsBlocked, instructionsMutate]);
  const waitingReason = data.validate.data?.state === 'waiting' ? data.validate.data.reason : null;
  const draftGeneration = draft?.generation ?? null;
  const validateSubmittedAt = data.validate.submittedAt;
  // The step-selection hint lives in a module-level WeakMap keyed by QueryClient, so query eviction
  // does not remove it and a remount of the Compute panel keeps Connect open while a poll is
  // pending. A submission from an earlier draft is never used.
  const queryClient = useQueryClient();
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
    if (validatePending || checkFailed) return;
    const deadline = checkWindow;
    const remaining = Math.max(0, deadline - Date.now());
    const timer = setTimeout(
      () => (Date.now() >= deadline ? setCheckWindow('expired') : validateMutate()),
      validateIdle ? 0 : Math.min(POLL_INTERVAL_MS, remaining)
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
  ]);

  function selectStep(next: AwsSetupStep) {
    if (!pending) return;
    const target = stepAfterNavigation(next, { mode: signInMode, portal });
    if (next === 3 && target === 2) setSignInSubmitted(true);
    setStep(target);
  }

  async function prepare(event: FormEvent) {
    event.preventDefault();
    setAccountTouched(true);
    if (!validAccount) return;
    try {
      // The pending draft fetches its launch link by itself.
      await data.prepare.mutateAsync(accountId.trim());
      setStep(2);
    } catch {
      /* The mutation displays the fixed server error. */
    }
  }

  function continueToLaunch() {
    setSignInSubmitted(true);
    if (!canContinueToLaunch({ mode: signInMode, portal })) return;
    setStep(3);
  }

  function launchStack() {
    setStep(4);
    checkAgain();
  }

  function retryCheck() {
    setStep(4);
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
                    onLaunch={launchStack}
                    onCreatedStack={launchStack}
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
                    onCheckAgain={retryCheck}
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
  const matchingStack =
    loadedUpdate?.stackId === status.stackId &&
    loadedUpdate.region === status.region &&
    loadedUpdate.accountId === status.accountId;
  const updateInstructions = matchingStack ? loadedUpdate : undefined;
  const updateNeeded = updateInstructions?.updateAvailable === true;
  const stackUrl = `https://${status.region}.console.aws.amazon.com/cloudformation/home?region=${status.region}#/stacks/stackinfo?stackId=${encodeURIComponent(status.stackId)}`;

  async function copyValue(field: 'command' | 'template', value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField(current => (current === field ? null : current)), 2_000);
    } catch {
      if (field === 'template') {
        templateInput.current?.focus();
        templateInput.current?.select();
      }
    }
  }

  return (
    <>
      <dl className="bg-background grid min-w-0 grid-cols-1 gap-x-4 gap-y-2 rounded-lg border p-4 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
        <dt className="text-muted-foreground">Account</dt>
        <dd className="min-h-11 font-mono sm:min-h-9">{status.accountId}</dd>
        <dt className="text-muted-foreground">Role</dt>
        <dd className="min-w-0 font-mono break-all">{status.roleArn}</dd>
        <dt className="text-muted-foreground">Region</dt>
        <dd className="font-mono">{status.region}</dd>
        <dt className="text-muted-foreground">Egress IP</dt>
        <dd className="font-mono">{status.egressIp}</dd>
        <dt className="text-muted-foreground">Last checked</dt>
        <dd>{new Date(status.lastVerifiedAt).toLocaleString()}</dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        {updateNeeded && <Badge variant="secondary">Update available</Badge>}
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h5 className="font-medium">
              {updateInstructions.requiresStagedMigration
                ? 'Migration not available yet'
                : updateInstructions.updateAvailable
                  ? updateInstructions.changeSetCommand
                    ? 'Stack update ready'
                    : 'In-place update not offered'
                  : 'No image or tier update detected'}
            </h5>
            <Badge variant={updateInstructions.updateAvailable ? 'secondary' : 'new'}>
              Template {updateInstructions.currentTemplateVersion} →{' '}
              {updateInstructions.latestTemplateVersion}
            </Badge>
          </div>
          <p className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">Proxy</span>
            <Badge
              variant={
                updateInstructions.proxy.unavailable
                  ? 'secondary'
                  : updateInstructions.proxy.connected
                    ? 'new'
                    : 'destructive'
              }
            >
              {updateInstructions.proxy.unavailable
                ? 'Status unavailable'
                : updateInstructions.proxy.connected
                  ? 'Connected'
                  : 'Disconnected'}
            </Badge>
            {updateInstructions.proxy.proxyVersion && (
              <span className="text-muted-foreground font-mono">
                {updateInstructions.proxy.proxyVersion}
              </span>
            )}
          </p>
          <p className="text-muted-foreground text-xs">
            CloudFormation status{' '}
            <span className="font-mono">{updateInstructions.stackStatus}</span>
          </p>
          <dl className="text-muted-foreground grid gap-x-3 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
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
          ) : !updateInstructions.updateAvailable ? (
            <p className="text-muted-foreground text-xs">
              This check compares AMIs and sandbox tier support. An AMI override can differ from the
              published AMI.
            </p>
          ) : !updateInstructions.changeSetCommand ? (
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
              <ol className="text-muted-foreground list-decimal space-y-2 pl-4 text-xs">
                <li>
                  In the AWS stack, select <strong>Stack actions</strong>, then{' '}
                  <strong>Create a change set</strong>. Select{' '}
                  <strong>Replace existing template</strong>. Paste the template URL into{' '}
                  <strong>Amazon S3 URL</strong>.
                </li>
                <li>
                  Keep the existing stack parameter values. To use the proxy code from the selected
                  AMI, set <code>ProxyRelease</code> to <code>baked</code>. This replaces any signed
                  release configured on the stack.
                </li>
                <li>
                  Acknowledge the IAM capabilities and review the change set. Keep{' '}
                  <code>EgressAllocationId</code> as-is, including a blank value. Stop if AWS shows
                  removal or replacement of <code>EgressAddress</code>.
                </li>
                <li>
                  Execute the change set. When AWS finishes, select{' '}
                  <strong>Check connection</strong>, then <strong>Check stack for updates</strong>.
                  Confirm the egress IP is still <code>{updateInstructions.egressIp}</code> and the
                  proxy runs the expected release.
                </li>
              </ol>
              <div className="flex flex-wrap items-center gap-2">
                <Button className="min-h-11 sm:min-h-9" asChild size="sm">
                  <a href={stackUrl} target="_blank" rel="noopener noreferrer">
                    Review update in AWS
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
                  {copiedField === 'template' ? (
                    <Check className="size-4" />
                  ) : (
                    <Copy className="size-4" />
                  )}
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
              <details className="space-y-2 text-xs">
                <summary className="text-muted-foreground cursor-pointer">AWS CLI option</summary>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground text-xs font-medium">
                      AWS CLI command (keeps existing parameters)
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() =>
                        void copyValue('command', updateInstructions.changeSetCommand ?? '')
                      }
                    >
                      {copiedField === 'command' ? (
                        <Check className="size-3.5" />
                      ) : (
                        <Copy className="size-3.5" />
                      )}
                      {copiedField === 'command' ? 'Copied' : 'Copy command'}
                    </Button>
                  </div>
                  <pre className="bg-muted/40 overflow-x-auto rounded-md border p-2.5 font-mono text-xs whitespace-pre-wrap break-all">
                    {updateInstructions.changeSetCommand}
                  </pre>
                </div>
                <a
                  href={updateInstructions.consoleUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-muted-foreground inline-flex items-center gap-1 underline"
                >
                  Open AWS change sets
                  <ExternalLink className="size-3" />
                </a>
              </details>
            </>
          )}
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
