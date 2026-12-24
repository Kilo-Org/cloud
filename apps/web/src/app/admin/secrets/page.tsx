'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import * as z from 'zod';
import {
  SECRET_CHANGE_REASON_CODES,
  SecretFolderSchema,
  SecretKeySchema,
  type SecretChangeRequestView,
} from '@kilocode/sts-contracts';
import { ADMIN_SECRETS_PATH, ADMIN_SECRETS_PRODUCTION_PATH } from '@kilocode/uts-contracts';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import AdminPage from '@/app/admin/components/AdminPage';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useRawTRPCClient, useTRPC } from '@/lib/trpc/utils';
import { MAX_DEV_EXPORT_FOLDERS, buildDotenvExport } from '@/lib/admin-secrets/dotenv';
import { formatSecretCrudRefusal, isPublicBrowserKey } from '@/lib/admin-secrets/creation-guidance';
import {
  APPROVAL_CONFIRMATION_EXPIRED_ERROR,
  STEP_UP_REQUIRED_ERROR,
} from '@/lib/admin/admin-error-codes';
import {
  hasEdgeWhitespace,
  isWhitespaceOnlySecret,
  resolveSecretValueForSubmit,
} from '@/lib/admin-secrets/secret-value';
import {
  approverSubs,
  formatSecretActor,
  type SecretRequestActors,
} from '@/lib/admin-secrets/request-actors';
import { useAdminPermissions } from '@/app/admin/useAdminPermissions';
import {
  SecretCreationAdvisory,
  SecretCreationAttestations,
  SecretKeyHints,
} from './SecretCreationGuidance';
import {
  reauthRequiredFromSearch,
  scrubbedReauthUrl,
} from '@/components/admin/step-up/StepUpSignInAgainButton';
import { UtsStepUpButton } from '@/components/admin/step-up/UtsStepUpButton';
import { useBrowserViewer, useUtsBrowserStatus } from '@/components/auth/UtsSessionProvider';
import { isPeerSignOutNotice } from '@/lib/auth/browser-sign-out';
type EnvTab = 'dev' | 'production';

const VALIDATE_NON_RETRYABLE_CODES = [
  'undeclared_in_production_policy',
  'folder_not_canonical_owner',
  'minting_folder_blocked',
] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Request failed';
}

function isStepUpRequired(error: unknown): boolean {
  return errorMessage(error) === STEP_UP_REQUIRED_ERROR;
}

/**
 * The approval or rejection this tab started: the nonce the challenge returned and the
 * decision it was started for. A confirmation return redeems it only for that decision.
 */
const PendingConfirmationSchema = z.object({
  nonce: z.string().min(1),
  decision: z.enum(['approve', 'reject']),
});

function pendingConfirmationKey(requestId: string): string {
  return `secret-crud-nonce:${requestId}`;
}

function readPendingConfirmation(
  requestId: string
): z.infer<typeof PendingConfirmationSchema> | null {
  try {
    const stored = sessionStorage.getItem(pendingConfirmationKey(requestId));
    if (stored === null) return null;
    const parsed = PendingConfirmationSchema.safeParse(JSON.parse(stored));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const LIST_REQUESTS_INFINITE_QUERY_KEY = ['admin', 'secrets', 'listRequests', 'infinite'] as const;

/**
 * Refusals a forged or foreign confirmation code also produces: UTS refuses the code before
 * STS sees the nonce, so the nonce can still redeem this tab's genuine confirmation.
 */
const NONCE_KEEPING_ERRORS: ReadonlySet<string> = new Set([
  APPROVAL_CONFIRMATION_EXPIRED_ERROR,
  STEP_UP_REQUIRED_ERROR,
]);

/** The tab named by `?tab=production`; every other value (or its absence) means DEV. */
function tabFromSearch(search: string): EnvTab {
  return new URLSearchParams(search).get('tab') === 'production' ? 'production' : 'dev';
}

export default function AdminSecretsPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const permissions = useAdminPermissions();
  const isNonSuperadmin = !(permissions.isPermissionResolved && permissions.isSuperadmin);
  const showAttestation = isNonSuperadmin && !permissions.isLoading;
  const canApprove = permissions.isPermissionResolved && permissions.isSuperadmin;
  // Losing a permission remounts the open tab, which drops every revealed secret,
  // draft, and pending read. A refetch that keeps or adds permissions changes nothing.
  const permissionLevel = !permissions.isPermissionResolved ? 0 : permissions.isSuperadmin ? 2 : 1;
  const previousPermissionLevelRef = useRef(permissionLevel);
  const [permissionLossCount, setPermissionLossCount] = useState(0);
  useLayoutEffect(() => {
    if (permissionLevel < previousPermissionLevelRef.current) {
      setPermissionLossCount(lossCount => lossCount + 1);
    }
    previousPermissionLevelRef.current = permissionLevel;
  }, [permissionLevel]);
  // Start on DEV on both the server and the first client render so hydration
  // matches. No tab mounts until the mount effect resolves the initial tab, so
  // a production deep link never mounts DEV or fires its inventory read.
  const [tab, setTab] = useState<EnvTab>('dev');
  const [initialTabResolved, setInitialTabResolved] = useState(false);
  const [reauthRequired, setReauthRequired] = useState(false);
  const [reauthFromReturn, setReauthFromReturn] = useState(false);
  const invalidateRequests = () => {
    void queryClient
      .cancelQueries({ queryKey: LIST_REQUESTS_INFINITE_QUERY_KEY })
      .then(() => queryClient.invalidateQueries({ queryKey: LIST_REQUESTS_INFINITE_QUERY_KEY }));
  };
  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.admin.secrets.devList.queryKey() });
    void queryClient.invalidateQueries({ queryKey: trpc.admin.secrets.prodList.queryKey() });
    invalidateRequests();
  };

  const approve = useMutation(
    trpc.admin.secrets.approve.mutationOptions({
      onSuccess: () => {
        toast.success('Approval recorded');
        invalidateRequests();
      },
      onError: error => {
        const message = errorMessage(error);
        if (message === APPROVAL_CONFIRMATION_EXPIRED_ERROR) {
          toast.error('Approval confirmation expired or already used. Start the approval again.');
          return;
        }
        if (isStepUpRequired(error)) setReauthRequired(true);
        toast.error(formatSecretCrudRefusal(message, ''));
      },
    })
  );
  const reject = useMutation(
    trpc.admin.secrets.reject.mutationOptions({
      onSuccess: () => {
        toast.success('Request rejected');
        invalidateRequests();
      },
      onError: error => {
        const message = errorMessage(error);
        if (message === APPROVAL_CONFIRMATION_EXPIRED_ERROR) {
          toast.error('Rejection confirmation expired or already used. Start the rejection again.');
          return;
        }
        if (isStepUpRequired(error)) setReauthRequired(true);
        toast.error(formatSecretCrudRefusal(message, ''));
      },
    })
  );

  // Resolve the initial tab on mount, before any tab mounts: a UTS confirmation
  // return (one-time code in the fragment), a re-auth return flag, or `?tab=`.
  // Sensitive return params scrub here, before the tab URL sync below can run.
  // Confirmation redemption stays one-shot via `returningRef`.
  const returningRef = useRef(false);
  useEffect(() => {
    if (returningRef.current) return;
    returningRef.current = true;
    let resolvedTab = tabFromSearch(window.location.search);
    try {
      const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const confirmCode = params.get('confirm_code');
      const requestId = params.get('request_id');
      const decision = params.get('decision');
      if (confirmCode !== null && requestId !== null && decision !== null) {
        resolvedTab = 'production';
        const pending = readPendingConfirmation(requestId);
        try {
          window.history.replaceState(null, '', window.location.pathname);
        } catch {
          // History is unavailable in this DOM; keep resolving the tab and redemption.
        }
        if (pending === null) {
          toast.error('Approval nonce missing in this browser tab; start the approval again');
        } else if (pending.decision !== decision) {
          // A return for a decision this tab did not start never spends or discards its nonce.
          toast.error('This confirmation does not match the decision started in this tab');
        } else {
          const input = { requestId, approvalNonce: pending.nonce, confirmationCode: confirmCode };
          // The nonce is removed once it is spent: on success, or on a refusal that ends it.
          const settle = {
            onSuccess: () => {
              try {
                sessionStorage.removeItem(pendingConfirmationKey(requestId));
              } catch {
                // Storage unavailable.
              }
            },
            onError: (error: unknown) => {
              if (NONCE_KEEPING_ERRORS.has(errorMessage(error))) return;
              try {
                sessionStorage.removeItem(pendingConfirmationKey(requestId));
              } catch {
                // Storage unavailable.
              }
            },
          };
          if (pending.decision === 'approve') approve.mutate(input, settle);
          else reject.mutate(input, settle);
        }
      } else if (reauthRequiredFromSearch(window.location.search)) {
        // No handle-backed UTS session to confirm with: scrub the flag, land on
        // PRODUCTION, and surface the sign-in-again control at once.
        try {
          window.history.replaceState(
            null,
            '',
            scrubbedReauthUrl(
              window.location.pathname,
              window.location.search,
              window.location.hash
            )
          );
        } catch {
          // History is unavailable in this DOM.
        }
        resolvedTab = 'production';
        setReauthRequired(true);
        setReauthFromReturn(true);
      }
    } catch {
      // Storage or URL state unavailable in this DOM: land on the resolved tab anyway.
    } finally {
      setTab(resolvedTab);
      setInitialTabResolved(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the active tab in `?tab=` so a re-authentication round trip (which
  // returns through the sign-in callback path) lands back on the same tab.
  useEffect(() => {
    if (!initialTabResolved) return;
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (tab === 'production') params.set('tab', 'production');
    else params.delete('tab');
    const search = params.toString();
    const nextUrl = `${window.location.pathname}${search === '' ? '' : `?${search}`}${window.location.hash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl === currentUrl) return;
    try {
      window.history.replaceState(null, '', nextUrl);
    } catch {
      // History is unavailable in this DOM. The tab state still works without a synced URL.
    }
  }, [tab, initialTabResolved]);

  return (
    <AdminPage
      breadcrumbs={
        <BreadcrumbItem>
          <BreadcrumbPage>Secrets</BreadcrumbPage>
        </BreadcrumbItem>
      }
    >
      <div className="ph-no-capture flex w-full flex-col gap-y-4" data-ph-no-capture>
        <h2 className="text-2xl font-bold">Secrets</h2>
        <SecretCreationAdvisory />
        <div
          className={
            tab === 'dev'
              ? 'rounded-md border border-green-600 bg-green-50 px-4 py-3 text-green-900'
              : 'rounded-md border border-red-600 bg-red-50 px-4 py-3 text-red-900'
          }
          role="alert"
        >
          <strong>{tab === 'dev' ? 'DEV' : 'PRODUCTION'}</strong>{' '}
          {tab === 'dev'
            ? '— isolated dev environment. Self-serve CRUD is immediate and never touches production.'
            : '— metadata only. Every change needs 1 super-admin approval (from someone other than the requester); values are blind-written and can never be read here.'}
        </div>
        {reauthRequired ? (
          <div
            className="flex flex-col gap-2 rounded-md border border-amber-600 bg-amber-50 px-4 py-3 text-amber-900"
            role="alert"
          >
            <strong>Sign in again to continue</strong>
            <p className="text-sm">
              Your current browser session cannot reach the secrets service. Sign out of this
              browser and sign in to Kilo again with a fresh session — your other browsers stay
              signed in — then return here and retry.
            </p>
            <UtsStepUpButton
              forceSignInAgain={reauthFromReturn}
              verifyHint="Or verify with your passkey directly without signing out:"
              callbackPath={
                tab === 'production' ? ADMIN_SECRETS_PRODUCTION_PATH : ADMIN_SECRETS_PATH
              }
            />
          </div>
        ) : null}
        <div className="flex gap-2">
          <Button
            variant={tab === 'dev' ? 'default' : 'outline'}
            onClick={() => setTab('dev')}
            className={tab === 'dev' ? 'bg-green-700 hover:bg-green-800' : ''}
          >
            DEV
          </Button>
          <Button
            variant={tab === 'production' ? 'default' : 'outline'}
            onClick={() => setTab('production')}
            className={tab === 'production' ? 'bg-red-700 hover:bg-red-800' : ''}
          >
            PRODUCTION
          </Button>
        </div>
        {!initialTabResolved ? (
          <p>Loading secrets…</p>
        ) : tab === 'dev' ? (
          <DevTab
            key={permissionLossCount}
            onChanged={invalidateAll}
            onReauthRequired={() => setReauthRequired(true)}
          />
        ) : (
          <ProdTab
            key={permissionLossCount}
            onChanged={invalidateAll}
            onRequestsChanged={invalidateRequests}
            onReauthRequired={() => setReauthRequired(true)}
            isNonSuperadmin={isNonSuperadmin}
            showAttestation={showAttestation}
            canApprove={canApprove}
          />
        )}
      </div>
    </AdminPage>
  );
}

/**
 * Multiline-safe secret editor: a textarea (password inputs strip newlines, which would
 * corrupt PEM keys), masked with `-webkit-text-security` so it reads as dots while typing.
 * Both dev and production inputs start masked and, with `allowReveal`, allow a local preview
 * while typing so the user can verify what they pasted; stored production values still can
 * never be read back here.
 */
function MaskedSecretTextarea(props: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
  allowReveal?: boolean;
}) {
  const [show, setShow] = useState(false);
  const masked = !(props.allowReveal === true && show);
  return (
    <div className="ph-no-capture flex flex-col gap-1" data-ph-no-capture>
      <textarea
        value={props.value}
        onChange={e => props.onChange(e.target.value)}
        placeholder={props.placeholder}
        aria-label={props.label}
        rows={3}
        autoComplete="off"
        spellCheck={false}
        className="rounded-md border px-2 py-2 font-mono text-sm"
        style={{ WebkitTextSecurity: masked ? 'disc' : 'none' } as CSSProperties}
      />
      {props.allowReveal === true ? (
        <label className="flex gap-2 text-xs">
          <input type="checkbox" checked={show} onChange={e => setShow(e.target.checked)} />
          Show while editing
        </label>
      ) : null}
    </div>
  );
}

function SecretValueWhitespaceNotice(props: {
  value: string;
  keepExactWhitespace: boolean;
  onKeepExactWhitespaceChange: (value: boolean) => void;
}) {
  if (!hasEdgeWhitespace(props.value)) {
    return props.value.includes('\n') ? (
      <p className="text-xs text-muted-foreground">
        Multiline input normalizes pasted line endings to LF.
      </p>
    ) : null;
  }
  if (isWhitespaceOnlySecret(props.value)) {
    return (
      <p role="alert" className="text-xs text-red-700">
        This value contains only whitespace and cannot be saved.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-1 text-xs text-amber-900">
      <p>
        {props.keepExactWhitespace
          ? 'Leading or trailing whitespace will be kept on save (line endings normalize to LF).'
          : 'Leading or trailing whitespace/newlines detected — will be trimmed on save (line endings normalize to LF).'}
      </p>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={props.keepExactWhitespace}
          onChange={e => props.onKeepExactWhitespaceChange(e.target.checked)}
        />
        Keep leading/trailing whitespace
      </label>
    </div>
  );
}

function DevTab({
  onChanged,
  onReauthRequired,
}: {
  onChanged: () => void;
  onReauthRequired: () => void;
}) {
  const trpc = useTRPC();
  const { status, kiloUserId } = useBrowserViewer();
  const utsViewerAttempt = useUtsBrowserStatus()?.viewerAttempt;
  const [folder, setFolder] = useState('/workloads/web');
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [keepExactWhitespace, setKeepExactWhitespace] = useState(false);
  const [revealed, setRevealed] = useState<{ folder: string; key: string; value: string } | null>(
    null
  );
  const revealAttemptRef = useRef(0);
  const exportLifetimeRef = useRef(0);
  const pendingRevealRef = useRef<{ folder: string; key: string } | null>(null);
  const clearRevealFor = (folderName: string, keyName: string) => {
    if (
      pendingRevealRef.current !== null &&
      pendingRevealRef.current.folder === folderName &&
      pendingRevealRef.current.key === keyName
    ) {
      revealAttemptRef.current += 1;
      pendingRevealRef.current = null;
    }
    setRevealed(current =>
      current !== null && current.folder === folderName && current.key === keyName ? null : current
    );
  };
  const [exportNotice, setExportNotice] = useState<{
    kind: 'empty' | 'warning';
    text: string;
  } | null>(null);

  const list = useQuery(trpc.admin.secrets.devList.queryOptions());
  useEffect(() => {
    if (list.isError && isStepUpRequired(list.error)) onReauthRequired();
  }, [list.isError, list.error, onReauthRequired]);
  const write = useMutation(
    trpc.admin.secrets.devWrite.mutationOptions({
      onSuccess: (_data, variables) => {
        toast.success('Dev secret written');
        setValue('');
        setKeepExactWhitespace(false);
        clearRevealFor(variables.folder, variables.key);
        onChanged();
      },
      onError: (error, variables) => {
        if (isStepUpRequired(error)) onReauthRequired();
        toast.error(formatSecretCrudRefusal(errorMessage(error), variables.folder));
      },
    })
  );
  useEffect(() => {
    if (!hasEdgeWhitespace(value) || isWhitespaceOnlySecret(value)) setKeepExactWhitespace(false);
  }, [value]);
  const remove = useMutation(
    trpc.admin.secrets.devDelete.mutationOptions({
      onSuccess: (_data, variables) => {
        toast.success('Dev secret deleted');
        clearRevealFor(variables.folder, variables.key);
        onChanged();
      },
      onError: (error, variables) => {
        if (isStepUpRequired(error)) onReauthRequired();
        toast.error(formatSecretCrudRefusal(errorMessage(error), variables.folder));
      },
    })
  );
  const read = useMutation(trpc.admin.secrets.devRead.mutationOptions({ gcTime: 1_000 }));
  const revealSecret = (folderName: string, keyName: string) => {
    const attempt = revealAttemptRef.current + 1;
    revealAttemptRef.current = attempt;
    pendingRevealRef.current = { folder: folderName, key: keyName };
    setRevealed(null);
    read.mutate(
      { folder: folderName, key: keyName },
      {
        onSuccess: data => {
          // Only the current attempt lands: a stale read for an older selection or
          // a secret replaced/deleted mid-read must never overwrite the display.
          if (revealAttemptRef.current !== attempt) return;
          pendingRevealRef.current = null;
          setRevealed({ folder: folderName, key: keyName, value: data.value });
        },
        onError: error => {
          if (revealAttemptRef.current !== attempt) return;
          pendingRevealRef.current = null;
          if (isStepUpRequired(error)) onReauthRequired();
          toast.error(formatSecretCrudRefusal(errorMessage(error), folderName));
        },
      }
    );
  };

  const secrets = list.data?.secrets ?? [];
  const folders = useMemo(
    () => [...new Set(secrets.map(secret => secret.folder))].sort(),
    [secrets]
  );
  const foldersRef = useRef<readonly string[]>([]);
  foldersRef.current = folders;
  const overExportFolderLimit = folders.length > MAX_DEV_EXPORT_FOLDERS;

  const exportSecrets = useMutation(
    trpc.admin.secrets.devExport.mutationOptions({ gcTime: 1_000 })
  );
  const resetRead = read.reset;
  const resetExport = exportSecrets.reset;
  useLayoutEffect(() => {
    const retire = () => {
      revealAttemptRef.current += 1;
      exportLifetimeRef.current += 1;
      pendingRevealRef.current = null;
      setRevealed(null);
      setExportNotice(null);
      // The typed draft is a secret too: it must not survive a sign-out or a
      // viewer change into the next staff member's session.
      setValue('');
      setKeepExactWhitespace(false);
      resetRead();
      resetExport();
    };
    retire();
    const onStorage = (event: StorageEvent) => {
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      retire();
      window.location.reload();
    };
    window.addEventListener('storage', onStorage);
    return () => {
      revealAttemptRef.current += 1;
      exportLifetimeRef.current += 1;
      window.removeEventListener('storage', onStorage);
    };
  }, [status, kiloUserId, utsViewerAttempt, resetRead, resetExport]);

  const downloadSecrets = () => {
    if (folders.length === 0 || overExportFolderLimit) return;
    const lifetime = exportLifetimeRef.current;
    setExportNotice(null);
    exportSecrets.mutate(
      { folders },
      {
        onSuccess: (data, variables) => {
          if (exportLifetimeRef.current !== lifetime) return;
          const currentFolders = foldersRef.current;
          if (
            variables.folders.length !== currentFolders.length ||
            variables.folders.some((folderName, idx) => currentFolders[idx] !== folderName)
          ) {
            setExportNotice({
              kind: 'warning',
              text: 'Dev folders changed while exporting — click Download .env.local again.',
            });
            return;
          }
          const result = buildDotenvExport(data.folders, '/workloads/web');
          const warnings: string[] = [];
          if (result.conflicts.length > 0) {
            warnings.push(
              `Conflicting values were omitted: ${result.conflicts.map(c => c.key).join(', ')}.`
            );
          }
          if (result.skipped.length > 0) {
            warnings.push(`Unrepresentable secrets were skipped: ${result.skipped.join(', ')}.`);
          }
          if (result.count === 0) {
            setExportNotice(
              warnings.length > 0
                ? { kind: 'warning', text: `No dev secrets exported. ${warnings.join(' ')}` }
                : { kind: 'empty', text: 'No dev secrets to download.' }
            );
            return;
          }
          const blob = new Blob([`${result.text}\n`], { type: 'text/plain;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          try {
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = '.env.local';
            anchor.click();
          } finally {
            URL.revokeObjectURL(url);
          }
          setExportNotice(
            warnings.length > 0 ? { kind: 'warning', text: warnings.join(' ') } : null
          );
          toast.success('Downloaded .env.local');
        },
        onError: error => {
          if (exportLifetimeRef.current !== lifetime) return;
          if (isStepUpRequired(error)) onReauthRequired();
          toast.error(formatSecretCrudRefusal(errorMessage(error), '', 'export'));
        },
      }
    );
  };
  return (
    <div className="flex flex-col gap-4">
      <form
        className="grid grid-cols-1 gap-2 md:grid-cols-4"
        onSubmit={event => {
          event.preventDefault();
          const exists = secrets.some(s => s.folder === folder && s.key === key);
          const valueToSubmit = resolveSecretValueForSubmit(value, keepExactWhitespace);
          write.mutate({
            folder,
            key,
            value: valueToSubmit,
            operation: exists ? 'update' : 'create',
          });
        }}
      >
        <Input
          value={folder}
          onChange={e => setFolder(e.target.value)}
          placeholder="/workloads/web"
          aria-label="Folder"
          list="secret-folders-dev"
        />
        <datalist id="secret-folders-dev">
          {folders.map(folderName => (
            <option key={folderName} value={folderName} />
          ))}
        </datalist>
        <Input
          value={key}
          onChange={e => setKey(e.target.value)}
          placeholder="MY_SECRET"
          aria-label="Key"
        />
        <div className="flex flex-col gap-1">
          <MaskedSecretTextarea
            value={value}
            onChange={setValue}
            placeholder="Value"
            label="Value"
            allowReveal
          />
          <SecretValueWhitespaceNotice
            value={value}
            keepExactWhitespace={keepExactWhitespace}
            onKeepExactWhitespaceChange={setKeepExactWhitespace}
          />
        </div>
        <Button
          type="submit"
          disabled={
            write.isPending ||
            list.isLoading ||
            list.isError ||
            key === '' ||
            value === '' ||
            isWhitespaceOnlySecret(value)
          }
        >
          Create / update
        </Button>
      </form>
      {key.trim() !== '' && !secrets.some(s => s.folder === folder && s.key === key) ? (
        <SecretKeyHints keyName={key} />
      ) : null}

      {list.isLoading ? <p>Loading dev secrets…</p> : null}
      {list.isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-red-700">Failed to load: {errorMessage(list.error)}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => void list.refetch()}>
            Retry
          </Button>
        </div>
      ) : null}
      {!list.isLoading && !list.isError && secrets.length === 0 ? <p>No dev secrets yet.</p> : null}
      {!list.isLoading && !list.isError && secrets.length > 0 ? (
        <table className="w-full text-left text-sm">
          <thead>
            <tr>
              <th>Folder</th>
              <th>Key</th>
              <th>Version</th>
              <th>Updated</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {secrets.map(secret => (
              <tr key={`${secret.folder}/${secret.key}`} className="border-t">
                <td>{secret.folder}</td>
                <td className="font-mono">{secret.key}</td>
                <td>{secret.version}</td>
                <td>{secret.updatedAt ?? '—'}</td>
                <td className="flex gap-2 py-1">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={read.isPending}
                    onClick={() => revealSecret(secret.folder, secret.key)}
                  >
                    Reveal
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      // Switching rows must never carry an unsaved value (or its
                      // whitespace opt-out) from the previous draft to this row.
                      if (secret.folder !== folder || secret.key !== key) {
                        setValue('');
                        setKeepExactWhitespace(false);
                      }
                      setFolder(secret.folder);
                      setKey(secret.key);
                    }}
                  >
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => remove.mutate({ folder: secret.folder, key: secret.key })}
                  >
                    Delete
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {revealed !== null ? (
        <div className="ph-no-capture rounded-md border p-3" data-ph-no-capture>
          <p className="font-mono text-sm">
            {revealed.folder}/{revealed.key}
          </p>
          <p className="font-mono break-all">{revealed.value}</p>
          <Button size="sm" variant="outline" onClick={() => setRevealed(null)}>
            Hide
          </Button>
        </div>
      ) : null}
      {secrets.length > 0 ? (
        <div className="flex flex-col gap-2">
          <h3 className="font-semibold">.env.local export (dev only)</h3>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              disabled={folders.length === 0 || overExportFolderLimit || exportSecrets.isPending}
              onClick={downloadSecrets}
            >
              {exportSecrets.isPending ? 'Downloading…' : 'Download .env.local'}
            </Button>
          </div>
          {overExportFolderLimit ? (
            <p role="alert" className="text-xs text-amber-900">
              Too many dev folders to export at once ({folders.length} / {MAX_DEV_EXPORT_FOLDERS}).
            </p>
          ) : null}
          {exportNotice !== null ? (
            exportNotice.kind === 'empty' ? (
              <p className="text-sm text-muted-foreground">{exportNotice.text}</p>
            ) : (
              <p role="alert" className="text-xs text-amber-900">
                {exportNotice.text}
              </p>
            )
          ) : null}
          <p className="text-xs">
            Merge into your repo-root <code className="font-mono">.env.local</code> (or save as{' '}
            <code className="font-mono">.env.local</code> if new; browsers may drop the leading dot
            to <code className="font-mono">env.local</code>), then run{' '}
            <code className="font-mono">pnpm dev:env</code>. Dev values only — never commit this
            file.
          </p>
        </div>
      ) : null}
    </div>
  );
}

function ProdTab({
  onChanged,
  onRequestsChanged,
  onReauthRequired,
  isNonSuperadmin,
  showAttestation,
  canApprove,
}: {
  onChanged: () => void;
  /** Submitting a request changes only the request ledger, never production metadata. */
  onRequestsChanged: () => void;
  onReauthRequired: () => void;
  isNonSuperadmin: boolean;
  showAttestation: boolean;
  canApprove: boolean;
}) {
  const trpc = useTRPC();
  const { status, kiloUserId } = useBrowserViewer();
  const utsViewerAttempt = useUtsBrowserStatus()?.viewerAttempt;
  const [folder, setFolder] = useState('/workloads/web');
  const [key, setKey] = useState('');
  const [operation, setOperation] = useState<'create' | 'update' | 'delete'>('create');
  const [reasonCode, setReasonCode] =
    useState<(typeof SECRET_CHANGE_REASON_CODES)[number]>('new_integration');
  const [ticketRef, setTicketRef] = useState('');
  const [selectedRequestId, setSelectedRequestId] = useState<string | null>(null);
  const [blindValue, setBlindValue] = useState('');
  const [keepExactWhitespace, setKeepExactWhitespace] = useState(false);
  const [ackDuplicate, setAckDuplicate] = useState(false);
  const [attestation, setAttestation] = useState<[boolean, boolean, boolean]>([
    false,
    false,
    false,
  ]);

  // The draft belongs to one request: selecting a different request starts empty.
  useEffect(() => {
    setBlindValue('');
    setKeepExactWhitespace(false);
    setAckDuplicate(false);
  }, [selectedRequestId]);
  useEffect(() => {
    if (!hasEdgeWhitespace(blindValue) || isWhitespaceOnlySecret(blindValue)) {
      setKeepExactWhitespace(false);
    }
  }, [blindValue]);

  const trpcClient = useRawTRPCClient();
  const list = useQuery(trpc.admin.secrets.prodList.queryOptions());
  // One typed infinite query owns every page directly via the raw tRPC client:
  // single cache (no nested retry/staleTime layer), abort-signal support, and exact
  // `{ activeCursor? }` wire contract (no `direction` key an older strict BFF would reject).
  const requests = useInfiniteQuery({
    queryKey: LIST_REQUESTS_INFINITE_QUERY_KEY,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      trpcClient.admin.secrets.listRequests.query(
        pageParam === undefined ? {} : { activeCursor: pageParam },
        { signal }
      ),
    getNextPageParam: lastPage =>
      lastPage.activeHasMore ? (lastPage.activeCursor ?? undefined) : undefined,
  });
  useEffect(() => {
    if (list.isError && isStepUpRequired(list.error)) onReauthRequired();
  }, [list.isError, list.error, onReauthRequired]);
  useEffect(() => {
    if (requests.isError && isStepUpRequired(requests.error)) onReauthRequired();
  }, [requests.isError, requests.error, onReauthRequired]);
  const onDone = (message: string, invalidate: () => void = onChanged) => ({
    onSuccess: () => {
      toast.success(message);
      invalidate();
    },
    onError: (error: { message: string }) => {
      if (isStepUpRequired(error)) onReauthRequired();
      toast.error(formatSecretCrudRefusal(errorMessage(error), ''));
    },
  });
  const submitDone = onDone('Request submitted (0/1 approval)', onRequestsChanged);
  const draftTargetRef = useRef({ operation, folder, key });
  useEffect(() => {
    draftTargetRef.current = { operation, folder, key };
  }, [operation, folder, key]);
  const submit = useMutation(
    trpc.admin.secrets.submitRequest.mutationOptions({
      ...submitDone,
      onSuccess: (_data, variables) => {
        submitDone.onSuccess();
        if (
          draftTargetRef.current.operation === variables.operation &&
          draftTargetRef.current.folder === variables.folder &&
          draftTargetRef.current.key === variables.key
        ) {
          setAttestation([false, false, false]);
        }
      },
      onError: (error, variables) => {
        if (isStepUpRequired(error)) onReauthRequired();
        toast.error(formatSecretCrudRefusal(errorMessage(error), variables.folder));
      },
    })
  );
  // Attestations belong to the create flow, not to one folder or key value:
  // typing a folder or key must not wipe them. Reset only on operation change
  // (and unconditionally on a successful submit, above).
  useEffect(() => {
    if (operation !== 'create') setAttestation([false, false, false]);
  }, [operation]);
  const [debouncedTarget, setDebouncedTarget] = useState<{
    folder: string;
    key: string;
  } | null>(null);
  useEffect(() => {
    if (operation !== 'create') {
      setDebouncedTarget(null);
      return;
    }
    const timer = setTimeout(() => setDebouncedTarget({ folder, key }), 300);
    return () => clearTimeout(timer);
  }, [operation, folder, key]);
  const validateEnabled =
    operation === 'create' &&
    debouncedTarget !== null &&
    debouncedTarget.folder === folder &&
    debouncedTarget.key === key &&
    SecretFolderSchema.safeParse(folder).success &&
    SecretKeySchema.safeParse(key).success &&
    !isPublicBrowserKey(key);
  const validate = useQuery({
    ...trpc.admin.secrets.validate.queryOptions({
      folder: debouncedTarget?.folder ?? folder,
      key: debouncedTarget?.key ?? key,
      operation,
    }),
    enabled: validateEnabled,
    retry: false,
  });
  useEffect(() => {
    if (validate.isError && isStepUpRequired(validate.error)) onReauthRequired();
  }, [validate.isError, validate.error, onReauthRequired]);
  const approvalChallenge = useMutation(
    trpc.admin.secrets.approvalChallenge.mutationOptions({
      onSuccess: (data, variables) => {
        sessionStorage.setItem(
          pendingConfirmationKey(variables.requestId),
          JSON.stringify({ nonce: data.approvalNonce, decision: variables.decision })
        );
        window.location.assign(data.confirmUrl);
      },
      onError: (error, variables) => {
        if (isStepUpRequired(error)) onReauthRequired();
        const targetFolder =
          allRequests.find(request => request.id === variables.requestId)?.folder ?? folder;
        toast.error(formatSecretCrudRefusal(errorMessage(error), targetFolder));
      },
    })
  );
  const executeDelete = useMutation(
    trpc.admin.secrets.executeDelete.mutationOptions({
      ...onDone('Delete executed'),
      onError: (error, variables) => {
        const message = errorMessage(error);
        if (isStepUpRequired(error)) onReauthRequired();
        const keepsActive =
          message === STEP_UP_REQUIRED_ERROR ||
          message === 'not_requester' ||
          message === 'identity_rejected' ||
          message === 'invalid_request' ||
          message === 'approver_revoked' ||
          message === 'operation_mismatch' ||
          message === 'incomplete_visibility' ||
          message === 'axiom_unavailable' ||
          message === 'historical_index_warming_up' ||
          message === 'still_referenced_in_policy' ||
          message === 'imported_by_folder';
        const targetFolder =
          allRequests.find(request => request.id === variables.requestId)?.folder ?? '';
        const guidance = formatSecretCrudRefusal(message, targetFolder, 'delete');
        toast.error(
          keepsActive ? guidance : `${guidance} — request state refreshed; do not retry blindly`
        );
        onChanged();
      },
    })
  );
  const executeWrite = useMutation(
    trpc.admin.secrets.executeWrite.mutationOptions({
      onSuccess: (_data, variables) => {
        toast.success('Blind write executed');
        setSelectedRequestId(current => (current === variables.requestId ? null : current));
        onChanged();
      },
      onError: (error, variables) => {
        const message = errorMessage(error);
        // Pre-claim refusals and `not_requester` leave the approval row unchanged, so keep the
        // form open (and preserve the typed draft) for retry or re-authentication.
        if (isStepUpRequired(error)) onReauthRequired();
        const keepsForm =
          message === 'reference_not_allowed' ||
          message === 'slot_invalid' ||
          message === STEP_UP_REQUIRED_ERROR ||
          message === 'not_requester' ||
          message === 'identity_rejected' ||
          message === 'invalid_request' ||
          message === 'approver_revoked' ||
          message === 'operation_mismatch';
        onChanged();
        if (!keepsForm) {
          // A late error from an older form must not close the form another request opened.
          setSelectedRequestId(current => (current === variables.requestId ? null : current));
        }
        const targetFolder =
          allRequests.find(request => request.id === variables.requestId)?.folder ?? '';
        const guidance = formatSecretCrudRefusal(message, targetFolder, 'write');
        toast.error(
          keepsForm ? guidance : `${guidance} — request state refreshed; do not retry blindly`
        );
      },
    })
  );

  // The blind-write draft belongs to the signed-in staff member who typed
  // it: a peer sign-out, a viewer change, or a new browser session retires
  // it (and the pending execute mutation) exactly as the dev tab retires a
  // revealed value, so no typed production secret outlives its author.
  const resetExecuteWrite = executeWrite.reset;
  const resetExecuteDelete = executeDelete.reset;
  useLayoutEffect(() => {
    const retire = () => {
      setBlindValue('');
      setKeepExactWhitespace(false);
      setAckDuplicate(false);
      setSelectedRequestId(null);
      setAttestation([false, false, false]);
      resetExecuteWrite();
      resetExecuteDelete();
    };
    retire();
    const onStorage = (event: StorageEvent) => {
      if (!isPeerSignOutNotice(event.key, event.newValue)) return;
      retire();
      window.location.reload();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [status, kiloUserId, utsViewerAttempt, resetExecuteWrite, resetExecuteDelete]);

  const secrets = list.data?.secrets ?? [];
  const prodFolders = [...new Set(secrets.map(secret => secret.folder))].sort();
  const allRequests = useMemo<SecretChangeRequestView[]>(() => {
    const byId = new Map<string, SecretChangeRequestView>();
    for (const page of requests.data?.pages ?? []) {
      for (const request of page.requests) {
        if (!byId.has(request.id)) byId.set(request.id, request);
      }
    }
    return [...byId.values()];
  }, [requests.data]);
  const allActors = useMemo<SecretRequestActors>(
    () =>
      (requests.data?.pages ?? []).reduce<SecretRequestActors>(
        (merged, page) => ({ ...merged, ...page.actors }),
        {}
      ),
    [requests.data]
  );
  const pending = allRequests.filter(
    r =>
      r.status === 'pending_approvals' ||
      r.status === 'approved_awaiting_write' ||
      r.status === 'executing'
  );
  const history = allRequests.filter(
    r =>
      r.status !== 'pending_approvals' &&
      r.status !== 'approved_awaiting_write' &&
      r.status !== 'executing'
  );
  // STS accepts a blind write only from the request's requester, so the page offers the form to
  // that staff member alone. An unknown viewer (the list has not loaded) offers nothing.
  const viewerSub = requests.data?.pages[0]?.viewerSub ?? null;
  const selectedWriteRequest = pending.find(
    request =>
      request.id === selectedRequestId &&
      request.status === 'approved_awaiting_write' &&
      request.operation !== 'delete' &&
      request.requesterSub === viewerSub
  );

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3">
        <h3 className="font-semibold">Request a production change</h3>
        <form
          className="grid grid-cols-1 gap-2 md:grid-cols-3"
          onSubmit={event => {
            event.preventDefault();
            submit.mutate({ folder, key, operation, reasonCode, ticketRef });
          }}
        >
          <Input
            value={folder}
            onChange={e => setFolder(e.target.value)}
            aria-label="Folder"
            placeholder="/workloads/web"
            list="secret-folders-prod"
          />
          <datalist id="secret-folders-prod">
            {prodFolders.map(folderName => (
              <option key={folderName} value={folderName} />
            ))}
          </datalist>
          <Input
            value={key}
            onChange={e => setKey(e.target.value)}
            aria-label="Key"
            placeholder="MY_SECRET"
          />
          <select
            value={operation}
            onChange={e => setOperation(e.target.value as typeof operation)}
            aria-label="Operation"
            className="rounded-md border px-2 py-2"
          >
            <option value="create">Create</option>
            <option value="update">Update</option>
            <option value="delete">Delete</option>
          </select>
          <select
            value={reasonCode}
            onChange={e => setReasonCode(e.target.value as typeof reasonCode)}
            aria-label="Reason code"
            className="rounded-md border px-2 py-2"
          >
            {SECRET_CHANGE_REASON_CODES.map(code => (
              <option key={code} value={code}>
                {code}
              </option>
            ))}
          </select>
          <Input
            value={ticketRef}
            onChange={e => setTicketRef(e.target.value)}
            aria-label="Ticket or PR reference"
            placeholder="PR#1234"
          />
          <Button
            type="submit"
            disabled={
              submit.isPending ||
              key === '' ||
              ticketRef === '' ||
              (operation === 'create' &&
                (isPublicBrowserKey(key) || (isNonSuperadmin && !attestation.every(Boolean))))
            }
          >
            Submit for super-admin approval
          </Button>
        </form>
        {operation === 'create' ? <SecretKeyHints keyName={key} /> : null}
        {operation === 'create' && showAttestation ? (
          <SecretCreationAttestations
            attestation={attestation}
            onAttestationChange={(index, checked) =>
              setAttestation(previous => {
                const next: [boolean, boolean, boolean] = [previous[0], previous[1], previous[2]];
                if (index === 0) next[0] = checked;
                else if (index === 1) next[1] = checked;
                else if (index === 2) next[2] = checked;
                return next;
              })
            }
          />
        ) : null}
        {validateEnabled ? (
          validate.isLoading || validate.isFetching ? (
            <p>Checking production policy…</p>
          ) : validate.isError ? (
            errorMessage(validate.error) === STEP_UP_REQUIRED_ERROR ? (
              <p role="alert" className="text-amber-900">
                Policy check needs a fresh Kilo sign-in — use the sign-in prompt at the top of this
                page, then retry the check.
              </p>
            ) : VALIDATE_NON_RETRYABLE_CODES.some(code =>
                errorMessage(validate.error).includes(code)
              ) ? (
              <p role="alert" className="text-red-700">
                {formatSecretCrudRefusal(errorMessage(validate.error), folder)}
              </p>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-red-700">Policy check failed: {errorMessage(validate.error)}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void validate.refetch()}
                >
                  Retry policy check
                </Button>
              </div>
            )
          ) : validate.isSuccess ? (
            <p className="text-green-700">Policy check passed — key is declared for production</p>
          ) : null
        ) : null}
      </section>

      <section>
        <h3 className="font-semibold">Pending approvals</h3>
        {requests.isLoading ? <p>Loading requests…</p> : null}
        {requests.isError ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-red-700">Failed to load requests: {errorMessage(requests.error)}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => void requests.refetch()}
            >
              Retry
            </Button>
          </div>
        ) : null}
        {!requests.isLoading && !requests.isError && pending.length === 0 ? (
          <p>No pending requests.</p>
        ) : null}
        {pending.map(request => (
          <div key={request.id} className="flex flex-wrap items-center gap-2 border-t py-2 text-sm">
            <span className="font-mono">
              {request.operation} {request.folder}/{request.key}
            </span>
            <span>
              {request.status === 'pending_approvals' ? 0 : Math.min(request.approvals, 1)}/1
              approval · {request.status}
            </span>
            <span>Requested by {formatSecretActor(request.requesterSub, allActors)}</span>
            {approverSubs(request).length > 0 ? (
              <span>
                Approved by{' '}
                {approverSubs(request)
                  .map(sub => formatSecretActor(sub, allActors))
                  .join(', ')}
              </span>
            ) : null}
            <span className="text-xs">
              {request.reasonCode} · {request.ticketRef}
            </span>
            {request.status === 'pending_approvals' && request.requesterSub === viewerSub ? (
              <span className="text-xs text-muted-foreground">Awaiting another super-admin</span>
            ) : null}
            {request.status === 'pending_approvals' &&
            canApprove &&
            request.requesterSub !== viewerSub ? (
              <>
                <Button
                  size="sm"
                  disabled={approvalChallenge.isPending}
                  onClick={() =>
                    approvalChallenge.mutate({
                      requestId: request.id,
                      decision: 'approve',
                    })
                  }
                >
                  Approve (super-admin)
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={approvalChallenge.isPending}
                  onClick={() =>
                    approvalChallenge.mutate({
                      requestId: request.id,
                      decision: 'reject',
                    })
                  }
                >
                  Reject
                </Button>
              </>
            ) : null}
            {request.status === 'approved_awaiting_write' &&
            request.operation !== 'delete' &&
            request.requesterSub === viewerSub ? (
              <Button size="sm" onClick={() => setSelectedRequestId(request.id)}>
                Enter secret value
              </Button>
            ) : null}
            {request.status === 'approved_awaiting_write' &&
            request.operation === 'delete' &&
            request.requesterSub === viewerSub ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={executeDelete.isPending}
                onClick={() => executeDelete.mutate({ requestId: request.id })}
              >
                Execute delete
              </Button>
            ) : null}
            {request.status === 'approved_awaiting_write' &&
            canApprove &&
            request.requesterSub !== viewerSub ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={approvalChallenge.isPending}
                onClick={() =>
                  approvalChallenge.mutate({
                    requestId: request.id,
                    decision: 'reject',
                  })
                }
              >
                Revoke approval
              </Button>
            ) : null}
          </div>
        ))}
        {requests.hasNextPage ? (
          <Button
            type="button"
            variant="outline"
            disabled={requests.isFetching}
            onClick={() => void requests.fetchNextPage({ cancelRefetch: false })}
          >
            {requests.isFetchingNextPage ? 'Loading…' : 'Load more active requests'}
          </Button>
        ) : null}
        {selectedWriteRequest !== undefined ? (
          <form
            className="ph-no-capture flex flex-col gap-2 rounded-md border border-red-600 p-3"
            data-ph-no-capture
            onSubmit={event => {
              event.preventDefault();
              const valueToSubmit = resolveSecretValueForSubmit(blindValue, keepExactWhitespace);
              executeWrite.mutate({
                requestId: selectedWriteRequest.id,
                value: valueToSubmit,
                acknowledgeDuplicateOfShared: ackDuplicate,
              });
            }}
          >
            <strong>
              Blind write — value is sent once to STS and never stored or shown again.
            </strong>
            <p className="font-mono text-sm">
              Target: {selectedWriteRequest.folder}/{selectedWriteRequest.key} · request{' '}
              {selectedWriteRequest.id}
            </p>
            <MaskedSecretTextarea
              key={selectedWriteRequest.id}
              value={blindValue}
              onChange={setBlindValue}
              placeholder="Paste the secret value"
              label="Secret value"
              allowReveal
            />
            <SecretValueWhitespaceNotice
              value={blindValue}
              keepExactWhitespace={keepExactWhitespace}
              onKeepExactWhitespaceChange={setKeepExactWhitespace}
            />
            <label className="flex gap-2 text-sm">
              <input
                type="checkbox"
                checked={ackDuplicate}
                onChange={e => setAckDuplicate(e.target.checked)}
              />
              Proceed even if a /shared secret already holds the same value
            </label>
            <Button
              type="submit"
              disabled={
                blindValue === '' || executeWrite.isPending || isWhitespaceOnlySecret(blindValue)
              }
            >
              Submit blind write (single use)
            </Button>
          </form>
        ) : null}
      </section>
      <section>
        <h3 className="font-semibold">Production inventory (metadata only — no reveal)</h3>
        {list.isLoading ? <p>Loading production metadata…</p> : null}
        {list.isError ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-red-700">Failed to load: {errorMessage(list.error)}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => void list.refetch()}>
              Retry
            </Button>
          </div>
        ) : null}
        {!list.isLoading && !list.isError && secrets.length === 0 ? (
          <p>No production secrets yet.</p>
        ) : null}
        {!list.isLoading && !list.isError && secrets.length > 0 ? (
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                <th>Folder</th>
                <th>Key</th>
                <th>Version</th>
                <th>Updated</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {secrets.map(secret => (
                <tr key={`${secret.folder}/${secret.key}`} className="border-t">
                  <td>{secret.folder}</td>
                  <td className="font-mono">{secret.key}</td>
                  <td>{secret.version}</td>
                  <td>{secret.updatedAt ?? '—'}</td>
                  <td className="flex gap-2 py-1">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        setFolder(secret.folder);
                        setKey(secret.key);
                        setOperation('update');
                      }}
                    >
                      Request update
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => {
                        setFolder(secret.folder);
                        setKey(secret.key);
                        setOperation('delete');
                      }}
                    >
                      Request delete
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
      </section>

      <section>
        <h3 className="font-semibold">Audit history</h3>
        {requests.isLoading ? <p>Loading requests…</p> : null}
        {requests.isError ? (
          <p className="text-red-700">Failed to load requests: {errorMessage(requests.error)}</p>
        ) : null}
        {!requests.isLoading && !requests.isError && history.length === 0 ? (
          <p>No completed requests yet.</p>
        ) : null}
        {history.map(request => (
          <div key={request.id} className="border-t py-1 text-sm">
            <span className="font-mono">
              {request.operation} {request.folder}/{request.key}
            </span>{' '}
            · {request.status} · {request.reasonCode} · {request.ticketRef}
            {request.infisicalVersion !== null ? ` · v${request.infisicalVersion}` : ''}
            {request.failureCode !== null ? ` · ${request.failureCode}` : ''} · Requested by{' '}
            {formatSecretActor(request.requesterSub, allActors)}
            {approverSubs(request).length > 0
              ? ` · Approved by ${approverSubs(request)
                  .map(sub => formatSecretActor(sub, allActors))
                  .join(', ')}`
              : ''}
            {request.rejectedBySub !== undefined &&
            request.rejectedBySub !== null &&
            request.rejectedBySub.trim() !== ''
              ? ` · Rejected by ${formatSecretActor(request.rejectedBySub, allActors)}`
              : ''}
          </div>
        ))}
      </section>
    </div>
  );
}
