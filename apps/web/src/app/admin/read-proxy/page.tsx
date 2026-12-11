'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Check, KeyRound, Plus, RefreshCw, ShieldAlert, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useTRPC } from '@/lib/trpc/utils';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import { StepUpSignInAgainButton } from '@/components/admin/step-up/StepUpSignInAgainButton';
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

type TtlDays = 1 | 7 | 30;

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
  const [ttlDays, setTtlDays] = useState<TtlDays>(7);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  const [mutationStepUpRequired, setMutationStepUpRequired] = useState(false);

  const canUse = permissions.isPermissionResolved && permissions.canUseInternalReadProxy;

  const { data, isLoading, isSuccess, isError, error, refetch, isFetching } = useQuery({
    ...trpc.admin.readProxy.listTokens.queryOptions({ service: 'db' }),
    enabled: canUse,
    retry: false,
  });
  const invalidate = () => {
    void queryClient.invalidateQueries({
      queryKey: trpc.admin.readProxy.listTokens.queryKey({ service: 'db' }),
    });
  };

  const mintMutation = useMutation(
    trpc.admin.readProxy.mintToken.mutationOptions({
      onSuccess: result => {
        setMutationStepUpRequired(false);
        invalidate();
        setMintOpen(false);
        setLabel('');
        setTtlDays(7);
        setRevealedToken(result.token);
        setCopiedToken(false);
        setCopiedCmd(false);
        setClipboardError(null);
        toast.success('Read proxy token minted. Copy it now — it will not be shown again.');
      },
      onError: err => {
        if (err.message === 'uts_step_up_required') {
          setMutationStepUpRequired(true);
          setMintOpen(false);
        }
        toast.error(
          err.message === 'uts_step_up_required'
            ? 'Fresh UTS passkey verification required (within 10 minutes). Sign in again to continue.'
            : err.message
        );
      },
    })
  );

  const revokeMutation = useMutation(
    trpc.admin.readProxy.revokeToken.mutationOptions({
      onSuccess: () => {
        setMutationStepUpRequired(false);
        invalidate();
        toast.success('Token revoked immediately.');
      },
      onError: err => {
        if (err.message === 'uts_step_up_required') {
          setMutationStepUpRequired(true);
        }
        toast.error(
          err.message === 'uts_step_up_required'
            ? 'Fresh UTS passkey verification required (within 10 minutes). Sign in again to continue.'
            : err.message
        );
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

  const isStepUpError = error?.message === 'uts_step_up_required' || mutationStepUpRequired;
  const nowMs = Date.now();
  const allTokens = isSuccess ? (data?.tokens ?? []) : [];
  const activeTokens = allTokens.filter(
    t => t.revokedAt === null && new Date(t.expiresAt).getTime() > nowMs
  );

  // Token-free quickstart command: prompts with no-echo TTY input so the bearer never enters shell history.
  const cliSnippet =
    'node scripts/kilo-read.mjs login --service db && node scripts/kilo-read.mjs sql "SELECT count(*) FROM kilocode_users"';

  return (
    <div className="p-6 max-w-5xl space-y-6">
      <div className="flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <KeyRound className="h-6 w-6" />
            Internal Read Proxy
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            Self-serve short-lived read-only tokens for querying internal services (read replica).
            Every query runs in a read-only transaction with strict timeouts, row caps, and full
            audit logging.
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
            onClick={() => setMintOpen(true)}
            disabled={!isSuccess || isStepUpError || activeTokens.length >= 2}
          >
            <Plus className="h-4 w-4 mr-2" />
            Mint Token ({isSuccess ? `${activeTokens.length}/2` : '…'})
          </Button>
        </div>
      </div>

      {(isError || mutationStepUpRequired) && (
        <Card className="border-destructive">
          <CardHeader>
            <CardTitle className="text-base text-destructive">
              {isStepUpError ? 'Fresh passkey verification required' : 'Could not load tokens'}
            </CardTitle>
            <CardDescription>
              {isStepUpError
                ? 'Managing read-proxy tokens requires a fresh UTS passkey step-up (within the last 10 minutes). Sign out and sign in again with your passkey to continue.'
                : error?.message || 'Temporary error contacting internal-read-proxy.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex items-center gap-2">
            {isStepUpError ? (
              <StepUpSignInAgainButton />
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
          <CardTitle className="text-base">
            Your Read Proxy Tokens (PostgreSQL Read Replica)
          </CardTitle>
          <CardDescription>
            Up to 2 active tokens per service. Tokens expire automatically and are immediately
            invalidated on revocation, admin demotion, or account block.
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
                No tokens minted yet. Mint a 7-day read-replica token to start querying via{' '}
                <code>scripts/kilo-read.mjs</code>.
              </p>
              <Button size="sm" onClick={() => setMintOpen(true)} disabled={isStepUpError}>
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
                        <Badge variant="outline">{token.service}</Badge>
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
                            onClick={() => revokeMutation.mutate({ tokenId: token.tokenId })}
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
              <Select value="db" disabled>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="db">db — Application Read Replica (PostgreSQL)</SelectItem>
                  <SelectItem value="axiom" disabled>
                    axiom — Coming soon
                  </SelectItem>
                  <SelectItem value="posthog" disabled>
                    posthog — Coming soon
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="token-label">Label</Label>
              <Input
                id="token-label"
                placeholder="e.g. Local agent debugging"
                maxLength={80}
                value={label}
                onChange={e => setLabel(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label>Expiry</Label>
              <Select value={String(ttlDays)} onValueChange={v => setTtlDays(Number(v) as TtlDays)}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">1 day</SelectItem>
                  <SelectItem value="7">7 days (default)</SelectItem>
                  <SelectItem value="30">30 days (maximum)</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMintOpen(false)}>
              Cancel
            </Button>
            <Button
              disabled={label.trim().length === 0 || mintMutation.isPending}
              onClick={() =>
                mintMutation.mutate({
                  service: 'db',
                  name: label.trim(),
                  ttlDays,
                })
              }
            >
              {mintMutation.isPending ? 'Minting…' : 'Mint Token'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={revealedToken !== null}
        onOpenChange={open => {
          if (!open) {
            setRevealedToken(null);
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
          {revealedToken && (
            <div className="space-y-4">
              {clipboardError && (
                <p className="text-xs text-destructive font-medium">{clipboardError}</p>
              )}
              <div className="space-y-1.5">
                <Label>Bearer Token</Label>
                <div className="flex gap-2">
                  <Input readOnly value={revealedToken} className="font-mono text-xs" />
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void copyToClipboard(revealedToken, 'token')}
                  >
                    {copiedToken ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  </Button>
                </div>
              </div>
              <div className="space-y-1.5">
                <Label>Quickstart Command (prompts for token with hidden input)</Label>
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
            </div>
          )}
          <DialogFooter>
            <Button
              onClick={() => {
                setRevealedToken(null);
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
