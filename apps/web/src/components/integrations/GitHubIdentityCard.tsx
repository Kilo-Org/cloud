'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, UserRound } from 'lucide-react';
import { toast } from 'sonner';
import { useTRPC, useRawTRPCClient } from '@/lib/trpc/utils';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useConfirm } from '@/components/ui/confirm';

const TOKEN_ERRORS: Record<string, string> = {
  invalid_token: 'GitHub rejected this token. Check the token and try again.',
  invalid_github_token_request:
    'Enter a personal access token or OAuth access token without spaces.',
  rate_limited: 'GitHub limited this request. Wait and try again.',
  connection_conflict: 'Your GitHub connection changed. Reload its status and try again.',
  already_connected_to_another_account: 'This GitHub account is connected to another Kilo account.',
  disconnect_existing_identity_first:
    'Disconnect the current GitHub account before connecting another account.',
};

const SIGNING_KEY_ERRORS: Record<string, string> = {
  not_connected: 'Connect your GitHub identity before adding a signing key.',
  reconnect_required: 'Reconnect GitHub to enable commit signing.',
  connection_conflict: 'Your GitHub connection changed. Reload its status and try again.',
  key_service_unavailable:
    'The signing key service is unavailable. Your existing key is unchanged. Try again.',
  signing_key_unavailable:
    'The signing key service is unavailable. Your existing key is unchanged. Try again.',
};

type StoredSigningKey = {
  publicKey: string;
  updatedAt: string | null;
};

/**
 * The optional personal commit-signing key. It renders only behind the rollout
 * flag, which PR 1 leaves off: no user should be invited to store a key before
 * Cloud Agent can use it.
 */
function CommitSigningKeyCard({
  authorizationId,
  signingKeyVersion,
  signingKey,
  signingKeySource,
  commitEmail,
  connected,
  reconnectRequired,
  featureEnabled,
  invalidate,
}: {
  authorizationId: string;
  signingKeyVersion: number;
  signingKey: StoredSigningKey | null;
  signingKeySource: 'kms' | 'uploaded' | null;
  commitEmail: string | null;
  connected: boolean;
  reconnectRequired: boolean;
  featureEnabled: boolean;
  invalidate: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const confirm = useConfirm();
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');

  const expectation = { authorizationId, signingKeyVersion };
  const generate = useMutation(
    trpc.githubApps.generateUserSigningKey.mutationOptions({
      onSuccess: () => {
        setError(null);
        void invalidate();
        toast.success('Signing key generated');
      },
      onError: failure => {
        setError(SIGNING_KEY_ERRORS[failure.message] ?? 'The signing key could not be generated.');
        void invalidate();
      },
    })
  );
  const remove = useMutation(
    trpc.githubApps.removeUserSigningKey.mutationOptions({
      onSuccess: () => {
        setError(null);
        void invalidate();
        toast.success('Signing key removed');
      },
      onError: failure => {
        setError(SIGNING_KEY_ERRORS[failure.message] ?? 'The signing key could not be removed.');
        void invalidate();
      },
    })
  );
  const busy = generate.isPending || remove.isPending;

  async function generateKey() {
    if (!featureEnabled || !connected || reconnectRequired) return;
    if (
      signingKey &&
      !(await confirm({
        title: 'Replace your signing key?',
        description:
          'Kilo generates a new key inside AWS KMS. Active sandboxes lose signing immediately. GitHub shows commits as Verified only after you add the new public key as a Signing Key on your account.',
        confirmLabel: 'Generate new key',
        destructive: true,
      }))
    )
      return;
    generate.mutate({ expected: expectation });
  }

  async function removeKey() {
    if (
      await confirm({
        title: 'Remove your signing key?',
        description:
          signingKeySource === 'kms'
            ? 'Active sandboxes lose signing immediately. Kilo schedules the AWS KMS key for deletion.'
            : 'Active sandboxes lose signing immediately. Kilo removes the stored signing key.',
        confirmLabel: 'Remove key',
        destructive: true,
      })
    )
      remove.mutate({ expected: expectation });
  }

  async function copyPublicKey() {
    if (!signingKey) return;
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(signingKey.publicKey);
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
  }

  return (
    <div className="space-y-3 rounded-md border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-sm font-medium">
          <KeyRound className="size-4" />
          Commit signing key (optional)
        </p>
        <Badge variant={signingKey ? 'default' : 'secondary'}>
          {signingKey
            ? signingKeySource === 'uploaded'
              ? 'Uploaded key'
              : 'Kilo-managed key'
            : 'No key'}
        </Badge>
      </div>
      <p className="text-muted-foreground text-sm">
        Kilo generates a non-exportable signing key inside AWS KMS and can sign commits that
        eligible Cloud Agent sessions make with your GitHub identity. GitHub shows a commit as
        Verified only after you add the matching public key as a Signing Key on your GitHub account.
      </p>
      {signingKey && signingKeySource === 'uploaded' && (
        <p className="text-muted-foreground text-sm">
          This is a previously uploaded private key. Generate a new key to move to a Kilo-managed
          KMS key, then replace the public key on GitHub.
        </p>
      )}
      {signingKey ? (
        // Session replay must not record the account-derived committer address
        // or the key, but the user still sees and copies both.
        <div className="ph-no-capture space-y-2 text-sm" data-ph-no-capture>
          <div className="flex flex-wrap items-start gap-2">
            <code className="min-w-0 flex-1 break-all font-mono text-xs">
              {signingKey.publicKey}
            </code>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void copyPublicKey()}
            >
              {copied === 'copied' ? 'Copied' : 'Copy'}
            </Button>
          </div>
          {copied === 'failed' && (
            <p className="text-destructive text-xs">
              Copy failed. Select the key text and copy it.
            </p>
          )}
          {commitEmail && (
            <p>
              Committer email: <span className="font-mono text-xs">{commitEmail}</span>
            </p>
          )}
          {signingKey.updatedAt && (
            <p className="text-muted-foreground">
              Updated {new Date(signingKey.updatedAt).toLocaleString()}
            </p>
          )}
          <p className="text-muted-foreground">
            <a
              className="underline"
              href="https://github.com/settings/ssh/new"
              target="_blank"
              rel="noreferrer"
            >
              Add this public key on GitHub
            </a>{' '}
            with Key type <strong>Signing Key</strong> so commits show as Verified.
          </p>
        </div>
      ) : (
        <p className="text-muted-foreground text-sm">
          {featureEnabled
            ? 'No signing key is stored. Generate a Kilo-managed signing key in AWS KMS.'
            : 'Commit signing is not enabled for this account.'}
        </p>
      )}
      {featureEnabled && !connected && (
        <p className="text-muted-foreground text-sm">
          Connect your GitHub identity to generate or replace the signing key. You can still remove
          the stored key.
        </p>
      )}
      {featureEnabled && connected && reconnectRequired && (
        <p className="text-muted-foreground text-sm">
          Reconnect GitHub to enable commit signing. Disconnect, then connect your identity again.
        </p>
      )}
      {!featureEnabled && signingKey && (
        <p className="text-muted-foreground text-sm">
          Commit signing is not enabled for this account. You can still remove the stored key.
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        {featureEnabled && connected && !reconnectRequired && (
          <Button variant="default" disabled={busy} onClick={() => void generateKey()}>
            {generate.isPending
              ? 'Generating…'
              : signingKey
                ? 'Generate new key'
                : 'Generate signing key'}
          </Button>
        )}
        {signingKey && (
          <Button variant="outline" disabled={busy} onClick={() => void removeKey()}>
            {remove.isPending ? 'Removing…' : 'Remove key'}
          </Button>
        )}
      </div>
      {error && (
        <p id="github-signing-key-error" role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
      <p className="text-muted-foreground text-xs">
        {signingKey && signingKeySource === 'uploaded'
          ? 'Kilo stores the uploaded private key encrypted and decrypts it to sign. '
          : 'AWS KMS generates and retains the private key for KMS signing keys. '}
        While a sandbox is live, any process inside it can ask Kilo to sign a commit as this
        identity for any repository it can reach.
      </p>
    </div>
  );
}

export function GitHubIdentityCard({ isInstalled }: { isInstalled: boolean }) {
  const trpc = useTRPC();
  const client = useRawTRPCClient();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const {
    data: identity,
    isLoading,
    isError,
  } = useQuery(trpc.githubApps.getUserAuthorization.queryOptions());
  const [showToken, setShowToken] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The password stays in the input element. React Query never retains it.
  const tokenInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const input = tokenInput.current;
    return () => {
      if (input) input.value = '';
    };
  }, [showToken]);

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: trpc.githubApps.getUserAuthorization.queryKey() });
  const connect = useMutation(
    trpc.githubApps.connectUserAuthorization.mutationOptions({
      onSuccess: result => {
        window.location.href = result.authorizationUrl;
      },
      onError: () => {
        setError('GitHub connection could not start. Reload its status and try again.');
        void invalidate();
      },
    })
  );
  const disconnect = useMutation(
    trpc.githubApps.disconnectUserAuthorization.mutationOptions({
      onSuccess: () => {
        setError(null);
        void invalidate();
        toast.success('GitHub identity disconnected');
      },
      onError: failure => {
        setError(
          failure.message === 'connection_conflict'
            ? TOKEN_ERRORS.connection_conflict
            : 'GitHub disconnect failed. Reload its status and try again.'
        );
        void invalidate();
      },
    })
  );
  const expected = identity
    ? {
        authorizationId: identity.authorizationId,
        credentialVersion: identity.credentialVersion,
      }
    : null;
  const busy = submitting || connect.isPending || disconnect.isPending;
  const provided = identity?.credentialSource === 'provided_token';

  async function submitToken(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tokenInput.current || !expected || busy) return;
    setSubmitting(true);
    setError(null);
    try {
      await client.githubApps.provideUserToken.mutate(
        { token: tokenInput.current.value, expected },
        { context: { skipBatch: true } }
      );
      if (tokenInput.current) tokenInput.current.value = '';
      setShowToken(false);
      await invalidate();
      toast.success('GitHub identity connected');
    } catch (failure) {
      // Render fixed copy only. A transport error can retain submitted input.
      const message = failure instanceof Error ? failure.message : '';
      setError(TOKEN_ERRORS[message] ?? 'GitHub could not validate this token. Try again.');
      await invalidate();
    } finally {
      setSubmitting(false);
    }
  }

  async function disconnectIdentity() {
    if (!expected) return;
    if (
      await confirm({
        title: 'Disconnect your GitHub identity?',
        description: provided
          ? 'Kilo will remove its stored token. To revoke the original token, use its issuer.'
          : 'Kilo will revoke its GitHub App authorization for your account.',
        confirmLabel: 'Disconnect',
        destructive: true,
      })
    )
      disconnect.mutate(expected);
  }

  return (
    <Card id="github-identity">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <CardTitle className="flex items-center gap-2">
            <UserRound className="size-5" />
            Use your GitHub identity
          </CardTitle>
          <Badge variant={identity?.connected ? 'default' : 'secondary'}>
            {isLoading ? 'Loading…' : identity?.connected ? 'Connected' : 'Not connected'}
          </Badge>
        </div>
        <CardDescription>
          Connect your personal identity for eligible Cloud Agent actions where the Kilo GitHub App
          has repository access.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {identity?.revoked && (
          <Alert variant="destructive">
            <AlertDescription>
              Your GitHub credential is no longer valid. Replace the token or reconnect through
              GitHub.
            </AlertDescription>
          </Alert>
        )}
        {isError && (
          <Alert variant="destructive">
            <AlertDescription>
              GitHub connection status is unavailable. Reload the page and try again.
            </AlertDescription>
          </Alert>
        )}
        {identity?.githubLogin && (
          <div className="space-y-1 text-sm">
            <p className="font-mono">@{identity.githubLogin}</p>
            <p className="text-muted-foreground">
              {/* App access tokens refresh automatically, so only a provided token shows expiry. */}
              {provided
                ? `Provided token · ${
                    identity.expiresAt
                      ? `Expires ${new Date(identity.expiresAt).toLocaleString()}`
                      : 'Expiry unknown'
                  }`
                : 'GitHub App'}
            </p>
          </div>
        )}
        {provided && (
          <p className="text-muted-foreground text-sm">
            Kilo cannot refresh a provided token. Replace it when it expires. Disconnect removes
            Kilo’s stored copy.
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          {!identity?.connected && (
            <Button variant="outline" disabled={!identity || busy} onClick={() => connect.mutate()}>
              {connect.isPending ? 'Connecting…' : 'Connect through GitHub'}
            </Button>
          )}
          {identity && !showToken && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setShowToken(true);
                setError(null);
              }}
            >
              {provided ? 'Replace token' : 'Provide a token'}
            </Button>
          )}
          {identity?.authorizationId && (
            <Button variant="outline" disabled={busy} onClick={() => void disconnectIdentity()}>
              {disconnect.isPending ? 'Disconnecting…' : 'Disconnect'}
            </Button>
          )}
        </div>
        {showToken && (
          <form
            onSubmit={event => void submitToken(event)}
            className="space-y-3"
            data-ph-no-capture
          >
            <Label htmlFor="github-identity-token">
              Personal access token or OAuth access token
            </Label>
            <Input
              id="github-identity-token"
              ref={tokenInput}
              type="password"
              autoComplete="off"
              autoFocus
              maxLength={10_000}
              required
              disabled={busy}
              aria-describedby="github-token-help github-token-error"
              data-private
              data-ph-no-capture
            />
            <p id="github-token-help" className="text-muted-foreground text-sm">
              Kilo checks your GitHub identity. Available actions depend on the token’s permissions.
            </p>
            <div className="flex flex-wrap gap-3">
              <Button type="submit" disabled={busy}>
                {submitting ? 'Validating…' : 'Connect token'}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={() => {
                  if (tokenInput.current) tokenInput.current.value = '';
                  setShowToken(false);
                  setError(null);
                }}
              >
                Cancel
              </Button>
            </div>
          </form>
        )}
        {error && (
          <p id="github-token-error" role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        {identity?.connected && (
          <p className="text-muted-foreground text-sm">
            {isInstalled
              ? 'Eligible sessions can use this identity.'
              : 'Cloud Agent also needs repository access through a personal or organization Kilo GitHub App installation.'}
          </p>
        )}
        {identity?.authorizationId &&
          (identity.connected
            ? identity.signingKeyEnabled || identity.signingKey
            : identity.signingKey !== null) && (
            <CommitSigningKeyCard
              authorizationId={identity.authorizationId}
              signingKeyVersion={identity.signingKeyVersion}
              signingKey={identity.signingKey}
              signingKeySource={identity.signingKeySource}
              commitEmail={identity.commitEmail}
              connected={identity.connected}
              reconnectRequired={identity.reconnectRequired}
              featureEnabled={identity.signingKeyEnabled}
              invalidate={async () => {
                await invalidate();
              }}
            />
          )}
      </CardContent>
    </Card>
  );
}
