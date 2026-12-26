'use client';

import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { Globe, Laptop, Loader2, Smartphone, Terminal } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { toast } from 'sonner';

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
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import type { RootRouter } from '@/routers/root-router';
import { formatDate, formatRelativeTime } from '@/lib/admin-utils';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';
import { useTRPC } from '@/lib/trpc/utils';

type DeviceSession = inferRouterOutputs<RootRouter>['user']['listDeviceSessions'][number];

const KIND_ICONS: Record<DeviceSession['kind'], LucideIcon> = {
  app: Smartphone,
  cli: Terminal,
  browser: Globe,
  other: Laptop,
};

const KIND_DETAILS: Record<DeviceSession['kind'], string> = {
  app: 'App session',
  cli: 'CLI session',
  browser: 'Browser session',
  other: 'Device session',
};

/** The row title for a session the server classified from its recorded user agent. */
export function deviceSessionTitle(
  session: Pick<DeviceSession, 'kind' | 'platform' | 'clientName'>
): string {
  if (session.kind === 'app') {
    if (session.platform === 'ios') return 'Kilo app on iOS';
    if (session.platform === 'android') return 'Kilo app on Android';
    return 'Kilo app';
  }
  if (session.kind === 'cli') return 'Kilo CLI';
  if (session.kind === 'browser') return 'Browser';
  return session.clientName ?? 'Unknown device';
}

type SessionsPageContentProps = {
  /** The current browser, labelled on the server from the request's user agent. */
  currentBrowserLabel: string | null;
  currentUserId: string;
};

const ACCOUNT_CHANGED_MESSAGE = 'Your sign-in changed. Refresh the page to manage your sessions.';

function SessionIcon({ kind }: { kind: DeviceSession['kind'] }) {
  const Icon = KIND_ICONS[kind];
  return (
    <span className="bg-secondary text-muted-foreground flex size-9 shrink-0 items-center justify-center rounded-lg">
      <Icon className="size-4" />
    </span>
  );
}

export function SessionsPageContent({
  currentBrowserLabel,
  currentUserId,
}: SessionsPageContentProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const signOutBrowser = useBrowserSignOut();
  const sessionsOptions = trpc.user.listDeviceSessions.queryOptions(
    { expectedUserId: currentUserId },
    { staleTime: 0 }
  );
  const sessionsQuery = useQuery(sessionsOptions);
  const [signOutTarget, setSignOutTarget] = useState<DeviceSession | null>(null);
  const [isSigningOutBrowser, setIsSigningOutBrowser] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  const redirectFocusToContainerRef = useRef(false);

  const revokeSession = useMutation(
    trpc.user.revokeDeviceSessionById.mutationOptions({
      onSuccess: ({ revoked }, variables) => {
        // A result settles only the row it was started for, so a later confirmation stays open.
        if (signOutTarget?.id === variables.sessionId) {
          // A confirmed revocation unmounts the opener row once the refetch settles, so
          // send focus to the stable container rather than the doomed button. A no-op
          // leaves the row in place, so keep focus on the opener.
          redirectFocusToContainerRef.current = revoked;
        }
        setSignOutTarget(current => (current?.id === variables.sessionId ? null : current));
        void queryClient.invalidateQueries({ queryKey: sessionsOptions.queryKey });
        if (revoked) toast.success('Session signed out.');
        else toast.error('That session was not signed out. Check the session list.');
      },
      onError: (error, variables) => {
        if (error.data?.code === 'CONFLICT') {
          if (signOutTarget?.id === variables.sessionId) {
            redirectFocusToContainerRef.current = true;
          }
          setSignOutTarget(current => (current?.id === variables.sessionId ? null : current));
          void queryClient.invalidateQueries({ queryKey: sessionsOptions.queryKey });
          toast.error(ACCOUNT_CHANGED_MESSAGE);
          return;
        }
        toast.error('Could not sign out that session. Try again.');
      },
    })
  );
  const accountChanged =
    sessionsQuery.error?.data?.code === 'CONFLICT' ||
    revokeSession.error?.data?.code === 'CONFLICT';

  // The router marks the request's own session, which the page already shows as this browser.
  // Dropping it keeps one row per session and avoids revoking this browser through the device
  // endpoint.
  const otherSessions = (sessionsQuery.data ?? []).filter(session => !session.isCurrent);
  const trackedCount = otherSessions.length + 1;

  // Two sessions of the same kind share a title. An ordinal among equal titles keeps the row, its
  // control and its confirmation distinguishable even when their times are alike.
  const rowTitles = new Map<string, string>();
  const titleTotals = new Map<string, number>();
  for (const session of otherSessions) {
    const title = deviceSessionTitle(session);
    titleTotals.set(title, (titleTotals.get(title) ?? 0) + 1);
  }
  const titleOrdinals = new Map<string, number>();
  for (const session of otherSessions) {
    const title = deviceSessionTitle(session);
    if ((titleTotals.get(title) ?? 1) < 2) {
      rowTitles.set(session.id, title);
      continue;
    }
    const ordinal = (titleOrdinals.get(title) ?? 0) + 1;
    titleOrdinals.set(title, ordinal);
    rowTitles.set(session.id, `${title} (${ordinal})`);
  }
  const rowTitle = (session: DeviceSession) =>
    rowTitles.get(session.id) ?? deviceSessionTitle(session);

  const handleSignOutBrowser = async () => {
    try {
      await signOutBrowser({
        callbackUrl: '/users/sign_in',
        revokeAllBrowsers: false,
        expectedUserId: currentUserId,
        onStart: () => setIsSigningOutBrowser(true),
        onUnfinished: () => setIsSigningOutBrowser(false),
      });
    } catch {
      toast.error('Could not sign out this browser. Try again.');
    }
  };

  return (
    <div ref={contentRef} tabIndex={-1} className="space-y-6 outline-none">
      <Card>
        <CardHeader>
          <CardTitle>This browser and older app sign-ins</CardTitle>
          {sessionsQuery.isPending || sessionsQuery.isError || accountChanged ? (
            <Skeleton className="h-4 w-56" />
          ) : (
            <p className="type-body text-muted-foreground">
              {trackedCount} tracked {trackedCount === 1 ? 'session' : 'sessions'} · ordered by last
              activity
            </p>
          )}
        </CardHeader>
        <CardContent className="overflow-x-auto p-0">
          <Table className="min-w-[36rem] [&_td]:px-6 [&_th]:px-6">
            <TableHeader>
              <TableRow>
                <TableHead>Session</TableHead>
                <TableHead>Signed in</TableHead>
                <TableHead>Last seen</TableHead>
                <TableHead className="relative">
                  {/* The sr-only span is absolutely positioned: its cell is the positioned
                      ancestor that keeps it inside the table's local scroller, so it cannot
                      widen the page at a narrow viewport. */}
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow>
                <TableCell>
                  <div className="flex items-center gap-3">
                    <SessionIcon kind="browser" />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">This browser</span>
                        <Badge variant="new">Current session</Badge>
                      </div>
                      <p className="text-muted-foreground">
                        {currentBrowserLabel ?? 'Browser'} · Current session
                      </p>
                    </div>
                  </div>
                </TableCell>
                <TableCell className="text-muted-foreground">—</TableCell>
                <TableCell className="text-muted-foreground">Now</TableCell>
                <TableCell className="text-right">
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label="Sign out this browser"
                    disabled={isSigningOutBrowser}
                    onClick={() => void handleSignOutBrowser()}
                  >
                    Sign out
                  </Button>
                </TableCell>
              </TableRow>

              {sessionsQuery.isPending ? (
                [0, 1].map(index => (
                  <TableRow key={index}>
                    <TableCell>
                      <div className="flex items-center gap-3">
                        <Skeleton className="size-9 rounded-lg" />
                        <div className="space-y-1.5">
                          <Skeleton className="h-4 w-32" />
                          <Skeleton className="h-3.5 w-24" />
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-20" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="h-4 w-20" />
                    </TableCell>
                    <TableCell>
                      <Skeleton className="ml-auto h-8 w-16" />
                    </TableCell>
                  </TableRow>
                ))
              ) : accountChanged ? (
                <TableRow>
                  <TableCell colSpan={4} className="text-muted-foreground py-8 text-center">
                    {ACCOUNT_CHANGED_MESSAGE}
                  </TableCell>
                </TableRow>
              ) : sessionsQuery.isError ? (
                <TableRow>
                  <TableCell colSpan={4} className="py-8 text-center">
                    <p className="text-muted-foreground">Could not load your tracked sessions.</p>
                    <Button
                      variant="outline"
                      size="sm"
                      className="mt-3"
                      onClick={() => void sessionsQuery.refetch()}
                    >
                      Try again
                    </Button>
                  </TableCell>
                </TableRow>
              ) : otherSessions.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4} className="text-muted-foreground py-6 text-center">
                    No other tracked sessions
                  </TableCell>
                </TableRow>
              ) : (
                otherSessions.map(session => (
                  <TableRow key={session.id}>
                    <TableCell>
                      <div className="flex items-center gap-3">
                        <SessionIcon kind={session.kind} />
                        <div className="min-w-0">
                          <p className="font-medium">{rowTitle(session)}</p>
                          <p className="text-muted-foreground">{KIND_DETAILS[session.kind]}</p>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell
                      className="text-muted-foreground"
                      title={formatDate(session.created_at)}
                    >
                      {formatRelativeTime(session.created_at)}
                    </TableCell>
                    <TableCell
                      className="text-muted-foreground"
                      title={formatDate(session.last_seen_at)}
                    >
                      {formatRelativeTime(session.last_seen_at)}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Sign out ${rowTitle(session)}, last seen ${formatDate(session.last_seen_at)}`}
                        onClick={event => {
                          openerRef.current = event.currentTarget;
                          redirectFocusToContainerRef.current = false;
                          setSignOutTarget(session);
                        }}
                      >
                        Sign out
                      </Button>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
        <CardFooter className="text-muted-foreground border-t border-border p-6">
          This list includes this browser and apps that use the older sign-in method. Other browsers
          are not shown.
        </CardFooter>
      </Card>

      <AlertDialog
        open={signOutTarget !== null && !accountChanged}
        onOpenChange={open => {
          // Escape and an outside click must not drop the confirmation while its request runs:
          // the result would look like another row's. The request keeps this target until it
          // settles.
          if (!open && !revokeSession.isPending) setSignOutTarget(null);
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={event => {
            // Controlled dialog with no AlertDialogTrigger: Radix can't restore focus
            // on its own. A confirmed revocation or account change may remove the
            // opener row, so send focus to the stable container in that case.
            // Otherwise (Cancel, Escape, outside click, or no-op) restore the opener.
            event.preventDefault();
            const opener = openerRef.current;
            if (redirectFocusToContainerRef.current || !opener || !opener.isConnected) {
              contentRef.current?.focus();
            } else {
              opener.focus();
            }
            openerRef.current = null;
            redirectFocusToContainerRef.current = false;
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Sign out this session?</AlertDialogTitle>
            <AlertDialogDescription>
              {signOutTarget
                ? `${rowTitle(signOutTarget)}, last seen ${formatDate(signOutTarget.last_seen_at)}, is removed from this list. To use Kilo on that device again, sign in there.`
                : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revokeSession.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={revokeSession.isPending}
              aria-busy={revokeSession.isPending ? true : undefined}
              onClick={() => {
                if (signOutTarget && !accountChanged) {
                  revokeSession.mutate({
                    sessionId: signOutTarget.id,
                    expectedUserId: currentUserId,
                  });
                }
              }}
            >
              {revokeSession.isPending ? <Loader2 className="animate-spin" /> : null}
              <span aria-hidden={revokeSession.isPending ? true : undefined}>Sign out</span>
              {revokeSession.isPending ? <span className="sr-only">Signing out…</span> : null}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
