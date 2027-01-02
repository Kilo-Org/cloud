'use client';

import { KeyRound, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { DEFAULT_PASSKEY_NAME } from '@kilocode/uts-contracts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Skeleton } from '@/components/ui/skeleton';
import { useTRPC } from '@/lib/trpc/utils';
import {
  PasskeyEnrollmentSteps,
  usePasskeyEnrollment,
} from '@/components/profile/PasskeyEnrollment';
import { accountQueryRetryDelay, retryTransientAccountQuery } from './account-query-retry';

export type PasskeySummary = {
  id: string;
  name: string | null;
  created_at: string;
  last_used_at: string | null;
  device_type: string | null;
  backed_up: boolean;
  // Optional: a list read from a server older than these fields still renders.
  authenticator_name?: string | null;
  storage_kind?: 'synced' | 'device_bound' | 'unknown';
};

/** The list row's date, in one deterministic format for every locale. */
export function formatPasskeyDate(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return '';
  return format(parsed, 'PP');
}

/** The user's own name, else the authenticator's, else the generic default. */
function passkeyLabel(passkey: PasskeySummary): string {
  return passkey.name?.trim() || passkey.authenticator_name || DEFAULT_PASSKEY_NAME;
}

const STORAGE_LABELS = { synced: 'Synced', device_bound: 'Device-bound', unknown: null };

/**
 * The row's second line: the authenticator when the label does not already name it, then where
 * the passkey lives, then when it was added.
 */
function passkeyDetails(passkey: PasskeySummary): string {
  const label = passkeyLabel(passkey);
  return [
    passkey.authenticator_name === label ? null : passkey.authenticator_name,
    STORAGE_LABELS[passkey.storage_kind ?? 'unknown'],
    `Added ${formatPasskeyDate(passkey.created_at)}`,
  ]
    .filter(part => part)
    .join(' · ');
}

/**
 * Passkeys for the signed-in user: the list, creation through the browser's
 * platform authenticator, rename and removal behind a confirmation.
 *
 * A failed request keeps whatever the list already showed — including a row
 * whose removal failed — and reports the failure inline beside a working retry.
 */
export function PasskeysCard({
  sessionRef = null,
  pathname = '/profile',
}: {
  /** The UTS browser session reference, or null on the NextAuth surface. */
  sessionRef?: string | null;
  pathname?: string;
}) {
  const trpc = useTRPC();
  const passkeysQuery = useQuery(
    trpc.user.getPasskeys.queryOptions(undefined, {
      trpc: { context: { skipBatch: true } },
      retry: retryTransientAccountQuery,
      retryDelay: accountQueryRetryDelay,
    })
  );

  // The credential API is a browser global, so support starts unknown (`null`)
  // and is only ever `true`/`false` after the client has read it. The unsupported
  // notice below waits for an explicit `false`, so a capable browser is never
  // briefly reported as unable to create passkeys.
  const [canCreatePasskeys, setCanCreatePasskeys] = useState<boolean | null>(null);
  useEffect(() => {
    setCanCreatePasskeys(browserSupportsWebAuthn());
  }, []);

  const enrollment = usePasskeyEnrollment(() => passkeysQuery.refetch());
  const [removeFailure, setRemoveFailure] = useState<string | null>(null);
  const [renameFailure, setRenameFailure] = useState<string | null>(null);
  const [renameTarget, setRenameTarget] = useState<PasskeySummary | null>(null);
  const [renameName, setRenameName] = useState('');
  const [removeTarget, setRemoveTarget] = useState<PasskeySummary | null>(null);

  // The dialogs are controlled and have no DialogTrigger, so Radix has no
  // trigger to restore focus to. Track the button that opened each dialog and
  // restore focus to it on close.
  const cardRef = useRef<HTMLDivElement | null>(null);
  const addButtonRef = useRef<HTMLButtonElement | null>(null);
  const addOpenerRef = useRef<HTMLElement | null>(null);
  const renameOpenerRef = useRef<HTMLElement | null>(null);
  const removeOpenerRef = useRef<HTMLElement | null>(null);
  const redirectRemoveToAddRef = useRef(false);

  const passkeys = passkeysQuery.data?.passkeys ?? [];

  const renameMutation = useMutation(
    trpc.user.renamePasskey.mutationOptions({
      onSuccess: async () => {
        setRenameTarget(null);
        setRenameFailure(null);
        await passkeysQuery.refetch();
      },
      onError: () => {
        // The row keeps its old name, and the dialog stays open for another try.
        setRenameFailure('Could not rename that passkey. Try again.');
      },
    })
  );

  const removeMutation = useMutation(
    trpc.user.deletePasskey.mutationOptions({
      onSuccess: async () => {
        // The removed row unmounts after the list refetches, so send focus to
        // the stable Add a passkey button instead of the row's Remove button.
        redirectRemoveToAddRef.current = true;
        setRemoveTarget(null);
        setRemoveFailure(null);
        await passkeysQuery.refetch();
      },
      onError: () => {
        // The row is still there, so the same control is a working retry.
        setRemoveTarget(null);
        setRemoveFailure('Could not remove that passkey. Try again.');
      },
    })
  );

  const addControl = canCreatePasskeys ? (
    <Button
      ref={addButtonRef}
      variant="outline"
      onClick={event => {
        addOpenerRef.current = event.currentTarget;
        enrollment.start();
      }}
      disabled={enrollment.phase.step !== 'idle'}
    >
      <Plus className="mr-2 h-4 w-4" />
      Add a passkey
    </Button>
  ) : null;

  return (
    <Card ref={cardRef} tabIndex={-1} className="w-full rounded-xl shadow-sm outline-none">
      <CardContent className="space-y-6 pt-6">
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4" />
            <span className="font-medium">Passkeys</span>
          </div>

          {passkeysQuery.isPending ? (
            // Sized like the rows it replaces, so loading→content does not move
            // anything around the card.
            <div
              className="space-y-2"
              role="status"
              aria-busy="true"
              aria-label="Loading your passkeys"
            >
              <Skeleton className="h-[62px] w-full rounded-lg" />
              <Skeleton className="h-[62px] w-full rounded-lg" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : passkeysQuery.isError && passkeysQuery.data === undefined ? (
            // The first load failed with nothing to keep on screen.
            <div className="space-y-3">
              <p role="alert" className="text-muted-foreground text-sm leading-relaxed">
                Could not load your passkeys. Try again.
              </p>
              <Button variant="outline" onClick={() => void passkeysQuery.refetch()}>
                Try again
              </Button>
            </div>
          ) : (
            <>
              {passkeysQuery.isError && (
                // A background refresh failed with a list already on screen.
                // Whatever was rendered stays, and the retry re-runs the same
                // request while the rows remain visible.
                <div className="space-y-3">
                  <p role="alert" className="text-muted-foreground text-sm leading-relaxed">
                    Could not load your passkeys. Try again.
                  </p>
                  <Button
                    variant="outline"
                    onClick={() => void passkeysQuery.refetch()}
                    disabled={passkeysQuery.isFetching}
                  >
                    {passkeysQuery.isFetching && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    Try again
                  </Button>
                </div>
              )}
              {passkeys.length === 0 ? (
                <div className="space-y-3">
                  <p className="text-muted-foreground text-sm">No passkeys yet</p>
                  {addControl}
                </div>
              ) : (
                <div className="space-y-2" role="list" aria-label="Your passkeys">
                  {passkeys.map(passkey => (
                    <div
                      key={passkey.id}
                      role="listitem"
                      className="flex items-center justify-between gap-3 rounded-lg border p-3"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium">{passkeyLabel(passkey)}</div>
                        <div className="text-muted-foreground text-sm">
                          {passkeyDetails(passkey)}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={removeMutation.isPending}
                          onClick={event => {
                            renameOpenerRef.current = event.currentTarget;
                            setRenameTarget(passkey);
                            setRenameName(passkey.name ?? '');
                            setRenameFailure(null);
                          }}
                        >
                          <Pencil className="mr-1 h-4 w-4" />
                          Rename
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={removeMutation.isPending}
                          onClick={event => {
                            removeOpenerRef.current = event.currentTarget;
                            redirectRemoveToAddRef.current = false;
                            setRemoveTarget(passkey);
                            setRemoveFailure(null);
                          }}
                        >
                          <Trash2 className="mr-1 h-4 w-4" />
                          Remove
                        </Button>
                      </div>
                    </div>
                  ))}
                  {addControl}
                </div>
              )}
            </>
          )}

          {canCreatePasskeys === false && !passkeysQuery.isPending && (
            <p role="alert" className="text-muted-foreground text-sm leading-relaxed">
              This browser cannot create passkeys.
            </p>
          )}

          {removeFailure && (
            <p role="alert" className="text-muted-foreground text-sm leading-relaxed">
              {removeFailure}
            </p>
          )}
        </div>
      </CardContent>

      <Dialog open={!!renameTarget} onOpenChange={open => !open && setRenameTarget(null)}>
        <DialogContent
          onCloseAutoFocus={event => {
            event.preventDefault();
            const opener = renameOpenerRef.current;
            renameOpenerRef.current = null;
            if (opener?.isConnected) opener.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Rename passkey</DialogTitle>
            <DialogDescription>
              Give this passkey a name you will recognise on this device.
            </DialogDescription>
          </DialogHeader>
          <Input
            aria-label="Passkey name"
            value={renameName}
            maxLength={64}
            placeholder="My laptop"
            onChange={event => setRenameName(event.target.value)}
          />
          {renameFailure && (
            <p role="alert" className="text-muted-foreground text-sm leading-relaxed">
              {renameFailure}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRenameTarget(null)}>
              Cancel
            </Button>
            <Button
              disabled={!renameName.trim() || renameMutation.isPending}
              onClick={() => {
                if (renameTarget) {
                  renameMutation.mutate({ id: renameTarget.id, name: renameName.trim() });
                }
              }}
            >
              {renameMutation.isPending ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={!!removeTarget}
        onOpenChange={open => {
          // Keep the dialog open while removal is pending so its close handler
          // can still redirect focus once the outcome is known.
          if (!open && removeMutation.isPending) return;
          if (!open) setRemoveTarget(null);
        }}
      >
        <DialogContent
          onCloseAutoFocus={event => {
            const redirectToAdd = redirectRemoveToAddRef.current;
            redirectRemoveToAddRef.current = false;
            const opener = redirectToAdd ? addButtonRef.current : removeOpenerRef.current;
            removeOpenerRef.current = null;
            const target =
              opener?.isConnected && !opener.hasAttribute('disabled') ? opener : cardRef.current;
            if (!target?.isConnected) return;
            event.preventDefault();
            target.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Remove passkey</DialogTitle>
            <DialogDescription>
              Are you sure you want to remove{' '}
              {removeTarget ? passkeyLabel(removeTarget) : 'this passkey'}? You will no longer be
              able to sign in with it.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={removeMutation.isPending}
              onClick={() => setRemoveTarget(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={removeMutation.isPending}
              onClick={() => {
                if (removeTarget) {
                  removeMutation.mutate({ id: removeTarget.id });
                }
              }}
            >
              {removeMutation.isPending ? 'Removing…' : 'Yes, remove passkey'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={enrollment.phase.step !== 'idle'}
        onOpenChange={open => !open && enrollment.cancel()}
      >
        <DialogContent
          onCloseAutoFocus={event => {
            event.preventDefault();
            const opener = addOpenerRef.current;
            addOpenerRef.current = null;
            if (opener?.isConnected) opener.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add a passkey</DialogTitle>
          </DialogHeader>
          <PasskeyEnrollmentSteps
            enrollment={enrollment}
            Description={DialogDescription}
            sessionRef={sessionRef}
            pathname={pathname}
          />
        </DialogContent>
      </Dialog>
    </Card>
  );
}
