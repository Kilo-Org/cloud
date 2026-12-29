'use client';

import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { Check, Copy, KeyRound, Plus, ShieldCheck, Trash2 } from 'lucide-react';
import { CREDENTIAL_SESSION_HEADER } from '@kilocode/web-shared/lib/uts-bff/credential-wire';
import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
  UTS_MULTI_TENANT_OIDC_PINNING,
  UTS_OIDC_DEFAULT_TTL_SECONDS,
  UTS_OIDC_MAX_TTL_SECONDS,
  UTS_OIDC_MIN_TTL_SECONDS,
} from '@kilocode/uts-contracts';
import { appShellHandoffStartPath } from '@/lib/app-shell/shell-paths';
import { utsStartHref } from '@/lib/auth/uts-start-path';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface ServiceAccountSummary {
  id: string;
  name: string;
  kiloUserId: string;
}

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

interface ExtraClaimRow {
  key: string;
  value: string;
}

interface OidcPreset {
  id: string;
  label: string;
  issuer: string;
  issuerPlaceholder: string;
  audiencePlaceholder: string;
  subjectPlaceholder: string;
  starterClaims: ExtraClaimRow[];
}

type ReauthMode = 'none' | 'reauth' | 'sso';
type LoadStatus = 'loading' | 'ready' | 'error';

const CUSTOM_OIDC_PRESET: OidcPreset = {
  id: 'custom',
  label: 'Custom HTTPS OIDC Issuer',
  issuer: '',
  issuerPlaceholder: 'https://idp.example.com',
  audiencePlaceholder: 'https://uts.kiloapps.io (default)',
  subjectPlaceholder: 'my-service:*',
  starterClaims: [],
};

function cloneStarterClaims(preset: OidcPreset): ExtraClaimRow[] {
  return preset.starterClaims.map(row => ({ ...row }));
}

function requiredClaimRows(
  pinning: (typeof UTS_MULTI_TENANT_OIDC_PINNING)[keyof typeof UTS_MULTI_TENANT_OIDC_PINNING]
): ExtraClaimRow[] {
  return [...(pinning.requiredNumericClaims ?? []), ...(pinning.requiredNonEmptyClaims ?? [])].map(
    key => ({ key, value: '' })
  );
}

const GITHUB_ACTIONS_PINNING = UTS_MULTI_TENANT_OIDC_PINNING.github;
const GITLAB_PINNING = UTS_MULTI_TENANT_OIDC_PINNING.gitlab;
const GOOGLE_PINNING = UTS_MULTI_TENANT_OIDC_PINNING.google;
const TERRAFORM_CLOUD_PINNING = UTS_MULTI_TENANT_OIDC_PINNING.terraform;

const OIDC_PRESETS: readonly [OidcPreset, ...OidcPreset[]] = [
  {
    id: 'github',
    label: 'GitHub Actions',
    issuer: GITHUB_ACTIONS_PINNING.issuer,
    issuerPlaceholder: GITHUB_ACTIONS_PINNING.issuer,
    audiencePlaceholder: 'https://uts.kiloapps.io (default)',
    subjectPlaceholder: 'repo:acme@<owner-id>/app@<repo-id>:ref:refs/heads/main',
    starterClaims: requiredClaimRows(GITHUB_ACTIONS_PINNING),
  },
  {
    id: 'gitlab',
    label: 'GitLab CI',
    issuer: GITLAB_PINNING.issuer,
    issuerPlaceholder: GITLAB_PINNING.issuer,
    audiencePlaceholder: 'https://uts.kiloapps.io (default)',
    subjectPlaceholder: 'project_path:acme/app:ref_type:branch:ref:main',
    starterClaims: requiredClaimRows(GITLAB_PINNING),
  },
  {
    id: 'gcp',
    label: 'Google Cloud / GKE',
    issuer: GOOGLE_PINNING.issuer,
    issuerPlaceholder: GOOGLE_PINNING.issuer,
    audiencePlaceholder: 'https://uts.kiloapps.io (default)',
    subjectPlaceholder: '109876543210987654321',
    starterClaims: [{ key: 'email', value: '' }],
  },
  {
    id: 'aws-eks',
    label: 'AWS EKS / Kubernetes',
    issuer: '',
    issuerPlaceholder: 'https://oidc.eks.<region>.amazonaws.com/id/<cluster-id>',
    audiencePlaceholder: 'https://uts.kiloapps.io (default)',
    subjectPlaceholder: 'system:serviceaccount:default:my-worker',
    starterClaims: [],
  },
  {
    id: 'circleci',
    label: 'CircleCI',
    issuer: '',
    issuerPlaceholder: 'https://oidc.circleci.com/org/<circleci-org-uuid>',
    audiencePlaceholder: '<circleci-org-uuid> (required by CircleCI)',
    subjectPlaceholder: 'org/<org-uuid>/project/<project-uuid>/user/*',
    starterClaims: [],
  },
  {
    id: 'bitbucket',
    label: 'Bitbucket Pipelines',
    issuer: '',
    issuerPlaceholder:
      'https://api.bitbucket.org/2.0/workspaces/<workspace>/pipelines-config/identity/oidc',
    audiencePlaceholder: 'ari:cloud:bitbucket::workspace/<workspace-uuid>',
    subjectPlaceholder: '{<repo-uuid>}:*',
    starterClaims: [],
  },
  {
    id: 'azure',
    label: 'Azure / Entra ID',
    issuer: '',
    issuerPlaceholder: 'https://login.microsoftonline.com/<tenant-id>/v2.0',
    audiencePlaceholder: 'api://AzureADTokenExchange',
    subjectPlaceholder: '<managed-identity-object-id>',
    starterClaims: [{ key: 'tid', value: '' }],
  },
  {
    id: 'vercel',
    label: 'Vercel',
    issuer: '',
    issuerPlaceholder: 'https://oidc.vercel.com/<team-slug>',
    audiencePlaceholder: 'https://uts.kiloapps.io (default)',
    subjectPlaceholder: 'owner:<team>:project:<project>:environment:production',
    starterClaims: [],
  },
  {
    id: 'terraform',
    label: 'Terraform Cloud',
    issuer: TERRAFORM_CLOUD_PINNING.issuer,
    issuerPlaceholder: TERRAFORM_CLOUD_PINNING.issuer,
    audiencePlaceholder: 'https://uts.kiloapps.io (default)',
    subjectPlaceholder: 'organization:<org>:project:<proj>:workspace:<ws>:run_phase:*',
    starterClaims: requiredClaimRows(TERRAFORM_CLOUD_PINNING),
  },
  CUSTOM_OIDC_PRESET,
];

const INITIAL_OIDC_PRESET = OIDC_PRESETS[0];

function reauthModeForError(code: string | undefined): ReauthMode | null {
  if (code === 'org_sso_required') return 'sso';
  if (code === 'uts_session_stale' || code === 'insufficient_user_authentication') return 'reauth';
  return null;
}

function ReauthForm({
  organizationId,
  sessionRef,
  mode,
}: Readonly<{
  organizationId: string;
  sessionRef: string;
  mode: ReauthMode;
}>) {
  if (mode === 'none') return null;
  const action = utsStartHref({
    callbackPath: appShellHandoffStartPath({
      page: 'organization-service-accounts',
      organizationId,
    }),
    reauth: sessionRef,
    sso: mode === 'sso',
  });
  return (
    <form method="POST" action={action}>
      <Button type="submit" size="sm" variant="outline">
        {mode === 'sso' ? 'Sign in with SSO' : 'Sign in again'}
      </Button>
    </form>
  );
}

function ServiceAccountCredentialsCard({
  organizationId,
  sessionRef,
  account,
}: Readonly<{
  organizationId: string;
  sessionRef: string;
  account: ServiceAccountSummary;
}>) {
  const [reauthMode, setReauthMode] = useState<ReauthMode>('none');

  const [keys, setKeys] = useState<BotKeyRow[]>([]);
  const [keysStatus, setKeysStatus] = useState<LoadStatus>('loading');
  const [keysError, setKeysError] = useState<string | null>(null);
  const [keyName, setKeyName] = useState('');
  const [keyDays, setKeyDays] = useState(String(UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS));
  const [mintedToken, setMintedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [submittingKey, setSubmittingKey] = useState(false);
  const [revokingKeyId, setRevokingKeyId] = useState<string | null>(null);

  const [policies, setPolicies] = useState<OidcPolicyRow[]>([]);
  const [policiesStatus, setPoliciesStatus] = useState<LoadStatus>('loading');
  const [policiesError, setPoliciesError] = useState<string | null>(null);
  const [presetId, setPresetId] = useState(INITIAL_OIDC_PRESET.id);
  const [policyName, setPolicyName] = useState('');
  const [issuer, setIssuer] = useState(INITIAL_OIDC_PRESET.issuer);
  const [audience, setAudience] = useState('');
  const [subjectPattern, setSubjectPattern] = useState('');
  const [extraClaimRows, setExtraClaimRows] = useState<ExtraClaimRow[]>(() =>
    cloneStarterClaims(INITIAL_OIDC_PRESET)
  );
  const [maxTtl, setMaxTtl] = useState(String(UTS_OIDC_DEFAULT_TTL_SECONDS));
  const [submittingPolicy, setSubmittingPolicy] = useState(false);
  const [revokingPolicyId, setRevokingPolicyId] = useState<string | null>(null);

  const activePreset = OIDC_PRESETS.find(preset => preset.id === presetId) ?? CUSTOM_OIDC_PRESET;
  const sessionHeaders = useMemo<Record<string, string>>(
    () => ({ [CREDENTIAL_SESSION_HEADER]: sessionRef }),
    [sessionRef]
  );

  const applyReauthFromError = useCallback((code?: string) => {
    const mode = reauthModeForError(code);
    if (mode) setReauthMode(mode);
  }, []);

  const handleSelectPreset = (nextId: string) => {
    setPresetId(nextId);
    const preset = OIDC_PRESETS.find(item => item.id === nextId);
    if (!preset) return;
    setIssuer(preset.issuer);
    setAudience('');
    setSubjectPattern('');
    setExtraClaimRows(cloneStarterClaims(preset));
  };

  const loadKeys = useCallback(async () => {
    setKeysStatus('loading');
    setKeysError(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/bot-keys`, {
        cache: 'no-store',
        headers: sessionHeaders,
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        applyReauthFromError(err.error);
        setKeysError(`Failed to load API keys (${err.error ?? res.status}).`);
        setKeysStatus('error');
        return;
      }
      const data = (await res.json()) as { keys?: BotKeyRow[] };
      setKeys((data.keys ?? []).filter(k => k.bot_user_id === account.kiloUserId));
      setKeysStatus('ready');
    } catch {
      setKeysError('Network error loading API keys.');
      setKeysStatus('error');
    }
  }, [organizationId, account.kiloUserId, sessionHeaders, applyReauthFromError]);

  const loadPolicies = useCallback(async () => {
    setPoliciesStatus('loading');
    setPoliciesError(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/oidc-policies`, {
        cache: 'no-store',
        headers: sessionHeaders,
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        applyReauthFromError(err.error);
        setPoliciesError(`Failed to load OIDC trust policies (${err.error ?? res.status}).`);
        setPoliciesStatus('error');
        return;
      }
      const data = (await res.json()) as { policies?: OidcPolicyRow[] };
      setPolicies((data.policies ?? []).filter(p => p.bot_user_id === account.kiloUserId));
      setPoliciesStatus('ready');
    } catch {
      setPoliciesError('Network error loading OIDC trust policies.');
      setPoliciesStatus('error');
    }
  }, [organizationId, account.kiloUserId, sessionHeaders, applyReauthFromError]);

  useEffect(() => {
    void loadKeys();
    void loadPolicies();
  }, [loadKeys, loadPolicies]);

  async function handleCreateKey(e: FormEvent) {
    e.preventDefault();
    if (!keyName.trim()) {
      setKeysError('Key name is required.');
      return;
    }
    const days = Number(keyDays);
    if (!Number.isInteger(days) || days < 1 || days > UTS_CREDENTIAL_MAX_LIFETIME_DAYS) {
      setKeysError(
        `Expiry must be an integer between 1 and ${UTS_CREDENTIAL_MAX_LIFETIME_DAYS} days.`
      );
      return;
    }
    setSubmittingKey(true);
    setKeysError(null);
    setMintedToken(null);
    setCopiedToken(false);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/bot-keys`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...sessionHeaders },
        body: JSON.stringify({
          name: keyName.trim(),
          expires_in_days: days,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          bot_user_id: account.kiloUserId,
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
    setRevokingKeyId(keyId);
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
    } finally {
      setRevokingKeyId(null);
    }
  }

  async function handleCreatePolicy(e: FormEvent) {
    e.preventDefault();
    if (!policyName.trim() || !issuer.trim() || !subjectPattern.trim()) {
      setPoliciesError('Name, issuer URL, and subject pattern are required.');
      return;
    }
    const ttl = Number(maxTtl);
    if (
      !Number.isInteger(ttl) ||
      ttl < UTS_OIDC_MIN_TTL_SECONDS ||
      ttl > UTS_OIDC_MAX_TTL_SECONDS
    ) {
      setPoliciesError(
        `Max TTL must be between ${UTS_OIDC_MIN_TTL_SECONDS} and ${UTS_OIDC_MAX_TTL_SECONDS} seconds.`
      );
      return;
    }
    const extraClaims: Record<string, string> = {};
    for (const row of extraClaimRows) {
      const claimKey = row.key.trim();
      const claimValue = row.value.trim();
      if (claimKey && claimValue) extraClaims[claimKey] = claimValue;
    }

    setSubmittingPolicy(true);
    setPoliciesError(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/oidc-policies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...sessionHeaders },
        body: JSON.stringify({
          name: policyName.trim(),
          bot_user_id: account.kiloUserId,
          issuer: issuer.trim(),
          ...(audience.trim() ? { audience: audience.trim() } : {}),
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
      setAudience('');
      setSubjectPattern('');
      setExtraClaimRows(cloneStarterClaims(activePreset));
      await loadPolicies();
    } catch {
      setPoliciesError('Network error creating OIDC policy.');
    } finally {
      setSubmittingPolicy(false);
    }
  }

  async function handleRevokePolicy(policyId: string) {
    setPoliciesError(null);
    setRevokingPolicyId(policyId);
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
    } finally {
      setRevokingPolicyId(null);
    }
  }

  async function copyMintedToken() {
    if (!mintedToken) return;
    try {
      await navigator.clipboard.writeText(mintedToken);
      setKeysError(null);
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2000);
    } catch {
      setCopiedToken(false);
      setKeysError('Failed to copy API key to clipboard.');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{account.name}</CardTitle>
        <CardDescription>
          Manage service-account API keys and OIDC trust policies for this account.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <section className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <KeyRound className="h-4 w-4" />
              API Keys (kilo_bot_)
            </h2>
            {keysStatus === 'ready' && keys.length > 0 && (
              <span className="text-muted-foreground text-xs">{keys.length} active</span>
            )}
          </div>

          {reauthMode !== 'none' && (
            <ReauthForm organizationId={organizationId} sessionRef={sessionRef} mode={reauthMode} />
          )}

          {keysError && (
            <p role="alert" className="text-destructive text-xs">
              {keysError}
            </p>
          )}

          {mintedToken && (
            <div className="rounded-md border border-green-500/40 bg-green-500/10 p-2.5 text-xs">
              <p className="font-medium">Copy this bot key now — it will not be shown again:</p>
              <div className="mt-1.5 flex items-center gap-2">
                <code className="bg-background flex-1 break-all rounded px-2 py-1 font-mono">
                  {mintedToken}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label="Copy minted bot key"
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

          {keysStatus === 'loading' ? (
            <p className="text-muted-foreground text-xs">Loading API keys...</p>
          ) : keysStatus === 'error' ? (
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => void loadKeys()}>
                Try again
              </Button>
            </div>
          ) : (
            <>
              <form onSubmit={e => void handleCreateKey(e)} className="grid gap-2 sm:grid-cols-3">
                <div>
                  <Label htmlFor={`sa-key-name-${account.kiloUserId}`} className="text-xs">
                    Key Name
                  </Label>
                  <Input
                    id={`sa-key-name-${account.kiloUserId}`}
                    value={keyName}
                    onChange={e => setKeyName(e.target.value)}
                    placeholder="e.g. prod-worker"
                    maxLength={100}
                  />
                </div>
                <div>
                  <Label htmlFor={`sa-key-days-${account.kiloUserId}`} className="text-xs">
                    Expires (days)
                  </Label>
                  <Input
                    id={`sa-key-days-${account.kiloUserId}`}
                    type="number"
                    min={1}
                    max={UTS_CREDENTIAL_MAX_LIFETIME_DAYS}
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

              {keys.length === 0 ? (
                <p className="text-muted-foreground text-xs">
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
                        <span className="text-muted-foreground font-mono">…{k.last_four}</span>
                        <span className="text-muted-foreground ml-2">
                          expires {new Date(k.expires_at).toLocaleDateString()}
                        </span>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label="Revoke bot key"
                        disabled={revokingKeyId === k.id}
                        onClick={() => void handleRevokeKey(k.id)}
                      >
                        <Trash2 className="text-destructive h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>

        <section className="space-y-3 border-t pt-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold">
              <ShieldCheck className="h-4 w-4" />
              OIDC Trust Policies
            </h2>
            {policiesStatus === 'ready' && policies.length > 0 && (
              <span className="text-muted-foreground text-xs">{policies.length} active</span>
            )}
          </div>

          {policiesError && (
            <p role="alert" className="text-destructive text-xs">
              {policiesError}
            </p>
          )}

          {policiesStatus === 'loading' ? (
            <p className="text-muted-foreground text-xs">Loading OIDC policies...</p>
          ) : policiesStatus === 'error' ? (
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => void loadPolicies()}>
                Try again
              </Button>
            </div>
          ) : (
            <>
              <form onSubmit={e => void handleCreatePolicy(e)} className="space-y-2">
                <div>
                  <Label htmlFor={`sa-oidc-preset-${account.kiloUserId}`} className="text-xs">
                    Identity Provider Preset
                  </Label>
                  <select
                    id={`sa-oidc-preset-${account.kiloUserId}`}
                    value={presetId}
                    onChange={e => handleSelectPreset(e.target.value)}
                    className="border-input bg-background focus-visible:ring-ring flex h-9 w-full rounded-md border px-3 py-1 text-xs shadow-sm focus-visible:ring-1 focus-visible:outline-none"
                  >
                    {OIDC_PRESETS.map(preset => (
                      <option key={preset.id} value={preset.id}>
                        {preset.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <Label htmlFor={`sa-oidc-name-${account.kiloUserId}`} className="text-xs">
                      Policy Name
                    </Label>
                    <Input
                      id={`sa-oidc-name-${account.kiloUserId}`}
                      value={policyName}
                      onChange={e => setPolicyName(e.target.value)}
                      placeholder="e.g. prod-deploy-ci"
                      maxLength={100}
                    />
                  </div>
                  <div>
                    <Label htmlFor={`sa-oidc-ttl-${account.kiloUserId}`} className="text-xs">
                      Max Token TTL ({UTS_OIDC_MIN_TTL_SECONDS}–{UTS_OIDC_MAX_TTL_SECONDS}s)
                    </Label>
                    <Input
                      id={`sa-oidc-ttl-${account.kiloUserId}`}
                      type="number"
                      min={UTS_OIDC_MIN_TTL_SECONDS}
                      max={UTS_OIDC_MAX_TTL_SECONDS}
                      value={maxTtl}
                      onChange={e => setMaxTtl(e.target.value)}
                    />
                  </div>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <div>
                    <Label htmlFor={`sa-oidc-issuer-${account.kiloUserId}`} className="text-xs">
                      OIDC Issuer URL (HTTPS)
                    </Label>
                    <Input
                      id={`sa-oidc-issuer-${account.kiloUserId}`}
                      value={issuer}
                      onChange={e => setIssuer(e.target.value)}
                      placeholder={activePreset.issuerPlaceholder}
                    />
                  </div>
                  <div>
                    <Label htmlFor={`sa-oidc-aud-${account.kiloUserId}`} className="text-xs">
                      Expected Audience (optional)
                    </Label>
                    <Input
                      id={`sa-oidc-aud-${account.kiloUserId}`}
                      value={audience}
                      onChange={e => setAudience(e.target.value)}
                      placeholder={activePreset.audiencePlaceholder}
                      maxLength={512}
                    />
                  </div>
                </div>
                <div>
                  <Label htmlFor={`sa-oidc-sub-${account.kiloUserId}`} className="text-xs">
                    Subject Pattern (exact or bounded *)
                  </Label>
                  <Input
                    id={`sa-oidc-sub-${account.kiloUserId}`}
                    value={subjectPattern}
                    onChange={e => setSubjectPattern(e.target.value)}
                    placeholder={activePreset.subjectPlaceholder}
                  />
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label className="text-xs">
                      Extra Claim Constraints (key = value; supports dot-paths &amp; arrays)
                    </Label>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 px-2 text-xs"
                      disabled={extraClaimRows.length >= 10}
                      onClick={() => setExtraClaimRows(rows => [...rows, { key: '', value: '' }])}
                    >
                      <Plus className="mr-1 h-3 w-3" />
                      Add Claim
                    </Button>
                  </div>
                  {extraClaimRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-1.5">
                      <Input
                        value={row.key}
                        onChange={e =>
                          setExtraClaimRows(rows =>
                            rows.map((item, i) =>
                              i === idx ? { ...item, key: e.target.value } : item
                            )
                          )
                        }
                        placeholder="Claim key (e.g. repository_id, google.compute_engine.project_id)"
                        aria-label="Extra claim key"
                        maxLength={64}
                        className="text-xs"
                      />
                      <Input
                        value={row.value}
                        onChange={e =>
                          setExtraClaimRows(rows =>
                            rows.map((item, i) =>
                              i === idx ? { ...item, value: e.target.value } : item
                            )
                          )
                        }
                        placeholder="Expected value"
                        aria-label="Extra claim value"
                        maxLength={255}
                        className="text-xs"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="px-2"
                        aria-label="Remove extra claim"
                        onClick={() => setExtraClaimRows(rows => rows.filter((_, i) => i !== idx))}
                      >
                        <Trash2 className="text-muted-foreground h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
                <Button type="submit" size="sm" disabled={submittingPolicy}>
                  <Plus className="mr-1 h-3.5 w-3.5" />
                  {submittingPolicy ? 'Adding Policy...' : 'Add OIDC Trust Policy'}
                </Button>
              </form>

              {policies.length === 0 ? (
                <p className="text-muted-foreground text-xs">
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
                          <span className="text-muted-foreground font-normal">
                            (max {p.max_ttl_seconds}s)
                          </span>
                        </div>
                        <div className="text-muted-foreground truncate font-mono">
                          {p.issuer} · {p.subject_pattern}
                          {p.audience ? ` · aud:${p.audience}` : ''}
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label="Revoke OIDC trust policy"
                        disabled={revokingPolicyId === p.id}
                        onClick={() => void handleRevokePolicy(p.id)}
                      >
                        <Trash2 className="text-destructive h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </CardContent>
    </Card>
  );
}

export function ServiceAccountCredentialsShell({
  organizationId,
  sessionRef,
  serviceAccounts,
}: Readonly<{
  organizationId: string;
  sessionRef: string;
  serviceAccounts: readonly ServiceAccountSummary[];
}>) {
  if (serviceAccounts.length === 0) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>No active service accounts</CardTitle>
          <CardDescription>
            This organization has no active service accounts. Create a service account first to
            manage its API keys and OIDC trust policies here.
          </CardDescription>
        </CardHeader>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {serviceAccounts.map(account => (
        <ServiceAccountCredentialsCard
          key={account.id}
          organizationId={organizationId}
          sessionRef={sessionRef}
          account={account}
        />
      ))}
    </div>
  );
}
