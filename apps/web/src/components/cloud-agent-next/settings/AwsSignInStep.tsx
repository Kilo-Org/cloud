'use client';
import { useId } from 'react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { AwsAccessPortalFields, type AwsAccessPortal } from './AwsAccessPortalFields';
import type { AwsSignInMode } from './aws-compute-setup';

type AwsSignInStepProps = {
  accountId: string;
  mode: AwsSignInMode | null;
  onModeChange: (mode: AwsSignInMode) => void;
  portal: AwsAccessPortal;
  onPortalChange: (portal: AwsAccessPortal) => void;
  showPortalErrors: boolean;
  disabled: boolean;
  onContinue: () => void;
};

/**
 * The user's own AWS sign-in choice. The portal values only build the SSO shortcut link in this
 * browser; CloudFormation creates Kilo's scoped role in the customer account.
 */
export function AwsSignInStep({
  accountId,
  mode,
  onModeChange,
  portal,
  onPortalChange,
  showPortalErrors,
  disabled,
  onContinue,
}: AwsSignInStepProps) {
  const id = useId();
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h5 className="text-sm font-medium">How do you sign in to AWS?</h5>
        <p className="text-muted-foreground text-sm">
          Choose your sign-in method so Kilo can open AWS CloudFormation directly in account{' '}
          <span className="text-foreground font-mono">{accountId}</span>.
        </p>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <label
          className={cn(
            'bg-background hover:bg-accent flex cursor-pointer flex-col gap-1 rounded-lg border p-3.5 transition-colors',
            'focus-within:ring-ring/50 focus-within:ring-[3px]',
            mode === 'portal' ? 'border-primary' : 'border-border'
          )}
        >
          <input
            type="radio"
            name={`${id}-sign-in`}
            className="sr-only"
            checked={mode === 'portal'}
            onChange={() => onModeChange('portal')}
            disabled={disabled}
          />
          <span className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">AWS Access Portal (SSO)</span>
            <span
              aria-hidden
              className={cn(
                'flex size-4 shrink-0 items-center justify-center rounded-full border',
                mode === 'portal' ? 'border-primary' : 'border-border-strong'
              )}
            >
              {mode === 'portal' && <span className="bg-primary size-2 rounded-full" />}
            </span>
          </span>
          <span className="text-muted-foreground text-xs">
            Company sign-in through IAM Identity Center (
            <span className="font-mono">*.awsapps.com/start</span>).
          </span>
        </label>

        <label
          className={cn(
            'bg-background hover:bg-accent flex cursor-pointer flex-col gap-1 rounded-lg border p-3.5 transition-colors',
            'focus-within:ring-ring/50 focus-within:ring-[3px]',
            mode === 'console' ? 'border-primary' : 'border-border'
          )}
        >
          <input
            type="radio"
            name={`${id}-sign-in`}
            className="sr-only"
            checked={mode === 'console'}
            onChange={() => onModeChange('console')}
            disabled={disabled}
          />
          <span className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium">AWS Console directly</span>
            <span
              aria-hidden
              className={cn(
                'flex size-4 shrink-0 items-center justify-center rounded-full border',
                mode === 'console' ? 'border-primary' : 'border-border-strong'
              )}
            >
              {mode === 'console' && <span className="bg-primary size-2 rounded-full" />}
            </span>
          </span>
          <span className="text-muted-foreground text-xs">
            An IAM user or an active AWS Console session already open in this browser.
          </span>
        </label>
      </div>

      {mode === 'portal' && (
        <div className="bg-background space-y-4 rounded-lg border p-4">
          <AwsAccessPortalFields
            portal={portal}
            onChange={onPortalChange}
            disabled={disabled}
            showRequiredErrors={showPortalErrors}
          />
          <div className="grid gap-4 border-t pt-4 sm:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)] sm:items-start">
            <div className="text-muted-foreground space-y-2 text-xs leading-relaxed">
              <p>
                <strong className="text-foreground font-medium">
                  This is your sign-in role, not a role for Kilo.
                </strong>{' '}
                It only builds the SSO shortcut link in this browser and is never sent to Kilo.
                CloudFormation creates Kilo&apos;s own scoped role automatically.
              </p>
              <p>
                <strong className="text-foreground font-medium">Which role to pick:</strong> Use the
                exact role name your AWS admin approved for running CloudFormation stacks and
                creating IAM roles (commonly <code>AdministratorAccess</code>). Roles without{' '}
                <code>iam:CreateRole</code> — such as <code>PowerUserAccess</code> or{' '}
                <code>ReadOnlyAccess</code> — will fail. The template creates two IAM roles.
              </p>
            </div>
            <PortalPreview accountId={accountId} roleName={portal.roleName} />
          </div>
        </div>
      )}

      {mode === 'console' && (
        <div className="bg-background text-muted-foreground space-y-2 rounded-lg border p-4 text-xs leading-relaxed">
          <p>
            <strong className="text-foreground font-medium">Before launching:</strong> Sign in to
            the AWS Console in this browser for account{' '}
            <span className="text-foreground font-mono">{accountId}</span> with a user or role that
            can run CloudFormation stacks and create IAM roles (such as{' '}
            <code>AdministratorAccess</code>).
          </p>
          <p>
            You do not need to create an IAM role for Kilo. CloudFormation creates Kilo&apos;s
            scoped controller role automatically. Roles without <code>iam:CreateRole</code> (like{' '}
            <code>PowerUserAccess</code> or <code>ReadOnlyAccess</code>) will fail.
          </p>
        </div>
      )}

      <Button
        className="min-h-11 sm:min-h-9"
        type="button"
        onClick={onContinue}
        disabled={disabled || mode === null}
      >
        Continue to launch
      </Button>
    </div>
  );
}

/** A quiet preview of the access portal entry that the role name selects. */
function PortalPreview({ accountId, roleName }: { accountId: string; roleName: string }) {
  const role = roleName.trim();
  return (
    <div aria-hidden className="bg-card overflow-hidden rounded-md border text-xs">
      <div className="bg-secondary/40 text-muted-foreground flex items-center justify-between border-b px-2.5 py-1.5 text-[11px]">
        <span>AWS Access Portal</span>
        <span className="font-mono">*.awsapps.com/start</span>
      </div>
      <div className="space-y-1.5 p-3">
        <p className="flex items-center gap-1.5 font-medium">
          <span aria-hidden>▾</span>
          <span>Account</span>
          <span className="text-muted-foreground font-mono font-normal">{accountId}</span>
        </p>
        <p className="bg-secondary/40 flex items-center justify-between gap-2 rounded-md border border-dashed px-2 py-1.5">
          <span className={cn('font-mono font-medium', !role && 'text-muted-foreground')}>
            {role || 'AdministratorAccess'}
          </span>
          <span className="text-muted-foreground text-[11px] whitespace-nowrap">← Copy name</span>
        </p>
      </div>
    </div>
  );
}
