'use client';

import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { useMutation } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { toast } from 'sonner';

export default function SignOutBrowserSessionsButton({ userId }: { userId: string }) {
  const [isDialogOpen, setDialogOpen] = useState(false);
  // One id per confirmation: retrying a failed publication repeats the same batch, while the
  // next distinct sign-out gets a new id and ends any session that appeared in between.
  const attemptId = useRef<string | undefined>(undefined);
  const trpc = useTRPC();

  const signOutBrowserSessionsMutation = useMutation(
    trpc.admin.users.signOutBrowserSessions.mutationOptions({
      onSuccess: () => {
        attemptId.current = undefined;
        toast.success('Browser sessions were successfully signed out!');
        setDialogOpen(false);
      },
    })
  );

  return (
    <Dialog
      open={isDialogOpen}
      onOpenChange={open => {
        // Closing or canceling ends this confirmation; reopening starts a fresh sign-out attempt
        // with a new operation id so any session created in between is also revoked.
        if (!open) attemptId.current = undefined;
        setDialogOpen(open);
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="outline">
          Sign out browser sessions
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Sign out browser sessions</DialogTitle>
          <DialogDescription>
            Are you sure that you want to sign out all browser sessions for this user? CLI, VS Code,
            JetBrains, and other API tokens will continue to work.
          </DialogDescription>
        </DialogHeader>

        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={signOutBrowserSessionsMutation.isPending}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              attemptId.current ??= crypto.randomUUID();
              signOutBrowserSessionsMutation.mutate({ userId, attemptId: attemptId.current });
            }}
            disabled={signOutBrowserSessionsMutation.isPending}
          >
            {signOutBrowserSessionsMutation.isPending
              ? 'Signing out...'
              : 'Sign Out Browser Sessions'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
