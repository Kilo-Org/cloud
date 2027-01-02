'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
  type InternalReadProxyTtlDays,
} from '@kilocode/sts-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Check, KeyRound, Plus, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { STEP_UP_REQUIRED_ERROR } from '@/lib/admin/admin-error-codes';
import { useBrowserViewer, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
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

type RevealedToken = {
  token: string;
  service: InternalReadProxyService;
  firstBucket?: InternalReadProxyR2Bucket;
  // Viewer/session the token was minted for; visibility is bound to it (see below).
  viewerKey: string | undefined;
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
  billing: 'node scripts/kilo-read.mjs login --service billing',
  posthog:
    'node scripts/kilo-read.mjs login --service posthog && node scripts/kilo-read.mjs posthog flags --active STALE',
  pylon:
    'node scripts/kilo-read.mjs login --service pylon && node scripts/kilo-read.mjs pylon search --days 7',
};

/**
 * A minted bearer is visible only to the exact viewer/session that minted it, only while
 * that viewer is resolved and still holds the read-proxy permission. Any mismatch (sign-out,
 * viewer change, permission loss, pending resolution) hides it.
 */
export function resolveVisibleRevealedToken(
  revealed: RevealedToken | null,
  viewerKey: string | undefined,
  canUse: boolean
): RevealedToken | null {
  return revealed !== null && viewerKey !== undefined && revealed.viewerKey === viewerKey && canUse
    ? revealed
    : null;
}

function formatIso(iso: string | null): string {
  if (iso === null) return 'Never';
  return new Date(iso).toLocaleString();
}

function AdminReadProxyView({ isRetiredRef }: { isRetiredRef: { current: boolean } }) {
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
  const viewer = useBrowserViewer();
  const viewerKey = viewer.kiloUserId ?? viewer.id;
  const viewerKeyRef = useRef(viewerKey);
  useEffect(() => {
    viewerKeyRef.current = viewerKey;
  }, [viewerKey]);
  // The reveal outlives nothing: sign-out, a different viewer, or permission loss clears the
  // minted bearer from state instead of leaving it visible to the next operator.
  useEffect(() => {
    if (revealed !== null && revealed.viewerKey !== viewerKey) setRevealed(null);
  }, [revealed, viewerKey]);
  useEffect(() => {
    if (permissions.isPermissionResolved && !permissions.canUseInternalReadProxy) {
      setRevealed(null);
    }
  }, [permissions.isPermissionResolved, permissions.canUseInternalReadProxy]);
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
  const visibleRevealed = resolveVisibleRevealedToken(revealed, viewerKey, canUse);

  const { data, isLoading, isSuccess, isError, error, refetch, isFetching } = useQuery({
    ...trpc.admin.readProxy.listTokens.queryOptions(),
    enabled: canUse,
    retry: false,
  });
  const invalidate = () => {
    void queryClient.invalidateQueries({
      queryKey: trpc.admin.readProxy.listTokens.queryKey(),
    });
  };

  const handleMutationError = (err: { message: string }) => {
    if (err.message === STEP_UP_REQUIRED_ERROR) {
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
      const startedAsViewer = viewerKeyRef.current;
      const result = await rawMintToken(variables, context);
      // A late response that lands after a viewer change must not reveal the bearer.
      if (isRetiredRef.current || viewerKeyRef.current !== startedAsViewer) {
        return { summary: result.summary };
      }
      const [firstBucket] = result.summary.allowedBuckets ?? [];
      setRevealed({
        token: result.token,
        service: variables.service ?? 'db',
        ...(firstBucket === undefined ? {} : { firstBucket }),
        viewerKey: startedAsViewer,
      });
      return { summary: result.summary };
    },
    onSuccess: () => {
      if (isRetiredRef.current) return;
      setMutationStepUpRequired(false);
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
      if (isRetiredRef.current) return;
      if (err.message === STEP_UP_REQUIRED_ERROR) {
        setMintOpen(false);
      }
      handleMutationError(err);
    },
  });

  const revokeMutation = useMutation(
    trpc.admin.readProxy.revokeToken.mutationOptions({
      onSuccess: () => {
        if (isRetiredRef.current) return;
        setMutationStepUpRequired(false);
        invalidate();
        toast.success('Token revoked immediately.');
      },
      onError: err => {
        if (isRetiredRef.current) return;
        handleMutationError(err);
      },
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
    error?.message === STEP_UP_REQUIRED_ERROR || mutationStepUpRequired || reauthRequired;
  const nowMs = Date.now();
  const allTokens = isSuccess ? (data?.tokens ?? []) : [];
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
    visibleRevealed === null
      ? ''
      : `${CLI_QUICKSTART[visibleRevealed.service]}${visibleRevealed.firstBucket ? ` ${visibleRevealed.firstBucket}` : ''}`;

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
            disabled={!isSuccess || isStepUpError || everyServiceAtCap}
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
          ) : isError ? (
            <p className="text-sm text-muted-foreground py-6 text-center">
              Token list unavailable. Resolve the error above and retry.
            </p>
          ) : isSuccess && allTokens.length === 0 ? (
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
                            disabled={revokeMutation.isPending}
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
              <Label htmlFor="token-service">Service</Label>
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
                <SelectTrigger id="token-service">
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
                    const { description, sensitivity } = INTERNAL_READ_PROXY_R2_BUCKETS[bucket];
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
                              <Badge className="capitalize" variant="outline">
                                {sensitivity}
                              </Badge>
                            )}
                          </span>
                          <span className="block text-xs text-muted-foreground">{description}</span>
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
              <Label htmlFor="token-expiry">Expiry</Label>
              <Select
                value={String(ttlDays)}
                onValueChange={v => {
                  const next = INTERNAL_READ_PROXY_TTL_DAYS.find(days => String(days) === v);
                  if (next !== undefined) setTtlDays(next);
                }}
              >
                <SelectTrigger id="token-expiry">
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
        open={visibleRevealed !== null}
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
          {visibleRevealed && (
            <div className="space-y-4">
              {clipboardError && (
                <p role="alert" className="text-xs text-destructive font-medium">
                  {clipboardError}
                </p>
              )}
              <div className="space-y-1.5">
                <Label htmlFor="token-quickstart-command">
                  Step 1: Run quickstart / login command
                </Label>
                <p className="text-xs text-muted-foreground">
                  Prompts for the token with hidden input, so nothing lands in shell history.
                </p>
                <div className="flex gap-2">
                  <Input
                    id="token-quickstart-command"
                    readOnly
                    value={cliSnippet}
                    className="font-mono text-xs"
                  />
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
                <Label htmlFor="token-bearer-value">{'Step 2: Copy Bearer'} Token</Label>
                <p className="text-xs text-muted-foreground">
                  Paste into the hidden prompt from Step 1.
                </p>
                <div className="flex gap-2">
                  <Input
                    id="token-bearer-value"
                    readOnly
                    value={visibleRevealed.token}
                    className="font-mono text-xs"
                  />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void copyToClipboard(visibleRevealed.token, 'token')}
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

export default function AdminReadProxyPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const viewer = useBrowserViewer();
  const utsStatus = useUtsBrowserStatus();
  const status = viewer.status;
  const viewerIdentity = viewer.kiloUserId ?? viewer.id;
  const identityPending = viewer.identityPending;
  const isAdmin = viewer.isAdmin;
  const viewerSession = utsStatus?.viewerSession;
  const retiredRef = useRef(false);
  const reloadedRef = useRef(false);
  const [retired, setRetired] = useState(false);
  const lastViewerIdentityRef = useRef<string | undefined>(undefined);
  const lastViewerSessionRef = useRef<string | null>(null);

  const cancelAndRemoveQueries = useCallback(() => {
    const listTokensFilter = { queryKey: trpc.admin.readProxy.listTokens.queryKey() };
    void queryClient.cancelQueries(listTokensFilter);
    queryClient.removeQueries(listTokensFilter);
    const permissionsFilter = { queryKey: trpc.admin.getPermissions.queryKey() };
    void queryClient.cancelQueries(permissionsFilter);
    queryClient.removeQueries(permissionsFilter);
  }, [queryClient, trpc]);

  const retire = useCallback(
    (reload: boolean) => {
      retiredRef.current = true;
      cancelAndRemoveQueries();
      setRetired(true);
      if (reload && !reloadedRef.current) {
        reloadedRef.current = true;
        window.location.reload();
      }
    },
    [cancelAndRemoveQueries]
  );

  useLayoutEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      retire(true);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [retire]);

  // Unavailable session/viewer reads publish no established identity; keep the last signed-in
  // values so a transient gap neither retires the view nor hides a later real replacement.
  const previousViewerIdentity = lastViewerIdentityRef.current;
  const previousViewerSession = lastViewerSessionRef.current;
  const viewerIdentityChanged =
    previousViewerIdentity !== undefined &&
    viewerIdentity !== undefined &&
    previousViewerIdentity !== viewerIdentity;
  const viewerSessionChanged =
    previousViewerSession !== null &&
    viewerSession !== null &&
    viewerSession !== undefined &&
    previousViewerSession !== viewerSession;
  const lostAdminRole =
    status === 'authenticated' && identityPending === false && isAdmin === false;
  const shouldRetire =
    status === 'unauthenticated' || viewerIdentityChanged || viewerSessionChanged || lostAdminRole;

  useLayoutEffect(() => {
    if (viewerIdentity !== undefined) lastViewerIdentityRef.current = viewerIdentity;
    if (viewerSession !== null && viewerSession !== undefined) {
      lastViewerSessionRef.current = viewerSession;
    }
    if (shouldRetire) retire(false);
  }, [viewerIdentity, viewerSession, shouldRetire, retire]);

  if (retired || retiredRef.current || shouldRetire) return null;
  return <AdminReadProxyView isRetiredRef={retiredRef} />;
}
