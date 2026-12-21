'use client';

import { useState, type FormEvent } from 'react';
import { Mail } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

type BillingEmailFormProps = {
  currentEmail: string;
};

/**
 * Updates the account's Stripe billing email from inside the isolated app
 * shell. The shell session cookie is scoped to `/app-shell`, so the form posts
 * to the shell's own route and never leaves the shell.
 */
export function BillingEmailForm({ currentEmail }: BillingEmailFormProps) {
  const [email, setEmail] = useState(currentEmail);
  const [savedEmail, setSavedEmail] = useState(currentEmail);
  const [isLoading, setIsLoading] = useState(false);
  const [status, setStatus] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isLoading) return;
    const nextEmail = email.trim();
    if (!nextEmail) return;

    setIsLoading(true);
    setStatus(null);
    try {
      const response = await fetch('/app-shell/billing-email/update', {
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

      setSavedEmail(nextEmail);
      setEmail(nextEmail);
      setStatus({ kind: 'success', message: 'Billing email updated.' });
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'Could not update billing email. Try again.';
      setStatus({ kind: 'error', message });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <section className="space-y-4">
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        <Mail className="h-4 w-4" aria-hidden="true" />
        Current billing email:{' '}
        <span className="text-foreground font-mono break-all">{savedEmail}</span>
      </p>
      <form onSubmit={handleSubmit} className="grid gap-4">
        <div className="grid gap-2">
          <Label htmlFor="billing-email">New billing email</Label>
          <Input
            id="billing-email"
            type="email"
            autoComplete="email"
            placeholder="name@example.com"
            value={email}
            onChange={event => setEmail(event.target.value)}
            required
            aria-invalid={status?.kind === 'error' ? true : undefined}
            aria-describedby={status?.kind === 'error' ? 'billing-email-error' : undefined}
            className="pointer-coarse:min-h-11"
          />
          {status?.kind === 'error' ? (
            <p id="billing-email-error" role="alert" className="text-status-destructive text-sm">
              {status.message}
            </p>
          ) : null}
        </div>
        <div>
          <Button type="submit" disabled={isLoading} aria-busy={isLoading}>
            {isLoading ? 'Saving…' : 'Save billing email'}
          </Button>
        </div>
        {status?.kind === 'success' ? (
          <p role="status" className="text-status-success text-sm">
            {status.message}
          </p>
        ) : null}
      </form>
    </section>
  );
}
