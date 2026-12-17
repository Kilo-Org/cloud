'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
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
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { UtsStepUpButton } from '@/components/admin/step-up/UtsStepUpButton';
import { useTRPC } from '@/lib/trpc/utils';
import { UTS_RECOVERY_OPERATION_CONFLICT_MESSAGE } from '@/lib/admin/uts-recovery-messages';
import { forgetOperationId, readOrMintOperationId } from './uts-recovery-operation-id';

const REASON_MAX = 500;
const STEP_UP_REQUIRED = 'uts_step_up_required';

export default function ClearUtsRecoveryButton({ userId }: { userId: string }) {
  const trpc = useTRPC();
  const router = useRouter();
  const [isDialogOpen, setDialogOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [operationId, setOperationId] = useState<string | null>(null);

  const clearMutation = useMutation(
    trpc.admin.utsRecovery.clear.mutationOptions({
      onSuccess: () => {
        forgetOperationId(window.localStorage, userId);
        toast.success('Sign-in quarantine cleared');
        setDialogOpen(false);
        router.refresh();
      },
      onError: error => {
        // UTS already committed a clear under this receipt id, so the retry needs a new one.
        if (error.message === UTS_RECOVERY_OPERATION_CONFLICT_MESSAGE) {
          forgetOperationId(window.localStorage, userId);
          setOperationId(readOrMintOperationId(window.localStorage, userId));
        }
      },
    })
  );

  const onOpenChange = (open: boolean) => {
    if (clearMutation.isPending) return;
    if (open) {
      setReason('');
      setOperationId(readOrMintOperationId(window.localStorage, userId));
      clearMutation.reset();
    }
    setDialogOpen(open);
  };

  const trimmedReason = reason.trim();
  const reasonValid = trimmedReason.length > 0 && trimmedReason.length <= REASON_MAX;
  const stepUpRequired = clearMutation.error?.message === STEP_UP_REQUIRED;

  return (
    <Dialog open={isDialogOpen} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button size="sm" variant="destructive">
          Clear sign-in quarantine
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Clear sign-in quarantine</DialogTitle>
          <DialogDescription>
            UTS blocks every sign-in for this account until the credential-recovery quarantine is
            cleared. Clear it only after you have confirmed the request comes from the account
            owner.
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-2">
          <Label htmlFor="uts-recovery-clear-reason">Reason</Label>
          <Textarea
            id="uts-recovery-clear-reason"
            value={reason}
            onChange={event => setReason(event.target.value)}
            maxLength={REASON_MAX}
            placeholder="Why the quarantine is safe to clear"
            disabled={clearMutation.isPending}
          />
          <p className="text-muted-foreground text-xs">
            {trimmedReason.length}/{REASON_MAX}
          </p>
        </div>

        {clearMutation.isError && (
          <div
            role="alert"
            className="border-destructive/50 bg-destructive/10 text-destructive grid gap-2 rounded-md border p-3 text-sm"
          >
            {stepUpRequired ? (
              <>
                <p>
                  Fresh passkey verification is required. Verify with your passkey or sign in again,
                  then retry.
                </p>
                <UtsStepUpButton />
              </>
            ) : (
              <p>{clearMutation.error.message}</p>
            )}
          </div>
        )}

        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={clearMutation.isPending}>
              Cancel
            </Button>
          </DialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              if (operationId !== null) {
                clearMutation.mutate({ userId, reason: trimmedReason, operationId });
              }
            }}
            disabled={!reasonValid || operationId === null || clearMutation.isPending}
          >
            {clearMutation.isPending
              ? 'Clearing…'
              : clearMutation.isError
                ? 'Retry clear'
                : 'Clear quarantine'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
