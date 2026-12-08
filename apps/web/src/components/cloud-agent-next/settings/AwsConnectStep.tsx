'use client';
import { Check, CircleAlert, Info, Loader2, X } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

type TimelineState = 'done' | 'running' | 'todo' | 'failed';

type AwsConnectStepProps = {
  accountId: string;
  enrolled: boolean;
  checking: boolean;
  waitingReason: string | null;
  checkFailed: boolean;
  pollExpired: boolean;
  errorMessage?: string;
  busy: boolean;
  onCheckAgain: () => void;
  onReopenLaunch: () => void;
  onDiscard: () => void;
};

/**
 * The Connect step reports the real check states: waiting for the stack, AWS provisioning it,
 * the connection check, and a manual retry after a failure or the 20-minute window.
 */
export function AwsConnectStep({
  accountId,
  enrolled,
  checking,
  waitingReason,
  checkFailed,
  pollExpired,
  errorMessage,
  busy,
  onCheckAgain,
  onReopenLaunch,
  onDiscard,
}: AwsConnectStepProps) {
  const stackInProgress = waitingReason === 'stack_in_progress';
  const hero = connectHero({ enrolled, checking, stackInProgress, checkFailed, pollExpired });
  const announcedProgress = connectProgress({
    enrolled,
    stackInProgress,
    checkFailed,
    pollExpired,
  });
  const stackRow: TimelineState = !enrolled
    ? 'todo'
    : checkFailed || pollExpired
      ? 'failed'
      : 'running';
  const provisioningRow: TimelineState =
    stackInProgress && !checkFailed && !pollExpired ? 'running' : 'todo';
  const tlsRow: TimelineState = enrolled && checking ? 'running' : 'todo';
  const stackLabel =
    stackRow === 'failed'
      ? 'CloudFormation stack not confirmed'
      : stackInProgress
        ? 'Creating the CloudFormation stack'
        : 'Waiting for CloudFormation stack';
  const stackMeta = !enrolled
    ? 'Not checked'
    : stackRow === 'failed'
      ? 'Not confirmed'
      : stackInProgress
        ? 'In progress'
        : 'Checking every 15s';
  const provisioningMeta =
    provisioningRow === 'running'
      ? 'In progress'
      : checkFailed || pollExpired
        ? 'Not verified'
        : '~4 min';

  return (
    <div className="space-y-4">
      <p className="sr-only" role="status" aria-atomic="true">
        {announcedProgress}
      </p>
      <div className="flex items-start gap-3">
        {hero.tone === 'failed' ? (
          <CircleAlert aria-hidden className="text-destructive mt-0.5 size-5 shrink-0" />
        ) : hero.tone === 'idle' ? (
          <Info aria-hidden className="text-muted-foreground mt-0.5 size-5 shrink-0" />
        ) : (
          <Loader2
            aria-hidden
            className="text-muted-foreground mt-0.5 size-5 shrink-0 animate-spin"
          />
        )}
        <div className="space-y-0.5">
          <h5 className="text-sm font-medium">{hero.title}</h5>
          <p className="text-muted-foreground text-sm">{hero.description}</p>
        </div>
      </div>

      {!enrolled && (
        <p className="text-muted-foreground text-sm">
          Kilo cannot check this saved setup until AWS compute is enabled.
        </p>
      )}

      {(checkFailed || pollExpired) && (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-col items-start gap-2">
            <span>
              {pollExpired
                ? 'Kilo did not find a finished stack in 20 minutes. Make sure the stack exists in this account and shows CREATE_COMPLETE in AWS.'
                : (errorMessage ?? 'The last check did not pass.')}
            </span>
            {enrolled && (
              <Button
                className="min-h-11 sm:min-h-9"
                variant="outline"
                disabled={busy}
                onClick={onCheckAgain}
              >
                Check connection again
              </Button>
            )}
          </AlertDescription>
        </Alert>
      )}

      <ul
        aria-label="Connection check progress"
        className="bg-background space-y-3 rounded-lg border p-4"
      >
        <TimelineRow state="done" label="Setup prepared in Kilo" meta={accountId} monoMeta />
        <TimelineRow state={stackRow} label={stackLabel} meta={stackMeta} />
        <TimelineRow
          state={provisioningRow}
          label="Provisioning VPC, IAM roles & stack proxy"
          meta={provisioningMeta}
        />
        <TimelineRow
          state={tlsRow}
          label="Verifying AWS setup"
          meta={checking ? 'Checking now' : 'Pending'}
        />
      </ul>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          className="min-h-11 sm:min-h-9"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={onReopenLaunch}
        >
          Re-open AWS link
        </Button>
        <Button
          className="min-h-11 sm:min-h-9"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={onDiscard}
        >
          Discard setup
        </Button>
      </div>
    </div>
  );
}

function connectHero({
  enrolled,
  checking,
  stackInProgress,
  checkFailed,
  pollExpired,
}: {
  enrolled: boolean;
  checking: boolean;
  stackInProgress: boolean;
  checkFailed: boolean;
  pollExpired: boolean;
}): { title: string; description: string; tone: 'busy' | 'failed' | 'idle' } {
  if (!enrolled) {
    return {
      title: 'Setup saved in Kilo',
      description: 'Contact Kilo to enable AWS compute.',
      tone: 'idle',
    };
  }
  if (pollExpired) {
    return {
      title: 'Kilo stopped checking',
      description: 'The 20-minute check window ended.',
      tone: 'failed',
    };
  }
  if (checkFailed) {
    return {
      title: 'Connection check did not pass',
      description: 'Fix the problem below, then check again.',
      tone: 'failed',
    };
  }
  if (checking) {
    return {
      title: 'Checking the stack in Kilo…',
      description: 'Kilo reads the stack, its launch template and its egress address.',
      tone: 'busy',
    };
  }
  if (stackInProgress) {
    return {
      title: 'AWS is creating your stack',
      description:
        'This usually takes about 4 minutes. You can close settings and come back later.',
      tone: 'busy',
    };
  }
  return {
    title: 'Waiting for stack launch in AWS…',
    description: 'Click Create stack in your AWS tab. Kilo checks every 15 seconds.',
    tone: 'busy',
  };
}

/**
 * The announced progress excludes the transient "checking" state, so the live region changes only
 * when polling confirms a new phase and stays quiet on each 15-second poll. The caller passes the
 * last observed waiting reason, so the message survives a poll that clears the validate data.
 */
function connectProgress({
  enrolled,
  stackInProgress,
  checkFailed,
  pollExpired,
}: {
  enrolled: boolean;
  stackInProgress: boolean;
  checkFailed: boolean;
  pollExpired: boolean;
}): string {
  if (!enrolled) return 'Setup saved in Kilo';
  if (pollExpired) return 'Kilo stopped checking';
  if (checkFailed) return 'Connection check did not pass';
  if (stackInProgress) return 'AWS is creating your stack';
  return 'Waiting for stack launch in AWS';
}

function TimelineRow({
  state,
  label,
  meta,
  monoMeta = false,
}: {
  state: TimelineState;
  label: string;
  meta: string;
  monoMeta?: boolean;
}) {
  return (
    <li className="flex items-center justify-between gap-3 text-sm">
      <span className="flex min-w-0 items-center gap-2.5">
        <TimelineDot state={state} />
        <span className="min-w-0">{label}</span>
      </span>
      <span
        className={cn(
          'text-muted-foreground shrink-0 text-xs',
          monoMeta && 'font-mono',
          state === 'failed' && 'text-destructive'
        )}
      >
        {meta}
      </span>
    </li>
  );
}

function TimelineDot({ state }: { state: TimelineState }) {
  if (state === 'running') {
    return (
      <span
        aria-hidden
        className="border-border-strong border-t-primary size-[18px] shrink-0 animate-spin rounded-full border-2"
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-[18px] shrink-0 items-center justify-center rounded-full border',
        state === 'done' &&
          'border-status-success-border bg-status-success-surface text-status-success-icon',
        state === 'failed' &&
          'border-status-destructive-border bg-status-destructive-surface text-status-destructive-icon',
        state === 'todo' && 'border-border-strong'
      )}
    >
      {state === 'done' && <Check className="size-3" />}
      {state === 'failed' && <X className="size-3" />}
    </span>
  );
}
