'use client';

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  BLIND_WRITE_SLOT_TTL_MS,
  SecretFolderSchema,
  SecretKeySchema,
} from '@kilocode/sts-contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import AdminPage from '@/app/admin/components/AdminPage';
import { BreadcrumbItem, BreadcrumbPage } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useTRPC } from '@/lib/trpc/utils';
import { dotenvLine } from '@/lib/admin-secrets/dotenv';
import { pruneSettledSlots, settledRequestIds } from '@/lib/admin-secrets/open-slots';
import { formatSecretCrudRefusal, isPublicBrowserKey } from '@/lib/admin-secrets/creation-guidance';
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
import { SecretCreationGuidance } from './SecretCreationGuidance';
import {
  StepUpSignInAgainButton,
  reauthRequiredFromSearch,
  scrubbedReauthUrl,
} from '@/components/admin/step-up/StepUpSignInAgainButton';

const BLIND_WRITE_SLOT_HOURS = BLIND_WRITE_SLOT_TTL_MS / (60 * 60 * 1000);

type EnvTab = 'dev' | 'production';

/**
 * Open one-shot blind-write slots, keyed by request. Held above the tab switch: the
 * token exists exactly once, so switching tabs or rows must never discard it — entries
 * leave only when the write executes, the slot expires, or a refreshed list shows the
 * request no longer awaiting its write (revoked, expired or settled elsewhere).
 */
type OpenSlots = Record<string, { slotToken: string; expiresAt: number }>;

const REASON_CODES = [
  'new_integration',
  'key_rotation',
  'incident_remediation',
  'decommission',
  'config_fix',
] as const;

const VALIDATE_NON_RETRYABLE_CODES = [
  'undeclared_in_production_policy',
  'folder_not_canonical_owner',
  'minting_folder_blocked',
] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Request failed';
}

export default function AdminSecretsPage() {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const permissions = useAdminPermissions();
  const isNonSuperadmin = !(permissions.isPermissionResolved && permissions.isSuperadmin);
  const canApprove = permissions.isPermissionResolved && permissions.isSuperadmin;
  const [tab, setTab] = useState<EnvTab>('dev');
  const [slots, setSlots] = useState<OpenSlots>({});
  const [reauthRequired, setReauthRequired] = useState(false);
  const openSlotEntries = Object.entries(slots).filter(([, slot]) => slot.expiresAt > Date.now());

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.admin.secrets.devList.queryKey() });
    void queryClient.invalidateQueries({ queryKey: trpc.admin.secrets.prodList.queryKey() });
    void queryClient.invalidateQueries({ queryKey: trpc.admin.secrets.listRequests.queryKey() });
  };

  const approve = useMutation(
    trpc.admin.secrets.approve.mutationOptions({
      onSuccess: () => {
        toast.success('Approval recorded');
        invalidateAll();
      },
      onError: error => {
        const message = errorMessage(error);
        if (message === 'approval_confirmation_expired') {
          toast.error('Approval confirmation expired or already used. Start the approval again.');
          return;
        }
        if (message === 'uts_step_up_required') setReauthRequired(true);
        toast.error(message);
      },
    })
  );
  const reject = useMutation(
    trpc.admin.secrets.reject.mutationOptions({
      onSuccess: () => {
        toast.success('Request rejected');
        invalidateAll();
      },
      onError: error => {
        const message = errorMessage(error);
        if (message === 'approval_confirmation_expired') {
          toast.error('Rejection confirmation expired or already used. Start the rejection again.');
          return;
        }
        if (message === 'uts_step_up_required') setReauthRequired(true);
        toast.error(message);
      },
    })
  );

  // The UTS confirmation returns here with the one-time code in the URL fragment.
  // Redeem it at the page root on mount — the page initializes to DEV, so anything
  // buried in ProdTab would never run — and scrub the fragment before spending it.
  const returningRef = useRef(false);
  useEffect(() => {
    if (returningRef.current) return;
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const confirmCode = params.get('confirm_code');
    const requestId = params.get('request_id');
    const decision = params.get('decision');
    if (confirmCode === null || requestId === null || decision === null) return;
    returningRef.current = true;
    setTab('production');
    const nonce = sessionStorage.getItem(`secret-crud-nonce:${requestId}`);
    window.history.replaceState(null, '', window.location.pathname);
    if (nonce === null) {
      toast.error('Approval nonce missing in this browser tab; start the approval again');
      return;
    }
    sessionStorage.removeItem(`secret-crud-nonce:${requestId}`);
    const input = { requestId, approvalNonce: nonce, confirmationCode: confirmCode };
    if (decision === 'approve') approve.mutate(input);
    else if (decision === 'reject') reject.mutate(input);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The UTS confirmation page returns here with `reauth_required=1` when this
  // browser has no handle-backed UTS session to confirm with: scrub the flag,
  // land on PRODUCTION, and surface the sign-in-again control at once. Its
  // sign-out (revoking every browser session) is what lets the following
  // sign-in run a fresh UTS exchange instead of the live-session shortcut.
  useEffect(() => {
    if (!reauthRequiredFromSearch(window.location.search)) return;
    window.history.replaceState(
      null,
      '',
      scrubbedReauthUrl(window.location.pathname, window.location.search, window.location.hash)
    );
    setTab('production');
    setReauthRequired(true);
  }, []);

  // An open blind-write slot exists only in this page's memory: leaving loses it.
  useEffect(() => {
    if (openSlotEntries.length === 0) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [openSlotEntries.length]);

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
            <strong>Sign in again to confirm production secret changes</strong>
            <p className="text-sm">
              Your sign-in on the confirmation origin is missing or cannot be used for approvals.
              Sign out and sign in again through Kilo — this revokes every browser session for your
              account — then return here and retry the approval.
            </p>
            <StepUpSignInAgainButton />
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
        {openSlotEntries.length > 0 ? (
          <div
            className="rounded-md border border-red-600 bg-red-50 px-4 py-3 text-red-900"
            role="alert"
          >
            <strong>Blind-write slot open.</strong>{' '}
            {openSlotEntries
              .map(
                ([requestId, slot]) =>
                  `Request ${requestId} expires ${new Date(slot.expiresAt).toLocaleTimeString()}`
              )
              .join('; ')}
            . The one-shot token is held only in this page — return to PRODUCTION and submit the
            value before it expires; it cannot be shown again.{' '}
            <Button size="sm" variant="outline" onClick={() => setSlots({})}>
              Discard open slot
            </Button>
          </div>
        ) : null}
        {tab === 'dev' ? (
          <DevTab onChanged={invalidateAll} isNonSuperadmin={isNonSuperadmin} />
        ) : (
          <ProdTab
            onChanged={invalidateAll}
            slots={slots}
            setSlots={setSlots}
            isNonSuperadmin={isNonSuperadmin}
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
  isNonSuperadmin,
}: {
  onChanged: () => void;
  isNonSuperadmin: boolean;
}) {
  const trpc = useTRPC();
  const [folder, setFolder] = useState('/workloads/web');
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [keepExactWhitespace, setKeepExactWhitespace] = useState(false);
  const [revealed, setRevealed] = useState<string | null>(null);
  const [exportFolder, setExportFolder] = useState<string | null>(null);
  const [exported, setExported] = useState<string | null>(null);

  const list = useQuery(trpc.admin.secrets.devList.queryOptions());
  const write = useMutation(
    trpc.admin.secrets.devWrite.mutationOptions({
      onSuccess: () => {
        toast.success('Dev secret written');
        setValue('');
        setKeepExactWhitespace(false);
        onChanged();
      },
      onError: error => toast.error(errorMessage(error)),
    })
  );
  useEffect(() => {
    if (!hasEdgeWhitespace(value) || isWhitespaceOnlySecret(value)) setKeepExactWhitespace(false);
  }, [value]);
  const remove = useMutation(
    trpc.admin.secrets.devDelete.mutationOptions({
      onSuccess: () => {
        toast.success('Dev secret deleted');
        onChanged();
      },
      onError: error => toast.error(errorMessage(error)),
    })
  );
  const read = useMutation(
    trpc.admin.secrets.devRead.mutationOptions({
      onSuccess: data => setRevealed(data.value),
      onError: error => toast.error(errorMessage(error)),
    })
  );

  const exportSecrets = useMutation(
    trpc.admin.secrets.devExport.mutationOptions({
      onSuccess: data => {
        const lines: string[] = [];
        const skipped: string[] = [];
        for (const entry of data.entries) {
          const line = dotenvLine(entry.key, entry.value);
          if (line === null) skipped.push(entry.key);
          else lines.push(line);
        }
        setExported(
          [...lines, ...skipped.map(k => `# SKIPPED (unrepresentable value): ${k}`)].join('\n')
        );
      },
      onError: error => {
        toast.error(`${errorMessage(error)} — request state refreshed; do not retry blindly`);
        onChanged();
      },
    })
  );

  const secrets = list.data?.secrets ?? [];
  const folders = [...new Set(secrets.map(secret => secret.folder))].sort();
  const selectedExportFolder =
    exportFolder !== null && folders.includes(exportFolder) ? exportFolder : folders[0];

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
        />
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
          disabled={write.isPending || key === '' || value === '' || isWhitespaceOnlySecret(value)}
        >
          Create / update
        </Button>
      </form>
      {isNonSuperadmin &&
      (key.trim() === '' || !secrets.some(s => s.folder === folder && s.key === key)) ? (
        <SecretCreationGuidance keyName={key} requireAttestation={false} />
      ) : null}

      {list.isLoading ? <p>Loading dev secrets…</p> : null}
      {list.isError ? (
        <p className="text-red-700">Failed to load: {errorMessage(list.error)}</p>
      ) : null}
      {!list.isLoading && secrets.length === 0 ? <p>No dev secrets yet.</p> : null}
      {secrets.length > 0 ? (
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
                    onClick={() => read.mutate({ folder: secret.folder, key: secret.key })}
                  >
                    Reveal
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
          <p className="font-mono break-all">{revealed}</p>
          <Button size="sm" variant="outline" onClick={() => setRevealed(null)}>
            Hide
          </Button>
        </div>
      ) : null}
      {secrets.length > 0 ? (
        <div className="flex flex-col gap-2">
          <h3 className="font-semibold">.env.local export (dev only)</h3>
          <div className="flex gap-2">
            <select
              value={selectedExportFolder ?? ''}
              onChange={e => setExportFolder(e.target.value)}
              aria-label="Export folder"
              className="rounded-md border px-2 py-2"
            >
              {folders.map(folderName => (
                <option key={folderName} value={folderName}>
                  {folderName}
                </option>
              ))}
            </select>
            <Button
              type="button"
              disabled={selectedExportFolder === undefined || exportSecrets.isPending}
              onClick={() => {
                if (selectedExportFolder !== undefined) {
                  exportSecrets.mutate({ folder: selectedExportFolder });
                }
              }}
            >
              Export real values
            </Button>
          </div>
          {exported !== null ? (
            <pre
              className="ph-no-capture rounded-md border p-3 font-mono text-xs whitespace-pre-wrap"
              data-ph-no-capture
            >
              {exported}
            </pre>
          ) : null}
          <p className="text-xs">Dev values only — never commit an exported file.</p>
        </div>
      ) : null}
    </div>
  );
}

function ProdTab({
  onChanged,
  slots,
  setSlots,
  isNonSuperadmin,
  canApprove,
}: {
  onChanged: () => void;
  slots: OpenSlots;
  setSlots: (updater: (previous: OpenSlots) => OpenSlots) => void;
  isNonSuperadmin: boolean;
  canApprove: boolean;
}) {
  const trpc = useTRPC();
  const [folder, setFolder] = useState('/workloads/web');
  const [key, setKey] = useState('');
  const [operation, setOperation] = useState<'create' | 'update' | 'delete'>('create');
  const [reasonCode, setReasonCode] = useState<(typeof REASON_CODES)[number]>('new_integration');
  const [ticketRef, setTicketRef] = useState('');
  const [selectedSlot, setSelectedSlot] = useState<{
    requestId: string;
    slotToken: string;
  } | null>(null);
  const slotRequestId = selectedSlot?.requestId ?? null;
  const activeSlot = slotRequestId === null ? undefined : slots[slotRequestId];
  const slotToken =
    activeSlot !== undefined &&
    activeSlot.slotToken === selectedSlot?.slotToken &&
    activeSlot.expiresAt > Date.now()
      ? activeSlot.slotToken
      : null;
  const [blindValue, setBlindValue] = useState('');
  const [keepExactWhitespace, setKeepExactWhitespace] = useState(false);
  const [ackDuplicate, setAckDuplicate] = useState(false);
  const [stepUpNeeded, setStepUpNeeded] = useState(false);
  const [extraRequests, setExtraRequests] = useState<
    Array<{ id: string } & Record<string, unknown>>
  >([]);
  const [nextCursor, setNextCursor] = useState<string | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const queryClient = useQueryClient();
  const [attestation, setAttestation] = useState<[boolean, boolean, boolean]>([
    false,
    false,
    false,
  ]);
  const [extraActors, setExtraActors] = useState<SecretRequestActors>({});
  const draftRef = useRef({ folder, key, operation });
  draftRef.current = { folder, key, operation };

  // The draft belongs to one target: a new slot (or a different request) starts empty.
  useEffect(() => {
    setBlindValue('');
    setKeepExactWhitespace(false);
    setAckDuplicate(false);
  }, [slotRequestId, slotToken]);
  useEffect(() => {
    if (!hasEdgeWhitespace(blindValue) || isWhitespaceOnlySecret(blindValue)) {
      setKeepExactWhitespace(false);
    }
  }, [blindValue]);

  const list = useQuery(trpc.admin.secrets.prodList.queryOptions());
  const requests = useQuery(trpc.admin.secrets.listRequests.queryOptions({}));
  const onDone = (message: string) => ({
    onSuccess: () => {
      toast.success(message);
      setExtraRequests([]);
      setExtraActors({});
      setNextCursor(undefined);
      onChanged();
    },
    onError: (error: { message: string }) => {
      if (error.message === 'uts_step_up_required') setStepUpNeeded(true);
      toast.error(errorMessage(error));
    },
  });
  const submitDone = onDone('Request submitted (0/1 approval)');
  const submit = useMutation(
    trpc.admin.secrets.submitRequest.mutationOptions({
      ...submitDone,
      onSuccess: (_data, variables) => {
        submitDone.onSuccess();
        const draft = draftRef.current;
        if (
          draft.folder === variables.folder &&
          draft.key === variables.key &&
          draft.operation === variables.operation
        ) {
          setAttestation([false, false, false]);
        }
      },
      onError: (error, variables) => {
        if (error.message === 'uts_step_up_required') setStepUpNeeded(true);
        toast.error(formatSecretCrudRefusal(errorMessage(error), variables.folder));
      },
    })
  );
  useEffect(() => {
    setAttestation([false, false, false]);
  }, [operation, folder, key]);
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
    if (validate.isError && errorMessage(validate.error) === 'uts_step_up_required') {
      setStepUpNeeded(true);
    }
  }, [validate.isError, validate.error]);
  // While any slot is open, UTS approval navigation would abandon its one-shot token.
  const hasOpenSlot = Object.values(slots).some(slot => slot.expiresAt > Date.now());
  const approvalChallenge = useMutation(
    trpc.admin.secrets.approvalChallenge.mutationOptions({
      onSuccess: (data, variables) => {
        sessionStorage.setItem(`secret-crud-nonce:${variables.requestId}`, data.approvalNonce);
        window.location.assign(data.confirmUrl);
      },
      onError: error => {
        if (errorMessage(error) === 'uts_step_up_required') setStepUpNeeded(true);
        toast.error(errorMessage(error));
      },
    })
  );
  const executeDelete = useMutation(
    trpc.admin.secrets.executeDelete.mutationOptions({
      ...onDone('Delete executed'),
      onError: (error, variables) => {
        if (errorMessage(error) === 'uts_step_up_required') setStepUpNeeded(true);
        const targetFolder =
          allRequests.find(request => request.id === variables.requestId)?.folder ?? '';
        toast.error(
          `${formatSecretCrudRefusal(errorMessage(error), targetFolder)} — request state refreshed; do not retry blindly`
        );
        onChanged();
      },
    })
  );
  const openSlot = useMutation(
    trpc.admin.secrets.openSlot.mutationOptions({
      onSuccess: (data, variables) => {
        const expiresAt =
          data.request?.slotExpiresAt != null
            ? new Date(data.request.slotExpiresAt).getTime()
            : Date.now() + BLIND_WRITE_SLOT_TTL_MS;
        setSlots(previous => ({
          ...previous,
          [variables.requestId]: { slotToken: data.slotToken, expiresAt },
        }));
        setSelectedSlot({ requestId: variables.requestId, slotToken: data.slotToken });
      },
      onError: error => toast.error(errorMessage(error)),
    })
  );
  const executeWrite = useMutation(
    trpc.admin.secrets.executeWrite.mutationOptions({
      onSuccess: (_data, variables) => {
        toast.success('Blind write executed');
        setSlots(previous => {
          if (previous[variables.requestId]?.slotToken !== variables.slotToken) return previous;
          const next = { ...previous };
          delete next[variables.requestId];
          return next;
        });
        setSelectedSlot(current =>
          current !== null &&
          current.requestId === variables.requestId &&
          current.slotToken === variables.slotToken
            ? null
            : current
        );
        onChanged();
      },
      onError: (error, variables) => {
        const message = errorMessage(error);
        // Every failure refreshes the request: only `reference_not_allowed` refuses before the
        // claim, so every other error burned the slot and must drop its one-shot token.
        onChanged();
        if (message !== 'reference_not_allowed') {
          setSlots(previous => {
            if (previous[variables.requestId]?.slotToken !== variables.slotToken) return previous;
            const next = { ...previous };
            delete next[variables.requestId];
            return next;
          });
          // A late error from an older form must not close the form another request opened.
          setSelectedSlot(current =>
            current !== null &&
            current.requestId === variables.requestId &&
            current.slotToken === variables.slotToken
              ? null
              : current
          );
        }
        toast.error(`${message} — request state refreshed; do not retry blindly`);
      },
    })
  );

  const secrets = list.data?.secrets ?? [];
  const allRequests = useMemo(
    () => [
      ...(requests.data?.requests ?? []),
      ...(extraRequests as unknown as NonNullable<typeof requests.data>['requests']),
    ],
    [requests.data, extraRequests]
  );
  const allActors = useMemo<SecretRequestActors>(
    () => ({ ...extraActors, ...requests.data?.actors }),
    [requests.data?.actors, extraActors]
  );
  // A revoked, expired or settled request leaves its cached token unspendable: drop it and
  // close its blind-write form, so `hasOpenSlot` no longer blocks other decisions.
  useEffect(() => {
    const settled = settledRequestIds(allRequests);
    setSlots(previous => pruneSettledSlots(previous, settled));
    setSelectedSlot(current =>
      current !== null && settled.has(current.requestId) ? null : current
    );
  }, [allRequests, setSlots]);
  const activeHasMore =
    nextCursor === undefined ? (requests.data?.activeHasMore ?? false) : nextCursor !== null;
  const loadMoreActive = async () => {
    const cursor = nextCursor === undefined ? requests.data?.activeCursor : nextCursor;
    if (cursor === null || cursor === undefined) return;
    setLoadingMore(true);
    try {
      const page = await queryClient.fetchQuery(
        trpc.admin.secrets.listRequests.queryOptions({ activeCursor: cursor })
      );
      setExtraRequests(previous => [
        ...previous,
        ...(page.requests as unknown as Array<{ id: string } & Record<string, unknown>>),
      ]);
      setExtraActors(previous => ({ ...previous, ...page.actors }));
      setNextCursor(page.activeHasMore ? page.activeCursor : null);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setLoadingMore(false);
    }
  };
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

  return (
    <div className="flex flex-col gap-6">
      <section>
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
          />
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
            {REASON_CODES.map(code => (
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
        {operation === 'create' && isNonSuperadmin ? (
          <SecretCreationGuidance
            keyName={key}
            requireAttestation={true}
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
        {operation === 'create' && isPublicBrowserKey(key) && !isNonSuperadmin ? (
          <p role="alert" className="text-red-700">
            NEXT_PUBLIC_* variables are exposed to every browser visitor, so they are not secrets:
            put them in Vercel environment variables instead of Infisical.
          </p>
        ) : null}
        {validateEnabled ? (
          validate.isLoading || validate.isFetching ? (
            <p>Checking production policy…</p>
          ) : validate.isError ? (
            errorMessage(validate.error) === 'uts_step_up_required' ? (
              <p role="alert" className="text-amber-900">
                Policy check needs a fresh UTS passkey sign-in — re-authenticate with UTS passkey
                below, then retry the check.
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

      {stepUpNeeded ? (
        <div
          className="flex flex-col gap-2 rounded-md border border-amber-600 bg-amber-50 p-3 text-amber-900"
          role="alert"
        >
          <strong>Re-authenticate with UTS Passkey</strong>
          <p className="text-sm">
            Approval decisions need a fresh UTS passkey step-up (within 10 minutes). Sign out and
            sign in again with your passkey; you will return to this page and can retry the
            approval.
          </p>
          <StepUpSignInAgainButton />
        </div>
      ) : null}

      <section>
        <h3 className="font-semibold">Pending approvals</h3>
        {requests.isLoading ? <p>Loading requests…</p> : null}
        {requests.isError ? (
          <p className="text-red-700">Failed to load requests: {errorMessage(requests.error)}</p>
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
              {request.slotExpiresAt ? ` · slot until ${request.slotExpiresAt}` : ''}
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
            {request.status === 'pending_approvals' && canApprove ? (
              <>
                <Button
                  size="sm"
                  disabled={hasOpenSlot}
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
                  disabled={hasOpenSlot}
                  onClick={() =>
                    approvalChallenge.mutate({
                      requestId: request.id,
                      decision: 'reject',
                    })
                  }
                >
                  Reject
                </Button>
                {hasOpenSlot ? (
                  <span className="text-xs">
                    Finish or discard your open blind-write slot before confirming another request
                  </span>
                ) : null}
              </>
            ) : null}
            {request.status === 'approved_awaiting_write' && request.operation !== 'delete' ? (
              slots[request.id] !== undefined && slots[request.id].expiresAt > Date.now() ? (
                <Button
                  size="sm"
                  onClick={() => {
                    const existing = slots[request.id];
                    if (existing)
                      setSelectedSlot({ requestId: request.id, slotToken: existing.slotToken });
                  }}
                >
                  Continue blind write (slot open)
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={openSlot.isPending}
                  onClick={() => openSlot.mutate({ requestId: request.id })}
                >
                  Open {BLIND_WRITE_SLOT_HOURS}-hour blind-write slot
                </Button>
              )
            ) : null}
            {request.status === 'approved_awaiting_write' && request.operation === 'delete' ? (
              <Button
                size="sm"
                variant="destructive"
                onClick={() => executeDelete.mutate({ requestId: request.id })}
              >
                Execute delete
              </Button>
            ) : null}
            {request.status === 'approved_awaiting_write' && canApprove ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={hasOpenSlot}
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
        {activeHasMore ? (
          <Button
            type="button"
            variant="outline"
            disabled={loadingMore}
            onClick={() => void loadMoreActive()}
          >
            {loadingMore ? 'Loading…' : 'Load more active requests'}
          </Button>
        ) : null}
        {slotToken !== null && slotRequestId !== null ? (
          <form
            className="ph-no-capture flex flex-col gap-2 rounded-md border border-red-600 p-3"
            data-ph-no-capture
            onSubmit={event => {
              event.preventDefault();
              const valueToSubmit = resolveSecretValueForSubmit(blindValue, keepExactWhitespace);
              executeWrite.mutate({
                requestId: slotRequestId,
                slotToken,
                value: valueToSubmit,
                acknowledgeDuplicateOfShared: ackDuplicate,
              });
            }}
          >
            <strong>
              Blind write — value is sent once to STS and never stored or shown again.
            </strong>
            <p className="font-mono text-sm">
              Target:{' '}
              {pending.find(request => request.id === slotRequestId) !== undefined
                ? `${pending.find(request => request.id === slotRequestId)?.folder}/${pending.find(request => request.id === slotRequestId)?.key}`
                : 'unknown'}{' '}
              · request {slotRequestId}
            </p>
            <MaskedSecretTextarea
              key={`${slotRequestId}:${slotToken}`}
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
          <p className="text-red-700">Failed to load: {errorMessage(list.error)}</p>
        ) : null}
        {secrets.length > 0 ? (
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                <th>Folder</th>
                <th>Key</th>
                <th>Version</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {secrets.map(secret => (
                <tr key={`${secret.folder}/${secret.key}`} className="border-t">
                  <td>{secret.folder}</td>
                  <td className="font-mono">{secret.key}</td>
                  <td>{secret.version}</td>
                  <td>{secret.updatedAt ?? '—'}</td>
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
            {request.rejectedBySub !== undefined && request.rejectedBySub !== null
              ? ` · ${
                  approverSubs(request).length > 0 ? 'Revoked by' : 'Rejected by'
                } ${formatSecretActor(request.rejectedBySub, allActors)}`
              : ''}
          </div>
        ))}
      </section>
    </div>
  );
}
