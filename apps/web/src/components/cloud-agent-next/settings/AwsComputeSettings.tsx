'use client';
import { useAwsComputeAccess } from '@/hooks/useAwsComputeAccess';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import type { ReactNode } from 'react';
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
import { awsAccessPortalLink } from '@/lib/byoc/aws-access-portal';
import { AwsAccessPortalFields, useAwsAccessPortal } from './AwsAccessPortalFields';

/** Kilo checks a launched stack this often, for this long, before it asks the user to check again. */
const POLL_INTERVAL_MS = 15_000;
const POLL_WINDOW_MS = 20 * 60_000;

function SetupStep({
  step,
  title,
  children,
}: {
  step: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden
        className="bg-muted text-muted-foreground flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium"
      >
        {step}
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <h3 className="text-sm font-medium">{title}</h3>
        {children}
      </div>
    </li>
  );
}

export function AwsComputeSettings({ organizationId }: { organizationId?: string }) {
  const hasAccess = useAwsComputeAccess({ organizationId, enabled: true });
  if (!hasAccess) return null;
  return <AwsComputeForm key={organizationId ?? 'personal'} organizationId={organizationId} />;
}
function AwsComputeForm({ organizationId }: { organizationId?: string }) {
  const id = useId();
  const [accountId, setAccountId] = useState('');
  const [accountTouched, setAccountTouched] = useState(false);
  const [discardOpen, setDiscardOpen] = useState(false);
  const data = useAwsComputeData(organizationId);
  const status = data.status.data;
  const pending = status?.state === 'pending';
  // A background poll of a pending draft must not disable the setup controls every 15 seconds.
  const busy =
    data.prepare.isPending ||
    data.instructions.isPending ||
    (data.validate.isPending && !pending) ||
    data.discard.isPending;
  const enrolled = data.enrollment.data?.enrolled === true;
  const error = [data.prepare, data.instructions, data.validate, data.discard].sort(
    (a, b) => b.submittedAt - a.submittedAt
  )[0]?.error;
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
  const portalLaunchUrl =
    launch &&
    awsAccessPortalLink({
      ...portal,
      accountId: launch.accountId,
      destination: launch.launchUrl,
    });

  // Poll a pending draft until its stack completes. A failed check stops polling until the user
  // checks again, so a final error stays visible after AWS deletes the rolled-back role.
  const [pollUntil, setPollUntil] = useState<number | null>(() => Date.now() + POLL_WINDOW_MS);
  const checkAgain = () => {
    data.validate.reset();
    setPollUntil(Date.now() + POLL_WINDOW_MS);
  };
  const validateMutate = data.validate.mutate;
  const validateIdle = data.validate.isIdle;
  const validatePending = data.validate.isPending;
  const validateFailed = data.validate.isError;
  const validatedAt = data.validate.submittedAt;
  useEffect(() => {
    if (!pending || !enrolled || pollUntil === null || validatePending || validateFailed) return;
    const remaining = Math.max(0, pollUntil - Date.now());
    const timer = setTimeout(
      () => (Date.now() >= pollUntil ? setPollUntil(null) : validateMutate()),
      validateIdle ? 0 : Math.min(POLL_INTERVAL_MS, remaining)
    );
    return () => clearTimeout(timer);
  }, [
    pending,
    enrolled,
    pollUntil,
    validateIdle,
    validatePending,
    validateFailed,
    validatedAt,
    validateMutate,
  ]);
  // A new draft starts a new polling window, even when the form was open for a long time.
  useEffect(() => {
    if (pending) setPollUntil(Date.now() + POLL_WINDOW_MS);
  }, [pending]);
  // Keep the launch link ready, so Launch stack never needs an extra click.
  const instructionsMutate = data.instructions.mutate;
  const instructionsBlocked = data.instructions.isPending || data.instructions.isError;
  const needsLaunchLink = data.instructions.data === undefined;
  useEffect(() => {
    if (pending && enrolled && needsLaunchLink && !instructionsBlocked) instructionsMutate();
  }, [pending, enrolled, needsLaunchLink, instructionsBlocked, instructionsMutate]);
  const waitingReason = data.validate.data?.state === 'waiting' ? data.validate.data.reason : null;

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
  function validate(event: FormEvent) {
    event.preventDefault();
    data.validate.mutate();
  }

  return (
    <Card className="min-w-0">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle role="heading" aria-level={2}>
            AWS compute
          </CardTitle>
          <Badge variant="secondary">
            {status?.state === 'ready' ? 'Connected' : status ? 'Setup pending' : 'Not connected'}
          </Badge>
        </div>
        <CardDescription>
          Run each sandbox on a private EC2 instance with 2 vCPUs and 8 GiB of memory in US East (N.
          Virginia).
        </CardDescription>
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
            {error && (
              <Alert variant="destructive" role="alert">
                <AlertDescription id={`${id}-error`}>{error.message}</AlertDescription>
              </Alert>
            )}
            {!enrolled && (
              <p className="text-muted-foreground text-sm">
                {status
                  ? 'This connection remains saved. Contact Kilo to enable AWS compute.'
                  : 'AWS compute is not enabled. Contact Kilo.'}
              </p>
            )}
            {status?.state === 'ready' ? (
              <>
                <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_minmax(0,1fr)]">
                  <dt className="text-muted-foreground">Account</dt>
                  <dd className="min-h-11 font-mono sm:min-h-9">{status.accountId}</dd>
                  <dt className="text-muted-foreground">Role</dt>
                  <dd className="min-w-0 font-mono break-all">{status.roleArn}</dd>
                  <dt className="text-muted-foreground">Egress IP</dt>
                  <dd className="font-mono">{status.egressIp}</dd>
                  <dt className="text-muted-foreground">Release</dt>
                  <dd>Template {status.templateVersion}</dd>
                  <dt className="text-muted-foreground">Last checked</dt>
                  <dd>{new Date(status.lastVerifiedAt).toLocaleString()}</dd>
                </dl>
                <form onSubmit={validate} className="flex flex-wrap gap-2">
                  <Button
                    className="min-h-11 sm:min-h-9"
                    variant="outline"
                    disabled={busy || !enrolled}
                    type="submit"
                  >
                    {data.validate.isPending && <Loader2 className="size-4 animate-spin" />}Check
                    connection
                  </Button>
                  <Button className="min-h-11 sm:min-h-9" asChild variant="ghost">
                    <a
                      href={`https://${status.region}.console.aws.amazon.com/cloudformation/home?region=${status.region}#/stacks/stackinfo?stackId=${encodeURIComponent(status.stackId)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open AWS stack
                      <ExternalLink className="size-4" />
                    </a>
                  </Button>
                </form>
                {data.validate.isSuccess && (
                  <p role="status" className="text-muted-foreground text-sm">
                    Connection check passed.
                  </p>
                )}
              </>
            ) : status?.state === 'pending' ? (
              <>
                <p className="text-muted-foreground text-sm break-all">
                  Account <span className="font-mono">{status.accountId}</span> · Stack{' '}
                  <span className="font-mono">{status.stackName}</span>
                </p>
                <ol className="space-y-4">
                  <SetupStep step={1} title="Sign in to AWS">
                    <p className="text-sm">
                      AWS creates the stack in account{' '}
                      <span className="font-mono">{status.accountId}</span> with the console session
                      in this browser. Use a role that can create IAM roles, such as
                      AdministratorAccess.
                    </p>
                    <p className="text-muted-foreground text-sm">
                      If your company uses AWS IAM Identity Center, enter your access portal and
                      role. Launch stack then signs you in first. Kilo keeps these values in this
                      browser only. Otherwise, sign in to the AWS console in this browser now.
                    </p>
                    <AwsAccessPortalFields portal={portal} onChange={setPortal} disabled={busy} />
                  </SetupStep>
                  <SetupStep step={2} title="Create the stack">
                    <div className="flex flex-wrap gap-2">
                      {launch ? (
                        <>
                          <Button className="min-h-11 sm:min-h-9" asChild>
                            <a
                              href={portalLaunchUrl ?? launch.launchUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={checkAgain}
                            >
                              {portalLaunchUrl ? 'Sign in and launch stack' : 'Launch stack'}
                              <ExternalLink className="size-4" />
                            </a>
                          </Button>
                          {portalLaunchUrl && (
                            <Button className="min-h-11 sm:min-h-9" variant="outline" asChild>
                              <a
                                href={launch.launchUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={checkAgain}
                              >
                                Launch stack without the portal
                                <ExternalLink className="size-4" />
                              </a>
                            </Button>
                          )}
                        </>
                      ) : (
                        <Button
                          className="min-h-11 sm:min-h-9"
                          disabled={busy || !enrolled}
                          onClick={() => data.instructions.mutate()}
                        >
                          {data.instructions.isPending && (
                            <Loader2 className="size-4 animate-spin" />
                          )}
                          Prepare launch link
                        </Button>
                      )}
                    </div>
                    <p className="text-muted-foreground text-sm">
                      AWS opens with every value filled in. At the bottom of the page, select the
                      IAM acknowledgement, then select Create stack. If AWS shows a sign-in page,
                      complete step 1 and launch the stack again.
                    </p>
                  </SetupStep>
                  <SetupStep step={3} title="Kilo connects">
                    {data.validate.isError ? (
                      <Button
                        className="min-h-11 sm:min-h-9"
                        variant="outline"
                        disabled={busy || !enrolled}
                        onClick={checkAgain}
                      >
                        Check again
                      </Button>
                    ) : pollUntil !== null && enrolled ? (
                      <p role="status" className="text-muted-foreground flex gap-2 text-sm">
                        <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin" />
                        {waitingReason === 'stack_in_progress'
                          ? 'AWS is creating the stack. This usually takes about 4 minutes.'
                          : 'Waiting for the stack. Kilo connects as soon as AWS finishes.'}
                      </p>
                    ) : (
                      <div className="space-y-2">
                        <p className="text-muted-foreground text-sm">
                          Kilo did not find a finished stack in 20 minutes. Make sure the stack
                          exists in US East (N. Virginia) and shows CREATE_COMPLETE.
                        </p>
                        <Button
                          className="min-h-11 sm:min-h-9"
                          variant="outline"
                          disabled={busy || !enrolled}
                          onClick={checkAgain}
                        >
                          Check again
                        </Button>
                      </div>
                    )}
                  </SetupStep>
                </ol>
                <Button
                  className="min-h-11 sm:min-h-9"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setDiscardOpen(true)}
                >
                  Discard setup
                </Button>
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
                          data.discard.mutate(status.generation, {
                            onSettled: () => setDiscardOpen(false),
                          })
                        }
                      >
                        Discard setup
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </>
            ) : enrolled && data.enrollment.data?.available ? (
              <form onSubmit={prepare} className="space-y-3">
                <p className="text-muted-foreground text-sm">
                  Enter the AWS account enabled for this preview. You need permission to create the
                  stack resources, including IAM roles.
                </p>
                <div className="space-y-1.5">
                  <Label htmlFor={`${id}-account`}>AWS account ID</Label>
                  <Input
                    id={`${id}-account`}
                    className="min-h-11 sm:min-h-9"
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={12}
                    value={accountId}
                    onChange={event => {
                      setAccountId(event.target.value);
                      data.prepare.reset();
                    }}
                    onBlur={() => setAccountTouched(true)}
                    placeholder="123456789012"
                    disabled={busy}
                    required
                    aria-invalid={Boolean(accountError)}
                    aria-describedby={accountError ? `${id}-account-error` : undefined}
                  />
                  {accountError && (
                    <p id={`${id}-account-error`} className="text-destructive text-sm">
                      {accountError}
                    </p>
                  )}
                </div>
                <Button className="min-h-11 sm:min-h-9" type="submit" disabled={busy}>
                  {data.prepare.isPending && <Loader2 className="size-4 animate-spin" />}Prepare AWS
                  stack
                </Button>
              </form>
            ) : (
              enrolled && (
                <p className="text-muted-foreground text-sm">
                  AWS setup is unavailable. Try again later.
                </p>
              )
            )}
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
