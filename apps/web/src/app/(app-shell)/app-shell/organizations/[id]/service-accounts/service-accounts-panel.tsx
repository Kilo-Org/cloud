'use client';

import { useState } from 'react';
import type { ServiceAccountSummary } from '@/lib/service-accounts/service-account-service';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH,
  SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD,
  SERVICE_ACCOUNT_NAME_MAX_LENGTH,
} from '@/lib/service-accounts/service-account-limits';
import {
  createOrganizationServiceAccountAction,
  deleteOrganizationServiceAccountAction,
  loadOrganizationServiceAccounts,
  setOrganizationServiceAccountStatusAction,
  updateOrganizationServiceAccountAction,
} from './actions';

function parseOptionalLimit(
  raw: string,
  label: string,
  max: number
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: true, value: null };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > max) {
    return { ok: false, error: `${label} must be between $0 and $${max}` };
  }
  return { ok: true, value: parsed };
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

function limitLabel(amount: number | null): string {
  return amount != null ? formatUsd(amount) : 'Unlimited';
}

type ServiceAccountsPanelProps = Readonly<{
  organizationId: string;
  initialAccounts: readonly ServiceAccountSummary[];
}>;

export function ServiceAccountsPanel({
  organizationId,
  initialAccounts,
}: ServiceAccountsPanelProps) {
  const [accounts, setAccounts] = useState<ServiceAccountSummary[]>(() => [...initialAccounts]);
  const [busy, setBusy] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [dailyLimit, setDailyLimit] = useState('');
  const [monthlyLimit, setMonthlyLimit] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDescription, setEditDescription] = useState('');
  const [editDailyLimit, setEditDailyLimit] = useState('');
  const [editMonthlyLimit, setEditMonthlyLimit] = useState('');

  const refresh = async () => {
    const loaded = await loadOrganizationServiceAccounts({ organizationId });
    if (loaded.ok) {
      setAccounts(loaded.accounts);
      return null;
    }
    return loaded.error;
  };

  const handleCreate = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);
    const parsedDaily = parseOptionalLimit(
      dailyLimit,
      'Daily limit',
      SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD
    );
    if (!parsedDaily.ok) {
      setFormError(parsedDaily.error);
      return;
    }
    const parsedMonthly = parseOptionalLimit(
      monthlyLimit,
      'Monthly limit',
      SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD
    );
    if (!parsedMonthly.ok) {
      setFormError(parsedMonthly.error);
      return;
    }
    setBusy('create');
    try {
      const result = await createOrganizationServiceAccountAction({
        organizationId,
        name,
        description: description.trim() || null,
        dailyLimitUsd: parsedDaily.value,
        monthlyLimitUsd: parsedMonthly.value,
      });
      if (!result.ok) {
        setFormError(result.error);
        return;
      }
      const refreshError = await refresh();
      if (refreshError) {
        setFormError(refreshError);
        return;
      }
      setName('');
      setDescription('');
      setDailyLimit('');
      setMonthlyLimit('');
      setCreateOpen(false);
    } finally {
      setBusy(null);
    }
  };

  const handleUpdate = async (account: ServiceAccountSummary) => {
    setFormError(null);
    const parsedDaily = parseOptionalLimit(
      editDailyLimit,
      'Daily limit',
      SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD
    );
    if (!parsedDaily.ok) {
      setFormError(parsedDaily.error);
      return;
    }
    const parsedMonthly = parseOptionalLimit(
      editMonthlyLimit,
      'Monthly limit',
      SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD
    );
    if (!parsedMonthly.ok) {
      setFormError(parsedMonthly.error);
      return;
    }
    setBusy(`edit:${account.id}`);
    try {
      const nextDescription = editDescription.trim() || null;
      const result = await updateOrganizationServiceAccountAction({
        organizationId,
        serviceAccountId: account.id,
        ...(editName !== account.name ? { name: editName } : {}),
        ...(nextDescription !== account.description ? { description: nextDescription } : {}),
        ...(parsedDaily.value !== account.dailyLimitUsd
          ? { dailyLimitUsd: parsedDaily.value }
          : {}),
        ...(parsedMonthly.value !== account.monthlyLimitUsd
          ? { monthlyLimitUsd: parsedMonthly.value }
          : {}),
      });
      if (!result.ok) {
        setFormError(result.error);
        return;
      }
      const refreshError = await refresh();
      if (refreshError) {
        setFormError(refreshError);
        return;
      }
      setEditingId(null);
    } finally {
      setBusy(null);
    }
  };

  const handleStatus = async (account: ServiceAccountSummary) => {
    setFormError(null);
    setBusy(`status:${account.id}`);
    try {
      const result = await setOrganizationServiceAccountStatusAction({
        organizationId,
        serviceAccountId: account.id,
        status: account.status === 'active' ? 'suspended' : 'active',
      });
      if (!result.ok) {
        setFormError(result.error);
        return;
      }
      const refreshError = await refresh();
      if (refreshError) setFormError(refreshError);
    } finally {
      setBusy(null);
    }
  };

  const handleDelete = async (account: ServiceAccountSummary) => {
    setFormError(null);
    setBusy(`delete:${account.id}`);
    try {
      const result = await deleteOrganizationServiceAccountAction({
        organizationId,
        serviceAccountId: account.id,
      });
      if (!result.ok) {
        setFormError(result.error);
        return;
      }
      const refreshError = await refresh();
      if (refreshError) {
        setFormError(refreshError);
        return;
      }
      setConfirmDeleteId(null);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <p className="text-muted-foreground text-sm">
          Organization-owned, inference-only bot identities with independent daily and monthly spend
          limits. Service accounts do not consume paid seats.
        </p>
        <Button onClick={() => setCreateOpen(open => !open)}>
          {createOpen ? 'Cancel' : 'New Service Account'}
        </Button>
      </div>

      {formError && (
        <div className="border-destructive/50 bg-destructive/10 text-destructive rounded-md border px-4 py-3 text-sm">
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
            <form
              onSubmit={event => {
                void handleCreate(event);
              }}
              className="space-y-4"
            >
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
                    min="0"
                    max={String(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)}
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
                    min="0"
                    max={String(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD)}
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
                <Button type="submit" disabled={busy !== null}>
                  {busy === 'create' ? 'Creating…' : 'Create Service Account'}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}

      {accounts.length === 0 ? (
        <Card>
          <CardContent className="text-muted-foreground py-8 text-center text-sm">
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
                    <p className="text-muted-foreground mt-1 font-mono text-xs">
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
                      disabled={busy !== null}
                      onClick={() => void handleStatus(account)}
                    >
                      {account.status === 'active' ? 'Suspend' : 'Reactivate'}
                    </Button>
                    {confirmDeleteId === account.id ? (
                      <>
                        <Button
                          variant="destructive"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => void handleDelete(account)}
                        >
                          {busy === `delete:${account.id}` ? 'Deleting…' : 'Confirm Delete'}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="destructive"
                        size="sm"
                        disabled={busy !== null}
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
                        {formatUsd(account.dailyUsageUsd)} / {limitLabel(account.dailyLimitUsd)}
                      </span>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Monthly spend (UTC): </span>
                      <span className="font-medium">
                        {formatUsd(account.monthlyUsageUsd)} / {limitLabel(account.monthlyLimitUsd)}
                      </span>
                    </div>
                  </div>

                  {isEditing && (
                    <form
                      onSubmit={event => {
                        event.preventDefault();
                        void handleUpdate(account);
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
                          min="0"
                          max={String(SERVICE_ACCOUNT_DAILY_LIMIT_MAX_USD)}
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
                          min="0"
                          max={String(SERVICE_ACCOUNT_MONTHLY_LIMIT_MAX_USD)}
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
                        <Button type="submit" size="sm" disabled={busy !== null}>
                          {busy === `edit:${account.id}` ? 'Saving…' : 'Save Changes'}
                        </Button>
                      </div>
                    </form>
                  )}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
