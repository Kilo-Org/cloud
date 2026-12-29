'use client';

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
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { useTRPC } from '@/lib/trpc/utils';
import { useMutation } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useBrowserSignOut } from '@/lib/auth/browser-sign-out';

export function ResetAPITokenDialog() {
  const trpc = useTRPC();
  const signOutBrowser = useBrowserSignOut();

  const resetAPIKeyMutation = useMutation(
    trpc.user.resetAPIKey.mutationOptions({
      onSuccess: async () => {
        toast.success(
          'All API tokens revoked and all sessions signed out. Redirecting to sign-in page...'
        );
        await signOutBrowser({ callbackUrl: '/users/sign_in' });
      },
      onError: async error => {
        // The session is already gone, typically because an earlier reset
        // committed but its response never arrived.
        if (error.data?.code === 'UNAUTHORIZED') {
          await signOutBrowser({ callbackUrl: '/users/sign_in' });
        }
      },
    })
  );

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" className="text-destructive hover:bg-destructive">
          <RotateCcw className="mr-2 h-4 w-4" />
          Reset API Token
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-[425px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-orange-600">
            <AlertTriangle className="h-5 w-5" />
            Reset all API tokens?
          </DialogTitle>
          <DialogDescription className="text-muted-foreground pt-3">
            <strong className="text-foreground">This action cannot be undone.</strong>
            <br />
            <br />
            Resetting API tokens immediately revokes all Personal Access Tokens (PATs), all
            unexpired legacy API keys (JWTs), and existing CLI, VS Code, JetBrains, and other API
            tokens. It also signs out every browser and mobile session, including this one, so you
            will need to sign in again. To revoke a single Personal Access Token without resetting
            all tokens or signing out, revoke it in the Personal access tokens section instead.
          </DialogDescription>
          {resetAPIKeyMutation.isError &&
            resetAPIKeyMutation.error.data?.code !== 'UNAUTHORIZED' && (
              <p className="text-destructive text-sm">
                The reset may not have completed. Reload the page and try again.
              </p>
            )}
        </DialogHeader>
        <DialogFooter className="gap-2 sm:gap-0">
          <DialogClose asChild>
            <Button
              variant="secondary"
              className="w-full sm:w-auto"
              disabled={resetAPIKeyMutation.isPending}
            >
              Cancel
            </Button>
          </DialogClose>
          <Button
            variant="destructive"
            className="w-full sm:w-auto"
            onClick={() => resetAPIKeyMutation.mutate()}
            disabled={resetAPIKeyMutation.isPending}
          >
            {resetAPIKeyMutation.isPending ? 'Resetting...' : 'Reset API Token'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
