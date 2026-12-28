'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { toast } from 'sonner';
import { Mail } from 'lucide-react';

type ChangeBillingEmailDialogProps = {
  children: ReactNode;
  currentEmail?: string | null;
  onEmailUpdated?: (email: string) => void;
};

export function ChangeBillingEmailDialog({
  children,
  currentEmail,
  onEmailUpdated,
}: ChangeBillingEmailDialogProps) {
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleOpenChange = (nextOpen: boolean) => {
    if (isLoading) {
      return;
    }
    setOpen(nextOpen);
    setEmail('');
    setErrorMessage(null);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (isLoading) return;
    const nextEmail = email.trim();
    if (!nextEmail) return;

    setIsLoading(true);
    setErrorMessage(null);
    try {
      const response = await fetch('/api/billing/update-email', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ email: nextEmail }),
      });

      let data: { error?: string } = {};
      try {
        data = (await response.json()) as { error?: string };
      } catch {
        data = {};
      }

      if (!response.ok) {
        throw new Error(data.error || 'Could not update billing email. Try again.');
      }

      setOpen(false);
      setEmail('');
      setErrorMessage(null);
      setIsLoading(false);
      onEmailUpdated?.(nextEmail);
      toast.success('Billing email updated.');
    } catch (err) {
      const nextErrorMessage =
        err instanceof Error && err.message
          ? err.message
          : 'Could not update billing email. Try again.';
      setErrorMessage(nextErrorMessage);
      toast.error(nextErrorMessage);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>{children}</DialogTrigger>
      <DialogContent
        className="sm:max-w-[425px]"
        showCloseButton={!isLoading}
        onEscapeKeyDown={event => {
          if (isLoading) event.preventDefault();
        }}
        onPointerDownOutside={event => {
          if (isLoading) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Mail className="h-5 w-5" aria-hidden="true" />
            Change billing email
          </DialogTitle>
          <DialogDescription>
            Update the email address where you receive billing notifications and invoices. This will
            update your billing email in Stripe.
            {currentEmail && (
              <span className="text-foreground mt-2 block">
                Current billing email: <span className="font-mono break-all">{currentEmail}</span>
              </span>
            )}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="grid gap-4 py-4">
          <div className="grid gap-2">
            <Label htmlFor="billing-email">New billing email</Label>
            <Input
              id="billing-email"
              type="email"
              autoComplete="email"
              placeholder="name@example.com"
              value={email}
              onChange={e => setEmail(e.target.value)}
              required
              aria-invalid={errorMessage ? true : undefined}
              aria-describedby={errorMessage ? 'billing-email-error' : undefined}
              className="pointer-coarse:min-h-11"
            />
            {errorMessage && (
              <p id="billing-email-error" role="alert" className="text-status-destructive text-sm">
                {errorMessage}
              </p>
            )}
          </div>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="pointer-coarse:min-h-11"
              disabled={isLoading}
              onClick={() => handleOpenChange(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              className="pointer-coarse:min-h-11"
              disabled={isLoading}
              aria-busy={isLoading}
            >
              {isLoading ? 'Saving…' : 'Save billing email'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
