'use client';

import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Pause, Play, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { useTRPC } from '@/lib/trpc/utils';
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

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function formatUsd(usd: number): string {
  return `$${usd.toFixed(2)}`;
}

function parseOptionalLimit(
  raw: string,
  maxUsd: number,
  label: string
): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < SERVICE_ACCOUNT_MIN_LIMIT_USD || parsed > maxUsd) {
    return {
      ok: false,
      error: `${label} must be between ${SERVICE_ACCOUNT_MIN_LIMIT_USD} and ${maxUsd}.`,
    };
  }
  return { ok: true, value: parsed };
}

export function AdminServiceAccounts() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const [orgInput, setOrgInput] = useState('');
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(null);
  const selectedOrgIdRef = useRef<string | null>(null);
  selectedOrgIdRef.current = selectedOrgId;
  const [orgError, setOrgError] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [dailyLimit, setDailyLimit] = useState('');
  const [monthlyLimit, setMonthlyLimit] = useState('');
  const [formError, setFormError] = useState<{
    source: 'create' | 'status' | 'delete';
    message: string;
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const listQueryOptions = trpc.admin.serviceAccounts.list.queryOptions(
    { organizationId: selectedOrgId ?? '00000000-0000-0000-0000-000000000000' },
    { enabled: selectedOrgId !== null }
  );
  const listQuery = useQuery(listQueryOptions);

  const invalidateOrg = (organizationId: string) => {
    void queryClient.invalidateQueries({
      queryKey: trpc.admin.serviceAccounts.list.queryOptions({ organizationId }).queryKey,
    });
  };

  const createMutation = useMutation(
    trpc.admin.serviceAccounts.create.mutationOptions({
      onSuccess: (_data, variables) => {
        invalidateOrg(variables.organizationId);
        if (variables.organizationId === selectedOrgIdRef.current) {
          setName('');
          setDescription('');
          setDailyLimit('');
          setMonthlyLimit('');
          setFormError(prev => (prev?.source === 'create' ? null : prev));
          setShowCreate(false);
        }
      },
      onError: (err, variables) => {
        if (variables.organizationId === selectedOrgIdRef.current) {
          setFormError({ source: 'create', message: err.message });
        }
      },
    })
  );

  const setStatusMutation = useMutation(
    trpc.admin.serviceAccounts.setStatus.mutationOptions({
      onMutate: () => setFormError(prev => (prev?.source === 'status' ? null : prev)),
      onSuccess: (_data, variables) => {
        invalidateOrg(variables.organizationId);
        if (variables.organizationId === selectedOrgIdRef.current) {
          setFormError(prev => (prev?.source === 'status' ? null : prev));
        }
      },
      onError: (err, variables) => {
        if (variables.organizationId === selectedOrgIdRef.current) {
          setFormError({ source: 'status', message: err.message });
        }
      },
    })
  );

  const deleteMutation = useMutation(
    trpc.admin.serviceAccounts.delete.mutationOptions({
      onMutate: () => setFormError(prev => (prev?.source === 'delete' ? null : prev)),
      onSuccess: (_data, variables) => {
        invalidateOrg(variables.organizationId);
        if (variables.organizationId === selectedOrgIdRef.current) {
          setConfirmDeleteId(null);
          setFormError(prev => (prev?.source === 'delete' ? null : prev));
        }
      },
      onError: (err, variables) => {
        if (variables.organizationId === selectedOrgIdRef.current) {
          setFormError({ source: 'delete', message: err.message });
        }
      },
    })
  );

  const handleLoadOrg = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = orgInput.trim();
    if (!UUID_REGEX.test(trimmed)) {
      setOrgError('Enter a valid organization UUID.');
      return;
    }
    setOrgError(null);
    setFormError(null);
    if (trimmed !== selectedOrgId) {
      setShowCreate(false);
      setName('');
      setDescription('');
      setDailyLimit('');
      setMonthlyLimit('');
      setConfirmDeleteId(null);
    }
    setSelectedOrgId(trimmed);
  };

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrgId) return;
    if (!name.trim()) {
      setFormError({ source: 'create', message: 'Name is required.' });
      return;
    }
    const daily = parseOptionalLimit(
      dailyLimit,
      SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD,
      'Daily limit'
    );
    if (!daily.ok) {
      setFormError({ source: 'create', message: daily.error });
      return;
    }
    const monthly = parseOptionalLimit(
      monthlyLimit,
      SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD,
      'Monthly limit'
    );
    if (!monthly.ok) {
      setFormError({ source: 'create', message: monthly.error });
      return;
    }
    setFormError(prev => (prev?.source === 'create' ? null : prev));
    createMutation.mutate({
      organizationId: selectedOrgId,
      name: name.trim(),
      description: description.trim() || null,
      dailyLimitUsd: daily.value,
      monthlyLimitUsd: monthly.value,
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3 rounded-md border border-border bg-muted/40 p-3 text-sm text-muted-foreground">
        <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
        <div>
          Kilo system bots (<code>bot-internal-*</code>, <code>code-review</code>,{' '}
          <code>security-scan</code>, <code>slack-bot</code>, <code>discord-bot</code>,{' '}
          <code>webhook-bot</code>) are structurally locked down and excluded here. Admins cannot
          mint raw <code>kilo_bot_</code> secrets for customer organizations.
        </div>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Lookup Organization</CardTitle>
          <CardDescription>
            Enter an organization UUID to inspect or manage its inference-only service accounts.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleLoadOrg} className="flex flex-wrap items-end gap-3">
            <div className="min-w-[300px] flex-1 space-y-1">
              <Label htmlFor="admin-sa-org-id">Organization ID (UUID)</Label>
              <Input
                id="admin-sa-org-id"
                value={orgInput}
                onChange={e => setOrgInput(e.target.value)}
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              />
            </div>
            <Button type="submit">Load Service Accounts</Button>
          </form>
          {orgError && <p className="mt-2 text-sm text-destructive">{orgError}</p>}
        </CardContent>
      </Card>

      {selectedOrgId && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="text-sm text-muted-foreground">
              Organization: <code className="text-foreground">{selectedOrgId}</code>
            </div>
            <Button size="sm" onClick={() => setShowCreate(v => !v)}>
              <Plus className="mr-1 h-4 w-4" />
              New Service Account
            </Button>
          </div>

          {formError && (
            <div className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive">
              {formError.message}
            </div>
          )}

          {showCreate && (
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Create Service Account</CardTitle>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleCreate} className="space-y-3">
                  <div className="grid gap-3 md:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor="admin-sa-name">Name</Label>
                      <Input
                        id="admin-sa-name"
                        value={name}
                        onChange={e => setName(e.target.value)}
                        maxLength={SERVICE_ACCOUNT_NAME_MAX_LENGTH}
                        required
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="admin-sa-desc">Description</Label>
                      <Input
                        id="admin-sa-desc"
                        value={description}
                        onChange={e => setDescription(e.target.value)}
                        maxLength={SERVICE_ACCOUNT_DESCRIPTION_MAX_LENGTH}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="admin-sa-daily">Daily USD cap (optional)</Label>
                      <Input
                        id="admin-sa-daily"
                        type="number"
                        step="any"
                        min={SERVICE_ACCOUNT_MIN_LIMIT_USD}
                        max={SERVICE_ACCOUNT_MAX_DAILY_LIMIT_USD}
                        value={dailyLimit}
                        onChange={e => setDailyLimit(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="admin-sa-monthly">Monthly USD cap (optional)</Label>
                      <Input
                        id="admin-sa-monthly"
                        type="number"
                        step="any"
                        min={SERVICE_ACCOUNT_MIN_LIMIT_USD}
                        max={SERVICE_ACCOUNT_MAX_MONTHLY_LIMIT_USD}
                        value={monthlyLimit}
                        onChange={e => setMonthlyLimit(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="flex justify-end gap-2">
                    <Button type="button" variant="outline" onClick={() => setShowCreate(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={createMutation.isPending}>
                      {createMutation.isPending ? 'Creating...' : 'Create'}
                    </Button>
                  </div>
                </form>
              </CardContent>
            </Card>
          )}

          {listQuery.isLoading ? (
            <Card>
              <CardContent className="py-8 text-center text-sm text-muted-foreground">
                Loading service accounts...
              </CardContent>
            </Card>
          ) : listQuery.isError ? (
            <Card>
              <CardContent className="flex items-center justify-between py-6 text-sm text-destructive">
                <span>Failed to load service accounts: {listQuery.error.message}</span>
                <Button variant="outline" size="sm" onClick={() => listQuery.refetch()}>
                  Retry
                </Button>
              </CardContent>
            </Card>
          ) : !listQuery.data || listQuery.data.length === 0 ? (
            <Card>
              <CardContent className="flex flex-col items-center gap-2 py-8 text-center text-sm text-muted-foreground">
                <Bot className="h-7 w-7" />
                <span>No service accounts for this organization.</span>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-3">
              {listQuery.data.map(account => (
                <Card key={account.id}>
                  <CardContent className="flex flex-wrap items-center justify-between gap-4 py-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{account.name}</span>
                        <Badge variant={account.status === 'active' ? 'default' : 'secondary'}>
                          {account.status}
                        </Badge>
                      </div>
                      {account.description && (
                        <p className="text-sm text-muted-foreground">{account.description}</p>
                      )}
                      <div className="text-xs text-muted-foreground">
                        Bot ID: <code>{account.kiloUserId}</code> · Daily:{' '}
                        {formatUsd(account.dailyUsageUsd)} /{' '}
                        {account.dailyLimitUsd != null
                          ? formatUsd(account.dailyLimitUsd)
                          : 'Unlimited'}{' '}
                        · Monthly: {formatUsd(account.monthlyUsageUsd)} /{' '}
                        {account.monthlyLimitUsd != null
                          ? formatUsd(account.monthlyLimitUsd)
                          : 'Unlimited'}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={setStatusMutation.isPending}
                        onClick={() =>
                          setStatusMutation.mutate({
                            organizationId: selectedOrgId,
                            serviceAccountId: account.id,
                            status: account.status === 'active' ? 'suspended' : 'active',
                          })
                        }
                      >
                        {account.status === 'active' ? (
                          <>
                            <Pause className="mr-1 h-3.5 w-3.5" />
                            Suspend
                          </>
                        ) : (
                          <>
                            <Play className="mr-1 h-3.5 w-3.5" />
                            Reactivate
                          </>
                        )}
                      </Button>
                      {confirmDeleteId === account.id ? (
                        <>
                          <Button
                            variant="destructive"
                            size="sm"
                            disabled={deleteMutation.isPending}
                            onClick={() =>
                              deleteMutation.mutate({
                                organizationId: selectedOrgId,
                                serviceAccountId: account.id,
                              })
                            }
                          >
                            Confirm Delete
                          </Button>
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Cancel
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => setConfirmDeleteId(account.id)}
                        >
                          <Trash2 className="mr-1 h-3.5 w-3.5" />
                          Delete
                        </Button>
                      )}
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
