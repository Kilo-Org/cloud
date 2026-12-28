'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useMutation } from '@tanstack/react-query';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ClaudeBillingLookupIdentifierSchema } from '@/lib/claude-billing/admin-schemas';
import { formatDate } from '@/lib/admin-utils';
import { useTRPC } from '@/lib/trpc/utils';
import type { AdminClaudeBillingScope } from '@/lib/claude-billing/admin';

export function adminUserPath(userId: string): string {
  return `/admin/users/${encodeURIComponent(userId)}`;
}

export type UnlinkErrorFeedback =
  | { kind: 'none' }
  | { kind: 'retryable_unchanged'; message: string }
  | { kind: 'retryable_unknown'; message: string }
  | { kind: 'non_retryable'; message: string };

export function classifyUnlinkError(
  error: { message?: string; data?: { code?: string } | null } | null | undefined
): UnlinkErrorFeedback {
  if (!error) return { kind: 'none' };
  const baseMessage = error.message || 'Unlink failed.';
  const code = error.data?.code;
  if (code === 'SERVICE_UNAVAILABLE') {
    return {
      kind: 'retryable_unchanged',
      message: `${baseMessage} Local data was not changed; you can retry.`,
    };
  }
  if (code === undefined || code === 'TIMEOUT' || code === 'INTERNAL_SERVER_ERROR') {
    return {
      kind: 'retryable_unknown',
      message: `${baseMessage} The outcome is unknown; you can safely retry or look up the profile again.`,
    };
  }
  return { kind: 'non_retryable', message: baseMessage };
}

export function unlinkActionLabel(
  isPending: boolean,
  feedback: UnlinkErrorFeedback,
  idleLabel: string
): string {
  if (isPending) return 'Unlinking…';
  if (feedback.kind === 'retryable_unchanged' || feedback.kind === 'retryable_unknown') {
    return 'Retry unlink';
  }
  return idleLabel;
}

export function ScopeSummary({ scope }: { scope: AdminClaudeBillingScope }) {
  if (scope.kind === 'personal') {
    return (
      <span>
        Personal:{' '}
        <Link className="underline underline-offset-4" href={adminUserPath(scope.kiloUserId)}>
          {scope.email ?? scope.kiloUserId}
        </Link>{' '}
        <span className="text-muted-foreground font-mono text-xs">({scope.kiloUserId})</span>
      </span>
    );
  }
  if (scope.kind === 'organization') {
    return (
      <span>
        Organization:{' '}
        <Link
          className="underline underline-offset-4"
          href={`/admin/organizations/${encodeURIComponent(scope.organizationId)}`}
        >
          {scope.organizationName ?? scope.organizationId}
        </Link>{' '}
        <span className="text-muted-foreground font-mono text-xs">({scope.organizationId})</span>
      </span>
    );
  }
  return (
    <span>
      Legacy member:{' '}
      <Link className="underline underline-offset-4" href={adminUserPath(scope.kiloUserId)}>
        {scope.email ?? scope.kiloUserId}
      </Link>{' '}
      in{' '}
      <Link
        className="underline underline-offset-4"
        href={`/admin/organizations/${encodeURIComponent(scope.organizationId)}`}
      >
        {scope.organizationName ?? scope.organizationId}
      </Link>
    </span>
  );
}

function statusVariant(status: string): 'default' | 'secondary' | 'destructive' | 'outline' {
  switch (status) {
    case 'connected':
      return 'default';
    case 'billing_unavailable':
      return 'destructive';
    case 'pending':
      return 'secondary';
    default:
      return 'outline';
  }
}

export function ClaudeBillingContent() {
  const trpc = useTRPC();
  const [value, setValue] = useState('');
  const [invalidMessage, setInvalidMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const lookup = useMutation(
    trpc.admin.claudeBilling.lookup.mutationOptions({ gcTime: 0, retry: false })
  );
  const unlink = useMutation(
    trpc.admin.claudeBilling.unlink.mutationOptions({
      gcTime: 0,
      retry: false,
      onSuccess: () => {
        setConfirming(false);
        lookup.reset();
      },
    })
  );

  const result = lookup.data;
  const unlinkFeedback = classifyUnlinkError(unlink.isError ? unlink.error : null);

  return (
    <div className="flex w-full min-w-0 max-w-3xl flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Claude linked billing</CardTitle>
          <CardDescription>
            Look up a Claude Linked Billing connection by Anthropic{' '}
            <code className="font-mono">user_profile_id</code> (
            <code className="font-mono">uprof_…</code>) or{' '}
            <code className="font-mono">connection_id</code> (
            <code className="font-mono">ocon_…</code>) to identify the Kilo account or organization
            and unlink it at Anthropic and in Kilo.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <form
            className="space-y-2"
            onSubmit={event => {
              event.preventDefault();
              if (lookup.isPending || unlink.isPending) return;
              const parsed = ClaudeBillingLookupIdentifierSchema.safeParse(value);
              if (!parsed.success) {
                setInvalidMessage(
                  parsed.error.issues[0]?.message ??
                    'Enter a Claude user_profile_id (uprof_...) or connection_id (ocon_...).'
                );
                return;
              }
              setInvalidMessage(null);
              unlink.reset();
              lookup.mutate({ identifier: parsed.data });
            }}
          >
            <Label htmlFor="claude-billing-id">Anthropic profile or connection ID</Label>
            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                id="claude-billing-id"
                className="min-w-0 font-mono"
                placeholder="uprof_... or ocon_..."
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={invalidMessage !== null}
                aria-describedby={invalidMessage ? 'claude-billing-id-error' : undefined}
                value={value}
                disabled={unlink.isPending}
                onChange={event => {
                  setValue(event.target.value);
                  setInvalidMessage(null);
                  lookup.reset();
                  unlink.reset();
                }}
              />
              <Button
                type="submit"
                disabled={lookup.isPending || unlink.isPending || !value.trim()}
              >
                {lookup.isPending ? 'Looking up…' : 'Look up'}
              </Button>
            </div>
            {invalidMessage && (
              <p id="claude-billing-id-error" role="alert" className="text-destructive text-sm">
                {invalidMessage}
              </p>
            )}
          </form>

          <div aria-live="polite" className="space-y-4 text-sm">
            {lookup.isError && (
              <Alert variant="destructive">
                <AlertTitle>Lookup failed</AlertTitle>
                <AlertDescription>{lookup.error.message || 'Try again.'}</AlertDescription>
              </Alert>
            )}

            {unlink.isSuccess && (
              <Alert>
                <AlertTitle>Claude link unlinked</AlertTitle>
                <AlertDescription className="space-y-1">
                  <p>
                    Profile <code className="font-mono break-all">{unlink.data.userProfileId}</code>
                    :{' '}
                    {unlink.data.unlinkResult === 'missing'
                      ? 'profile was already missing at Anthropic.'
                      : unlink.data.revokedConnectionIds.length > 0
                        ? `revoked ${unlink.data.revokedConnectionIds.join(', ')} at Anthropic.`
                        : 'no active Anthropic link remained.'}
                  </p>
                  <p>
                    {unlink.data.localConnectionRemoved
                      ? `Retired ${unlink.data.retiredGrantCount} active Kilo grant(s) and removed the local connection.${unlink.data.remoteProfileDeleted === false ? ' Remote profile deletion was deferred; look up this user_profile_id again and run unlink to retry cleanup.' : ''}`
                      : 'No local Kilo connection row existed (remote profile was left untouched).'}
                  </p>
                </AlertDescription>
              </Alert>
            )}

            {result?.kind === 'not_found' && (
              <p className="text-muted-foreground">
                No Kilo Claude billing connection found for{' '}
                <code className="font-mono break-all">{result.connectionId}</code>. To unlink an
                orphaned link directly at Anthropic, look up its{' '}
                <code className="font-mono">uprof_…</code> user profile ID instead.
              </p>
            )}

            {result?.kind === 'not_in_db' && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Not found in Kilo database</CardTitle>
                  <CardDescription>
                    No <code className="font-mono">claude_billing_connections</code> row matches{' '}
                    <code className="font-mono break-all">{result.userProfileId}</code>. If
                    Anthropic still holds an orphaned link for this profile, you can unlink it at
                    Anthropic without deleting the remote profile.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <AlertDialog
                    open={confirming}
                    onOpenChange={open => {
                      if (!unlink.isPending) {
                        unlink.reset();
                        setConfirming(open);
                      }
                    }}
                  >
                    <AlertDialogTrigger asChild>
                      <Button variant="destructive" size="sm">
                        Unlink orphaned profile at Anthropic
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Unlink orphaned profile at Anthropic?</AlertDialogTitle>
                        <AlertDialogDescription>
                          This calls Anthropic’s <code className="font-mono">/unlink</code> endpoint
                          for <span className="font-mono break-all">{result.userProfileId}</span>{' '}
                          with Kilo’s Linked Billing OAuth app ID. It does not delete the remote
                          user profile.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      {unlinkFeedback.kind !== 'none' && (
                        <p role="alert" className="text-destructive text-sm">
                          {unlinkFeedback.message}
                        </p>
                      )}
                      <AlertDialogFooter>
                        <AlertDialogCancel disabled={unlink.isPending}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                          variant="destructive"
                          disabled={unlink.isPending}
                          onClick={event => {
                            event.preventDefault();
                            unlink.mutate({ userProfileId: result.userProfileId });
                          }}
                        >
                          {unlinkActionLabel(
                            unlink.isPending,
                            unlinkFeedback,
                            'Unlink at Anthropic'
                          )}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </CardContent>
              </Card>
            )}

            {result?.kind === 'found' && (
              <Card>
                <CardHeader>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <CardTitle className="text-base">Claude billing connection</CardTitle>
                    <Badge variant={statusVariant(result.connection.status)}>
                      {result.connection.status}
                    </Badge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <dl className="grid gap-2 sm:grid-cols-[11rem_1fr]">
                    <dt className="text-muted-foreground">User profile ID</dt>
                    <dd className="font-mono break-all">{result.connection.userProfileId}</dd>

                    <dt className="text-muted-foreground">Connection ID</dt>
                    <dd className="font-mono break-all">{result.connection.connectionId ?? '—'}</dd>

                    <dt className="text-muted-foreground">Primary owner</dt>
                    <dd>
                      <ScopeSummary scope={result.connection.owner} />
                    </dd>

                    <dt className="text-muted-foreground">Linked by</dt>
                    <dd>
                      <Link
                        className="underline underline-offset-4"
                        href={adminUserPath(result.connection.createdByUserId)}
                      >
                        {result.connection.createdByEmail ?? result.connection.createdByUserId}
                      </Link>{' '}
                      <span className="text-muted-foreground font-mono text-xs">
                        ({result.connection.createdByUserId})
                      </span>
                    </dd>

                    <dt className="text-muted-foreground">Connected at</dt>
                    <dd>
                      {result.connection.connectedAt
                        ? formatDate(result.connection.connectedAt)
                        : '—'}
                    </dd>

                    <dt className="text-muted-foreground">Created at</dt>
                    <dd>{formatDate(result.connection.createdAt)}</dd>

                    {result.connection.lastRefusalCode && (
                      <>
                        <dt className="text-muted-foreground">Last refusal</dt>
                        <dd className="font-mono">
                          {result.connection.lastRefusalCode}
                          {result.connection.lastRefusalAt
                            ? ` (${formatDate(result.connection.lastRefusalAt)})`
                            : ''}
                        </dd>
                      </>
                    )}
                  </dl>

                  <div className="space-y-1">
                    <p className="font-medium">
                      Active Kilo grants ({result.connection.activeGrants.length})
                    </p>
                    {result.connection.activeGrants.length === 0 ? (
                      <p className="text-muted-foreground">No active grants.</p>
                    ) : (
                      <ul className="list-disc space-y-1 pl-5">
                        {result.connection.activeGrants.map(grant => (
                          <li key={grant.id}>
                            <ScopeSummary scope={grant.scope} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <AlertDialog
                    open={confirming}
                    onOpenChange={open => {
                      if (!unlink.isPending) {
                        unlink.reset();
                        setConfirming(open);
                      }
                    }}
                  >
                    <AlertDialogTrigger asChild>
                      <Button variant="destructive" size="sm">
                        Unlink from Anthropic &amp; Kilo
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Unlink Claude billing connection?</AlertDialogTitle>
                        <AlertDialogDescription>
                          This ends the Anthropic link for{' '}
                          <span className="font-mono break-all">
                            {result.connection.userProfileId}
                          </span>
                          , retires {result.connection.activeGrants.length} active Kilo grant(s),
                          and deletes the billing profile. Future Claude requests will fall back to
                          normal BYOK or Kilo-credit routing. The customer can link again unless
                          Anthropic blocks their Claude organization.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      {unlinkFeedback.kind !== 'none' && (
                        <p role="alert" className="text-destructive text-sm">
                          {unlinkFeedback.message}
                        </p>
                      )}
                      <AlertDialogFooter>
                        <AlertDialogCancel disabled={unlink.isPending}>Cancel</AlertDialogCancel>
                        <AlertDialogAction
                          variant="destructive"
                          disabled={unlink.isPending}
                          onClick={event => {
                            event.preventDefault();
                            unlink.mutate({ userProfileId: result.connection.userProfileId });
                          }}
                        >
                          {unlinkActionLabel(
                            unlink.isPending,
                            unlinkFeedback,
                            'Unlink from Anthropic & Kilo'
                          )}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </CardContent>
              </Card>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
