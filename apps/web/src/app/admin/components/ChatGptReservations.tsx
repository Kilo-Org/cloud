'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { z } from 'zod';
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
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { useTRPC } from '@/lib/trpc/utils';

export function ChatGptReservations() {
  const trpc = useTRPC();
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const lookup = useMutation(
    trpc.admin.chatGptReservations.lookup.mutationOptions({ gcTime: 0, retry: false })
  );
  const release = useMutation(
    trpc.admin.chatGptReservations.release.mutationOptions({
      gcTime: 0,
      retry: false,
      onSuccess: () => {
        setConfirming(false);
        lookup.reset();
      },
      onError: error => {
        if (error.data?.code === 'NOT_FOUND') {
          setConfirming(false);
          lookup.reset();
        }
      },
    })
  );
  const reservation = lookup.data;

  return (
    <div className="flex w-full min-w-0 max-w-3xl flex-col gap-6">
      <p id="reservation-help" className="text-muted-foreground text-sm">
        To prevent account pooling, Kilo reserves a ChatGPT identity when it is unlinked or its
        account is deleted. Only the account it was unlinked from can link it again. Copy{' '}
        <code>reservationId</code> from an{' '}
        <code className="break-all">auth.chatgpt_reservation_enforced</code> log entry.
      </p>
      <form
        className="space-y-2"
        onSubmit={event => {
          event.preventDefault();
          if (lookup.isPending || release.isPending) return;
          const input = z.uuid().safeParse(value.trim());
          setInvalid(!input.success);
          release.reset();
          if (input.success) lookup.mutate({ reservationId: input.data });
        }}
      >
        <Label htmlFor="reservation-id">Reservation ID</Label>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            id="reservation-id"
            className="min-w-0 font-mono"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            aria-invalid={invalid}
            aria-describedby={invalid ? 'reservation-error' : 'reservation-help'}
            value={value}
            disabled={release.isPending}
            onChange={event => {
              setValue(event.target.value);
              setInvalid(false);
              lookup.reset();
              release.reset();
            }}
          />
          <Button type="submit" disabled={lookup.isPending || release.isPending || !value.trim()}>
            {lookup.isPending ? 'Looking up…' : 'Look up'}
          </Button>
        </div>
        {invalid && (
          <p id="reservation-error" role="alert" className="text-destructive text-sm">
            Enter the full reservation UUID from the log.
          </p>
        )}
      </form>
      <div aria-live="polite" className="text-sm">
        {lookup.isError && <p className="text-destructive">Lookup failed. Try again.</p>}
        {(reservation === null || release.error?.data?.code === 'NOT_FOUND') && (
          <p>No active reservation found for this ID.</p>
        )}
        {release.isSuccess && <p>Reservation released. The ChatGPT identity can be used again.</p>}
        {reservation && (
          <Card>
            <CardHeader>
              <CardTitle>Active ChatGPT reservation</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <p className="font-mono break-all">{reservation.reservationId}</p>
              <p>
                Reserved on{' '}
                <time dateTime={reservation.createdAt}>
                  {new Date(reservation.createdAt).toLocaleString()}
                </time>
              </p>
              <AlertDialog
                open={confirming}
                onOpenChange={open => {
                  if (!release.isPending) {
                    release.reset();
                    setConfirming(open);
                  }
                }}
              >
                <AlertDialogTrigger asChild>
                  <Button variant="destructive" size="sm">
                    Release reservation
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Release ChatGPT reservation?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Releasing{' '}
                      <span className="font-mono break-all">{reservation.reservationId}</span> lets
                      this ChatGPT identity sign up or link to another Kilo account. This cannot be
                      undone.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  {release.isError && (
                    <p role="alert" className="text-destructive text-sm">
                      Release failed. Check the reservation and try again.
                    </p>
                  )}
                  <AlertDialogFooter>
                    <AlertDialogCancel disabled={release.isPending}>Cancel</AlertDialogCancel>
                    <AlertDialogAction
                      variant="destructive"
                      disabled={release.isPending}
                      onClick={() => release.mutate({ reservationId: reservation.reservationId })}
                    >
                      {release.isPending ? 'Releasing…' : 'Release reservation'}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
