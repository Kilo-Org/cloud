'use client';

import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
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
import { isPeerSignOutNotice, useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import {
  CreateCredentialSchema,
  CredentialErrorSchema,
  CredentialListSchema,
  CredentialSecretSchema,
  type CredentialRow,
} from '@kilocode/web-shared/lib/uts-bff/credential-wire';

type Load =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'reauth' }
  | { status: 'ready'; keys: CredentialRow[] };

type ChangeState =
  | { status: 'idle' | 'pending' | 'reauth' }
  | { status: 'failed'; message: string };

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

async function needsSignIn(response: Response): Promise<boolean> {
  return response.status === 401 && CredentialErrorSchema.safeParse(await response.json()).success;
}

export function AccountCredentialsCard({
  orgId,
  allowCreate,
}: {
  orgId?: string;
  allowCreate: boolean;
}) {
  const organization = orgId !== undefined;
  const fieldId = useId();
  const endpoint = organization ? `/api/organizations/${orgId}/bot-keys` : '/api/account/pats';
  const title = organization ? 'Organization bot keys' : 'Personal access tokens';
  const credential = organization ? 'bot key' : 'token';
  const signOut = useBrowserSignOut();
  const queryClient = useQueryClient();
  const [retired, setRetired] = useState(false);
  const [changeState, setChangeState] = useState<ChangeState>({ status: 'idle' });
  const [secret, setSecret] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [revoke, setRevoke] = useState<CredentialRow>();
  const lifetime = useRef<AbortController | null>(null);
  const busy = useRef(false);

  // Cache only redacted list metadata, scoped to this mounted card. The create result lives only
  // in component state so React Query never retains a disclosed credential.
  const queryKey = useMemo(
    () => ['uts-account-credentials', endpoint, fieldId],
    [endpoint, fieldId]
  );
  const keys = useQuery({
    queryKey,
    enabled: !retired,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }): Promise<Extract<Load, { status: 'reauth' | 'ready' }>> => {
      const response = await fetch(endpoint, { cache: 'no-store', signal });
      if (await needsSignIn(response)) return { status: 'reauth' };
      if (!response.ok) {
        throw new Error(
          response.status === 403
            ? 'You don’t have permission to manage these keys.'
            : 'Couldn’t load keys. Try again.'
        );
      }
      const result = CredentialListSchema.safeParse(await response.json().catch(() => null));
      if (!result.success) throw new Error('Couldn’t load keys. Try again.');
      return { status: 'ready', keys: result.data.keys };
    },
  });
  const load: Load = retired
    ? { status: 'reauth' }
    : keys.isError
      ? { status: 'failed', message: keys.error.message }
      : (keys.data ?? { status: 'loading' });
  const pending = changeState.status === 'pending';

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const retire = () => {
      controller.abort();
      queryClient.removeQueries({ queryKey, exact: true });
      setSecret(undefined);
      setCopied(false);
      setRetired(true);
    };
    const peerSignOut = (event: StorageEvent) => {
      if (isPeerSignOutNotice(event.key, event.newValue)) retire();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) retire();
    };
    window.addEventListener('storage', peerSignOut);
    window.addEventListener('pageshow', restore);
    return () => {
      controller.abort();
      window.removeEventListener('storage', peerSignOut);
      window.removeEventListener('pageshow', restore);
    };
  }, [queryClient, queryKey]);

  async function changeKey(
    change: { action: 'create'; input: FormData } | { action: 'revoke' | 'keep'; id: string }
  ) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted || busy.current) return;
    busy.current = true;
    setChangeState({ status: 'pending' });
    setSecret(undefined);
    setCopied(false);
    try {
      let body: string | undefined;
      if (change.action === 'create') {
        const days = change.input.get('days');
        const result = CreateCredentialSchema.safeParse({
          name: change.input.get('name'),
          ...(days === '' ? {} : { expires_in_days: Number(days) }),
        });
        if (!result.success) {
          setChangeState({
            status: 'failed',
            message: 'Enter a name and an expiry between 1 and 365 days.',
          });
          return;
        }
        body = JSON.stringify(result.data);
      }
      const response = await fetch('id' in change ? `${endpoint}/${change.id}` : endpoint, {
        method: change.action === 'revoke' ? 'DELETE' : 'POST',
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body,
        cache: 'no-store',
        signal,
      });
      const retrySignIn = await needsSignIn(response);
      signal.throwIfAborted();
      if (retrySignIn) {
        setChangeState({ status: 'reauth' });
        return;
      }
      if (!response.ok) {
        setChangeState({
          status: 'failed',
          message:
            response.status === 403
              ? 'You don’t have permission to manage these keys.'
              : `Couldn’t ${change.action} the ${credential}. Check the list before trying again.`,
        });
      } else if (change.action === 'create') {
        const created = CredentialSecretSchema.parse(await response.json());
        signal.throwIfAborted();
        setSecret(created.token);
      }
      await keys.refetch();
    } catch {
      if (!signal.aborted)
        setChangeState({
          status: 'failed',
          message: 'Couldn’t confirm the change. Check the list before trying again.',
        });
    } finally {
      busy.current = false;
      setChangeState(current => (current.status === 'pending' ? { status: 'idle' } : current));
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void changeKey({ action: 'create', input: new FormData(event.currentTarget) });
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
        <CardDescription>
          {organization
            ? 'Use bot keys for inference billed to this organization.'
            : 'Use personal access tokens for inference billed to your personal account.'}
          {!allowCreate && ' New key creation is unavailable. You can still manage existing keys.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {load.status === 'loading' && <p role="status">Loading keys…</p>}
        {load.status === 'failed' && <p role="alert">{load.message}</p>}
        {(load.status === 'reauth' || changeState.status === 'reauth') && (
          <div className="space-y-2">
            <p role="status">
              {changeState.status === 'reauth'
                ? 'Sign in again before continuing.'
                : 'You need a Kilo sign-in to manage these keys.'}
            </p>
            <Button
              variant="outline"
              onClick={() =>
                void signOut({
                  callbackUrl: `/api/auth/uts/start?callbackPath=${encodeURIComponent(location.pathname)}`,
                  onStart: () => setSecret(undefined),
                })
              }
            >
              Sign out and sign in again
            </Button>
          </div>
        )}
        {load.status === 'failed' && (
          <Button variant="outline" onClick={() => void keys.refetch()}>
            Refresh list
          </Button>
        )}
        {load.status === 'ready' && (
          <>
            {load.keys.length === 0 ? (
              <p className="text-muted-foreground text-sm">No active keys.</p>
            ) : (
              <ul className="divide-border divide-y">
                {load.keys.map(key => (
                  <li
                    key={key.id}
                    className="flex flex-wrap items-start justify-between gap-2 py-2"
                  >
                    <div className="min-w-0 space-y-1 text-sm break-words">
                      <p className="font-medium">
                        {key.name}{' '}
                        <span className="text-muted-foreground font-mono">…{key.last_four}</span>
                      </p>
                      <p className="text-muted-foreground">
                        {key.scope} · Expires {DATE.format(new Date(key.expires_at))}
                      </p>
                      {key.stops_at && (
                        <p className="text-muted-foreground">
                          Stops {DATE.format(new Date(key.stops_at))} unless kept
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {key.stops_at && (
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={pending}
                          onClick={() => void changeKey({ action: 'keep', id: key.id })}
                        >
                          Keep key
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={pending}
                        aria-label={`Revoke ${key.name}`}
                        onClick={() => setRevoke(key)}
                      >
                        Revoke
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {allowCreate && !secret && (
              <form onSubmit={create} className="flex flex-wrap items-end gap-3" key={endpoint}>
                <div className="space-y-1">
                  <Label htmlFor={`${fieldId}-name`}>Name</Label>
                  <Input id={`${fieldId}-name`} name="name" required maxLength={100} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${fieldId}-days`}>Expires in (days)</Label>
                  <Input
                    id={`${fieldId}-days`}
                    name="days"
                    type="number"
                    min={1}
                    max={365}
                    defaultValue={90}
                  />
                </div>
                <Button type="submit" disabled={pending}>
                  Create {credential}
                </Button>
              </form>
            )}
          </>
        )}
        {secret && (
          <div className="ph-no-capture border-border space-y-2 rounded-md border p-3">
            <Label htmlFor={`${fieldId}-secret`}>New {credential}</Label>
            <p className="text-muted-foreground text-sm">
              Copy this value now. You won’t be able to see it again.
            </p>
            <Input
              id={`${fieldId}-secret`}
              autoComplete="off"
              data-1p-ignore
              data-lpignore="true"
              readOnly
              value={secret}
              className="font-mono"
            />
            <div className="flex gap-2">
              <Button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(secret);
                    setCopied(true);
                  } catch {
                    setChangeState({
                      status: 'failed',
                      message: 'Couldn’t copy. Select and copy the value instead.',
                    });
                  }
                }}
              >
                {copied ? 'Copied' : `Copy ${credential}`}
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  setSecret(undefined);
                  setCopied(false);
                }}
              >
                Done
              </Button>
            </div>
          </div>
        )}
        {changeState.status === 'failed' && (
          <p role="alert" className="text-destructive text-sm">
            {changeState.message}
          </p>
        )}
        <AlertDialog
          open={revoke !== undefined}
          onOpenChange={open => {
            if (!open) setRevoke(undefined);
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Revoke {credential}?</AlertDialogTitle>
              <AlertDialogDescription>
                {revoke?.name} will stop working. This can’t be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  if (revoke) void changeKey({ action: 'revoke', id: revoke.id });
                  setRevoke(undefined);
                }}
              >
                Revoke {credential}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}
