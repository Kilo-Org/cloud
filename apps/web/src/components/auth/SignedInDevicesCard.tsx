'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatDistanceToNow } from 'date-fns';
import { AlertTriangle, Laptop, LogOut } from 'lucide-react';
import { DeviceListSchema, firstPartyClient, type DeviceGrant } from '@kilocode/uts-contracts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
import { credentialSignInPath } from '@/components/auth/AccountCredentialsCard';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import {
  CREDENTIAL_SESSION_HEADER,
  CredentialErrorSchema,
} from '@kilocode/web-shared/lib/uts-bff/credential-wire';

type DevicesLoad =
  | { status: 'sign_in' }
  | { status: 'loading' }
  | { status: 'empty' }
  | { status: 'ready'; devices: DeviceGrant[] }
  | { status: 'retryable'; message: string }
  | { status: 'failed'; message: string }
  | { status: 'stale' };

type DisconnectState =
  | { status: 'idle' }
  | { status: 'confirming'; device: DeviceGrant }
  | { status: 'pending'; sid: string }
  | { status: 'failed'; sid: string; message: string; retryable: boolean };

type OrganizationName = { id: string; name: string };

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });

function formatSignedInDate(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000);
  return Number.isNaN(date.getTime()) ? 'unknown date' : DATE.format(date);
}

function formatLastUsed(epochSeconds: number): string {
  const date = new Date(epochSeconds * 1000);
  return Number.isNaN(date.getTime())
    ? 'unknown time'
    : formatDistanceToNow(date, { addSuffix: true });
}

async function sessionRefusal(response: Response): Promise<string | undefined> {
  if (response.status !== 401) return undefined;
  return CredentialErrorSchema.safeParse(await response.json().catch(() => null)).data?.error;
}

function clientDisplayName(clientId: string): string {
  return firstPartyClient(clientId)?.name ?? clientId;
}
export function SignedInDevicesCard({
  sessionRef,
  canSignIn,
  freshSetupPath = '/api/auth/uts/start',
  organizations = [],
}: {
  sessionRef: string | null;
  canSignIn: boolean;
  freshSetupPath?: string;
  organizations?: readonly OrganizationName[];
}) {
  const instanceId = useId();
  const queryClient = useQueryClient();
  const [retired, setRetired] = useState(false);
  const [disconnect, setDisconnect] = useState<DisconnectState>({ status: 'idle' });
  const lifetime = useRef<AbortController | null>(null);
  const busy = useRef(false);

  const orgNames = useMemo(
    () => new Map(organizations.map(org => [org.id, org.name])),
    [organizations]
  );

  const queryKey = useMemo(
    () => ['uts-signed-in-devices', sessionRef, instanceId],
    [sessionRef, instanceId]
  );

  const retire = useCallback(() => {
    lifetime.current?.abort();
    queryClient.removeQueries({ queryKey, exact: true });
    busy.current = false;
    setDisconnect({ status: 'idle' });
    setRetired(true);
  }, [queryClient, queryKey]);

  const query = useQuery({
    queryKey,
    enabled: !retired && sessionRef !== null,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }): Promise<DevicesLoad> => {
      if (sessionRef === null) return { status: 'stale' };
      let response: Response;
      try {
        response = await fetch('/api/account/devices', {
          headers: { [CREDENTIAL_SESSION_HEADER]: sessionRef },
          cache: 'no-store',
          signal,
        });
      } catch (error) {
        if (signal.aborted) throw error;
        return { status: 'retryable', message: 'Couldn’t load signed-in apps. Try again.' };
      }
      if ((await sessionRefusal(response)) === 'uts_session_stale') {
        signal.throwIfAborted();
        retire();
        return { status: 'stale' };
      }
      if (response.status === 429 || response.status === 503) {
        return {
          status: 'retryable',
          message: 'Signed-in apps are temporarily unavailable. Try again.',
        };
      }
      if (!response.ok) {
        return {
          status: 'failed',
          message:
            response.status === 403
              ? 'You don’t have permission to view signed-in apps. Reload this page or sign in again.'
              : 'Couldn’t load signed-in apps. Reload this page or sign in again.',
        };
      }
      const parsed = DeviceListSchema.safeParse(await response.json().catch(() => null));
      if (!parsed.success) {
        return {
          status: 'failed',
          message: 'Received an unexpected device list. Reload this page or sign in again.',
        };
      }
      return parsed.data.devices.length === 0
        ? { status: 'empty' }
        : { status: 'ready', devices: parsed.data.devices };
    },
  });

  const load: DevicesLoad = retired
    ? { status: 'stale' }
    : sessionRef === null
      ? { status: 'sign_in' }
      : query.isError
        ? { status: 'retryable', message: 'Couldn’t load signed-in apps. Try again.' }
        : (query.data ?? { status: 'loading' });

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

  async function runDisconnect(sid: string) {
    if (busy.current || sessionRef === null) return;
    busy.current = true;
    setDisconnect({ status: 'pending', sid });
    const signal = lifetime.current?.signal;
    try {
      const response = await fetch(`/api/account/devices/${encodeURIComponent(sid)}`, {
        method: 'DELETE',
        headers: { [CREDENTIAL_SESSION_HEADER]: sessionRef },
        cache: 'no-store',
        signal,
      });
      if (signal?.aborted) return;
      if ((await sessionRefusal(response)) === 'uts_session_stale') {
        if (signal?.aborted) return;
        retire();
        return;
      }
      if (response.status === 204) {
        await query.refetch();
        if (!signal?.aborted) setDisconnect({ status: 'idle' });
        return;
      }
      if (response.status === 429 || response.status === 503) {
        setDisconnect({
          status: 'failed',
          sid,
          message: 'Couldn’t disconnect this sign-in right now. Try again.',
          retryable: true,
        });
        return;
      }
      setDisconnect({
        status: 'failed',
        sid,
        message: 'Couldn’t disconnect this sign-in. Reload the page and check the list.',
        retryable: false,
      });
    } catch {
      if (signal?.aborted) return;
      setDisconnect({
        status: 'failed',
        sid,
        message: 'Couldn’t reach Kilo to disconnect this sign-in. Try again.',
        retryable: true,
      });
    } finally {
      busy.current = false;
    }
  }

  const pathname =
    typeof window === 'undefined' ? '/profile' : (window.location?.pathname ?? '/profile');
  const signInHref = credentialSignInPath(false, sessionRef, pathname, freshSetupPath);
  const pending = disconnect.status === 'pending';
  const orphanDisconnectFailure =
    disconnect.status === 'failed' &&
    (load.status !== 'ready' || !load.devices.some(d => d.sid === disconnect.sid))
      ? disconnect
      : null;
  const blockNewDisconnect = pending || (disconnect.status === 'failed' && disconnect.retryable);
  return (
    <Card className="w-full text-left">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Laptop className="h-5 w-5" />
          Signed-in apps and devices
        </CardTitle>
        <CardDescription>
          Apps and devices signed in to your Kilo account. Each app can hold up to 30 active
          sign-ins; disconnect one you no longer use.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {load.status === 'sign_in' && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-4">
            <p role="status" className="text-muted-foreground text-sm">
              {canSignIn
                ? 'Sign in with Kilo to view and disconnect signed-in apps and devices.'
                : 'A new sign-in is unavailable. Your current session has not ended.'}
            </p>
            {canSignIn && (
              <Button asChild size="sm" variant="outline">
                <a href={signInHref}>Sign in with Kilo</a>
              </Button>
            )}
          </div>
        )}

        {load.status === 'stale' && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-4">
            <p role="status" className="text-muted-foreground text-sm">
              Your session changed. Reload this page to view signed-in apps and devices.
            </p>
            <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
              Reload account page
            </Button>
          </div>
        )}

        {load.status === 'loading' && (
          <p role="status" className="text-muted-foreground text-sm">
            Loading signed-in apps and devices…
          </p>
        )}

        {load.status === 'empty' && (
          <p role="status" className="text-muted-foreground text-sm">
            No apps or devices are signed in.
          </p>
        )}

        {load.status === 'retryable' && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-4">
            <p role="alert" className="text-destructive flex items-center gap-2 text-sm">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {load.message}
            </p>
            <Button size="sm" variant="outline" onClick={() => void query.refetch()}>
              Try again
            </Button>
          </div>
        )}

        {load.status === 'failed' && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-4">
            <p role="alert" className="text-destructive flex items-center gap-2 text-sm">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {load.message}
            </p>
            <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
              Reload account page
            </Button>
          </div>
        )}

        {orphanDisconnectFailure && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-4">
            <p role="alert" className="text-destructive flex items-center gap-2 text-sm">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              {orphanDisconnectFailure.message}
            </p>
            {orphanDisconnectFailure.retryable && (
              <Button
                size="sm"
                variant="outline"
                disabled={pending}
                onClick={() => void runDisconnect(orphanDisconnectFailure.sid)}
              >
                Try again
              </Button>
            )}
          </div>
        )}

        {load.status === 'ready' && (
          <ul className="divide-y rounded-md border">
            {load.devices.map(device => {
              const isRowPending = disconnect.status === 'pending' && disconnect.sid === device.sid;
              const rowFailure =
                disconnect.status === 'failed' && disconnect.sid === device.sid ? disconnect : null;
              const orgLabel =
                device.org === null ? 'Personal' : (orgNames.get(device.org) ?? 'Organization');
              return (
                <li key={device.sid} className="space-y-2 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{clientDisplayName(device.client_id)}</span>
                        <Badge variant="secondary">{orgLabel}</Badge>
                        <Badge variant="outline">{device.platform}</Badge>
                      </div>
                      <p className="text-foreground break-all text-sm">{device.device_label}</p>
                      <p className="text-muted-foreground text-xs">
                        Signed in {formatSignedInDate(device.signed_in_at)} · Last used{' '}
                        {formatLastUsed(device.last_used_at)}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={blockNewDisconnect}
                      aria-label={`${isRowPending ? 'Disconnecting' : 'Disconnect'} ${clientDisplayName(device.client_id)} ${device.device_label}`}
                      onClick={() => setDisconnect({ status: 'confirming', device })}
                    >
                      <LogOut className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                      {isRowPending ? 'Disconnecting…' : 'Disconnect'}
                    </Button>
                  </div>
                  {rowFailure && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <p role="alert" className="text-destructive text-xs">
                        {rowFailure.message}
                      </p>
                      {rowFailure.retryable && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={pending}
                          onClick={() => void runDisconnect(device.sid)}
                        >
                          Try again
                        </Button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        <AlertDialog
          open={disconnect.status === 'confirming'}
          onOpenChange={open => {
            if (!open && disconnect.status === 'confirming') {
              setDisconnect({ status: 'idle' });
            }
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Disconnect sign-in?</AlertDialogTitle>
              <AlertDialogDescription>
                {disconnect.status === 'confirming'
                  ? `Disconnect ${clientDisplayName(disconnect.device.client_id)} (${disconnect.device.device_label})? That app will stop accessing your Kilo account until it signs in again.`
                  : ''}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => {
                  if (disconnect.status === 'confirming') {
                    void runDisconnect(disconnect.device.sid);
                  }
                }}
              >
                Disconnect
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}
