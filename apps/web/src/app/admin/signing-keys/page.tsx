'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { KeyRound, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { UtsTokenKidSchema } from '@kilocode/uts-contracts';
import AdminPage from '@/app/admin/components/AdminPage';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import { UtsStepUpButton } from '@/components/admin/step-up/UtsStepUpButton';
import {
  REAUTH_REQUIRED_PARAM,
  reauthRequiredFromSearch,
} from '@/components/admin/step-up/StepUpSignInAgainButton';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useTRPC } from '@/lib/trpc/utils';

const MAX_REASON_LENGTH = 500;

/** The validated request body for one signing-key removal, or null when an input is invalid. */
export function revokeSigningKeyInput(
  rawKid: string,
  rawReason: string
): { kid: string; reason: string } | null {
  const kid = rawKid.trim();
  const reason = rawReason.trim();
  if (!UtsTokenKidSchema.safeParse(kid).success) return null;
  if (reason.length === 0 || reason.length > MAX_REASON_LENGTH) return null;
  return { kid, reason };
}

export type SigningKeyPageAccess = 'error' | 'loading' | 'denied' | 'ready';

export function signingKeyPageAccess(permissions: {
  isError: boolean;
  isPermissionResolved: boolean;
  isSuperadmin: boolean;
}): SigningKeyPageAccess {
  if (permissions.isError) return 'error';
  if (!permissions.isPermissionResolved) return 'loading';
  if (!permissions.isSuperadmin) return 'denied';
  return 'ready';
}

export function canSubmitSigningKeyRevoke(state: {
  isSuperadmin: boolean;
  isPending: boolean;
  stepUpRequired: boolean;
  reauthRequired: boolean;
}): boolean {
  return state.isSuperadmin && !state.isPending && !state.stepUpRequired && !state.reauthRequired;
}

export default function AdminSigningKeysPage() {
  const trpc = useTRPC();
  const permissions = useAdminPermissions();
  const [kid, setKid] = useState('');
  const [reason, setReason] = useState('');
  const [stepUpRequired, setStepUpRequired] = useState(false);
  const [reauthRequired, setReauthRequired] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!reauthRequiredFromSearch(window.location.search)) return;
    setReauthRequired(true);
    const url = new URL(window.location.href);
    url.searchParams.delete(REAUTH_REQUIRED_PARAM);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }, []);

  const revoke = useMutation(
    trpc.admin.signingKeys.revoke.mutationOptions({
      onSuccess: result => {
        setStepUpRequired(false);
        setKid('');
        setReason('');
        toast.success(`Signing key ${result.kid} revoked.`);
      },
      onError: error => {
        if (error.message === 'uts_step_up_required') {
          setStepUpRequired(true);
          toast.error(
            'Fresh passkey verification is required. Verify with your passkey to continue.'
          );
          return;
        }
        toast.error(error.message);
      },
    })
  );

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = revokeSigningKeyInput(kid, reason);
    if (input === null) {
      toast.error('Enter a valid UTS token key id and a reason.');
      return;
    }
    revoke.mutate(input);
  }

  const access = signingKeyPageAccess(permissions);

  if (access === 'error') {
    return (
      <div className="p-6 max-w-4xl space-y-4">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-destructive" />
              Could not verify admin permissions
            </CardTitle>
            <CardDescription>The permission check request failed.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button variant="outline" size="sm" onClick={() => void permissions.refetch()}>
              Retry
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (access === 'loading') {
    return (
      <div className="p-6 max-w-4xl space-y-4">
        <Card>
          <CardContent className="text-muted-foreground py-8 text-center text-sm">
            Checking admin permissions...
          </CardContent>
        </Card>
      </div>
    );
  }

  if (access === 'denied') {
    return (
      <div className="p-6 max-w-4xl space-y-4">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-destructive" />
              Superadmin Access Required
            </CardTitle>
            <CardDescription>
              Revoking a UTS signing key requires superadmin access.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  const isStepUpError = stepUpRequired || reauthRequired;
  const canSubmit = canSubmitSigningKeyRevoke({
    isSuperadmin: permissions.isSuperadmin,
    isPending: revoke.isPending,
    stepUpRequired,
    reauthRequired,
  });

  return (
    <AdminPage
      breadcrumbs={
        <BreadcrumbItem>
          <BreadcrumbPage>Signing keys</BreadcrumbPage>
        </BreadcrumbItem>
      }
    >
      <div className="w-full max-w-3xl space-y-6">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <KeyRound className="h-6 w-6" />
            UTS Signing Keys
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Remove one UTS token signing key immediately. The revocation propagates through the
            verifier key feed.
          </p>
        </div>

        {isStepUpError ? (
          <Card className="border-destructive">
            <CardHeader>
              <CardTitle className="text-base text-destructive">
                {reauthRequired
                  ? 'Sign in again to continue'
                  : 'Fresh passkey verification required'}
              </CardTitle>
              <CardDescription>
                {reauthRequired
                  ? 'Your current browser session cannot complete passkey verification. Sign out of this browser and sign in again to Kilo, then retry.'
                  : 'Revoking a signing key requires a fresh passkey verification. Verify with your passkey to continue.'}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <UtsStepUpButton size="default" forceSignInAgain={reauthRequired} />
            </CardContent>
          </Card>
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle className="text-base">Revoke a signing key</CardTitle>
            <CardDescription>
              Enter the public key id from a token header or the published key set. Every token the
              key signed is rejected after the revocation feed catches up.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form className="space-y-4" onSubmit={handleSubmit}>
              <div className="space-y-2">
                <Label htmlFor="signing-key-kid">Key id (kid)</Label>
                <Input
                  id="signing-key-kid"
                  value={kid}
                  onChange={event => setKid(event.target.value)}
                  placeholder="uts-token-00-…"
                  autoComplete="off"
                  spellCheck={false}
                  required
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="signing-key-reason">Reason</Label>
                <Input
                  id="signing-key-reason"
                  value={reason}
                  onChange={event => setReason(event.target.value)}
                  placeholder="Why this key is being removed"
                  maxLength={MAX_REASON_LENGTH}
                  required
                />
              </div>
              <div className="flex justify-end">
                <Button type="submit" variant="destructive" disabled={!canSubmit}>
                  {revoke.isPending ? 'Revoking…' : 'Revoke key'}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      </div>
    </AdminPage>
  );
}
