'use client';

import { type FormEvent, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { updateBillingEmail } from './actions';

type BillingEmailPanelProps = Readonly<{
  initialEmail: string;
}>;

/**
 * Shows the account's current billing email and lets the reader change it
 * through the shell server action. Everything stays on this shell page; no
 * link leaves it.
 */
export function BillingEmailPanel({ initialEmail }: BillingEmailPanelProps) {
  const [currentEmail, setCurrentEmail] = useState(initialEmail);
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    const nextEmail = email.trim();
    if (!nextEmail) {
      setError('Enter a billing email address.');
      return;
    }

    setPending(true);
    setError(null);
    setSaved(false);
    try {
      const result = await updateBillingEmail({ email: nextEmail });
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setCurrentEmail(result.email);
      setEmail('');
      setSaved(true);
    } catch {
      setError('Could not update billing email. Try again.');
    } finally {
      setPending(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Billing email</CardTitle>
        <CardDescription>
          Update the email address where you receive billing notifications and invoices. This
          updates your billing email in Stripe.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="space-y-1">
          <p className="type-label text-muted-foreground">Current billing email</p>
          <p className="type-body font-mono break-all">{currentEmail || 'No billing email set'}</p>
        </div>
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
              disabled={pending}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? 'billing-email-error' : undefined}
              className="pointer-coarse:min-h-11"
            />
            {error ? (
              <p id="billing-email-error" role="alert" className="text-status-destructive text-sm">
                {error}
              </p>
            ) : null}
            {saved ? (
              <p role="status" className="text-muted-foreground text-sm">
                Billing email updated.
              </p>
            ) : null}
          </div>
          <div>
            <Button
              type="submit"
              className="pointer-coarse:min-h-11"
              disabled={pending}
              aria-busy={pending}
            >
              {pending ? 'Saving…' : 'Save billing email'}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
