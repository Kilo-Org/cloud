'use client';

import { useEffect, useState } from 'react';
import {
  INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS,
  INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE,
  INTERNAL_READ_PROXY_R2_BUCKETS,
  INTERNAL_READ_PROXY_SERVICE_LABELS,
  INTERNAL_READ_PROXY_SERVICES,
  INTERNAL_READ_PROXY_TTL_DAYS,
  InternalReadProxyR2BucketSchema,
  InternalReadProxyServiceSchema,
  type InternalReadProxyR2Bucket,
  type InternalReadProxyService,
  type InternalReadProxyTokenSummary,
  type InternalReadProxyTtlDays,
} from '@kilocode/sts-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Check, KeyRound, Plus, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import {
  REAUTH_REQUIRED_PARAM,
  reauthRequiredFromSearch,
} from '@/components/admin/step-up/StepUpSignInAgainButton';
import { UtsStepUpButton } from '@/components/admin/step-up/UtsStepUpButton';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

type TokenListData = { tokens: InternalReadProxyTokenSummary[] };

type RevealedToken = {
  token: string;
  service: InternalReadProxyService;
  firstBucket?: InternalReadProxyR2Bucket;
};

// Token-free quickstart commands: each prompts with no-echo TTY input so the bearer never enters
// shell history. Every enabled service needs one.
const CLI_QUICKSTART: Readonly<Record<InternalReadProxyService, string>> = {
  db: 'node scripts/kilo-read.mjs login --service db && node scripts/kilo-read.mjs sql "SELECT count(*) FROM kilocode_users"',
  axiom: `node scripts/kilo-read.mjs login --service axiom && node scripts/kilo-read.mjs apl "['vercel'] | count" --since 1h`,
  sentry:
    'node scripts/kilo-read.mjs login --service sentry && node scripts/kilo-read.mjs sentry projects',
  r2: 'node scripts/kilo-read.mjs login --service r2 && node scripts/kilo-read.mjs r2 ls',
  'analytics-engine':
    'node scripts/kilo-read.mjs login --service analytics-engine && node scripts/kilo-read.mjs ae "SELECT count() FROM o11y_api_metrics"',
};

function formatIso(iso: string | null): string {
  if (iso === null) return 'Never';
  return new Date(iso).toLocaleString();
}

export default function AdminReadProxyPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const permissions = useAdminPermissions();

  const [mintOpen, setMintOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [ttlDays, setTtlDays] = useState<InternalReadProxyTtlDays>(
    INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS
  );
  const [service, setService] = useState<InternalReadProxyService>('db');
  const [allowedBuckets, setAllowedBuckets] = useState<InternalReadProxyR2Bucket[]>([]);
  const [revealed, setRevealed] = useState<RevealedToken | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const [mutationStepUpRequired, setMutationStepUpRequired] = useState(false);
  const [reauthRequired, setReauthRequired] = useState(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!reauthRequiredFromSearch(window.location.search)) return;
    setReauthRequired(true);
    const url = new URL(window.location.href);
    url.searchParams.delete(REAUTH_REQUIRED_PARAM);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }, []);

  const canUse = permissions.isPermissionResolved && permissions.canUseInternalReadProxy;

  const { data, isLoading, isError, error, refetch, isFetching } = useQuery({
    ...trpc.admin.readProxy.listTokens.queryOptions(),
    enabled: canUse,
    retry: false,
  });
  const listTokensKey = trpc.admin.readProxy.listTokens.queryKey();
  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: listTokensKey });
  };
  // Only merge optimistic rows when the list query is currently in `success` state; calling
  // `setQueryData` on an errored query clears its error and could re-expose hidden rows.
  const canMergeListCache = () => queryClient.getQueryState(listTokensKey)?.status === 'success';

  const handleMutationError = (err: { message: string }) => {
    if (err.message === 'uts_step_up_required') {
      setMutationStepUpRequired(true);
      toast.error(
        'Fresh passkey verification required (within 10 minutes). Click Verify with passkey to continue.'
      );
      return;
    }
    toast.error(err.message);
  };

  const { mutationKey: mintMutationKey, mutationFn: rawMintToken } =
    trpc.admin.readProxy.mintToken.mutationOptions();
  type MintVariables = Parameters<NonNullable<typeof rawMintToken>>[0];
  const mintMutation = useMutation({
    mutationKey: mintMutationKey,
    // Keep the one-time bearer token strictly in ephemeral React state: strip `token` before
    // returning so TanStack Query's mutation cache only ever retains the token summary.
    mutationFn: async (variables: MintVariables, context) => {
      if (!rawMintToken) {
        throw new Error('Mint mutation is unavailable.');
      }
      const result = await rawMintToken(variables, context);
      const [firstBucket] = result.summary.allowedBuckets ?? [];
      setRevealed({
        token: result.token,
        service: variables.service ?? 'db',
        ...(firstBucket === undefined ? {} : { firstBucket }),
      });
      return { summary: result.summary };
    },
    onSuccess: async result => {
      setMutationStepUpRequired(false);
      // Cancel any in-flight list refresh so an older response cannot overwrite this merge.
      await queryClient.cancelQueries({ queryKey: listTokensKey });
      if (canMergeListCache()) {
        queryClient.setQueryData<TokenListData>(listTokensKey, cached => {
          if (cached === undefined) return cached;
          return {
            // Prepend newest token first to match the server's `createdAt DESC` order.
            tokens: [
              result.summary,
              ...cached.tokens.filter(token => token.tokenId !== result.summary.tokenId),
            ],
          };
        });
      }
      // Revalidate in the background so changes from another tab cannot leave a stale row count.
      invalidate();
      setMintOpen(false);
      setLabel('');
      setTtlDays(INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS);
      setAllowedBuckets([]);
      setCopiedToken(false);
      setCopiedCmd(false);
      setClipboardError(null);
      toast.success('Read proxy token minted. Copy it now — it will not be shown again.');
    },
    onError: err => {
      if (err.message === 'uts_step_up_required') {
        setMintOpen(false);
      }
      handleMutationError(err);
    },
  });

  const revokeMutation = useMutation(
    trpc.admin.readProxy.revokeToken.mutationOptions({
      onSuccess: async (_result, variables) => {
        setMutationStepUpRequired(false);
        // Cancel any in-flight list refresh so an older response cannot restore an active row.
        await queryClient.cancelQueries({ queryKey: listTokensKey });
        if (canMergeListCache()) {
          const revokedAt = new Date().toISOString();
          queryClient.setQueryData<TokenListData>(listTokensKey, cached => {
            if (
              cached === undefined ||
              !cached.tokens.some(
                token => token.tokenId === variables.tokenId && token.revokedAt === null
              )
            ) {
              return cached;
            }
            return {
              tokens: cached.tokens.map(token =>
                token.tokenId === variables.tokenId ? { ...token, revokedAt } : token
              ),
            };
          });
        }
        // Revalidate in the background so changes from another tab cannot leave a stale row count.
        invalidate();
        toast.success('Token revoked immediately.');
      },
      onError: handleMutationError,
    })
  );

  async function copyToClipboard(text: string, which: 'token' | 'cmd') {
    setClipboardError(null);
    try {
      await navigator.clipboard.writeText(text);
      if (which === 'token') setCopiedToken(true);
      else setCopiedCmd(true);
    } catch {
      if (which === 'token') setCopiedToken(false);
      else setCopiedCmd(false);
      setClipboardError(
        'Browser blocked clipboard write. Select the text manually and press Cmd/Ctrl+C before closing.'
      );
    }
  }
  if (permissions.isPermissionResolved && !permissions.canUseInternalReadProxy) {
    return (
      <div className="p-6 max-w-4xl space-y-4">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-destructive" />
              Internal Read Proxy Access Required
            </CardTitle>
            <CardDescription>
              You need the <strong>Read Proxy</strong> admin permission to mint temporary
              read-replica tokens. Ask a superadmin to enable it for your account in Platform
              Admins.
            </CardDescription>
          </CardHeader>
        </Card>
      </div>
    );
  }

  const isStepUpError =
    error?.message === 'uts_step_up_required' || mutationStepUpRequired || reauthRequired;
  const isRetryableListError =
    isError &&
    !isStepUpError &&
    (error?.data?.code === undefined ||
      error?.data?.code === 'SERVICE_UNAVAILABLE' ||
      error?.data?.code === 'TOO_MANY_REQUESTS' ||
      error?.data?.code === 'TIMEOUT');
  const hideCachedTokens = isStepUpError || (isError && !isRetryableListError);
  const nowMs = Date.now();
  const hasTokens = data !== undefined;
  const allTokens = data?.tokens ?? [];
  const activeTokens = allTokens.filter(
    t => t.revokedAt === null && new Date(t.expiresAt).getTime() > nowMs
  );
  // The cap is per service: a full `db` quota never blocks minting for another service.
  const activeCountFor = (target: InternalReadProxyService) =>
    activeTokens.filter(t => t.service === target).length;
  const selectedAtCap = activeCountFor(service) >= INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE;
  const everyServiceAtCap = INTERNAL_READ_PROXY_SERVICES.every(
    target => activeCountFor(target) >= INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE
  );
  const openMintDialog = () => {
    setService(
      INTERNAL_READ_PROXY_SERVICES.find(
        target => activeCountFor(target) < INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE
      ) ?? 'db'
    );
    setMintOpen(true);
  };
  const cliSnippet =
    revealed === null
      ? ''
      : `${CLI_QUICKSTART[revealed.service]}${revealed.firstBucket ? ` ${revealed.firstBucket}` : ''}`;

  return (
    <div className="p-6 max-w-5xl space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <KeyRound className="h-6 w-6" />
            Internal Read Proxy
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Self-serve short-lived tokens for reading internal services. Each request is subject to
            service-specific limits and audit logging.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
            disabled={!canUse || isFetching}
          >
            <RefreshCw className={`h-4 w-4 mr-2 ${isFetching ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
          <Button
            size="sm"
            onClick={openMintDialog}
            disabled={!hasTokens || hideCachedTokens || everyServiceAtCap}
          >
            <Plus className="h-4 w-4 mr-2" />
            Mint Token
          </Button>
        </div>
      </div>

      {(isError || mutationStepUpRequired || reauthRequired) && (
        <Card className="border-destructive">
          <CardHeader>
            <CardTitle className="text-base text-destructive">
              {reauthRequired
                ? 'Sign in again to continue'
                : isStepUpError
                  ? 'Fresh passkey verification required'
                  : 'Could not load tokens'}
            </CardTitle>
            <CardDescription>
              {reauthRequired
                ? 'Your current browser session cannot complete passkey verification. Sign out of this browser and sign in again to Kilo, then retry.'
                : isStepUpError
                  ? 'Managing read-proxy tokens requires a fresh passkey verification (within the last 10 minutes). Verify with your passkey to continue.'
                  : error?.message || 'Temporary error contacting internal-read-proxy.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex items-center gap-2">
            {isStepUpError ? (
              <UtsStepUpButton forceSignInAgain={reauthRequired} />
            ) : (
              <Button variant="outline" size="sm" onClick={() => void refetch()}>
                Retry
              </Button>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Your Read Proxy Tokens</CardTitle>
          <CardDescription>
            Up to {INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE} active tokens per service. Tokens
            expire automatically and are immediately invalidated on revocation, admin demotion, or
            account block.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {permissions.isError ? (
            <div className="py-8 text-center space-y-3">
              <p className="text-sm text-destructive">
                Could not verify admin permissions. Please retry.
              </p>
              <Button variant="outline" size="sm" onClick={() => void permissions.refetch()}>
                Retry
              </Button>
            </div>
          ) : !permissions.isPermissionResolved || isLoading ? (
            <p className="text-sm text-muted-foreground py-6 text-center">Loading tokens…</p>
          ) : hideCachedTokens || (isError && !hasTokens) ? (
            <p className="text-sm text-muted-foreground py-6 text-center">
              Token list unavailable. Resolve the error above and retry.
            </p>
          ) : hasTokens && allTokens.length === 0 ? (
            <div className="py-8 text-center space-y-3">
              <p className="text-sm text-muted-foreground">
                No tokens minted yet. Mint a 7-day token to start querying via{' '}
                <code>scripts/kilo-read.mjs</code>.
              </p>
              <Button size="sm" onClick={openMintDialog} disabled={isStepUpError}>
                <Plus className="h-4 w-4 mr-2" />
                Mint Your First Token
              </Button>
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Label</TableHead>
                  <TableHead>Service</TableHead>
                  <TableHead>Suffix</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Expires</TableHead>
                  <TableHead>Last Used</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {allTokens.map(token => {
                  const isRevoked = token.revokedAt !== null;
                  const isExpired = !isRevoked && new Date(token.expiresAt).getTime() <= nowMs;
                  return (
                    <TableRow key={token.tokenId}>
                      <TableCell className="font-medium">{token.name}</TableCell>
                      <TableCell>
                        <Badge
                          variant="outline"
                          title={INTERNAL_READ_PROXY_SERVICE_LABELS[token.service]}
                        >
                          {token.service}
                        </Badge>
                        {token.service === 'r2' && (
                          <div className="mt-1 flex flex-wrap gap-1">
                            {token.allowedBuckets?.map(bucket => (
                              <Badge variant="secondary" key={bucket}>
                                {bucket}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-xs">…{token.lastFour}</TableCell>
                      <TableCell>
                        {isRevoked ? (
                          <Badge variant="secondary">Revoked</Badge>
                        ) : isExpired ? (
                          <Badge variant="secondary">Expired</Badge>
                        ) : (
                          <Badge variant="default">Active</Badge>
                        )}
                      </TableCell>
                      <TableCell className="text-xs">{formatIso(token.expiresAt)}</TableCell>
                      <TableCell className="text-xs">{formatIso(token.lastUsedAt)}</TableCell>
                      <TableCell className="text-right">
                        {!isRevoked && !isExpired && (
                          <Button
                            variant="destructive"
                            size="sm"
                            disabled={revokeMutation.isPending || hideCachedTokens}
                            onClick={() =>
                              revokeMutation.mutate({
                                tokenId: token.tokenId,
                                service: token.service,
                              })
                            }
                          >
                            <Trash2 className="h-3.5 w-3.5 mr-1" />
                            Revoke
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={mintOpen} onOpenChange={setMintOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Mint Read Proxy Token</DialogTitle>
            <DialogDescription>
              The secret token is displayed once and never stored in plaintext.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label>Service</Label>
              <Select
                value={service}
                onValueChange={value => {
                  const parsed = InternalReadProxyServiceSchema.safeParse(value);
                  if (parsed.success) {
                    setService(parsed.data);
                    setAllowedBuckets([]);
                  }
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INTERNAL_READ_PROXY_SERVICES.map(option => (
                    <SelectItem key={option} value={option}>
                      {option} — {INTERNAL_READ_PROXY_SERVICE_LABELS[option]} (
                      {activeCountFor(option)}/{INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {selectedAtCap && (
                <p className="text-xs text-destructive">
                  {INTERNAL_READ_PROXY_SERVICE_LABELS[service]} already has{' '}
                  {INTERNAL_READ_PROXY_MAX_ACTIVE_PER_SERVICE} active tokens. Revoke one first.
                </p>
              )}
            </div>
            {service === 'r2' && (
              <fieldset className="space-y-2">
                <legend className="text-sm font-medium">Allowed R2 buckets</legend>
                <p className="text-xs text-muted-foreground">
                  Select one or more buckets. This token cannot access any other bucket.
                </p>
                <div className="max-h-56 space-y-1 overflow-y-auto rounded-md border p-2">
                  {InternalReadProxyR2BucketSchema.options.map(bucket => {
                    const { description, sensitivity, jurisdiction } =
                      INTERNAL_READ_PROXY_R2_BUCKETS[bucket];
                    return (
                      <label
                        key={bucket}
                        className="flex cursor-pointer items-start gap-2 rounded-md p-2 hover:bg-muted"
                      >
                        <input
                          type="checkbox"
                          className="mt-1 size-4 shrink-0"
                          checked={allowedBuckets.includes(bucket)}
                          onChange={event => {
                            const { checked } = event.currentTarget;
                            setAllowedBuckets(current =>
                              checked
                                ? [...current, bucket]
                                : current.filter(value => value !== bucket)
                            );
                          }}
                        />
                        <span className="min-w-0">
                          <span className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                            {bucket}
                            {sensitivity !== 'standard' && (
                              <Badge
                                className="capitalize"
                                variant={sensitivity === 'restricted' ? 'destructive' : 'outline'}
                              >
                                {sensitivity}
                              </Badge>
                            )}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {description}
                            {jurisdiction === 'eu' ? ' · EU' : ''}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            )}
            <div className="space-y-1.5">
              <Label htmlFor="token-label">Label</Label>
              <Input
                id="token-label"
                placeholder="e.g. Local agent debugging"
                maxLength={100}
                value={label}
                onChange={e => setLabel(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label>Expiry</Label>
              <Select
                value={String(ttlDays)}
                onValueChange={v => {
                  const next = INTERNAL_READ_PROXY_TTL_DAYS.find(days => String(days) === v);
                  if (next !== undefined) setTtlDays(next);
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INTERNAL_READ_PROXY_TTL_DAYS.map(days => (
                    <SelectItem key={days} value={String(days)}>
                      {days} {days === 1 ? 'day' : 'days'}
                      {days === INTERNAL_READ_PROXY_DEFAULT_TTL_DAYS
                        ? ' (default)'
                        : days === Math.max(...INTERNAL_READ_PROXY_TTL_DAYS)
                          ? ' (maximum)'
                          : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMintOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={
                label.trim().length === 0 ||
                selectedAtCap ||
                mintMutation.isPending ||
                (service === 'r2' && allowedBuckets.length === 0)
              }
              onClick={() =>
                mintMutation.mutate({
                  service,
                  name: label.trim(),
                  ttlDays,
                  ...(service === 'r2' ? { allowedBuckets } : {}),
                })
              }
            >
              {mintMutation.isPending ? 'Minting…' : 'Mint Token'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={revealed !== null}
        onOpenChange={open => {
          if (!open) {
            setRevealed(null);
            mintMutation.reset();
          }
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Copy Your Read Proxy Token Now</DialogTitle>
            <DialogDescription>
              This token will never be shown again. Store it via <code>kilo-read login</code> (mode
              0600) rather than committing it to code or shell history.
            </DialogDescription>
          </DialogHeader>
          {revealed && (
            <div className="space-y-4">
              {clipboardError && (
                <p className="text-xs text-destructive font-medium">{clipboardError}</p>
              )}
              <div className="space-y-1.5">
                <Label>Step 1: Run quickstart / login command</Label>
                <p className="text-xs text-muted-foreground">
                  Prompts for the token with hidden input, so nothing lands in shell history.
                </p>
                <div className="flex gap-2">
                  <Input readOnly value={cliSnippet} className="font-mono text-xs" />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void copyToClipboard(cliSnippet, 'cmd')}
                  >
                    {copiedCmd ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  </Button>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label>Step 2: Copy Bearer Token</Label>
                <p className="text-xs text-muted-foreground">
                  Paste into the hidden prompt from Step 1.
                </p>
                <div className="flex gap-2">
                  <Input readOnly value={revealed.token} className="font-mono text-xs" />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void copyToClipboard(revealed.token, 'token')}
                  >
                    {copiedToken ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  </Button>
                </div>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button
              onClick={() => {
                setRevealed(null);
                mintMutation.reset();
              }}
            >
              I Saved It
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
