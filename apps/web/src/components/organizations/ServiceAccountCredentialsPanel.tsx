'use client';

import { useCallback, useEffect, useState } from 'react';
import { Check, Copy, KeyRound, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { CREDENTIAL_SESSION_HEADER } from '@kilocode/web-shared/lib/uts-bff/credential-wire';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface BotKeyRow {
  id: string;
  name: string;
  last_four: string;
  expires_at: string;
  last_used_at: string | null;
  bot_user_id?: string | null;
}

interface OidcPolicyRow {
  id: string;
  name: string;
  bot_user_id: string;
  issuer: string;
  audience: string | null;
  subject_pattern: string;
  max_ttl_seconds: number;
  created_at: string;
  last_used_at: string | null;
}

interface ServiceAccountCredentialsPanelProps {
  organizationId: string;
  botUserId: string;
  sessionRef: string | null;
}

export function ServiceAccountCredentialsPanel({
  organizationId,
  botUserId,
  sessionRef,
}: ServiceAccountCredentialsPanelProps) {
  const sessionHeaders: Record<string, string> = sessionRef
    ? { [CREDENTIAL_SESSION_HEADER]: sessionRef }
    : {};
  const [reauthMode, setReauthMode] = useState<'none' | 'reauth' | 'sso'>('none');
  function applyReauthFromError(code?: string) {
    if (code === 'org_sso_required') {
      setReauthMode('sso');
    } else if (code === 'uts_session_stale' || code === 'insufficient_user_authentication') {
      setReauthMode('reauth');
    }
  }
  const callbackPath = `/organizations/${organizationId}/service-accounts`;
  const reauthHref =
    reauthMode === 'none'
      ? null
      : `/api/auth/uts/start?callbackPath=${encodeURIComponent(callbackPath)}${
          sessionRef ? `&reauth=${encodeURIComponent(sessionRef)}` : ''
        }${reauthMode === 'sso' ? '&sso=true' : ''}`;
  const [openTab, setOpenTab] = useState<'closed' | 'keys' | 'oidc'>('closed');

  const [keys, setKeys] = useState<BotKeyRow[]>([]);
  const [keysLoading, setKeysLoading] = useState(false);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [keyName, setKeyName] = useState('');
  const [keyDays, setKeyDays] = useState('90');
  const [mintedToken, setMintedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [submittingKey, setSubmittingKey] = useState(false);

  const [policies, setPolicies] = useState<OidcPolicyRow[]>([]);
  const [policiesLoading, setPoliciesLoading] = useState(false);
  const [policiesError, setPoliciesError] = useState<string | null>(null);
  const [policyName, setPolicyName] = useState('');
  const [issuer, setIssuer] = useState('https://token.actions.githubusercontent.com');
  const [subjectPattern, setSubjectPattern] = useState('');
  const [repoId, setRepoId] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [maxTtl, setMaxTtl] = useState('600');
  const [submittingPolicy, setSubmittingPolicy] = useState(false);

  const loadKeys = useCallback(async () => {
    setKeysLoading(true);
    setKeysError(null);
    try {
      if (!sessionRef) {
        setReauthMode('reauth');
        setKeysError('Sign in again to view or mint organization bot keys.');
        return;
      }
      const res = await fetch(`/api/organizations/${organizationId}/bot-keys`, {
        cache: 'no-store',
        headers: { [CREDENTIAL_SESSION_HEADER]: sessionRef },
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        if (err.error === 'org_sso_required') {
          setReauthMode('sso');
        } else if (
          err.error === 'uts_session_stale' ||
          err.error === 'insufficient_user_authentication'
        ) {
          setReauthMode('reauth');
        }
        setKeysError(`Failed to load API keys (${err.error ?? res.status}).`);
        return;
      }
      const data = (await res.json()) as { keys?: BotKeyRow[] };
      setKeys((data.keys ?? []).filter(k => k.bot_user_id === botUserId));
    } catch {
      setKeysError('Network error loading API keys.');
    } finally {
      setKeysLoading(false);
    }
  }, [organizationId, botUserId, sessionRef]);

  const loadPolicies = useCallback(async () => {
    setPoliciesLoading(true);
    setPoliciesError(null);
    try {
      if (!sessionRef) {
        setReauthMode('reauth');
        setPoliciesError('Sign in again to view or manage OIDC trust policies.');
        return;
      }
      const res = await fetch(`/api/organizations/${organizationId}/oidc-policies`, {
        cache: 'no-store',
        headers: { [CREDENTIAL_SESSION_HEADER]: sessionRef },
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        if (err.error === 'org_sso_required') {
          setReauthMode('sso');
        } else if (
          err.error === 'uts_session_stale' ||
          err.error === 'insufficient_user_authentication'
        ) {
          setReauthMode('reauth');
        }
        setPoliciesError(`Failed to load OIDC trust policies (${err.error ?? res.status}).`);
        return;
      }
      const data = (await res.json()) as { policies?: OidcPolicyRow[] };
      setPolicies((data.policies ?? []).filter(p => p.bot_user_id === botUserId));
    } catch {
      setPoliciesError('Network error loading OIDC trust policies.');
    } finally {
      setPoliciesLoading(false);
    }
  }, [organizationId, botUserId, sessionRef]);

  useEffect(() => {
    if (openTab === 'keys') {
      void loadKeys();
    } else if (openTab === 'oidc') {
      void loadPolicies();
    }
  }, [openTab, loadKeys, loadPolicies]);

  async function handleCreateKey(e: React.FormEvent) {
    e.preventDefault();
    if (!keyName.trim()) {
      setKeysError('Key name is required.');
      return;
    }
    const days = Number(keyDays);
    if (!Number.isInteger(days) || days < 1 || days > 365) {
      setKeysError('Expiry must be an integer between 1 and 365 days.');
      return;
    }
    setSubmittingKey(true);
    setKeysError(null);
    setMintedToken(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/bot-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...sessionHeaders },
        body: JSON.stringify({
          name: keyName.trim(),
          expires_in_days: days,
          scope: 'kilo-gateway:inference',
          bot_user_id: botUserId,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        applyReauthFromError(err.error);
        setKeysError(
          err.error === 'insufficient_user_authentication'
            ? 'Fresh sign-in or passkey step-up required to mint a bot key.'
            : `Failed to mint key (${err.error ?? res.status}).`
        );
        return;
      }
      const data = (await res.json()) as { token?: string };
      if (data.token) {
        setMintedToken(data.token);
      }
      setKeyName('');
      await loadKeys();
    } catch {
      setKeysError('Network error minting API key.');
    } finally {
      setSubmittingKey(false);
    }
  }

  async function handleRevokeKey(keyId: string) {
    setKeysError(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/bot-keys/${keyId}`, {
        method: 'DELETE',
        headers: sessionHeaders,
      });
      if (!res.ok && res.status !== 204) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        applyReauthFromError(err.error);
        setKeysError(`Failed to revoke key (${err.error ?? res.status}).`);
        return;
      }
      await loadKeys();
    } catch {
      setKeysError('Network error revoking API key.');
    }
  }

  async function handleCreatePolicy(e: React.FormEvent) {
    e.preventDefault();
    if (!policyName.trim() || !issuer.trim() || !subjectPattern.trim()) {
      setPoliciesError('Name, issuer URL, and subject pattern are required.');
      return;
    }
    const ttl = Number(maxTtl);
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > 600) {
      setPoliciesError('Max TTL must be between 60 and 600 seconds.');
      return;
    }
    const extraClaims: Record<string, string> = {};
    if (issuer.trim().replace(/\/+$/, '') === 'https://token.actions.githubusercontent.com') {
      if (repoId.trim()) extraClaims.repository_id = repoId.trim();
      if (ownerId.trim()) extraClaims.repository_owner_id = ownerId.trim();
    } else if (issuer.trim().replace(/\/+$/, '') === 'https://gitlab.com') {
      if (repoId.trim()) extraClaims.project_id = repoId.trim();
      if (ownerId.trim()) extraClaims.namespace_id = ownerId.trim();
    }

    setSubmittingPolicy(true);
    setPoliciesError(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/oidc-policies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...sessionHeaders },
        body: JSON.stringify({
          name: policyName.trim(),
          bot_user_id: botUserId,
          issuer: issuer.trim(),
          subject_pattern: subjectPattern.trim(),
          ...(Object.keys(extraClaims).length > 0 ? { extra_claims: extraClaims } : {}),
          max_ttl_seconds: ttl,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        applyReauthFromError(err.error);
        setPoliciesError(
          err.error
            ? `Failed to create OIDC policy (${err.error}).`
            : `Failed to create OIDC policy (${res.status}).`
        );
        return;
      }
      setPolicyName('');
      setSubjectPattern('');
      setRepoId('');
      setOwnerId('');
      await loadPolicies();
    } catch {
      setPoliciesError('Network error creating OIDC policy.');
    } finally {
      setSubmittingPolicy(false);
    }
  }

  async function handleRevokePolicy(policyId: string) {
    setPoliciesError(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/oidc-policies/${policyId}`, {
        method: 'DELETE',
        headers: sessionHeaders,
      });
      if (!res.ok && res.status !== 204) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        applyReauthFromError(err.error);
        setPoliciesError(`Failed to revoke OIDC policy (${err.error ?? res.status}).`);
        return;
      }
      await loadPolicies();
    } catch {
      setPoliciesError('Network error revoking OIDC policy.');
    }
  }

  async function copyMintedToken() {
    if (!mintedToken) return;
    await navigator.clipboard.writeText(mintedToken);
    setCopiedToken(true);
    setTimeout(() => setCopiedToken(false), 2000);
  }

  return (
    <div className="mt-3 border-t pt-3">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant={openTab === 'keys' ? 'default' : 'outline'}
          onClick={() => setOpenTab(cur => (cur === 'keys' ? 'closed' : 'keys'))}
        >
          <KeyRound className="mr-1.5 h-3.5 w-3.5" />
          API Keys (kilo_bot_)
        </Button>
        <Button
          type="button"
          size="sm"
          variant={openTab === 'oidc' ? 'default' : 'outline'}
          onClick={() => setOpenTab(cur => (cur === 'oidc' ? 'closed' : 'oidc'))}
        >
          <ShieldCheck className="mr-1.5 h-3.5 w-3.5" />
          OIDC Trust Policies
        </Button>
      </div>

      {openTab === 'keys' && (
        <div className="mt-3 space-y-3 rounded-md border p-3">
          {keysError && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
              <span>{keysError}</span>
              {reauthHref && (
                <a href={reauthHref} className="font-medium underline">
                  {reauthMode === 'sso' ? 'Sign in with SSO' : 'Sign in again'}
                </a>
              )}
            </div>
          )}
          {mintedToken && (
            <div className="rounded-md border border-green-500/40 bg-green-500/10 p-2.5 text-xs">
              <p className="font-medium">Copy this bot key now — it will not be shown again:</p>
              <div className="mt-1.5 flex items-center gap-2">
                <code className="flex-1 break-all rounded bg-background px-2 py-1 font-mono">
                  {mintedToken}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void copyMintedToken()}
                >
                  {copiedToken ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </Button>
              </div>
            </div>
          )}

          <form onSubmit={e => void handleCreateKey(e)} className="grid gap-2 sm:grid-cols-3">
            <div>
              <Label htmlFor={`sa-key-name-${botUserId}`} className="text-xs">
                Key Name
              </Label>
              <Input
                id={`sa-key-name-${botUserId}`}
                value={keyName}
                onChange={e => setKeyName(e.target.value)}
                placeholder="e.g. prod-worker"
                maxLength={100}
              />
            </div>
            <div>
              <Label htmlFor={`sa-key-days-${botUserId}`} className="text-xs">
                Expires (days)
              </Label>
              <Input
                id={`sa-key-days-${botUserId}`}
                type="number"
                min={1}
                max={365}
                value={keyDays}
                onChange={e => setKeyDays(e.target.value)}
              />
            </div>
            <div className="flex items-end">
              <Button type="submit" size="sm" disabled={submittingKey} className="w-full">
                <Plus className="mr-1 h-3.5 w-3.5" />
                {submittingKey ? 'Minting...' : 'Mint Bot Key'}
              </Button>
            </div>
          </form>

          {keysLoading ? (
            <p className="text-xs text-muted-foreground">Loading keys...</p>
          ) : keys.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No active bot keys bound to this service account yet.
            </p>
          ) : (
            <div className="space-y-1.5">
              {keys.map(k => (
                <div
                  key={k.id}
                  className="flex items-center justify-between rounded border px-2.5 py-1.5 text-xs"
                >
                  <div>
                    <span className="font-medium">{k.name}</span>{' '}
                    <span className="font-mono text-muted-foreground">…{k.last_four}</span>
                    <span className="ml-2 text-muted-foreground">
                      expires {new Date(k.expires_at).toLocaleDateString()}
                    </span>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void handleRevokeKey(k.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-destructive" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {openTab === 'oidc' && (
        <div className="mt-3 space-y-3 rounded-md border p-3">
          {policiesError && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-destructive">
              <span>{policiesError}</span>
              {reauthHref && (
                <a href={reauthHref} className="font-medium underline">
                  {reauthMode === 'sso' ? 'Sign in with SSO' : 'Sign in again'}
                </a>
              )}
            </div>
          )}

          <form onSubmit={e => void handleCreatePolicy(e)} className="space-y-2">
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <Label htmlFor={`sa-oidc-name-${botUserId}`} className="text-xs">
                  Policy Name
                </Label>
                <Input
                  id={`sa-oidc-name-${botUserId}`}
                  value={policyName}
                  onChange={e => setPolicyName(e.target.value)}
                  placeholder="e.g. github-main-ci"
                  maxLength={100}
                />
              </div>
              <div>
                <Label htmlFor={`sa-oidc-ttl-${botUserId}`} className="text-xs">
                  Max Token TTL (60–600s)
                </Label>
                <Input
                  id={`sa-oidc-ttl-${botUserId}`}
                  type="number"
                  min={60}
                  max={600}
                  value={maxTtl}
                  onChange={e => setMaxTtl(e.target.value)}
                />
              </div>
            </div>
            <div>
              <Label htmlFor={`sa-oidc-issuer-${botUserId}`} className="text-xs">
                OIDC Issuer URL (HTTPS)
              </Label>
              <Input
                id={`sa-oidc-issuer-${botUserId}`}
                value={issuer}
                onChange={e => setIssuer(e.target.value)}
                placeholder="https://token.actions.githubusercontent.com"
              />
            </div>
            <div>
              <Label htmlFor={`sa-oidc-sub-${botUserId}`} className="text-xs">
                Subject Pattern (exact or bounded *)
              </Label>
              <Input
                id={`sa-oidc-sub-${botUserId}`}
                value={subjectPattern}
                onChange={e => setSubjectPattern(e.target.value)}
                placeholder="repo:org/repo:ref:refs/heads/main"
              />
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <div>
                <Label htmlFor={`sa-oidc-repoid-${botUserId}`} className="text-xs">
                  Repository / Project ID (GitHub/GitLab)
                </Label>
                <Input
                  id={`sa-oidc-repoid-${botUserId}`}
                  value={repoId}
                  onChange={e => setRepoId(e.target.value)}
                  placeholder="Numeric repository_id or project_id"
                />
              </div>
              <div>
                <Label htmlFor={`sa-oidc-ownerid-${botUserId}`} className="text-xs">
                  Owner / Namespace ID (GitHub/GitLab)
                </Label>
                <Input
                  id={`sa-oidc-ownerid-${botUserId}`}
                  value={ownerId}
                  onChange={e => setOwnerId(e.target.value)}
                  placeholder="Numeric repository_owner_id or namespace_id"
                />
              </div>
            </div>
            <Button type="submit" size="sm" disabled={submittingPolicy}>
              <Plus className="mr-1 h-3.5 w-3.5" />
              {submittingPolicy ? 'Adding Policy...' : 'Add OIDC Trust Policy'}
            </Button>
          </form>

          {policiesLoading ? (
            <p className="text-xs text-muted-foreground">Loading OIDC policies...</p>
          ) : policies.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No active OIDC trust policies for this service account yet.
            </p>
          ) : (
            <div className="space-y-1.5">
              {policies.map(p => (
                <div
                  key={p.id}
                  className="flex items-center justify-between rounded border px-2.5 py-1.5 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium">
                      {p.name}{' '}
                      <span className="font-normal text-muted-foreground">
                        (max {p.max_ttl_seconds}s)
                      </span>
                    </div>
                    <div className="truncate font-mono text-muted-foreground">
                      {p.issuer} · {p.subject_pattern}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => void handleRevokePolicy(p.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-destructive" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
