'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { CopyTextButton } from '@/components/admin/CopyEmailButton';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { anonymousSafetyIdentifierInput } from '@/lib/admin/anonymous-safety-identifier-input';
import { useTRPC } from '@/lib/trpc/utils';
import AdminPage from '../components/AdminPage';

const fields = [
  ['ip', 'IP address'],
  ['openRouterUpstream', 'OpenRouter upstream'],
  ['openRouterDownstream', 'OpenRouter downstream'],
  ['vercelDownstream', 'Vercel downstream'],
] as const;

export default function SafetyIdentifiersPage() {
  const trpc = useTRPC();
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState(false);
  const lookup = useMutation(
    trpc.admin.lookupAnonymousSafetyIdentifier.mutationOptions({ gcTime: 0, retry: false })
  );
  const result = lookup.data;

  return (
    <AdminPage
      breadcrumbs={
        <BreadcrumbItem>
          <BreadcrumbPage>Anonymous Safety IDs</BreadcrumbPage>
        </BreadcrumbItem>
      }
    >
      <div className="flex w-full min-w-0 max-w-3xl flex-col gap-6">
        <div className="space-y-2">
          <h1 className="text-2xl font-bold">Anonymous safety identifiers</h1>
          <p id="lookup-help" className="text-muted-foreground text-sm">
            Look up an OpenRouter upstream, OpenRouter downstream, or Vercel downstream ID. Enter an
            exact IP address to see all three. A match shows the IDs derived from that address, not
            whether it made an anonymous request.
          </p>
        </div>
        <form
          className="space-y-2"
          onSubmit={event => {
            event.preventDefault();
            if (lookup.isPending) return;
            const input = anonymousSafetyIdentifierInput.safeParse(value);
            setInvalid(!input.success);
            if (input.success) lookup.mutate(input.data);
          }}
        >
          <Label htmlFor="safety-id">Safety identifier or IP address</Label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              id="safety-id"
              className="min-w-0 font-mono"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              aria-describedby={invalid ? 'lookup-error' : 'lookup-help'}
              aria-invalid={invalid}
              maxLength={128}
              value={value}
              onChange={event => {
                setValue(event.target.value);
                setInvalid(false);
                lookup.reset();
              }}
            />
            <Button type="submit" disabled={lookup.isPending || !value.trim()}>
              {lookup.isPending ? 'Looking up…' : 'Look up'}
            </Button>
          </div>
          {invalid && (
            <p id="lookup-error" role="alert" className="text-destructive text-sm">
              Enter a 64-character hex ID, a Base64 ID, or an IPv4 or IPv6 address.
            </p>
          )}
        </form>
        <div aria-live="polite" className="text-sm">
          {lookup.isError && <p className="text-destructive">Lookup failed. Try again.</p>}
          {result === null && (
            <p>
              No match in the index. Recent IPs may still be waiting for the scheduled backfill.
            </p>
          )}
          {result && (
            <dl className="divide-border divide-y rounded-md border px-4">
              {fields.map(([key, label]) => (
                <div key={key} className="flex flex-col gap-1 py-3">
                  <dt className="text-muted-foreground">
                    {label}
                    {result[key] === lookup.variables && ' (matched)'}
                  </dt>
                  <dd className="flex items-center gap-2">
                    <code className="break-all">{result[key]}</code>
                    <CopyTextButton text={result[key]} description={`Copy ${label}`} />
                  </dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </div>
    </AdminPage>
  );
}
