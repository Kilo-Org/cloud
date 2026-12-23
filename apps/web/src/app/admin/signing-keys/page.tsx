'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { KeyRound, ShieldAlert } from 'lucide-react';
import { toast } from 'sonner';
import { ADMIN_SIGNING_KEYS_PATH, UtsSignerKidSchema } from '@kilocode/uts-contracts';
import AdminPage from '@/app/admin/components/AdminPage';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import {
  reauthRequiredFromSearch,
  scrubbedReauthUrl,
} from '@/components/admin/step-up/StepUpSignInAgainButton';
import { UtsStepUpButton } from '@/components/admin/step-up/UtsStepUpButton';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useTRPC } from '@/lib/trpc/utils';
import { STEP_UP_REQUIRED_ERROR } from '@/lib/admin/admin-error-codes';

const MAX_REASON_LENGTH = 500;

type RevokeResult = {
  kid: string;
  signer: number;
  revokeUntil: number;
};

function resultMessage(result: RevokeResult): string {
  if (result.kid.startsWith('uts-oidc-')) {
    return `Removed ${result.kid} from signer ${result.signer} and the key set. OIDC clients stop trusting it when they next fetch the key set.`;
  }
  return `Removed ${result.kid} from signer ${result.signer}. Verifiers reject tokens it signed until ${new Date(result.revokeUntil).toLocaleString()}.`;
}

export default function AdminSigningKeysPage() {
  const trpc = useTRPC();
  const permissions = useAdminPermissions();
  const [kid, setKid] = useState('');
  const [reason, setReason] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [result, setResult] = useState<RevokeResult | null>(null);
  const [stepUpRequired, setStepUpRequired] = useState(false);
  const [reauthRequired, setReauthRequired] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!reauthRequiredFromSearch(window.location.search)) return;
    setReauthRequired(true);
    try {
      const url = new URL(window.location.href);
      window.history.replaceState(null, '', scrubbedReauthUrl(url.pathname, url.search, url.hash));
    } catch {
      // History is unavailable in this context; keep the re-auth prompt visible instead.
    }
  }, []);

  const revoke = useMutation(
    trpc.admin.signingKeys.revoke.mutationOptions({
      onSuccess: data => {
        setResult(data);
        setValidationError(null);
        setStepUpRequired(false);
        setReauthRequired(false);
        setKid('');
        setReason('');
        toast.success(`Signing key ${data.kid} revoked.`);
      },
      onError: error => {
        if (error.message === STEP_UP_REQUIRED_ERROR) {
          setStepUpRequired(true);
          toast.error('Verify with your passkey to revoke a signing key.');
          return;
        }
        toast.error(error.message || 'Could not revoke the signing key.');
      },
    })
  );

  const canRevoke = permissions.isPermissionResolved && permissions.isSuperadmin;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedKid = kid.trim();
    const trimmedReason = reason.trim();
    if (!UtsSignerKidSchema.safeParse(trimmedKid).success) {
      setValidationError('Enter the full id of a UTS token or OIDC signing key.');
      return;
    }
    if (trimmedReason.length === 0 || trimmedReason.length > MAX_REASON_LENGTH) {
      setValidationError(`Enter a reason between 1 and ${MAX_REASON_LENGTH} characters.`);
      return;
    }
    setValidationError(null);
    revoke.mutate({ kid: trimmedKid, reason: trimmedReason });
  };

  return (
    <AdminPage
      breadcrumbs={
        <BreadcrumbItem>
          <BreadcrumbPage>Signing Keys</BreadcrumbPage>
        </BreadcrumbItem>
      }
    >
      <div className="flex w-full max-w-3xl flex-col gap-6">
        <div>
          <h1 className="flex items-center gap-2 text-2xl font-semibold">
            <KeyRound className="h-6 w-6" />
            UTS Signing Keys
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Remove a UTS token or OIDC signing key immediately. Kilo verifiers reject tokens signed
            by a removed token key as the revocation feed rebuilds. OIDC clients do not read that
            feed: they drop a removed OIDC key when they next fetch the key set.
          </p>
        </div>

        {stepUpRequired || reauthRequired ? (
          <Card className="border-amber-600">
            <CardHeader>
              <CardTitle className="text-base">Fresh passkey verification required</CardTitle>
              <CardDescription>
                {reauthRequired
                  ? 'Your current browser session cannot complete passkey verification. Sign out of this browser and sign in again to Kilo, then retry.'
                  : 'Revoking a signing key requires a fresh passkey verification for this page. Verify with your passkey to continue.'}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <UtsStepUpButton
                forceSignInAgain={reauthRequired}
                callbackPath={ADMIN_SIGNING_KEYS_PATH}
                verifyHint={
                  reauthRequired
                    ? undefined
                    : 'Verify with your passkey directly without signing out:'
                }
              />
            </CardContent>
          </Card>
        ) : null}

        {result !== null ? (
          <Card role="status">
            <CardHeader>
              <CardTitle className="text-base">Signing key revoked</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-sm">{resultMessage(result)}</p>
            </CardContent>
          </Card>
        ) : null}

        {permissions.isError ? (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <ShieldAlert className="h-5 w-5 text-destructive" />
                Could not verify admin permissions
              </CardTitle>
            </CardHeader>
            <CardContent>
              <Button variant="outline" size="sm" onClick={() => void permissions.refetch()}>
                Retry
              </Button>
            </CardContent>
          </Card>
        ) : !permissions.isPermissionResolved ? (
          <Card>
            <CardContent className="py-6 text-sm text-muted-foreground">
              Checking admin permissions…
            </CardContent>
          </Card>
        ) : !permissions.isSuperadmin ? (
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                <ShieldAlert className="h-5 w-5 text-destructive" />
                Superadmin access required
              </CardTitle>
              <CardDescription>
                Revoking a UTS signing key requires the superadmin permission.
              </CardDescription>
            </CardHeader>
          </Card>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Revoke a signing key</CardTitle>
              <CardDescription>
                Supply the public <code>kid</code> and an incident reference. Both are recorded in
                the admin action log.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <form className="flex flex-col gap-4" onSubmit={handleSubmit}>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="signing-key-kid">Signing key id</Label>
                  <Input
                    id="signing-key-kid"
                    value={kid}
                    onChange={event => setKid(event.target.value)}
                    placeholder="uts-token-03-… or uts-oidc-03-…"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={revoke.isPending}
                  />
                  <p className="text-sm text-muted-foreground">
                    The public <code>kid</code> from the token header or the UTS key set.
                  </p>
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor="signing-key-reason">Reason</Label>
                  <Input
                    id="signing-key-reason"
                    value={reason}
                    onChange={event => setReason(event.target.value)}
                    maxLength={MAX_REASON_LENGTH}
                    placeholder="Incident reference or reason for removal"
                    disabled={revoke.isPending}
                  />
                </div>
                {validationError !== null ? (
                  <p className="text-sm text-destructive" role="alert">
                    {validationError}
                  </p>
                ) : null}
                <div>
                  <Button
                    type="submit"
                    variant="destructive"
                    disabled={!canRevoke || revoke.isPending}
                  >
                    {revoke.isPending ? 'Revoking…' : 'Revoke signing key'}
                  </Button>
                </div>
              </form>
            </CardContent>
          </Card>
        )}
      </div>
    </AdminPage>
  );
}
