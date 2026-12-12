'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { KILO_CI_BOT_PAYER_ORGANIZATION_ID } from '@kilocode/uts-contracts';
import {
  CI_BOT_DEFAULT_DAILY_LIMIT_USD,
  CI_BOTS,
  INTERNAL_BOT_USER_ID_PREFIX,
} from '@/lib/bot-users/types';
import { useStepUpActive } from '@/components/admin/step-up/StepUpProvider';

const ensurableBotNames = {
  'bouncer-watch': 'Bouncer Watch',
  benchmark: 'Auto-routing benchmark',
} as const;

export function InternalBotUsers({ ensureEnabled }: { ensureEnabled: boolean }) {
  const stepUpActive = useStepUpActive();
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const listOptions = trpc.admin.internalBotUsers.list.queryOptions();
  const { data: bots, isLoading } = useQuery(listOptions);

  const [slug, setSlug] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [organizationId, setOrganizationId] = useState('');
  const [ciLimits, setCiLimits] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      CI_BOTS.map(bot => [bot.slug, String(CI_BOT_DEFAULT_DAILY_LIMIT_USD[bot.slug])])
    )
  );
  // Only caps the operator explicitly edited are sent; defaults shown for untouched rows are
  // inserted server-side only when that bot has no cap yet, never used to reset existing caps.
  const [dirtyLimits, setDirtyLimits] = useState<ReadonlySet<string>>(new Set());
  const [overwriteLimits, setOverwriteLimits] = useState(false);

  const createMutation = useMutation(
    trpc.admin.internalBotUsers.create.mutationOptions({
      onSuccess: result => {
        void queryClient.invalidateQueries({ queryKey: listOptions.queryKey });
        toast.success(result.created ? `Created ${result.id}` : `${result.id} already exists`);
        setSlug('');
        setDisplayName('');
      },
      onError: error => {
        toast.error(error.message || 'Failed to create internal bot user');
      },
    })
  );

  const ensureMutation = useMutation(
    trpc.admin.internalBotUsers.ensureInternalBot.mutationOptions({
      onSuccess: ({ bot }) => {
        toast.success(
          `${ensurableBotNames[bot as keyof typeof ensurableBotNames] ?? bot} UTS membership verified`
        );
      },
      onError: error => {
        toast.error(error.message);
      },
    })
  );

  const provisionCiBotsMutation = useMutation(
    trpc.admin.internalBotUsers.provisionCiBots.mutationOptions({
      onSuccess: result => {
        void queryClient.invalidateQueries({ queryKey: listOptions.queryKey });
        const failed = result.bots.filter(bot => bot.error !== undefined).length;
        if (failed === 0) {
          toast.success(`Provisioned ${result.bots.length} CI bots`);
        } else {
          toast.error(`${failed} of ${result.bots.length} CI bots need attention`);
        }
      },
      onError: error => {
        toast.error(error.message || 'Failed to provision CI bots');
      },
    })
  );

  return (
    <div className="flex flex-col gap-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Create internal bot user</CardTitle>
          <CardDescription>
            Creates <code>{INTERNAL_BOT_USER_ID_PREFIX}&lt;slug&gt;</code> and adds it as a member
            of the organization. Re-running with the same values reuses the existing user and
            membership.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            className="grid gap-4 md:grid-cols-4"
            onSubmit={event => {
              event.preventDefault();
              createMutation.mutate({
                slug: slug.trim(),
                displayName: displayName.trim(),
                organizationId: organizationId.trim(),
              });
            }}
          >
            <div className="flex flex-col gap-2">
              <Label htmlFor="internal-bot-slug">Slug</Label>
              <Input
                id="internal-bot-slug"
                value={slug}
                onChange={event => setSlug(event.target.value)}
                placeholder="bouncer-watch"
                required
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="internal-bot-name">Display name</Label>
              <Input
                id="internal-bot-name"
                value={displayName}
                onChange={event => setDisplayName(event.target.value)}
                placeholder="Bouncer Watch Bot"
                required
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="internal-bot-org">Organization id</Label>
              <Input
                id="internal-bot-org"
                value={organizationId}
                onChange={event => setOrganizationId(event.target.value)}
                required
              />
            </div>
            <div className="flex items-end">
              <Button type="submit" disabled={createMutation.isPending}>
                {createMutation.isPending ? 'Creating…' : 'Create'}
              </Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {ensureEnabled && stepUpActive && (
        <Card>
          <CardHeader>
            <CardTitle>Ensure a UTS bot account</CardTitle>
            <CardDescription>
              Verify an existing Cloud bot and ensure its direct member role in UTS. This does not
              enable token minting.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {(['bouncer-watch', 'benchmark'] as const).map(bot => (
              <Button
                key={bot}
                variant="outline"
                disabled={ensureMutation.isPending}
                onClick={() => ensureMutation.mutate({ bot })}
              >
                Ensure {ensurableBotNames[bot]}
              </Button>
            ))}
          </CardContent>
        </Card>
      )}

      {ensureEnabled && stepUpActive && (
        <Card>
          <CardHeader>
            <CardTitle>Provision per-job CI bots</CardTitle>
            <CardDescription>
              Creates each CI job&apos;s own internal bot in the Kilo organization{' '}
              <code>{KILO_CI_BOT_PAYER_ORGANIZATION_ID}</code>, applies its daily spend limit, and
              ensures the same account and member role in UTS. Re-running keeps established caps
              unless overwrite is checked. To revoke one bot independently, use Admin Tools → Block
              User with its user id.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Bot user id</TableHead>
                  <TableHead>Workload</TableHead>
                  <TableHead>Daily limit (USD)</TableHead>
                  {provisionCiBotsMutation.data && <TableHead>Outcome</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {CI_BOTS.map(bot => {
                  const outcome = provisionCiBotsMutation.data?.bots.find(
                    result => result.bot === bot.slug
                  );
                  return (
                    <TableRow key={bot.slug}>
                      <TableCell className="font-mono">{bot.accountId}</TableCell>
                      <TableCell className="font-mono">{bot.workload}</TableCell>
                      <TableCell>
                        <Input
                          aria-label={`Daily limit for ${bot.accountId}`}
                          type="number"
                          min={0}
                          max={2000}
                          value={ciLimits[bot.slug] ?? ''}
                          onChange={event => {
                            setCiLimits(limits => ({
                              ...limits,
                              [bot.slug]: event.target.value,
                            }));
                            setDirtyLimits(dirty => new Set(dirty).add(bot.slug));
                          }}
                        />
                      </TableCell>
                      {provisionCiBotsMutation.data && (
                        <TableCell>
                          {outcome
                            ? `cloud: ${outcome.cloud}, uts: ${outcome.uts}, limit: ${outcome.limit}${outcome.error ? ` — ${outcome.error}` : ''}`
                            : '—'}
                        </TableCell>
                      )}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={overwriteLimits}
                  onChange={event => setOverwriteLimits(event.target.checked)}
                />
                Overwrite established daily limits
              </label>
              <Button
                disabled={provisionCiBotsMutation.isPending}
                onClick={() => {
                  const limits = [];
                  for (const bot of CI_BOTS) {
                    if (!dirtyLimits.has(bot.slug)) continue;
                    const raw = ciLimits[bot.slug] ?? '';
                    if (raw.trim() === '' || !Number.isFinite(Number(raw))) {
                      toast.error(`Enter a daily limit for ${bot.accountId}`);
                      return;
                    }
                    limits.push({ bot: bot.slug, dailyLimitUsd: Number(raw) });
                  }
                  provisionCiBotsMutation.mutate({ limits, overwriteLimits });
                }}
              >
                {provisionCiBotsMutation.isPending ? 'Provisioning…' : 'Provision CI bots'}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Internal bot users</CardTitle>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div>Loading…</div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>User id</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Organization</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Created</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {bots?.length ? (
                  bots.map(bot => (
                    <TableRow key={`${bot.id}:${bot.organizationId ?? ''}`}>
                      <TableCell className="font-mono">{bot.id}</TableCell>
                      <TableCell>{bot.name}</TableCell>
                      <TableCell className="font-mono">{bot.organizationId ?? '—'}</TableCell>
                      <TableCell>{bot.role ?? '—'}</TableCell>
                      <TableCell>
                        {bot.blockedAt || bot.blockedReason ? (
                          <Badge variant="destructive">Blocked</Badge>
                        ) : (
                          <Badge variant="secondary">Active</Badge>
                        )}
                      </TableCell>
                      <TableCell>{new Date(bot.createdAt).toLocaleString()}</TableCell>
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={6}>No internal bot users yet.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
