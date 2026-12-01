'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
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
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import {
  CREDENTIAL_SESSION_HEADER,
  CreateCredentialSchema,
  CredentialErrorSchema,
  CredentialListSchema,
  CredentialSecretSchema,
  type CredentialRow,
} from '@kilocode/web-shared/lib/uts-bff/credential-wire';

type Load =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'stale' | 'sign_in' }
  | { status: 'ready'; keys: CredentialRow[] };

type ChangeState =
  | { status: 'idle' | 'pending' | 'reauth' }
  | { status: 'failed'; message: string };

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

async function credentialRefusal(response: Response) {
  if (response.status !== 401) return undefined;
  return CredentialErrorSchema.safeParse(await response.json().catch(() => null)).data?.error;
}

/**
 * Where a card sign-in goes: reauth keeps its independent start route, while a fresh setup goes
 * through the server-bound selector so only an assigned browser is launched.
 */
export function credentialSignInPath(
  reauth: boolean,
  sessionRef: string | null,
  pathname: string,
  freshSetupPath = '/api/auth/uts/start'
): string {
  const params = new URLSearchParams({ callbackPath: pathname });
  if (reauth && sessionRef !== null) {
    params.set('reauth', sessionRef);
    return `/api/auth/uts/start?${params}`;
  }
  return `${freshSetupPath}?${params}`;
}

export function AccountCredentialsCard({
  orgId,
  allowCreate,
  sessionRef,
  canSignIn,
  utsSetupAllowed = true,
  freshSetupPath = '/api/auth/uts/start',
}: {
  orgId?: string;
  allowCreate: boolean;
  sessionRef: string | null;
  canSignIn: boolean;
  /** False when the cohort has not selected this browser for a fresh UTS setup. */
  utsSetupAllowed?: boolean;
  /** The fresh setup link: the original direct start while no cohort stage is on. */
  freshSetupPath?: string;
}) {
  const organization = orgId !== undefined;
  const fieldId = useId();
  const endpoint = organization ? `/api/organizations/${orgId}/bot-keys` : '/api/account/pats';
  const title = organization ? 'Organization bot keys' : 'Personal access tokens';
  const credential = organization ? 'bot key' : 'token';
  const queryClient = useQueryClient();
  const [retired, setRetired] = useState(false);
  const [changeState, setChangeState] = useState<ChangeState>({ status: 'idle' });
  const [secret, setSecret] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [revoke, setRevoke] = useState<CredentialRow>();
  const lifetime = useRef<AbortController | null>(null);
  const busy = useRef(false);
  const restoreCreateFocus = useRef(false);
  const focusCreate = useCallback((field: HTMLInputElement | null) => {
    if (field && restoreCreateFocus.current) {
      restoreCreateFocus.current = false;
      field.focus();
    }
  }, []);
  const focusCopy = useCallback((button: HTMLButtonElement | null) => {
    button?.focus();
  }, []);

  // Cache only redacted list metadata, scoped to this mounted card. The create result lives only
  // in component state so React Query never retains a disclosed credential.
  const queryKey = useMemo(
    () => ['uts-account-credentials', endpoint, sessionRef, fieldId],
    [endpoint, sessionRef, fieldId]
  );
  const retire = useCallback(() => {
    lifetime.current?.abort();
    queryClient.removeQueries({ queryKey, exact: true });
    restoreCreateFocus.current = false;
    setSecret(undefined);
    setCopied(false);
    setRevoke(undefined);
    setChangeState({ status: 'idle' });
    setRetired(true);
  }, [queryClient, queryKey]);
  const keys = useQuery({
    queryKey,
    enabled: !retired && sessionRef !== null,
    gcTime: 0,
    retry: false,
    queryFn: async ({
      signal,
    }): Promise<{ status: 'stale' } | Extract<Load, { status: 'ready' }>> => {
      if (sessionRef === null) return { status: 'stale' };
      const response = await fetch(endpoint, {
        headers: { [CREDENTIAL_SESSION_HEADER]: sessionRef },
        cache: 'no-store',
        signal,
      });
      if ((await credentialRefusal(response)) === 'uts_session_stale') {
        signal.throwIfAborted();
        retire();
        return { status: 'stale' };
      }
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
    ? { status: 'stale' }
    : sessionRef === null
      ? { status: 'sign_in' }
      : keys.isError
        ? { status: 'failed', message: keys.error.message }
        : (keys.data ?? { status: 'loading' });
  const pending = changeState.status === 'pending';

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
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
  }, [retire]);

  async function changeKey(
    change: { action: 'create'; input: FormData } | { action: 'revoke' | 'keep'; id: string }
  ) {
    const signal = lifetime.current?.signal;
    if (sessionRef === null || !signal || signal.aborted || busy.current) return;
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
        headers: {
          [CREDENTIAL_SESSION_HEADER]: sessionRef,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body,
        cache: 'no-store',
        signal,
      });
      const refusal = await credentialRefusal(response);
      signal.throwIfAborted();
      if (refusal === 'uts_session_stale') {
        retire();
        return;
      }
      if (refusal === 'insufficient_user_authentication') {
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

  function startSignIn(reauth: boolean) {
    location.assign(credentialSignInPath(reauth, sessionRef, location.pathname, freshSetupPath));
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
        {load.status === 'stale' && (
          <div className="space-y-2">
            <p role="status">
              Your sign-in has changed. Reload to manage keys for the current account.
            </p>
            <Button className="min-h-11" variant="outline" onClick={() => location.reload()}>
              Reload account page
            </Button>
          </div>
        )}
        {(load.status === 'sign_in' ||
          (load.status === 'ready' && changeState.status === 'reauth')) && (
          <div className="space-y-2">
            <p role="status">
              {canSignIn && (changeState.status === 'reauth' || utsSetupAllowed)
                ? changeState.status === 'reauth'
                  ? 'Sign in again before continuing.'
                  : 'Sign in with Kilo to manage these keys.'
                : 'A new sign-in is unavailable. Your current session has not ended.'}
            </p>
            {canSignIn && (changeState.status === 'reauth' || utsSetupAllowed) && (
              <Button
                className="min-h-11"
                variant="outline"
                onClick={() => startSignIn(changeState.status === 'reauth')}
              >
                {changeState.status === 'reauth' ? 'Sign in again' : 'Sign in with Kilo'}
              </Button>
            )}
          </div>
        )}
        {load.status === 'failed' && (
          <Button className="min-h-11" variant="outline" onClick={() => void keys.refetch()}>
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
                      {organization && (
                        <p className="text-muted-foreground">
                          {key.last_used_at
                            ? `Last used ${DATE.format(new Date(key.last_used_at))}`
                            : 'Never used'}
                        </p>
                      )}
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
                          className="min-h-11"
                          disabled={pending}
                          onClick={() => void changeKey({ action: 'keep', id: key.id })}
                        >
                          Keep key
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        className="min-h-11"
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
                  <Input
                    id={`${fieldId}-name`}
                    ref={focusCreate}
                    name="name"
                    required
                    maxLength={100}
                  />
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
                <Button className="min-h-11" type="submit" disabled={pending}>
                  Create {credential}
                </Button>
              </form>
            )}
          </>
        )}
        {load.status !== 'stale' && secret && (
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
                ref={focusCopy}
                className="min-h-11"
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
                className="min-h-11"
                variant="outline"
                onClick={() => {
                  restoreCreateFocus.current = true;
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
          open={load.status === 'ready' && revoke !== undefined}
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
              <AlertDialogCancel className="min-h-11">Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="min-h-11"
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
