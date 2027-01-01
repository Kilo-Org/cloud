'use client';

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { formatDistanceToNow } from 'date-fns';
import { AlertTriangle, Check, Clock, Copy, KeyRound, Plus, Trash2 } from 'lucide-react';
import {
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  SANDBOX_V1_SCOPES,
  SANDBOX_V1_SCOPE_VALUES,
  UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
} from '@kilocode/uts-contracts';
import { BOT_KEY_PREFIX, PAT_PREFIX } from '@kilocode/verify/pat-format';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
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
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
import { utsStartHref } from '@/lib/auth/uts-start-path';
import {
  CREDENTIAL_SCOPE_OPTIONS,
  CREDENTIAL_SESSION_HEADER,
  CreateCredentialSchema,
  CredentialErrorSchema,
  CredentialListSchema,
  CredentialSecretSchema,
  isControlCharacterNameError,
  type CredentialRow,
  type CredentialScope,
  type SandboxCredentialAccess,
} from '@kilocode/web-shared/lib/uts-bff/credential-wire';

const SANDBOX_SCOPE_SET = new Set<string>(SANDBOX_V1_SCOPE_VALUES);

/**
 * The user-facing name of a token scope, used for checkboxes and per-row scope badges.
 */
function scopeLabel(scope: string): string {
  switch (scope) {
    case KILO_GATEWAY_INFERENCE_SCOPE:
      return 'Inference';
    case KILO_API_UTS_SCOPES.exaSearch:
      return 'Web search (Exa)';
    case SANDBOX_V1_SCOPES.read:
      return 'Sandboxes: read-only';
    case SANDBOX_V1_SCOPES.use:
      return 'Sandboxes: full workflow';
    case SANDBOX_V1_SCOPES.config:
      return 'Sandboxes: environments and profiles';
    default:
      return scope;
  }
}

type Load =
  | { status: 'loading' }
  | { status: 'failed'; message: string }
  | { status: 'stale' | 'sign_in' }
  | { status: 'ready'; keys: CredentialRow[] };

type ChangeState =
  | { status: 'idle' | 'pending' | 'reauth' }
  | {
      status: 'sso_required';
      action: 'create' | 'revoke' | 'keep';
      orgId: string;
      orgName: string;
    }
  | { status: 'failed'; message: string };

const DATE = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const DAY_MS = 86_400_000;
const EXPIRY_SOON_DAYS = 14;
const EXPIRY_PRESETS = [
  30,
  UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS,
  180,
  UTS_CREDENTIAL_MAX_LIFETIME_DAYS,
] as const;

/** The refusal code of a 401/403 from a UTS session-bound account route, if it names one. */
export async function readCredentialRefusal(response: Response): Promise<string | undefined> {
  if (response.status !== 401 && response.status !== 403) return undefined;
  return CredentialErrorSchema.safeParse(await response.json().catch(() => null)).data?.error;
}

/**
 * The lifetime of a card bound to the UTS session that rendered it. `retire` ends it: it aborts
 * every request of the card, drops its cached list, runs the card's own `reset`, and marks it
 * retired, so it never acts for a session that a peer tab signed out or that a back-forward cache
 * restored. `reset` must be stable (a `useCallback`), or the listeners would re-subscribe and
 * abort the card's requests on every render.
 */
export function useUtsCardLifecycle(queryKey: readonly unknown[], reset: () => void) {
  const queryClient = useQueryClient();
  const [retired, setRetired] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  const retire = useCallback(() => {
    lifetime.current?.abort();
    queryClient.removeQueries({ queryKey, exact: true });
    reset();
    setRetired(true);
  }, [queryClient, queryKey, reset]);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    const peerSignOut = (event: StorageEvent) => {
      if (isPeerSignOutNotice(event.key, event.newValue)) retire();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) retire();
    };
    window.addEventListener('storage', peerSignOut);
    window.addEventListener('pageshow', restore);
    return () => {
      controller.abort();
      window.removeEventListener('storage', peerSignOut);
      window.removeEventListener('pageshow', restore);
    };
  }, [retire]);

  return { retired, retire, lifetime };
}

/**
 * Where a card sign-in goes: the UTS start, returning to `pathname`. A reauth names the session
 * reference it must re-authenticate.
 */
export function credentialSignInPath(
  reauth: boolean,
  sessionRef: string | null,
  pathname: string,
  sso = false
): string {
  return utsStartHref({
    callbackPath: pathname,
    ...(sso ? { sso: true } : {}),
    ...(reauth && sessionRef !== null ? { reauth: sessionRef } : {}),
  });
}

const INITIAL_KEYS_STALE_TIME_MS = 15_000;
const invalidatedInitialKeys = new WeakSet<readonly CredentialRow[]>();

export function AccountCredentialsCard({
  orgId,
  sessionRef,
  canSignIn,
  sandboxAccess,
  personalAccountDisabled = false,
  footerAction,
  initialKeys,
  initialKeysFetchedAt,
}: {
  orgId?: string;
  sessionRef: string | null;
  canSignIn: boolean;
  sandboxAccess?: SandboxCredentialAccess;
  personalAccountDisabled?: boolean;
  footerAction?: ReactNode;
  initialKeys?: CredentialRow[];
  initialKeysFetchedAt?: number;
}) {
  const organization = orgId !== undefined;
  const memberOrganizations = sandboxAccess?.organizations ?? [];
  const defaultTokenAccount = personalAccountDisabled
    ? (memberOrganizations[0]?.id ?? '')
    : 'personal';
  const fieldId = useId();
  const endpoint = organization ? `/api/organizations/${orgId}/bot-keys` : '/api/account/pats';
  const title = organization ? 'Organization bot keys' : 'Personal access tokens';
  const credential = organization ? 'bot key' : 'token';
  const [changeState, setChangeState] = useState<ChangeState>({ status: 'idle' });
  const [secret, setSecret] = useState<string>();
  const [copied, setCopied] = useState(false);
  const [revoke, setRevoke] = useState<CredentialRow>();
  const [createOpen, setCreateOpen] = useState<boolean | null>(null);
  const [days, setDays] = useState(String(UTS_CREDENTIAL_DEFAULT_LIFETIME_DAYS));
  const [name, setName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<CredentialScope[]>([
    KILO_GATEWAY_INFERENCE_SCOPE,
  ]);
  const [tokenAccount, setTokenAccount] = useState<string>(defaultTokenAccount);
  const isPersonalAccount = !personalAccountDisabled && tokenAccount === 'personal';
  const selectedOrg = isPersonalAccount
    ? undefined
    : memberOrganizations.find(org => org.id === tokenAccount);
  const selectedContextSandboxEnabled =
    !organization &&
    !!sandboxAccess &&
    (isPersonalAccount
      ? sandboxAccess.personal
      : selectedOrg !== undefined && selectedOrg.sandboxEnabled !== false);
  const effectiveScopes = selectedScopes.filter(
    s =>
      (!SANDBOX_SCOPE_SET.has(s) || selectedContextSandboxEnabled) &&
      (isPersonalAccount || s !== KILO_API_UTS_SCOPES.exaSearch)
  );
  const accountValid = isPersonalAccount || selectedOrg !== undefined;
  const showAccountPicker = !organization && (memberOrganizations.length > 0 || !accountValid);
  const hasUnavailableSandboxSelection =
    !organization &&
    !selectedContextSandboxEnabled &&
    selectedScopes.some(scope => SANDBOX_SCOPE_SET.has(scope));
  const busy = useRef(false);
  const restoreCreateFocus = useRef(false);
  const restoreDoneFocus = useRef(false);
  const headerCreate = useRef<HTMLButtonElement | null>(null);
  const refreshButton = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const revokeOpenerRef = useRef<HTMLElement | null>(null);
  const revokeConfirmedRef = useRef(false);
  const revokeSucceededRef = useRef(false);
  const restoreRevokeFocus = useRef(false);
  const revokeFocusWatchRef = useRef<(() => void) | null>(null);
  const clearRevokeFocusWatch = useCallback(() => {
    if (revokeFocusWatchRef.current) {
      document.removeEventListener('focusin', revokeFocusWatchRef.current, true);
      revokeFocusWatchRef.current = null;
    }
  }, []);
  const watchRevokeFocus = useCallback(() => {
    if (revokeFocusWatchRef.current) return;
    const cancel = () => {
      restoreRevokeFocus.current = false;
      document.removeEventListener('focusin', cancel, true);
      if (revokeFocusWatchRef.current === cancel) revokeFocusWatchRef.current = null;
    };
    revokeFocusWatchRef.current = cancel;
    document.addEventListener('focusin', cancel, true);
  }, []);
  const canFocus = (element: HTMLElement | null): element is HTMLElement =>
    element !== null &&
    element.isConnected &&
    element !== document.body &&
    element !== document.documentElement &&
    !(element as { disabled?: unknown }).disabled;
  const fallbackFocusTarget = () =>
    [headerCreate.current, refreshButton.current, cardRef.current].find(canFocus) ?? null;
  const focusCreate = useCallback((field: HTMLInputElement | null) => {
    if (field && restoreCreateFocus.current) {
      restoreCreateFocus.current = false;
      field.focus();
    }
  }, []);
  const focusCopy = useCallback((button: HTMLButtonElement | null) => {
    button?.focus();
  }, []);

  // Cache only redacted list metadata, scoped to this mounted card. The create result lives only
  // in component state so React Query never retains a disclosed credential.
  const queryKey = useMemo(
    () => ['uts-account-credentials', endpoint, sessionRef, fieldId],
    [endpoint, sessionRef, fieldId]
  );
  const reset = useCallback(() => {
    restoreCreateFocus.current = false;
    restoreDoneFocus.current = false;
    revokeOpenerRef.current = null;
    revokeConfirmedRef.current = false;
    revokeSucceededRef.current = false;
    restoreRevokeFocus.current = false;
    clearRevokeFocusWatch();
    setSecret(undefined);
    setCopied(false);
    setRevoke(undefined);
    setChangeState({ status: 'idle' });
  }, [clearRevokeFocusWatch]);
  useEffect(
    () => () => {
      clearRevokeFocusWatch();
    },
    [clearRevokeFocusWatch]
  );
  const { retired, retire, lifetime } = useUtsCardLifecycle(queryKey, reset);
  const seedUsable = initialKeys !== undefined && !invalidatedInitialKeys.has(initialKeys);
  const keys = useQuery<Load>({
    queryKey,
    enabled: !retired && sessionRef !== null,
    gcTime: 0,
    retry: false,
    initialData: seedUsable ? { status: 'ready' as const, keys: initialKeys } : undefined,
    initialDataUpdatedAt: seedUsable ? (initialKeysFetchedAt ?? Date.now()) : undefined,
    staleTime: query => (query.state.data?.status === 'ready' ? INITIAL_KEYS_STALE_TIME_MS : 0),
    refetchOnWindowFocus: false,
    queryFn: async ({
      signal,
    }): Promise<{ status: 'stale' } | Extract<Load, { status: 'ready' }>> => {
      if (sessionRef === null) return { status: 'stale' };
      const response = await fetch(endpoint, {
        headers: { [CREDENTIAL_SESSION_HEADER]: sessionRef },
        cache: 'no-store',
        signal,
      });
      if ((await readCredentialRefusal(response)) === 'uts_session_stale') {
        signal.throwIfAborted();
        retire();
        return { status: 'stale' };
      }
      if (!response.ok) {
        throw new Error(
          response.status === 403
            ? 'You don’t have permission to manage these keys.'
            : 'Couldn’t load keys. Try again.'
        );
      }
      const result = CredentialListSchema.safeParse(await response.json().catch(() => null));
      if (!result.success) throw new Error('Couldn’t load keys. Try again.');
      return { status: 'ready', keys: result.data.keys };
    },
  });
  const load: Load = retired
    ? { status: 'stale' }
    : sessionRef === null
      ? { status: 'sign_in' }
      : keys.isError
        ? { status: 'failed', message: keys.error.message }
        : (keys.data ?? { status: 'loading' });
  const pending = changeState.status === 'pending';
  const createAvailable = secret === undefined;
  const showCreate =
    createAvailable && (createOpen ?? (load.status === 'ready' && load.keys.length === 0));

  useEffect(() => {
    if (restoreRevokeFocus.current) {
      if (pending) {
        watchRevokeFocus();
        return undefined;
      }
      clearRevokeFocusWatch();
      restoreRevokeFocus.current = false;
      const opener = revokeOpenerRef.current;
      const target =
        !revokeSucceededRef.current && canFocus(opener) ? opener : fallbackFocusTarget();
      revokeOpenerRef.current = null;
      revokeConfirmedRef.current = false;
      const active = document.activeElement;
      if (
        active &&
        active.isConnected &&
        active !== document.body &&
        active !== document.documentElement
      ) {
        return undefined;
      }
      if (canFocus(target)) target.focus();
      return undefined;
    }
    if (!restoreDoneFocus.current) return undefined;
    const target: HTMLElement | null =
      [headerCreate.current as HTMLElement | null, refreshButton.current].find(
        (element): element is HTMLElement => element !== null && element.isConnected
      ) ?? (canFocus(cardRef.current) ? cardRef.current : null);
    if (pending || target === null || Boolean((target as { disabled?: unknown }).disabled)) {
      // Wait for an enabled target, but yield to any other focus the user gives the page first.
      if (!pending && target === null) {
        restoreDoneFocus.current = false;
        return undefined;
      }
      const cancel = () => {
        restoreDoneFocus.current = false;
      };
      document.addEventListener('focusin', cancel, true);
      return () => document.removeEventListener('focusin', cancel, true);
    }
    const active = document.activeElement;
    if (
      active &&
      active.isConnected &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      restoreDoneFocus.current = false;
      return undefined;
    }
    restoreDoneFocus.current = false;
    target.focus();
    return undefined;
  });

  async function changeKey(
    change:
      | {
          action: 'create';
          name: string;
          days: number | undefined;
          scopes: readonly CredentialScope[];
          org?: string;
        }
      | { action: 'revoke' | 'keep'; id: string }
  ) {
    const signal = lifetime.current?.signal;
    if (sessionRef === null || !signal || signal.aborted || busy.current) return;
    restoreDoneFocus.current = false;
    restoreRevokeFocus.current = false;
    clearRevokeFocusWatch();
    revokeSucceededRef.current = false;
    busy.current = true;
    setChangeState({ status: 'pending' });
    setSecret(undefined);
    setCopied(false);
    try {
      let body: string | undefined;
      if (change.action === 'create') {
        const scopes = organization ? [KILO_GATEWAY_INFERENCE_SCOPE] : [...change.scopes];
        const payload =
          !organization && scopes.length > 1
            ? {
                name: change.name,
                ...(change.days === undefined ? {} : { expires_in_days: change.days }),
                scopes,
                ...(change.org === undefined ? {} : { org: change.org }),
              }
            : {
                name: change.name,
                ...(change.days === undefined ? {} : { expires_in_days: change.days }),
                scope: scopes[0] ?? KILO_GATEWAY_INFERENCE_SCOPE,
                ...(change.org === undefined ? {} : { org: change.org }),
              };
        const result = CreateCredentialSchema.safeParse(payload);
        if (!result.success) {
          setChangeState({
            status: 'failed',
            message: isControlCharacterNameError(result.error)
              ? 'Remove control characters from the token name.'
              : `Enter a name, select at least one scope, and pick an expiry between 1 and ${UTS_CREDENTIAL_MAX_LIFETIME_DAYS} days.`,
          });
          return;
        }
        body = JSON.stringify(result.data);
      }
      const response = await fetch('id' in change ? `${endpoint}/${change.id}` : endpoint, {
        method: change.action === 'revoke' ? 'DELETE' : 'POST',
        headers: {
          [CREDENTIAL_SESSION_HEADER]: sessionRef,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body,
        cache: 'no-store',
        signal,
      });
      const refusal = await readCredentialRefusal(response);
      signal.throwIfAborted();
      if (refusal === 'uts_session_stale') {
        retire();
        return;
      }
      if (refusal === 'insufficient_user_authentication') {
        setChangeState({ status: 'reauth' });
        return;
      }
      if (refusal === 'org_sso_required') {
        const refusedOrgId = organization
          ? orgId
          : change.action === 'create'
            ? (change.org ?? '')
            : load.status === 'ready'
              ? (load.keys.find(item => item.id === change.id)?.org ?? '')
              : '';
        const refusedOrgName =
          memberOrganizations.find(org => org.id === refusedOrgId)?.name ?? 'this organization';
        setChangeState({
          status: 'sso_required',
          action: change.action,
          orgId: refusedOrgId,
          orgName: refusedOrgName,
        });
        return;
      }
      if (initialKeys !== undefined) invalidatedInitialKeys.add(initialKeys);
      let failedMessage: string | null = null;
      if (!response.ok) {
        failedMessage =
          response.status === 403
            ? 'You don’t have permission to manage these keys.'
            : `Couldn’t ${change.action} the ${credential}. Check the list before trying again.`;
      } else if (change.action === 'create') {
        const created = CredentialSecretSchema.parse(await response.json());
        signal.throwIfAborted();
        setName('');
        setSecret(created.token);
      }
      await keys.refetch();
      if (change.action === 'revoke' && failedMessage === null) {
        revokeSucceededRef.current = true;
      }
      if (failedMessage !== null && !signal.aborted) {
        setChangeState({ status: 'failed', message: failedMessage });
      }
    } catch {
      if (initialKeys !== undefined) invalidatedInitialKeys.add(initialKeys);
      if (!signal.aborted) {
        await keys.refetch().catch(() => undefined);
        if (!signal.aborted) {
          setChangeState({
            status: 'failed',
            message: 'Couldn’t confirm the change. Check the list before trying again.',
          });
        }
      }
    } finally {
      busy.current = false;
      setChangeState(current => (current.status === 'pending' ? { status: 'idle' } : current));
    }
  }

  function toggleScope(scopeOption: CredentialScope) {
    setSelectedScopes(current =>
      current.includes(scopeOption)
        ? current.filter(item => item !== scopeOption)
        : [...current, scopeOption]
    );
  }

  function handleAccountChange(nextAccount: string) {
    setTokenAccount(nextAccount);
    setChangeState(current => (current.status === 'sso_required' ? { status: 'idle' } : current));
    const nextIsPersonal = !personalAccountDisabled && nextAccount === 'personal';
    const nextOrg = nextIsPersonal
      ? undefined
      : memberOrganizations.find(org => org.id === nextAccount);
    const nextSandboxEnabled =
      !!sandboxAccess &&
      (nextIsPersonal
        ? sandboxAccess.personal
        : nextOrg !== undefined && nextOrg.sandboxEnabled !== false);
    setSelectedScopes(current => {
      const kept = current.filter(
        s =>
          (nextSandboxEnabled || !SANDBOX_SCOPE_SET.has(s)) &&
          (nextIsPersonal || s !== KILO_API_UTS_SCOPES.exaSearch)
      );
      return kept.length > 0 ? kept : [KILO_GATEWAY_INFERENCE_SCOPE];
    });
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!organization && (effectiveScopes.length === 0 || !accountValid)) return;
    void changeKey({
      action: 'create',
      name,
      days: days === '' ? undefined : Number(days),
      scopes: organization ? [KILO_GATEWAY_INFERENCE_SCOPE] : effectiveScopes,
      ...(!organization && tokenAccount !== 'personal' ? { org: tokenAccount } : {}),
    });
  }

  function startSignIn(reauth: boolean, sso = false) {
    restoreDoneFocus.current = false;
    location.assign(credentialSignInPath(reauth, sessionRef, location.pathname, sso));
  }

  return (
    <Card
      ref={cardRef}
      id={organization ? undefined : 'personal-access-tokens'}
      tabIndex={-1}
      className="outline-none"
    >
      <CardHeader className="sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="text-muted-foreground size-4" aria-hidden />
            {title}
          </CardTitle>
          <CardDescription>
            {organization
              ? 'Use bot keys for inference billed to this organization.'
              : 'Personal Access Tokens are the recommended API keys. Each token has its own expiration and can be revoked individually without signing out or revoking other tokens. Use them for inference or enabled sandbox access.'}
          </CardDescription>
        </div>
        {createAvailable && load.status === 'ready' && (
          <Button
            ref={headerCreate}
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 shrink-0"
            aria-expanded={showCreate}
            aria-controls={`${fieldId}-create`}
            disabled={pending}
            onClick={() => {
              restoreDoneFocus.current = false;
              if (!showCreate) {
                setSelectedScopes([KILO_GATEWAY_INFERENCE_SCOPE]);
                setTokenAccount(defaultTokenAccount);
              }
              setChangeState(current =>
                current.status === 'sso_required' ? { status: 'idle' } : current
              );
              setCreateOpen(!showCreate);
            }}
          >
            <Plus className="size-4" aria-hidden />
            New {credential}
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {!organization && sandboxAccess?.organizationsUnavailable && (
          <p role="status" className="text-muted-foreground text-sm">
            Organization sandbox access is unavailable. Reload the page to try again.
          </p>
        )}
        {load.status === 'loading' && <p role="status">Loading keys…</p>}
        {load.status === 'failed' && <p role="alert">{load.message}</p>}
        {load.status === 'stale' && (
          <div className="space-y-2">
            <p role="status">
              Your sign-in has changed. Reload to manage keys for the current account.
            </p>
            <Button className="min-h-11" variant="outline" onClick={() => location.reload()}>
              Reload account page
            </Button>
          </div>
        )}
        {(load.status === 'sign_in' ||
          (load.status === 'ready' &&
            (changeState.status === 'reauth' ||
              (changeState.status === 'sso_required' &&
                (organization
                  ? changeState.orgId === orgId
                  : changeState.action !== 'create' ||
                    (selectedOrg !== undefined && changeState.orgId === selectedOrg.id)))))) && (
          <div className="space-y-2">
            <p role="status">
              {canSignIn
                ? changeState.status === 'sso_required'
                  ? `Sign in with SSO for ${changeState.orgName} to manage keys for this organization.`
                  : changeState.status === 'reauth'
                    ? 'Sign in again before continuing.'
                    : 'Sign in with Kilo to manage these keys.'
                : 'A new sign-in is unavailable. Your current session has not ended.'}
            </p>
            {canSignIn && (
              <Button
                className="min-h-11"
                variant="outline"
                onClick={() =>
                  startSignIn(
                    changeState.status === 'reauth' || changeState.status === 'sso_required',
                    changeState.status === 'sso_required'
                  )
                }
              >
                {changeState.status === 'sso_required'
                  ? 'Sign in with SSO'
                  : changeState.status === 'reauth'
                    ? 'Sign in again'
                    : 'Sign in with Kilo'}
              </Button>
            )}
          </div>
        )}
        {load.status === 'failed' && (
          <Button
            ref={refreshButton}
            className="min-h-11"
            variant="outline"
            onClick={() => void keys.refetch()}
          >
            Refresh list
          </Button>
        )}
        {load.status !== 'stale' && secret !== undefined && (
          <div className="ph-no-capture border-status-success-border bg-status-success-surface space-y-2 rounded-lg border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-status-success flex items-center gap-1.5 text-sm font-medium">
                <Check className="size-4" aria-hidden />
                {organization ? 'Bot key' : 'Token'} created — copy it now
              </p>
              <Button
                className="min-h-11"
                size="sm"
                variant="outline"
                onClick={() => {
                  // The reveal can precede the first list refresh. Closing the panel here keeps
                  // the form from transiently reopening (and then unmounting) when that refresh
                  // lands, so the focus restored below stays on a live control.
                  setCreateOpen(false);
                  restoreCreateFocus.current = false;
                  restoreDoneFocus.current = true;
                  setSecret(undefined);
                  setCopied(false);
                }}
              >
                Done
              </Button>
            </div>
            <p className="text-muted-foreground text-xs">
              This is the only time this secret will be shown. Store it in your password manager or
              environment.
            </p>
            <div className="flex flex-wrap gap-2">
              <Input
                id={`${fieldId}-secret`}
                aria-label={`New ${credential}`}
                autoComplete="off"
                data-1p-ignore
                data-lpignore="true"
                readOnly
                value={secret}
                className="min-h-11 min-w-0 flex-1 font-mono"
              />
              <Button
                ref={focusCopy}
                className="min-h-11"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(secret);
                    setCopied(true);
                  } catch {
                    setChangeState({
                      status: 'failed',
                      message: 'Couldn’t copy. Select and copy the value instead.',
                    });
                  }
                }}
              >
                {copied ? (
                  <>
                    <Check className="size-4" aria-hidden />
                    Copied
                  </>
                ) : (
                  <>
                    <Copy className="size-4" aria-hidden />
                    Copy {credential}
                  </>
                )}
              </Button>
            </div>
          </div>
        )}
        {load.status === 'ready' && (
          <>
            {showCreate && (
              <form
                id={`${fieldId}-create`}
                key={endpoint}
                onSubmit={create}
                className="border-border bg-surface-inset space-y-3 rounded-lg border p-3.5"
              >
                <div className="grid gap-3 sm:grid-cols-[1.25fr_1fr]">
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-name`}>Token name</Label>
                    <Input
                      id={`${fieldId}-name`}
                      ref={focusCreate}
                      name="name"
                      required
                      maxLength={100}
                      placeholder="e.g. MacBook CLI, GitHub Actions"
                      value={name}
                      onChange={event => setName(event.target.value)}
                      className="min-h-11"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-days`}>Expiration</Label>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {EXPIRY_PRESETS.map(preset => (
                        <Button
                          key={preset}
                          type="button"
                          size="sm"
                          className="min-h-11"
                          variant={Number(days) === preset ? 'secondary' : 'outline'}
                          aria-pressed={Number(days) === preset}
                          onClick={() => setDays(String(preset))}
                        >
                          {preset === UTS_CREDENTIAL_MAX_LIFETIME_DAYS ? '1y' : `${preset}d`}
                        </Button>
                      ))}
                      <Input
                        id={`${fieldId}-days`}
                        name="days"
                        type="number"
                        min={1}
                        max={UTS_CREDENTIAL_MAX_LIFETIME_DAYS}
                        value={days}
                        onChange={event => setDays(event.target.value)}
                        className="h-11 w-20 min-h-11 px-2 text-center"
                      />
                    </div>
                    <p className="text-muted-foreground text-xs">
                      {organization ? (
                        <>
                          Scope: <code className="font-mono">{KILO_GATEWAY_INFERENCE_SCOPE}</code> ·
                          Max {UTS_CREDENTIAL_MAX_LIFETIME_DAYS} days
                        </>
                      ) : (
                        <>
                          {effectiveScopes.length}{' '}
                          {effectiveScopes.length === 1 ? 'scope' : 'scopes'} selected · Max{' '}
                          {UTS_CREDENTIAL_MAX_LIFETIME_DAYS} days
                        </>
                      )}
                    </p>
                  </div>
                </div>
                {showAccountPicker && (
                  <div className="space-y-1.5">
                    <Label id={`${fieldId}-account-label`}>
                      {personalAccountDisabled
                        ? 'Organization'
                        : 'Context (personal or organization)'}
                    </Label>
                    <Select
                      disabled={pending}
                      value={accountValid ? tokenAccount : ''}
                      onValueChange={handleAccountChange}
                    >
                      <SelectTrigger
                        aria-labelledby={`${fieldId}-account-label`}
                        className="min-h-11 w-full"
                      >
                        <SelectValue
                          placeholder={
                            personalAccountDisabled
                              ? 'Select an organization'
                              : 'Select an account or organization'
                          }
                        />
                      </SelectTrigger>
                      <SelectContent>
                        {!personalAccountDisabled && (
                          <SelectItem value="personal">Personal account</SelectItem>
                        )}
                        {memberOrganizations.map(org => (
                          <SelectItem key={org.id} value={org.id}>
                            {org.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <p className="text-muted-foreground text-xs">
                      {accountValid
                        ? personalAccountDisabled
                          ? 'Organization tokens act only on the selected organization.'
                          : 'Personal tokens act only on your personal account. Organization tokens act only on the selected organization.'
                        : personalAccountDisabled
                          ? memberOrganizations.length === 0
                            ? 'No organization is available for creating a token.'
                            : 'Your selected organization is no longer available. Select an organization to continue.'
                          : 'Your selected organization is no longer available. Select an account or organization to continue.'}
                    </p>
                  </div>
                )}
                {/* Personal tokens always offer the scope picker: Inference and Web search are
                    selectable in every context, and sandbox options disable themselves per
                    context below. Gating the picker on sandbox access or the account picker
                    hid it entirely from personal users with neither. */}
                {!organization && (
                  <fieldset className="space-y-2">
                    <legend className="text-sm font-medium">Scopes</legend>
                    <div className="grid gap-2 sm:grid-cols-2">
                      {CREDENTIAL_SCOPE_OPTIONS.map(option => {
                        const isSandbox = SANDBOX_SCOPE_SET.has(option);
                        const disabled =
                          pending ||
                          (isSandbox && !selectedContextSandboxEnabled) ||
                          (option === KILO_API_UTS_SCOPES.exaSearch && !isPersonalAccount);
                        const checked = effectiveScopes.includes(option);
                        return (
                          <label
                            key={option}
                            className={`border-border bg-card flex items-start gap-2.5 rounded-md border p-2.5 text-sm ${
                              disabled ? 'opacity-50' : 'cursor-pointer'
                            }`}
                          >
                            <input
                              type="checkbox"
                              name="scopes"
                              value={option}
                              checked={checked}
                              disabled={disabled}
                              onChange={() => toggleScope(option)}
                              className="mt-0.5 size-4"
                            />
                            <span className="min-w-0">
                              <span className="block font-medium">{scopeLabel(option)}</span>
                              <code className="text-muted-foreground block truncate font-mono text-xs">
                                {option}
                              </code>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                    <p className="text-muted-foreground text-xs">
                      {hasUnavailableSandboxSelection
                        ? 'Sandbox access is unavailable for the selected context.'
                        : !isPersonalAccount
                          ? 'Web search (Exa) is available only on personal tokens.'
                          : selectedContextSandboxEnabled
                            ? 'Select one or more scopes for this token. Scopes cannot be edited after creation.'
                            : 'Sandbox scopes are disabled for the selected context.'}
                    </p>
                  </fieldset>
                )}
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    disabled={pending}
                    onClick={() => {
                      restoreDoneFocus.current = false;
                      setChangeState(current =>
                        current.status === 'sso_required' ? { status: 'idle' } : current
                      );
                      setCreateOpen(false);
                      headerCreate.current?.focus();
                    }}
                  >
                    Cancel
                  </Button>
                  <Button
                    className="min-h-11"
                    type="submit"
                    disabled={
                      pending || (!organization && (effectiveScopes.length === 0 || !accountValid))
                    }
                  >
                    Create {credential}
                  </Button>
                </div>
              </form>
            )}
            {load.keys.length === 0 ? (
              !showCreate && (
                <div className="border-border bg-surface-inset rounded-lg border border-dashed px-4 py-6 text-center">
                  <KeyRound className="text-muted-foreground mx-auto size-5" aria-hidden />
                  <p className="mt-2 text-sm font-medium">
                    No {organization ? 'organization bot keys' : 'personal access tokens'} yet
                  </p>
                  <p className="text-muted-foreground mt-1 text-xs">
                    Create one to authenticate CLI, scripts, or third-party tools with AI Gateway.
                  </p>
                </div>
              )
            ) : (
              <ul className="space-y-2">
                {load.keys.map(key => {
                  // Whole days until expiry: 0 today, negative once it has passed.
                  const now = Date.now();
                  const expiresAt = new Date(key.expires_at).getTime();
                  const daysLeft = Math.ceil((expiresAt - now) / DAY_MS);
                  const sameUtcDay =
                    new Date(key.expires_at).toISOString().slice(0, 10) ===
                    new Date(now).toISOString().slice(0, 10);
                  return (
                    <li
                      key={key.id}
                      className="border-border bg-surface-inset hover:border-border-strong flex flex-wrap items-center justify-between gap-3 rounded-lg border p-3 transition-colors"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold break-words min-w-0">
                            {key.name}
                          </span>
                          <span className="border-border bg-card text-muted-foreground rounded border px-1.5 py-0.5 font-mono text-xs">
                            {organization ? BOT_KEY_PREFIX : PAT_PREFIX}…{key.last_four}
                          </span>
                          {(key.scopes ?? [key.scope]).map(rowScope => (
                            <Badge
                              key={rowScope}
                              variant="secondary"
                              className="border-border bg-card text-muted-foreground font-normal"
                              title={rowScope}
                            >
                              {scopeLabel(rowScope)}
                            </Badge>
                          ))}
                          {(expiresAt <= now || daysLeft <= EXPIRY_SOON_DAYS) && (
                            <Badge variant={expiresAt <= now ? 'destructive' : 'warning'}>
                              <AlertTriangle aria-hidden />
                              {expiresAt <= now
                                ? 'Expired'
                                : sameUtcDay
                                  ? 'Expires today'
                                  : `Expires in ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}`}
                            </Badge>
                          )}
                        </div>
                        <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                          {key.last_used_at ? (
                            <span className="inline-flex items-center gap-1.5">
                              <span
                                aria-hidden
                                className="bg-status-success-icon size-1.5 rounded-full"
                              />
                              <time dateTime={key.last_used_at} title={key.last_used_at}>
                                Last used{' '}
                                {formatDistanceToNow(new Date(key.last_used_at), {
                                  addSuffix: true,
                                })}
                              </time>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5">
                              <span
                                aria-hidden
                                className="bg-muted-foreground/50 size-1.5 rounded-full"
                              />
                              Never used
                            </span>
                          )}
                          <span className="inline-flex items-center gap-1">
                            <Clock className="size-3" aria-hidden />
                            Expires {DATE.format(new Date(key.expires_at))}
                          </span>
                          {key.stops_at && (
                            <span>Stops {DATE.format(new Date(key.stops_at))} unless kept</span>
                          )}
                          {!organization && (
                            <span>
                              {key.org
                                ? `Organization: ${
                                    memberOrganizations.find(org => org.id === key.org)?.name ??
                                    key.org
                                  }`
                                : 'Personal account'}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {key.stops_at && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            disabled={pending}
                            onClick={() => void changeKey({ action: 'keep', id: key.id })}
                          >
                            Keep key
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          size="sm"
                          className="min-h-11 hover:border-status-destructive-border hover:bg-status-destructive-surface hover:text-status-destructive"
                          disabled={pending}
                          aria-label={`Revoke ${key.name}`}
                          onClick={event => {
                            restoreDoneFocus.current = false;
                            restoreRevokeFocus.current = false;
                            clearRevokeFocusWatch();
                            revokeOpenerRef.current = event.currentTarget;
                            revokeConfirmedRef.current = false;
                            revokeSucceededRef.current = false;
                            setRevoke(key);
                          }}
                        >
                          <Trash2 className="size-3.5" aria-hidden />
                          Revoke
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
        {changeState.status === 'failed' && (
          <p role="alert" className="text-destructive text-sm">
            {changeState.message}
          </p>
        )}
        <AlertDialog
          open={load.status === 'ready' && revoke !== undefined}
          onOpenChange={open => {
            if (!open) setRevoke(undefined);
          }}
        >
          <AlertDialogContent
            onCloseAutoFocus={event => {
              const opener = revokeOpenerRef.current;
              const confirmed = revokeConfirmedRef.current;
              if (!confirmed) {
                revokeOpenerRef.current = null;
                if (canFocus(opener)) {
                  event.preventDefault();
                  opener.focus();
                }
                return;
              }
              if (pending) {
                restoreRevokeFocus.current = true;
                watchRevokeFocus();
                event.preventDefault();
                return;
              }
              clearRevokeFocusWatch();
              revokeOpenerRef.current = null;
              revokeConfirmedRef.current = false;
              const target =
                revokeSucceededRef.current || !canFocus(opener) ? fallbackFocusTarget() : opener;
              if (canFocus(target)) {
                event.preventDefault();
                target.focus();
              }
            }}
          >
            <AlertDialogHeader>
              <AlertDialogTitle>Revoke {credential}?</AlertDialogTitle>
              <AlertDialogDescription>
                {revoke?.name} will stop working. This can’t be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="min-h-11">Cancel</AlertDialogCancel>
              <AlertDialogAction
                className="min-h-11"
                variant="destructive"
                onClick={() => {
                  revokeConfirmedRef.current = true;
                  if (revoke) void changeKey({ action: 'revoke', id: revoke.id });
                  setRevoke(undefined);
                }}
              >
                Revoke {credential}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
        {footerAction && (
          <div className="border-muted-foreground/20 flex justify-end border-t pt-4">
            {footerAction}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
