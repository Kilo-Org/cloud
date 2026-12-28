'use client';

import { type FormEvent, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { updateBillingEmail } from './actions';

type BillingEmailPanelProps = Readonly<{
  initialEmail: string;
  canEdit: boolean;
}>;

/**
 * The billing email card inside the app shell. Save runs through a server
 * action that re-checks the live browser UTS session, so the panel never needs
 * a client credential or a redirect out of the shell.
 */
export function BillingEmailPanel({ initialEmail, canEdit }: BillingEmailPanelProps) {
  const [currentEmail, setCurrentEmail] = useState(initialEmail);
  const [email, setEmail] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isLoading) return;
    const nextEmail = email.trim();
    if (!nextEmail) {
      setErrorMessage('Enter a valid billing email address.');
      return;
    }

    setIsLoading(true);
    setErrorMessage(null);
    setSavedMessage(null);
    try {
      const result = await updateBillingEmail({ email: nextEmail });
      if (!result.ok) {
        setErrorMessage(result.error);
        return;
      }
      setCurrentEmail(result.email);
      setEmail('');
      setSavedMessage('Billing email updated.');
    } catch {
      setErrorMessage('Could not update billing email. Try again.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Billing notifications</CardTitle>
        <CardDescription>
          Invoices and billing notifications are sent to this email address.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1">
          <p className="text-muted-foreground text-sm">Current billing email</p>
          <p className="font-mono text-sm break-all">{currentEmail || 'No billing email set'}</p>
        </div>
        {canEdit ? (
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
                disabled={isLoading}
                aria-invalid={errorMessage ? true : undefined}
                aria-describedby={errorMessage ? 'billing-email-error' : undefined}
                className="pointer-coarse:min-h-11"
              />
              {errorMessage ? (
                <p
                  id="billing-email-error"
                  role="alert"
                  className="text-status-destructive text-sm"
                >
                  {errorMessage}
                </p>
              ) : null}
              {savedMessage ? (
                <p role="status" className="text-status-success text-sm">
                  {savedMessage}
                </p>
              ) : null}
            </div>
            <div className="flex justify-end">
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
        ) : (
          <p className="text-muted-foreground text-sm">
            This account has no Stripe billing profile, so the billing email is read-only.
          </p>
        )}
      </CardContent>
    </Card>
  );
}
