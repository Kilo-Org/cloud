'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { ServiceAccountCredentialsPanel } from './ServiceAccountCredentialsPanel';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH,
  SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD,
  SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD,
  SERVICE_ACCOUNT_MIN_LIMIT_USD,
  SERVICE_ACCOUNT_NAME_MAX_LENGTH,
} from '@/lib/service-accounts/limits';

function parseOptionalLimit(
  raw: string,
  label: string,
  max: number
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: null };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < SERVICE_ACCOUNT_MIN_LIMIT_USD || parsed > max) {
    return {
      ok: false,
      error: `${label} must be between $${SERVICE_ACCOUNT_MIN_LIMIT_USD} and $${max}`,
    };
  }
  return { ok: true, value: parsed };
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

export function ServiceAccountsManager({
  organizationId,
  sessionRef,
}: {
  organizationId: string;
  sessionRef: string | null;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const listQueryOptions = trpc.organizations.serviceAccounts.list.queryOptions({
    organizationId,
  });

  const { data: accounts, isLoading, error, refetch } = useQuery(listQueryOptions);

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [dailyLimit, setDailyLimit] = useState('');
  const [monthlyLimit, setMonthlyLimit] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editDailyLimit, setEditDailyLimit] = useState('');
  const [editMonthlyLimit, setEditMonthlyLimit] = useState('');

  const invalidate = () => queryClient.invalidateQueries({ queryKey: listQueryOptions.queryKey });

  const createMutation = useMutation(
    trpc.organizations.serviceAccounts.create.mutationOptions({
      onSuccess: () => {
        setName('');
        setDescription('');
        setDailyLimit('');
        setMonthlyLimit('');
        setFormError(null);
        setCreateOpen(false);
        void invalidate();
      },
      onError: err => {
        setFormError(err.message);
      },
    })
  );

  const updateMutation = useMutation(
    trpc.organizations.serviceAccounts.update.mutationOptions({
      onSuccess: (_data, variables) => {
        setEditingId(current => (current === variables.serviceAccountId ? null : current));
        setFormError(null);
        void invalidate();
      },
      onError: err => {
        setFormError(err.message);
      },
    })
  );

  const statusMutation = useMutation(
    trpc.organizations.serviceAccounts.setStatus.mutationOptions({
      onSuccess: () => {
        setFormError(null);
        void invalidate();
      },
      onError: err => {
        setFormError(err.message);
      },
    })
  );

  const deleteMutation = useMutation(
    trpc.organizations.serviceAccounts.delete.mutationOptions({
      onSuccess: (_data, variables) => {
        setConfirmDeleteId(current => (current === variables.serviceAccountId ? null : current));
        setFormError(null);
        void invalidate();
      },
      onError: err => {
        setFormError(err.message);
      },
    })
  );

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const parsedDaily = parseOptionalLimit(
      dailyLimit,
      'Daily limit',
      SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD
    );
    if (!parsedDaily.ok) {
      setFormError(parsedDaily.error);
      return;
    }
    const parsedMonthly = parseOptionalLimit(
      monthlyLimit,
      'Monthly limit',
      SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD
    );
    if (!parsedMonthly.ok) {
      setFormError(parsedMonthly.error);
      return;
    }
    createMutation.mutate({
      organizationId,
      name,
      description: description.trim() || null,
      dailyLimitUsd: parsedDaily.value,
      monthlyLimitUsd: parsedMonthly.value,
    });
  };

  const handleUpdate = (account: NonNullable<typeof accounts>[number]) => {
    setFormError(null);
    const parsedDaily = parseOptionalLimit(
      editDailyLimit,
      'Daily limit',
      SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD
    );
    if (!parsedDaily.ok) {
      setFormError(parsedDaily.error);
      return;
    }
    const parsedMonthly = parseOptionalLimit(
      editMonthlyLimit,
      'Monthly limit',
      SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD
    );
    if (!parsedMonthly.ok) {
      setFormError(parsedMonthly.error);
      return;
    }
    const nextDescription = editDescription.trim() || null;
    updateMutation.mutate({
      organizationId,
      serviceAccountId: account.id,
      ...(editName !== account.name ? { name: editName } : {}),
      ...(nextDescription !== account.description ? { description: nextDescription } : {}),
      ...(parsedDaily.value !== account.dailyLimitUsd ? { dailyLimitUsd: parsedDaily.value } : {}),
      ...(parsedMonthly.value !== account.monthlyLimitUsd
        ? { monthlyLimitUsd: parsedMonthly.value }
        : {}),
    });
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Service Accounts</h1>
          <p className="text-sm text-muted-foreground">
            Organization-owned, inference-only bot identities with independent daily and monthly
            spend limits. Service accounts do not consume paid seats.
          </p>
        </div>
        <Button onClick={() => setCreateOpen(open => !open)}>
          {createOpen ? 'Cancel' : 'New Service Account'}
        </Button>
      </div>

      {formError && (
        <div className="rounded-md border border-destructive/50 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {formError}
        </div>
      )}

      {createOpen && (
        <Card>
          <CardHeader>
            <CardTitle>Create Service Account</CardTitle>
            <CardDescription>
              Create a dedicated bot identity scoped to gateway inference.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleCreate} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="sa-name">Name</Label>
                  <Input
                    id="sa-name"
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder="e.g. CI Eval Runner"
                    maxLength={SERVICE_ACCOUNT_NAME_MAX_LENGTH}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="sa-description">Description (optional)</Label>
                  <Input
                    id="sa-description"
                    value={description}
                    onChange={e => setDescription(e.target.value)}
                    placeholder="Used for background inference jobs"
                    maxLength={SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="sa-daily-limit">Daily USD limit (optional)</Label>
                  <Input
                    id="sa-daily-limit"
                    type="number"
                    min={SERVICE_ACCOUNT_MIN_LIMIT_USD}
                    max={SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD}
                    step="any"
                    value={dailyLimit}
                    onChange={e => setDailyLimit(e.target.value)}
                    placeholder="Unlimited"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="sa-monthly-limit">Monthly USD limit (optional)</Label>
                  <Input
                    id="sa-monthly-limit"
                    type="number"
                    min={SERVICE_ACCOUNT_MIN_LIMIT_USD}
                    max={SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD}
                    step="any"
                    value={monthlyLimit}
                    onChange={e => setMonthlyLimit(e.target.value)}
                    placeholder="Unlimited"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={() => setCreateOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={createMutation.isPending}>
                  {createMutation.isPending ? 'Creating…' : 'Create Service Account'}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {isLoading ? (
        <Card>
          <CardContent className="py-8 text-sm text-muted-foreground">
            Loading service accounts…
          </CardContent>
        </Card>
      ) : error ? (
        <Card>
          <CardContent className="flex items-center justify-between py-6 text-sm text-destructive">
            <span>Failed to load service accounts: {error.message}</span>
            <Button variant="outline" size="sm" onClick={() => void refetch()}>
              Retry
            </Button>
          </CardContent>
        </Card>
      ) : !accounts || accounts.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            No service accounts yet. Create one to run automated inference with independent spend
            limits.
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {accounts.map(account => {
            const isEditing = editingId === account.id;
            return (
              <Card key={account.id}>
                <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-4 space-y-0">
                  <div>
                    <div className="flex items-center gap-2">
                      <CardTitle className="text-base">{account.name}</CardTitle>
                      <Badge variant={account.status === 'active' ? 'default' : 'secondary'}>
                        {account.status === 'active' ? 'Active' : 'Suspended'}
                      </Badge>
                    </div>
                    {account.description && (
                      <CardDescription className="mt-1">{account.description}</CardDescription>
                    )}
                    <p className="mt-1 font-mono text-xs text-muted-foreground">
                      {account.kiloUserId}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        if (isEditing) {
                          setEditingId(null);
                        } else {
                          setEditingId(account.id);
                          setEditName(account.name);
                          setEditDescription(account.description ?? '');
                          setEditDailyLimit(
                            account.dailyLimitUsd != null ? String(account.dailyLimitUsd) : ''
                          );
                          setEditMonthlyLimit(
                            account.monthlyLimitUsd != null ? String(account.monthlyLimitUsd) : ''
                          );
                        }
                      }}
                    >
                      {isEditing ? 'Close' : 'Edit'}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={statusMutation.isPending}
                      onClick={() =>
                        statusMutation.mutate({
                          organizationId,
                          serviceAccountId: account.id,
                          status: account.status === 'active' ? 'suspended' : 'active',
                        })
                      }
                    >
                      {account.status === 'active' ? 'Suspend' : 'Reactivate'}
                    </Button>
                    {confirmDeleteId === account.id ? (
                      <>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={deleteMutation.isPending}
                          onClick={() =>
                            deleteMutation.mutate({
                              organizationId,
                              serviceAccountId: account.id,
                            })
                          }
                        >
                          {deleteMutation.isPending ? 'Deleting…' : 'Confirm Delete'}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={deleteMutation.isPending}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={deleteMutation.isPending}
                        onClick={() => setConfirmDeleteId(account.id)}
                      >
                        Delete
                      </Button>
                    )}
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  <div className="grid gap-4 text-sm sm:grid-cols-2">
                    <div>
                      <span className="text-muted-foreground">Daily spend (UTC): </span>
                      <span className="font-medium">
                        {formatUsd(account.dailyUsageUsd)} /{' '}
                        {account.dailyLimitUsd != null
                          ? formatUsd(account.dailyLimitUsd)
                          : 'Unlimited'}
                      </span>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Monthly spend (UTC): </span>
                      <span className="font-medium">
                        {formatUsd(account.monthlyUsageUsd)} /{' '}
                        {account.monthlyLimitUsd != null
                          ? formatUsd(account.monthlyLimitUsd)
                          : 'Unlimited'}
                      </span>
                    </div>
                  </div>

                  {isEditing && (
                    <form
                      onSubmit={e => {
                        e.preventDefault();
                        handleUpdate(account);
                      }}
                      className="grid gap-4 border-t pt-4 sm:grid-cols-2"
                    >
                      <div className="space-y-2">
                        <Label htmlFor={`sa-edit-name-${account.id}`}>Name</Label>
                        <Input
                          id={`sa-edit-name-${account.id}`}
                          value={editName}
                          onChange={e => setEditName(e.target.value)}
                          maxLength={SERVICE_ACCOUNT_NAME_MAX_LENGTH}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor={`sa-edit-description-${account.id}`}>Description</Label>
                        <Input
                          id={`sa-edit-description-${account.id}`}
                          value={editDescription}
                          onChange={e => setEditDescription(e.target.value)}
                          maxLength={SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor={`sa-edit-daily-${account.id}`}>
                          Daily USD limit (blank = unlimited)
                        </Label>
                        <Input
                          id={`sa-edit-daily-${account.id}`}
                          type="number"
                          min={SERVICE_ACCOUNT_MIN_LIMIT_USD}
                          max={SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD}
                          step="any"
                          value={editDailyLimit}
                          onChange={e => setEditDailyLimit(e.target.value)}
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor={`sa-edit-monthly-${account.id}`}>
                          Monthly USD limit (blank = unlimited)
                        </Label>
                        <Input
                          id={`sa-edit-monthly-${account.id}`}
                          type="number"
                          min={SERVICE_ACCOUNT_MIN_LIMIT_USD}
                          max={SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD}
                          step="any"
                          value={editMonthlyLimit}
                          onChange={e => setEditMonthlyLimit(e.target.value)}
                        />
                      </div>
                      <div className="flex justify-end gap-2 sm:col-span-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => setEditingId(null)}
                        >
                          Cancel
                        </Button>
                        <Button type="submit" size="sm" disabled={updateMutation.isPending}>
                          {updateMutation.isPending ? 'Saving…' : 'Save Changes'}
                        </Button>
                      </div>
                    </form>
                  )}
                  <ServiceAccountCredentialsPanel
                    organizationId={organizationId}
                    botUserId={account.kiloUserId}
                    sessionRef={sessionRef}
                  />
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
