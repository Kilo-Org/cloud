'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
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
import {
  credentialSignInPath,
  useUtsCardLifecycle,
} from '@/components/auth/AccountCredentialsCard';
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

const EMPTY_BOT_KEYS: BotKeyRow[] = [];
const EMPTY_OIDC_POLICIES: OidcPolicyRow[] = [];

class CredentialFetchError extends Error {
  readonly code: string | undefined;

  constructor(message: string, code?: string) {
    super(message);
    this.name = 'CredentialFetchError';
    this.code = code;
  }
}

function groupByBotUserId<T extends { bot_user_id?: string | null }>(
  rows: readonly T[]
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const id = row.bot_user_id;
    if (!id) continue;
    const existing = grouped.get(id);
    if (existing) {
      existing.push(row);
    } else {
      grouped.set(id, [row]);
    }
  }
  return grouped;
}

function botKeysQueryKey(organizationId: string, sessionRef: string | null) {
  return ['uts-org-bot-keys', organizationId, sessionRef] as const;
}

function oidcPoliciesQueryKey(organizationId: string, sessionRef: string | null) {
  return ['uts-org-oidc-policies', organizationId, sessionRef] as const;
}

function authErrorCode(error: unknown): string | undefined {
  return error instanceof CredentialFetchError ? error.code : undefined;
}

function isAuthErrorCode(code: string | undefined): boolean {
  return (
    code === 'org_sso_required' ||
    code === 'uts_session_stale' ||
    code === 'insufficient_user_authentication' ||
    code === 'credential_access_denied'
  );
}

async function readResponseError(res: Response): Promise<{ code?: string; refusal: boolean }> {
  const err: unknown = await res.json().catch(() => null);
  const code = err !== null && typeof err === 'object' && 'error' in err ? err.error : undefined;
  return {
    code: typeof code === 'string' ? code : undefined,
    refusal: res.status === 401 || res.status === 403,
  };
}

async function fetchOrgBotKeys(
  organizationId: string,
  botUserId: string,
  sessionRef: string,
  signal?: AbortSignal
) {
  try {
    const params = new URLSearchParams({ bot_user_id: botUserId });
    const res = await fetch(`/api/organizations/${organizationId}/bot-keys?${params.toString()}`, {
      cache: 'no-store',
      headers: { [CREDENTIAL_SESSION_HEADER]: sessionRef },
      signal,
    });
    if (!res.ok) {
      const { code, refusal } = await readResponseError(res);
      throw new CredentialFetchError(
        `Failed to load API keys (${code ?? res.status}).`,
        refusal ? code : undefined
      );
    }
    const data = (await res.json()) as { keys?: BotKeyRow[] };
    return groupByBotUserId(data.keys ?? []);
  } catch (error) {
    if (error instanceof CredentialFetchError || signal?.aborted) throw error;
    throw new CredentialFetchError('Network error loading API keys.');
  }
}

async function fetchOrgOidcPolicies(
  organizationId: string,
  botUserId: string,
  sessionRef: string,
  signal?: AbortSignal
) {
  try {
    const params = new URLSearchParams({ bot_user_id: botUserId });
    const res = await fetch(
      `/api/organizations/${organizationId}/oidc-policies?${params.toString()}`,
      {
        cache: 'no-store',
        headers: { [CREDENTIAL_SESSION_HEADER]: sessionRef },
        signal,
      }
    );
    if (!res.ok) {
      const { code, refusal } = await readResponseError(res);
      throw new CredentialFetchError(
        `Failed to load OIDC trust policies (${code ?? res.status}).`,
        refusal ? code : undefined
      );
    }
    const data = (await res.json()) as { policies?: OidcPolicyRow[] };
    return groupByBotUserId(data.policies ?? []);
  } catch (error) {
    if (error instanceof CredentialFetchError || signal?.aborted) throw error;
    throw new CredentialFetchError('Network error loading OIDC trust policies.');
  }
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
  const queryClient = useQueryClient();
  const sessionHeaders: Record<string, string> = sessionRef
    ? { [CREDENTIAL_SESSION_HEADER]: sessionRef }
    : {};
  const keysQueryKey = useMemo(
    () => botKeysQueryKey(organizationId, sessionRef),
    [organizationId, sessionRef]
  );
  const policiesQueryKey = useMemo(
    () => oidcPoliciesQueryKey(organizationId, sessionRef),
    [organizationId, sessionRef]
  );
  const [reauthMode, setReauthMode] = useState<'none' | 'reauth' | 'sso'>('none');
  const [authFailure, setAuthFailure] = useState<{
    organizationId: string;
    sessionRef: string | null;
    code: string;
    keysMessage: string | null;
    policiesMessage: string | null;
  } | null>(null);
  function applyReauthFromError(code?: string) {
    if (code === 'org_sso_required') {
      setReauthMode('sso');
    } else if (code === 'uts_session_stale' || code === 'insufficient_user_authentication') {
      setReauthMode('reauth');
    }
  }
  function blockForAuthFailure(code?: string) {
    if (!isAuthErrorCode(code) || code === undefined) return;
    setAuthFailure(current => {
      const previous =
        current !== null &&
        current.organizationId === organizationId &&
        current.sessionRef === sessionRef
          ? current
          : null;
      if (previous !== null && previous.code === code) return previous;
      return {
        organizationId,
        sessionRef,
        code,
        keysMessage: null,
        policiesMessage: null,
      };
    });
  }
  const callbackPath = `/organizations/${organizationId}/service-accounts`;
  const reauthHref =
    reauthMode === 'none'
      ? null
      : credentialSignInPath(true, sessionRef, callbackPath, reauthMode === 'sso');
  async function readFailure(
    res: Response
  ): Promise<{ code?: string; stepUp: boolean; refusal: boolean }> {
    const { code, refusal } = await readResponseError(res);
    return {
      code,
      stepUp: refusal && code === 'insufficient_user_authentication',
      refusal,
    };
  }
  const [openTab, setOpenTab] = useState<'closed' | 'keys' | 'oidc'>('closed');

  const [keysActionError, setKeysActionError] = useState<string | null>(null);
  const [keyName, setKeyName] = useState('');
  const [keyDays, setKeyDays] = useState(String(UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS));
  const [mintedToken, setMintedToken] = useState<string | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [submittingKey, setSubmittingKey] = useState(false);

  const [policiesActionError, setPoliciesActionError] = useState<string | null>(null);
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
  const activePreset = OIDC_PRESETS.find(preset => preset.id === presetId) ?? CUSTOM_OIDC_PRESET;

  const reset = useCallback(() => {
    setMintedToken(null);
    setCopiedToken(false);
    setKeysActionError(null);
    setPoliciesActionError(null);
    setSubmittingKey(false);
    setSubmittingPolicy(false);
    queryClient.removeQueries({ queryKey: policiesQueryKey, exact: true });
  }, [queryClient, policiesQueryKey]);
  const { retired, lifetime } = useUtsCardLifecycle(keysQueryKey, reset);
  const activeAuthFailure =
    authFailure !== null &&
    authFailure.organizationId === organizationId &&
    authFailure.sessionRef === sessionRef
      ? authFailure
      : null;
  const credentialsBlocked = retired || activeAuthFailure !== null;

  const keysQuery = useQuery({
    queryKey: keysQueryKey,
    enabled: openTab === 'keys' && sessionRef !== null && !credentialsBlocked,
    staleTime: 30_000,
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => {
      if (!sessionRef) {
        throw new CredentialFetchError('Sign in again to view or mint organization bot keys.');
      }
      return fetchOrgBotKeys(organizationId, botUserId, sessionRef, signal);
    },
  });
  const policiesQuery = useQuery({
    queryKey: policiesQueryKey,
    enabled: openTab === 'oidc' && sessionRef !== null && !credentialsBlocked,
    staleTime: 30_000,
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => {
      if (!sessionRef) {
        throw new CredentialFetchError('Sign in again to view or manage OIDC trust policies.');
      }
      return fetchOrgOidcPolicies(organizationId, botUserId, sessionRef, signal);
    },
  });

  useEffect(() => {
    setAuthFailure(null);
    setReauthMode('none');
  }, [organizationId, sessionRef]);

  useEffect(() => {
    const keysError = keysQuery.error;
    const policiesError = policiesQuery.error;
    const keysCode = authErrorCode(keysError);
    const policiesCode = authErrorCode(policiesError);
    const keysAuthCode = isAuthErrorCode(keysCode) ? keysCode : undefined;
    const policiesAuthCode = isAuthErrorCode(policiesCode) ? policiesCode : undefined;
    const code = keysAuthCode ?? policiesAuthCode;
    if (!code) return;
    applyReauthFromError(code);
    setAuthFailure(current => {
      const previous =
        current !== null &&
        current.organizationId === organizationId &&
        current.sessionRef === sessionRef
          ? current
          : null;
      const sameCode = previous !== null && previous.code === code;
      const keysMessage =
        (keysAuthCode === code ? keysError?.message : null) ??
        (sameCode ? previous.keysMessage : null);
      const policiesMessage =
        (policiesAuthCode === code ? policiesError?.message : null) ??
        (sameCode ? previous.policiesMessage : null);
      if (
        previous !== null &&
        previous.code === code &&
        previous.keysMessage === keysMessage &&
        previous.policiesMessage === policiesMessage
      ) {
        return previous;
      }
      return {
        organizationId,
        sessionRef,
        code,
        keysMessage,
        policiesMessage,
      };
    });
  }, [keysQuery.error, policiesQuery.error, organizationId, sessionRef]);

  useEffect(() => {
    if (!activeAuthFailure) return;
    void queryClient.cancelQueries({ queryKey: keysQueryKey, exact: true });
    void queryClient.cancelQueries({ queryKey: policiesQueryKey, exact: true });
    queryClient.removeQueries({ queryKey: keysQueryKey, exact: true });
    queryClient.removeQueries({ queryKey: policiesQueryKey, exact: true });
  }, [activeAuthFailure, keysQueryKey, policiesQueryKey, queryClient]);

  useEffect(() => {
    if (openTab === 'keys') {
      setKeysActionError(null);
      if (sessionRef === null) setReauthMode('reauth');
    } else if (openTab === 'oidc') {
      setPoliciesActionError(null);
      if (sessionRef === null) setReauthMode('reauth');
    }
  }, [openTab, sessionRef]);

  const keysAuthFailed = isAuthErrorCode(authErrorCode(keysQuery.error));
  const keys =
    credentialsBlocked || keysAuthFailed
      ? EMPTY_BOT_KEYS
      : (keysQuery.data?.get(botUserId) ?? EMPTY_BOT_KEYS);
  const keysLoading = !credentialsBlocked && keysQuery.isLoading;
  const keysAuthMessage =
    activeAuthFailure !== null
      ? ((authErrorCode(keysQuery.error) === activeAuthFailure.code
          ? keysQuery.error?.message
          : null) ??
        activeAuthFailure.keysMessage ??
        `Failed to load API keys (${activeAuthFailure.code}).`)
      : keysAuthFailed
        ? (keysQuery.error?.message ?? null)
        : null;
  const keysQueryError =
    sessionRef === null
      ? openTab === 'keys'
        ? 'Sign in again to view or mint organization bot keys.'
        : null
      : keysAuthMessage !== null
        ? keysAuthMessage
        : keysQuery.isFetching
          ? null
          : (keysQuery.error?.message ?? null);
  const keysError = keysActionError ?? keysQueryError;

  const policiesAuthFailed = isAuthErrorCode(authErrorCode(policiesQuery.error));
  const policies =
    credentialsBlocked || policiesAuthFailed
      ? EMPTY_OIDC_POLICIES
      : (policiesQuery.data?.get(botUserId) ?? EMPTY_OIDC_POLICIES);
  const policiesLoading = !credentialsBlocked && policiesQuery.isLoading;
  const policiesAuthMessage =
    activeAuthFailure !== null
      ? ((authErrorCode(policiesQuery.error) === activeAuthFailure.code
          ? policiesQuery.error?.message
          : null) ??
        activeAuthFailure.policiesMessage ??
        `Failed to load OIDC trust policies (${activeAuthFailure.code}).`)
      : policiesAuthFailed
        ? (policiesQuery.error?.message ?? null)
        : null;
  const policiesQueryError =
    sessionRef === null
      ? openTab === 'oidc'
        ? 'Sign in again to view or manage OIDC trust policies.'
        : null
      : policiesAuthMessage !== null
        ? policiesAuthMessage
        : policiesQuery.isFetching
          ? null
          : (policiesQuery.error?.message ?? null);
  const policiesError = policiesActionError ?? policiesQueryError;

  function handleSelectPreset(nextId: string) {
    setPresetId(nextId);
    const preset = OIDC_PRESETS.find(item => item.id === nextId);
    if (!preset) return;
    setIssuer(preset.issuer);
    setAudience('');
    setSubjectPattern('');
    setExtraClaimRows(cloneStarterClaims(preset));
  }

  async function handleCreateKey(e: React.FormEvent) {
    e.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    if (!keyName.trim()) {
      setKeysActionError('Key name is required.');
      return;
    }
    const days = Number(keyDays);
    if (!Number.isInteger(days) || days < 1 || days > UTS_CREDENTIAL_MAX_LIFETIME_DAYS) {
      setKeysActionError(
        `Expiry must be an integer between 1 and ${UTS_CREDENTIAL_MAX_LIFETIME_DAYS} days.`
      );
      return;
    }
    setSubmittingKey(true);
    setKeysActionError(null);
    setMintedToken(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/bot-keys`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', ...sessionHeaders },
        body: JSON.stringify({
          name: keyName.trim(),
          expires_in_days: days,
          scope: KILO_GATEWAY_INFERENCE_SCOPE,
          bot_user_id: botUserId,
        }),
        signal,
      });
      if (signal.aborted) return;
      if (!res.ok) {
        const { code, stepUp, refusal } = await readFailure(res);
        if (signal.aborted) return;
        if (refusal) {
          applyReauthFromError(code);
          blockForAuthFailure(code);
        }
        setKeysActionError(
          stepUp
            ? 'Fresh sign-in or passkey step-up required to mint a bot key.'
            : `Failed to mint key (${code ?? res.status}).`
        );
        return;
      }
      const data = (await res.json()) as { token?: string };
      if (signal.aborted) return;
      if (data.token) {
        setMintedToken(data.token);
      }
      setKeyName('');
      await queryClient.invalidateQueries({ queryKey: keysQueryKey, exact: true }).catch(() => {});
    } catch {
      if (signal.aborted) return;
      setKeysActionError('Network error minting API key.');
    } finally {
      if (!signal.aborted) setSubmittingKey(false);
    }
  }

  async function handleRevokeKey(keyId: string) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    setKeysActionError(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/bot-keys/${keyId}`, {
        method: 'DELETE',
        cache: 'no-store',
        headers: sessionHeaders,
        signal,
      });
      if (signal.aborted) return;
      if (!res.ok && res.status !== 204) {
        const { code, refusal } = await readFailure(res);
        if (signal.aborted) return;
        if (refusal) {
          applyReauthFromError(code);
          blockForAuthFailure(code);
        }
        setKeysActionError(`Failed to revoke key (${code ?? res.status}).`);
        return;
      }
      await queryClient.invalidateQueries({ queryKey: keysQueryKey, exact: true }).catch(() => {});
    } catch {
      if (signal.aborted) return;
      setKeysActionError('Network error revoking API key.');
    }
  }

  async function handleCreatePolicy(e: React.FormEvent) {
    e.preventDefault();
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    if (!policyName.trim() || !issuer.trim() || !subjectPattern.trim()) {
      setPoliciesActionError('Name, issuer URL, and subject pattern are required.');
      return;
    }
    const ttl = Number(maxTtl);
    if (
      !Number.isInteger(ttl) ||
      ttl < UTS_OIDC_MIN_TTL_SECONDS ||
      ttl > UTS_OIDC_MAX_TTL_SECONDS
    ) {
      setPoliciesActionError(
        `Max TTL must be between ${UTS_OIDC_MIN_TTL_SECONDS} and ${UTS_OIDC_MAX_TTL_SECONDS} seconds.`
      );
      return;
    }
    const extraClaims: Record<string, string> = {};
    for (const row of extraClaimRows) {
      const k = row.key.trim();
      const v = row.value.trim();
      if (k && v) extraClaims[k] = v;
    }

    setSubmittingPolicy(true);
    setPoliciesActionError(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/oidc-policies`, {
        method: 'POST',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', ...sessionHeaders },
        body: JSON.stringify({
          name: policyName.trim(),
          bot_user_id: botUserId,
          issuer: issuer.trim(),
          ...(audience.trim() ? { audience: audience.trim() } : {}),
          subject_pattern: subjectPattern.trim(),
          ...(Object.keys(extraClaims).length > 0 ? { extra_claims: extraClaims } : {}),
          max_ttl_seconds: ttl,
        }),
        signal,
      });
      if (signal.aborted) return;
      if (!res.ok) {
        const { code, refusal } = await readFailure(res);
        if (signal.aborted) return;
        if (refusal) {
          applyReauthFromError(code);
          blockForAuthFailure(code);
        }
        setPoliciesActionError(`Failed to create OIDC policy (${code ?? res.status}).`);
        return;
      }
      setPolicyName('');
      setAudience('');
      setSubjectPattern('');
      setExtraClaimRows(cloneStarterClaims(activePreset));
      await queryClient
        .invalidateQueries({ queryKey: policiesQueryKey, exact: true })
        .catch(() => {});
    } catch {
      if (signal.aborted) return;
      setPoliciesActionError('Network error creating OIDC policy.');
    } finally {
      if (!signal.aborted) setSubmittingPolicy(false);
    }
  }

  async function handleRevokePolicy(policyId: string) {
    const signal = lifetime.current?.signal;
    if (!signal || signal.aborted) return;
    setPoliciesActionError(null);
    try {
      const res = await fetch(`/api/organizations/${organizationId}/oidc-policies/${policyId}`, {
        method: 'DELETE',
        cache: 'no-store',
        headers: sessionHeaders,
        signal,
      });
      if (signal.aborted) return;
      if (!res.ok && res.status !== 204) {
        const { code, refusal } = await readFailure(res);
        if (signal.aborted) return;
        if (refusal) {
          applyReauthFromError(code);
          blockForAuthFailure(code);
        }
        setPoliciesActionError(`Failed to revoke OIDC policy (${code ?? res.status}).`);
        return;
      }
      await queryClient
        .invalidateQueries({ queryKey: policiesQueryKey, exact: true })
        .catch(() => {});
    } catch {
      if (signal.aborted) return;
      setPoliciesActionError('Network error revoking OIDC policy.');
    }
  }

  async function copyMintedToken() {
    if (!mintedToken) return;
    try {
      await navigator.clipboard.writeText(mintedToken);
      setKeysActionError(null);
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2000);
    } catch {
      setCopiedToken(false);
      setKeysActionError('Failed to copy API key to clipboard.');
    }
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
          {retired ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p role="status" className="text-xs text-muted-foreground">
                Your session changed. Reload this page to view or manage organization bot keys.
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => window.location.reload()}
              >
                Reload page
              </Button>
            </div>
          ) : (
            <>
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
                        aria-label="Revoke bot key"
                        onClick={() => void handleRevokeKey(k.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {openTab === 'oidc' && (
        <div className="mt-3 space-y-3 rounded-md border p-3">
          {retired ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p role="status" className="text-xs text-muted-foreground">
                Your session changed. Reload this page to view or manage OIDC trust policies.
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => window.location.reload()}
              >
                Reload page
              </Button>
            </div>
          ) : (
            <>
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
                <div>
                  <Label htmlFor={`sa-oidc-preset-${botUserId}`} className="text-xs">
                    Identity Provider Preset
                  </Label>
                  <select
                    id={`sa-oidc-preset-${botUserId}`}
                    value={presetId}
                    onChange={e => handleSelectPreset(e.target.value)}
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-xs shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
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
                    <Label htmlFor={`sa-oidc-name-${botUserId}`} className="text-xs">
                      Policy Name
                    </Label>
                    <Input
                      id={`sa-oidc-name-${botUserId}`}
                      value={policyName}
                      onChange={e => setPolicyName(e.target.value)}
                      placeholder="e.g. prod-deploy-ci"
                      maxLength={100}
                    />
                  </div>
                  <div>
                    <Label htmlFor={`sa-oidc-ttl-${botUserId}`} className="text-xs">
                      Max Token TTL ({UTS_OIDC_MIN_TTL_SECONDS}–{UTS_OIDC_MAX_TTL_SECONDS}s)
                    </Label>
                    <Input
                      id={`sa-oidc-ttl-${botUserId}`}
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
                    <Label htmlFor={`sa-oidc-issuer-${botUserId}`} className="text-xs">
                      OIDC Issuer URL (HTTPS)
                    </Label>
                    <Input
                      id={`sa-oidc-issuer-${botUserId}`}
                      value={issuer}
                      onChange={e => setIssuer(e.target.value)}
                      placeholder={activePreset.issuerPlaceholder}
                    />
                  </div>
                  <div>
                    <Label htmlFor={`sa-oidc-aud-${botUserId}`} className="text-xs">
                      Expected Audience (optional)
                    </Label>
                    <Input
                      id={`sa-oidc-aud-${botUserId}`}
                      value={audience}
                      onChange={e => setAudience(e.target.value)}
                      placeholder={activePreset.audiencePlaceholder}
                      maxLength={512}
                    />
                  </div>
                </div>
                <div>
                  <Label htmlFor={`sa-oidc-sub-${botUserId}`} className="text-xs">
                    Subject Pattern (exact or bounded *)
                  </Label>
                  <Input
                    id={`sa-oidc-sub-${botUserId}`}
                    value={subjectPattern}
                    onChange={e => setSubjectPattern(e.target.value)}
                    placeholder={activePreset.subjectPlaceholder}
                  />
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label className="text-xs">
                      Extra Claim Constraints (key = value; supports dot-paths & arrays)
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
                        <Trash2 className="h-3.5 w-3.5 text-muted-foreground" />
                      </Button>
                    </div>
                  ))}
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
                          {p.audience ? ` · aud:${p.audience}` : ''}
                        </div>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label="Revoke OIDC trust policy"
                        onClick={() => void handleRevokePolicy(p.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
