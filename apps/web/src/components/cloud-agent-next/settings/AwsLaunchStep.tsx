'use client';
import type { ReactNode } from 'react';
import { Check, ExternalLink, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';

type AwsLaunchStepProps = {
  accountId: string;
  /** The prepared CloudFormation launch link, when Kilo already built it. */
  launch?: { launchUrl: string };
  /** The access portal shortcut, when the user chose portal sign-in and both values are valid. */
  portalLaunchUrl: string | null;
  enrolled: boolean;
  instructionsFailed: boolean;
  instructionsPending: boolean;
  busy: boolean;
  onLaunch: () => void;
  /** The user created the stack by another route, for example a middle-click on the launch link. */
  onCreatedStack: () => void;
  onRetry: () => void;
};

/** The CloudFormation launch step: what AWS shows, what to change, and the launch action. */
export function AwsLaunchStep({
  accountId,
  launch,
  portalLaunchUrl,
  enrolled,
  instructionsFailed,
  instructionsPending,
  busy,
  onLaunch,
  onCreatedStack,
  onRetry,
}: AwsLaunchStepProps) {
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h5 className="text-sm font-medium">Create the stack in AWS</h5>
        <p className="text-muted-foreground text-sm">
          AWS opens with every value pre-filled for account{' '}
          <span className="text-foreground font-mono">{accountId}</span>.
        </p>
      </div>

      <ol className="bg-background space-y-3 rounded-lg border p-4">
        <ChecklistItem number={1}>
          <strong className="text-foreground font-medium">Leave all parameters as-is.</strong> Stack
          name, template URL and settings are pre-filled by Kilo.
        </ChecklistItem>
        <ChecklistItem number={2}>
          <strong className="text-foreground font-medium">
            Scroll to the bottom and check the IAM acknowledgement:
          </strong>
          <span
            aria-hidden
            className="bg-secondary mt-1.5 flex items-center gap-2 rounded-md border px-2.5 py-2 text-xs"
          >
            <span className="bg-primary text-primary-foreground flex size-3.5 shrink-0 items-center justify-center rounded-sm">
              <Check className="size-2.5" />
            </span>
            I acknowledge that AWS CloudFormation might create IAM resources with custom names.
          </span>
        </ChecklistItem>
        <ChecklistItem number={3}>
          Click <strong className="text-foreground font-medium">Create stack</strong>, then return
          here. Kilo checks the stack automatically. If this step is still open, for example after a
          middle-click, select{' '}
          <strong className="text-foreground font-medium">I created the stack</strong>.
        </ChecklistItem>
      </ol>

      <div className="flex flex-wrap items-center gap-2">
        {launch ? (
          <>
            <Button className="min-h-11 sm:min-h-9" asChild>
              <a
                href={portalLaunchUrl ?? launch.launchUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={onLaunch}
              >
                {portalLaunchUrl ? 'Sign in & launch stack in AWS' : 'Launch stack in AWS'}
                <ExternalLink className="size-4" />
              </a>
            </Button>
            {portalLaunchUrl && (
              <Button className="min-h-11 sm:min-h-9" variant="outline" asChild>
                <a
                  href={launch.launchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={onLaunch}
                >
                  Launch without portal
                </a>
              </Button>
            )}
          </>
        ) : !enrolled ? (
          <p className="text-muted-foreground text-sm">
            Kilo cannot prepare the launch link until AWS compute is enabled.
          </p>
        ) : instructionsFailed ? (
          <Button
            className="min-h-11 sm:min-h-9"
            variant="outline"
            disabled={busy}
            onClick={onRetry}
          >
            Retry launch link
          </Button>
        ) : instructionsPending ? (
          <Button className="min-h-11 sm:min-h-9" disabled>
            <Loader2 className="size-4 animate-spin" />
            Preparing launch link…
          </Button>
        ) : (
          <Button
            className="min-h-11 sm:min-h-9"
            variant="outline"
            disabled={busy}
            onClick={onRetry}
          >
            Prepare launch link
          </Button>
        )}
        {enrolled && (
          <Button className="min-h-11 sm:min-h-9" variant="outline" onClick={onCreatedStack}>
            I created the stack
          </Button>
        )}
      </div>
    </div>
  );
}

function ChecklistItem({ number, children }: { number: number; children: ReactNode }) {
  return (
    <li className="text-muted-foreground flex items-start gap-2.5 text-sm">
      <span
        aria-hidden
        className="bg-muted text-foreground mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md text-[11px] font-semibold"
      >
        {number}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}
