'use client';

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { ArrowUpRight, Globe, UserRound } from 'lucide-react';
import Link from 'next/link';
import { CopyTextButton } from '@/components/admin/CopyEmailButton';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { safetyIdentifierInput } from '@/lib/admin/safety-identifier-input';
import { useTRPC } from '@/lib/trpc/utils';
import AdminPage from '../components/AdminPage';

const fields = [
  ['openRouterUpstream', 'OpenRouter upstream'],
  ['openRouterDownstream', 'OpenRouter downstream'],
  ['vercelDownstream', 'Vercel downstream'],
] as const;

export default function SafetyIdentifiersPage() {
  const trpc = useTRPC();
  const [value, setValue] = useState('');
  const [invalid, setInvalid] = useState(false);
  const lookup = useMutation(
    trpc.admin.lookupSafetyIdentifier.mutationOptions({ gcTime: 0, retry: false })
  );

  return (
    <AdminPage
      breadcrumbs={
        <BreadcrumbItem>
          <BreadcrumbPage>Safety Identifiers</BreadcrumbPage>
        </BreadcrumbItem>
      }
    >
      <div className="flex w-full min-w-0 max-w-3xl flex-col gap-6">
        <div className="space-y-2">
          <h1 className="text-2xl font-bold">Safety identifiers</h1>
          <p id="lookup-help" className="text-muted-foreground text-sm">
            Search users and anonymous IPs by OpenRouter or Vercel safety ID. Enter an exact IP
            address to see its anonymous identifiers.
          </p>
        </div>
        <form
          className="space-y-2"
          onSubmit={event => {
            event.preventDefault();
            if (lookup.isPending) return;
            const input = safetyIdentifierInput.safeParse(value);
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
        <div aria-live="polite" className="space-y-4 text-sm">
          {lookup.isError && <p className="text-destructive">Lookup failed. Try again.</p>}
          {lookup.data?.length === 0 && (
            <p>
              No match in the index. Recent IPs may still be waiting for the scheduled backfill.
            </p>
          )}
          {lookup.data?.map(result => (
            <Card key={result.kind === 'user' ? `user:${result.id}` : `ip:${result.ip}`}>
              <CardHeader>
                {result.kind === 'user' ? (
                  <>
                    <CardTitle className="flex items-center gap-2">
                      <UserRound className="size-4" />
                      User account
                    </CardTitle>
                    <Link
                      href={`/admin/users/${encodeURIComponent(result.id)}`}
                      className="text-link inline-flex w-fit items-center gap-1 break-all hover:underline"
                    >
                      {result.email}
                      <ArrowUpRight className="size-4 shrink-0" />
                    </Link>
                    <div className="text-muted-foreground flex items-center gap-2">
                      <code className="break-all">{result.id}</code>
                      <CopyTextButton text={result.id} description="Copy user ID" />
                    </div>
                  </>
                ) : (
                  <>
                    <CardTitle className="flex items-center gap-2">
                      <Globe className="size-4" />
                      Anonymous IP
                    </CardTitle>
                    <div className="flex items-center gap-2">
                      <code className="break-all">{result.ip}</code>
                      <CopyTextButton text={result.ip} description="Copy IP address" />
                    </div>
                    <p className="text-muted-foreground">
                      These IDs are derived from the IP address. A match doesn’t confirm anonymous
                      activity.
                    </p>
                  </>
                )}
              </CardHeader>
              <CardContent>
                <dl className="divide-border divide-y border-t">
                  {fields.map(([key, label]) => {
                    const id = result[key];
                    return (
                      <div key={key} className="flex flex-col gap-1 py-3 last:pb-0">
                        <dt className="text-muted-foreground">
                          {label}
                          {id === lookup.variables && (
                            <span className="text-foreground ml-2 font-medium">Matched</span>
                          )}
                        </dt>
                        <dd className="flex items-center gap-2">
                          {id ? (
                            <>
                              <code className="break-all">{id}</code>
                              <CopyTextButton text={id} description={`Copy ${label}`} />
                            </>
                          ) : (
                            <span className="text-muted-foreground">Not available</span>
                          )}
                        </dd>
                      </div>
                    );
                  })}
                </dl>
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    </AdminPage>
  );
}
