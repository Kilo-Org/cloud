'use client';

import { Mail } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { updateBillingEmail } from './actions';

type BillingEmailPanelProps = Readonly<{ initialEmail: string }>;

/**
 * Billing email editor inside the shell. Writes go through the server action,
 * which reads the shell session cookie as the only identity and updates the
 * caller's Stripe customer; no purchase or subscription surface is exposed.
 */
export function BillingEmailPanel({ initialEmail }: BillingEmailPanelProps) {
  const [currentEmail, setCurrentEmail] = useState(initialEmail);
  const [email, setEmail] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isSaving) return;

    setIsSaving(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const result = await updateBillingEmail({ email });
      if (!result.ok) {
        setErrorMessage(result.error);
        return;
      }
      setCurrentEmail(result.email);
      setEmail('');
      setSuccessMessage('Billing email updated.');
    } catch {
      setErrorMessage('Could not update billing email. Try again.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Mail className="h-5 w-5" aria-hidden="true" />
          Billing email
        </CardTitle>
        <CardDescription>
          Update the email address where you receive billing notifications and invoices.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <p className="text-muted-foreground text-sm">Current billing email</p>
          <p className="font-mono text-sm break-all">{currentEmail || 'No billing email set'}</p>
        </div>
        <form onSubmit={handleSubmit} className="grid gap-3">
          <div className="grid gap-2">
            <Label htmlFor="app-shell-billing-email">New billing email</Label>
            <Input
              id="app-shell-billing-email"
              type="email"
              autoComplete="email"
              placeholder="name@example.com"
              value={email}
              onChange={event => setEmail(event.target.value)}
              required
              maxLength={254}
              aria-invalid={errorMessage ? true : undefined}
              aria-describedby={errorMessage ? 'app-shell-billing-email-error' : undefined}
              className="pointer-coarse:min-h-11"
            />
            {errorMessage ? (
              <p
                id="app-shell-billing-email-error"
                role="alert"
                className="text-status-destructive text-sm"
              >
                {errorMessage}
              </p>
            ) : null}
          </div>
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <Button
              type="submit"
              disabled={isSaving}
              aria-busy={isSaving}
              className="pointer-coarse:min-h-11"
            >
              {isSaving ? 'Saving…' : 'Save billing email'}
            </Button>
          </div>
          {successMessage ? (
            <p role="status" className="text-sm text-green-600 dark:text-green-400">
              {successMessage}
            </p>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}
