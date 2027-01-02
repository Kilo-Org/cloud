'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import {
  AlertCircle,
  ArrowLeft,
  ChevronRight,
  KeyRound,
  Loader2,
  Play,
  Terminal,
} from 'lucide-react';
import {
  ENVIRONMENT_LIMITS,
  validateEnvironmentCommands,
  validateEnvironmentName,
} from '@kilocode/cloud-agent-profile';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useRetireSecretDrafts } from '@/components/auth/useRetireSecretDrafts';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { EnvironmentSecretRequestList } from './EnvironmentSecretRequestList';
import { omitUnresolvedSeededSecrets, seedPendingSecretKeys } from './environment-setup-secrets';
import {
  useEnvironmentSetupEnabled,
  useEnvironmentSetupRunMutations,
  type SetupRunResponse,
} from '@/hooks/useEnvironmentSetupRuns';
import { EnvironmentAgentUpdateButton } from './EnvironmentAgentUpdateButton';
import { EnvironmentSetupComposer } from './EnvironmentSetupComposer';
import { supportsAgentSetup } from './useEnvironmentSetupAgent';
import { EnvironmentDeleteDialog } from './EnvironmentDeleteDialog';
import {
  useCloudAgentEnvironment,
  useCloudAgentEnvironmentMutations,
  type EnvironmentRepository,
  type EnvironmentResponse,
} from '@/hooks/useCloudAgentEnvironments';
import { useEnvironmentProfiles } from '@/hooks/useEnvironmentProfiles';
import {
  hasEnvironmentFormChanges,
  toEnvironmentCommands,
  toEnvironmentScript,
} from './environment-form';
import { EnvironmentBuildPanel } from './EnvironmentBuildPanel';
import {
  buildEnvironmentVariableChanges,
  formatEnvironmentVariables,
} from './environment-variables';
import { describeEnvironmentProfileImpact } from './environment-profile-impact';
import { EnvironmentRepositoriesField } from './EnvironmentRepositoriesField';
import {
  repositoriesForEnvironment,
  repositoryName,
  sameRepositories,
} from './environment-repositories';
import { EnvironmentSandboxField } from './EnvironmentSandboxField';
import { EnvironmentScriptsEditor } from './EnvironmentScriptsEditor';
import { EnvironmentVariablesEditor } from './EnvironmentVariablesEditor';
import { NetworkSecretsEditor } from './NetworkSecretsEditor';
import {
  buildNetworkSecretChanges,
  emptyNetworkSecretForm,
  hasPendingNetworkSecret,
  type NetworkSecretDraft,
} from './network-secrets-form';
import { splitRepositoryName, toSelectableAllocation } from './settings/settings-options';

type EnvironmentDialogProps = {
  initialPage?: EnvironmentEditorPage;
  setupRun?: SetupRunResponse;
  onSetupStarted?: () => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  organizationId?: string;
  organizationName?: string;
  repository: EnvironmentRepository | undefined;
  repositoryLabel?: string;
  environmentId: string | null;
  selectedProfileId?: string | null;
  canManage: boolean;
  onSaved: (environmentId: string) => void;
  onDeleted: () => void;
};

export function EnvironmentDialog({
  open,
  onOpenChange,
  environmentId,
  repository,
  ...props
}: EnvironmentDialogProps) {
  const [saving, setSaving] = useState(false);
  const detailQuery = useCloudAgentEnvironment(environmentId, {
    organizationId: props.organizationId,
    enabled: open,
  });
  const isLoading = !!environmentId && detailQuery.isLoading;
  const isError = !!environmentId && !detailQuery.data && !detailQuery.isLoading;
  const handleSetupStarted = () => {
    setSaving(false);
    onOpenChange(false);
    props.onSetupStarted?.();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (!saving) onOpenChange(next);
      }}
    >
      <DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        {isLoading || isError ? (
          <>
            <DialogHeader className="p-6">
              <DialogTitle>Environment</DialogTitle>
              <DialogDescription>
                {isError ? 'Could not load this environment.' : 'Loading environment…'}
              </DialogDescription>
            </DialogHeader>
            {isLoading && (
              <div className="flex justify-center pb-6">
                <Loader2 className="size-5 animate-spin" />
              </div>
            )}
          </>
        ) : environmentId ? (
          <EnvironmentForm
            key={environmentId}
            {...props}
            existing={detailQuery.data}
            variant="dialog"
            onSavingChange={setSaving}
            onSetupStarted={handleSetupStarted}
          />
        ) : (
          <NewEnvironmentEditor
            {...props}
            initialRepositories={repository ? [repository] : []}
            variant="dialog"
            onSavingChange={setSaving}
            onSetupStarted={handleSetupStarted}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

type EnvironmentDetailPaneProps = {
  active?: boolean;
  onSetupStarted?: () => void;
  environmentId: string;
  organizationId?: string;
  selectedProfileId?: string | null;
  canManage: boolean;
  initialPage?: EnvironmentEditorPage;
  onPageChange?: (page: EnvironmentEditorPage) => void;
  onSavingChange?: (saving: boolean) => void;
  onSaved: (environmentId: string) => void;
  onDeleted: () => void;
  onDirtyChange?: (dirty: boolean) => void;
};

/** The inline editor for a saved environment. */
export function EnvironmentDetailPane({
  active = true,
  environmentId,
  onDirtyChange,
  onPageChange,
  onSavingChange,
  initialPage,
  ...props
}: EnvironmentDetailPaneProps) {
  const detailQuery = useCloudAgentEnvironment(environmentId, {
    organizationId: props.organizationId,
    enabled: active,
  });
  const isLoading = detailQuery.isLoading;
  const isError = !detailQuery.data && !detailQuery.isLoading;

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="text-muted-foreground size-5 animate-spin" />
      </div>
    );
  }

  if (isError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <AlertCircle className="text-muted-foreground size-5" aria-hidden />
        <p className="text-sm">Could not load this environment.</p>
        <Button variant="outline" size="sm" onClick={() => void detailQuery.refetch()}>
          Retry
        </Button>
      </div>
    );
  }

  return (
    <EnvironmentForm
      key={environmentId}
      {...props}
      existing={detailQuery.data}
      variant="inline"
      active={active}
      initialPage={initialPage}
      onPageChange={onPageChange}
      onSavingChange={onSavingChange}
      onDirtyChange={onDirtyChange}
    />
  );
}

type EnvironmentFormProps = Omit<
  EnvironmentDialogProps,
  'open' | 'onOpenChange' | 'environmentId' | 'repository'
> & {
  /** The repositories a new environment starts with; a saved environment uses its own. */
  initialRepositories?: EnvironmentRepository[];
  onRepositoriesChange?: (repositories: EnvironmentRepository[]) => void;
  existing: EnvironmentResponse | undefined;
  variant: 'dialog' | 'inline';
  active?: boolean;
  initialPage?: EnvironmentEditorPage;
  onPageChange?: (page: EnvironmentEditorPage) => void;
  onSavingChange?: (saving: boolean) => void;
  onCancel?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
};
export type EnvironmentEditorPage =
  | 'overview'
  | 'scripts'
  | 'start'
  | 'variables'
  | 'network-secrets';

type NewEnvironmentEditorProps = Omit<EnvironmentFormProps, 'existing' | 'initialRepositories'> & {
  initialRepositories: EnvironmentRepository[];
};

/**
 * A new environment starts with the setup agent when the owner can run it. The
 * owner can switch to manual configuration, which is the only option otherwise.
 */
export function NewEnvironmentEditor({
  initialRepositories,
  onRepositoriesChange,
  ...props
}: NewEnvironmentEditorProps) {
  const { organizationId, canManage, variant, active = true } = props;
  const access = useEnvironmentSetupEnabled({ organizationId, enabled: active && canManage });
  const [repositories, setRepositories] = useState(initialRepositories);
  const [manual, setManual] = useState(() => !supportsAgentSetup(initialRepositories));
  const [starting, setStarting] = useState(false);
  const { onSavingChange } = props;
  const changeStarting = useCallback(
    (next: boolean) => {
      setStarting(next);
      onSavingChange?.(next);
    },
    [onSavingChange]
  );
  const changeRepositories = (next: EnvironmentRepository[]) => {
    setRepositories(next);
    onRepositoriesChange?.(next);
  };

  const checkingAccess = canManage && access.isLoading;
  if (!checkingAccess && (manual || access.data?.canStart !== true)) {
    return (
      <EnvironmentForm
        {...props}
        existing={undefined}
        initialRepositories={repositories}
        onRepositoriesChange={onRepositoriesChange}
      />
    );
  }

  const body = checkingAccess ? (
    <div className="flex min-h-40 items-center justify-center">
      <Loader2 className="text-muted-foreground size-5 animate-spin" aria-label="Loading" />
    </div>
  ) : (
    <EnvironmentSetupComposer
      organizationId={organizationId}
      repositories={repositories}
      onRepositoriesChange={changeRepositories}
      onConfigureManually={() => setManual(true)}
      onStarted={props.onSetupStarted}
      onDirtyChange={props.onDirtyChange}
      onStartingChange={changeStarting}
    />
  );

  if (variant === 'dialog') {
    return (
      <>
        <DialogHeader className="shrink-0 px-6 pt-6 pb-2 text-left">
          <DialogTitle>Set up environment</DialogTitle>
          <DialogDescription className="sr-only">
            Start an agent that prepares the environment, or configure it manually.
          </DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto px-6 pt-2 pb-6">{body}</div>
      </>
    );
  }

  return (
    <div className="flex h-full min-w-0 flex-col">
      <div className="flex min-h-12 shrink-0 items-center gap-2 border-b px-4 py-2">
        <h3 className="truncate text-sm font-semibold">New environment</h3>
        <EnvironmentDraftBadge />
        {props.onCancel && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto"
            disabled={starting}
            onClick={props.onCancel}
          >
            Discard
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-8">{body}</div>
    </div>
  );
}

export function EnvironmentDraftBadge({ className }: { className?: string }) {
  return (
    <Badge
      variant="outline"
      className={cn('border-primary/40 bg-primary/10 text-primary shrink-0', className)}
    >
      Draft
    </Badge>
  );
}

function samePlainVars(
  plainVars: Record<string, string>,
  savedPlainVars: readonly { key: string; value: string }[]
): boolean {
  const keys = Object.keys(plainVars);
  return (
    keys.length === savedPlainVars.length &&
    savedPlainVars.every(
      variable =>
        Object.hasOwn(plainVars, variable.key) && plainVars[variable.key] === variable.value
    )
  );
}

function trySeedPendingSecretKeys(
  initialText: string,
  requests: Parameters<typeof seedPendingSecretKeys>[1]
): ReturnType<typeof seedPendingSecretKeys> | null {
  try {
    return seedPendingSecretKeys(initialText, requests);
  } catch {
    return null;
  }
}

function isEditorPage(value: string): value is EnvironmentEditorPage {
  return (
    value === 'overview' ||
    value === 'scripts' ||
    value === 'start' ||
    value === 'variables' ||
    value === 'network-secrets'
  );
}

function EnvironmentForm({
  organizationId,
  organizationName,
  initialRepositories: newEnvironmentRepositories,
  onRepositoriesChange,
  repositoryLabel,
  selectedProfileId,
  canManage,
  setupRun,
  onSetupStarted,
  existing,
  variant,
  active = true,
  initialPage,
  onPageChange,
  onSavingChange,
  onSaved,
  onDeleted,
  onCancel,
  onDirtyChange,
}: EnvironmentFormProps) {
  const { createEnvironment, updateEnvironment, deleteEnvironment } =
    useCloudAgentEnvironmentMutations();
  const [peerSignedOut, setPeerSignedOut] = useState(false);
  const peerSignedOutRef = useRef(false);
  const [page, setPage] = useState<EnvironmentEditorPage>(initialPage ?? 'overview');
  const { resolveSecretRequests } = useEnvironmentSetupRunMutations();
  const [skippedSecrets, setSkippedSecrets] = useState<string[]>([]);
  const [initialRepositories] = useState<EnvironmentRepository[]>(() =>
    existing ? repositoriesForEnvironment(existing) : (newEnvironmentRepositories ?? [])
  );
  const [repositories, setRepositories] = useState(initialRepositories);
  const changeRepositories = (next: EnvironmentRepository[]) => {
    setRepositories(next);
    onRepositoriesChange?.(next);
  };
  const repositoriesChanged = !sameRepositories(initialRepositories, repositories);
  const isMultiRepository = !existing || existing.repositories !== undefined || repositoriesChanged;
  const launchName = repositories[0] ? repositoryName(repositories[0]) : (repositoryLabel ?? '');
  const defaultName = splitRepositoryName(launchName).name.slice(
    0,
    ENVIRONMENT_LIMITS.MAX_NAME_LENGTH
  );
  // Retain the name baseline shown when editing starts, even if queries refresh in the background.
  const [initialName] = useState(() => existing?.name ?? '');
  const [name, setName] = useState(initialName);
  const savedName = name.trim() || defaultName;
  const savedNameChanged = savedName !== (existing ? initialName : defaultName);
  const [initialSandboxAllocation] = useState(() =>
    toSelectableAllocation(existing?.sandboxAllocation ?? null)
  );
  const [sandboxAllocation, setSandboxAllocation] = useState(initialSandboxAllocation);
  const sandboxRepository = repositories[0]
    ? { platform: repositories[0].platform, fullName: repositoryName(repositories[0]) }
    : undefined;
  const profileQuery = useEnvironmentProfiles({
    enabled: active,
    organizationId,
    repository: sandboxRepository,
    selectedProfileId,
    environment: isMultiRepository ? { repositories } : null,
  });
  const [initialScript] = useState(() => toEnvironmentScript(existing?.commands ?? []));
  const [script, setScript] = useState(initialScript);
  // Leave existing scripts untouched when saving only variables or the sandbox size.
  const commands = existing && script === initialScript ? undefined : toEnvironmentCommands(script);
  const [initialStartScript] = useState(() => toEnvironmentScript(existing?.startCommands ?? []));
  const [startScript, setStartScript] = useState(initialStartScript);
  const startCommands =
    existing && startScript === initialStartScript ? undefined : toEnvironmentCommands(startScript);
  // Retain the baseline shown when editing starts, even if queries refresh in the background.
  const [savedVariables, setSavedVariables] = useState<{
    plainVars: { key: string; value: string }[];
    secretKeys: string[];
  }>(() => ({
    plainVars: existing?.plainVars ?? [],
    secretKeys: existing?.secretKeys ?? [],
  }));
  const [initialVariablesText] = useState(() =>
    formatEnvironmentVariables(savedVariables.plainVars, savedVariables.secretKeys)
  );
  const [seededSecrets] = useState(
    () =>
      trySeedPendingSecretKeys(initialVariablesText, setupRun?.secretRequests ?? []) ?? {
        text: initialVariablesText,
        seededKeys: [],
      }
  );
  const [seededSecretKeys, setSeededSecretKeys] = useState(seededSecrets.seededKeys);
  const [variablesText, setVariablesText] = useState(seededSecrets.text);
  const pendingSecretRequests = useMemo(
    () => (setupRun?.secretRequests ?? []).filter(request => request.state === 'pending'),
    [setupRun?.secretRequests]
  );
  const [handledSecretKeys, setHandledSecretKeys] = useState<string[]>(() =>
    pendingSecretRequests.map(request => request.key)
  );
  const unseenSecretRequests = pendingSecretRequests.filter(
    request => !handledSecretKeys.includes(request.key)
  );
  if (!peerSignedOut && unseenSecretRequests.length > 0) {
    const newlySeeded = trySeedPendingSecretKeys(variablesText, unseenSecretRequests);
    // Keep requests unhandled while the editor text is invalid so they seed once it parses.
    if (newlySeeded) {
      setHandledSecretKeys([
        ...handledSecretKeys,
        ...unseenSecretRequests.map(request => request.key),
      ]);
      if (newlySeeded.text !== variablesText) setVariablesText(newlySeeded.text);
      if (newlySeeded.seededKeys.length > 0) {
        setSeededSecretKeys(previous => [...previous, ...newlySeeded.seededKeys]);
      }
    }
  }
  const [initialNetworkSecrets, setInitialNetworkSecrets] = useState<NetworkSecretDraft[]>(
    existing?.networkSecrets ?? []
  );
  const [networkSecrets, setNetworkSecrets] = useState(initialNetworkSecrets);
  const [networkSecretForm, setNetworkSecretForm] = useState(emptyNetworkSecretForm);
  const pendingNetworkSecret = hasPendingNetworkSecret(networkSecretForm);
  const networkSecretChanges = useMemo(
    () => buildNetworkSecretChanges(initialNetworkSecrets, networkSecrets),
    [initialNetworkSecrets, networkSecrets]
  );
  const hasUnsavedChanges =
    !peerSignedOut &&
    (hasEnvironmentFormChanges(
      {
        name: existing ? initialName : defaultName,
        script: initialScript,
        startScript: initialStartScript,
        variablesText: initialVariablesText,
        sandboxAllocation: initialSandboxAllocation,
      },
      { name: savedName, script, startScript, variablesText, sandboxAllocation }
    ) ||
      repositoriesChanged ||
      networkSecretChanges.length > 0 ||
      pendingNetworkSecret);
  const [error, setError] = useState<string | null>(null);
  const variableState = useMemo(() => {
    try {
      const text =
        seededSecretKeys.length === 0
          ? variablesText
          : omitUnresolvedSeededSecrets(variablesText, seededSecretKeys, skippedSecrets);
      return {
        variables: buildEnvironmentVariableChanges(
          text,
          savedVariables.plainVars,
          savedVariables.secretKeys
        ),
        variablesError: null as string | null,
      };
    } catch (caught) {
      return {
        variables: undefined as ReturnType<typeof buildEnvironmentVariableChanges> | undefined,
        variablesError:
          caught instanceof Error ? caught.message : 'Check the environment variables.',
      };
    }
  }, [variablesText, seededSecretKeys, skippedSecrets, savedVariables]);
  const { variables, variablesError } = variableState;
  const impact = useMemo(
    () =>
      describeEnvironmentProfileImpact(profileQuery.profiles, [
        ...(variables?.keys ?? []),
        ...networkSecrets.map(row => row.key),
      ]),
    [profileQuery.profiles, variableState, networkSecrets]
  );
  const hasScript = script.trim().length > 0;
  const hasStartScript = startScript.trim().length > 0;
  const isSaving =
    resolveSecretRequests.isPending || createEnvironment.isPending || updateEnvironment.isPending;
  const deletePending = deleteEnvironment.isPending;
  const isInline = variant === 'inline';

  const retireDrafts = useCallback(() => {
    peerSignedOutRef.current = true;
    setPeerSignedOut(true);
    setSavedVariables({ plainVars: [], secretKeys: [] });
    setVariablesText('');
    setSeededSecretKeys([]);
    setSkippedSecrets([]);
    setHandledSecretKeys([]);
    setInitialNetworkSecrets([]);
    setNetworkSecrets([]);
    setNetworkSecretForm(emptyNetworkSecretForm);
    setError(null);
  }, []);
  useRetireSecretDrafts(retireDrafts, { skipInitial: true });

  useEffect(() => {
    onDirtyChange?.(hasUnsavedChanges);
  }, [hasUnsavedChanges, onDirtyChange]);

  const busy = isSaving || deletePending;

  useEffect(() => {
    onSavingChange?.(busy);
  }, [busy, onSavingChange]);

  const changePage = (next: EnvironmentEditorPage) => {
    setError(null);
    setPage(next);
    onPageChange?.(next);
  };

  const handleSave = async () => {
    if (!canManage || peerSignedOutRef.current) return;
    if (!variables) {
      changePage('variables');
      return;
    }
    setError(null);
    try {
      validateEnvironmentName(savedName);
      validateEnvironmentCommands(commands);
      validateEnvironmentCommands(startCommands, 'Start');
      const collision = networkSecrets.find(row => variables.keys.includes(row.key));
      if (collision)
        throw new Error(
          `"${collision.key}" cannot be both an environment variable and a network secret.`
        );
      if (existing) {
        await updateEnvironment.mutateAsync({
          organizationId,
          environmentId: existing.id,
          ...(savedNameChanged ? { name: savedName } : {}),
          repositories: repositoriesChanged ? repositories : undefined,
          ...(samePlainVars(variables.plainVars, savedVariables.plainVars)
            ? {}
            : { plainVars: variables.plainVars }),
          secrets: variables.secrets,
          networkSecrets: networkSecretChanges,
          commands,
          startCommands,
          sandboxAllocation,
        });
        if (setupRun) {
          setSavedVariables({
            plainVars: Object.entries(variables.plainVars).map(([key, value]) => ({ key, value })),
            secretKeys: variables.keys.filter(key => !(key in variables.plainVars)),
          });
          try {
            await resolveSecretRequests.mutateAsync({
              organizationId,
              runId: setupRun.id,
              skipped: skippedSecrets,
            });
          } catch (caught) {
            setError(
              `The environment was saved, but the requests could not be resolved: ${caught instanceof Error ? caught.message : 'Try saving again.'}`
            );
            return;
          }
        }
        if (isInline) toast.success('Environment saved');
        onSaved(existing.id);
      } else {
        if (repositories.length === 0) {
          setError('Select a repository first.');
          return;
        }
        const secrets = Object.fromEntries(
          variables.secrets.flatMap(change =>
            'value' in change ? [[change.key, change.value]] : []
          )
        );
        const created = await createEnvironment.mutateAsync({
          organizationId,
          name: savedName,
          repositories,
          plainVars: variables.plainVars,
          secrets,
          networkSecrets: networkSecrets.flatMap(row =>
            row.value === undefined ? [] : [{ ...row, value: row.value }]
          ),
          commands,
          startCommands,
          sandboxAllocation,
        });
        if (isInline) toast.success('Environment created');
        onSaved(created.id);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not save the environment.');
    }
  };
  const handleDelete = async () => {
    if (!canManage || !existing || peerSignedOutRef.current) return;
    try {
      await deleteEnvironment.mutateAsync({ organizationId, environmentId: existing.id });
      toast.success('Environment deleted');
      onDeleted();
    } catch {
      toast.error('Failed to delete environment');
      throw new Error('Could not delete environment');
    }
  };

  const overviewBaseFields = (
    <>
      <div className="grid gap-2">
        <Label htmlFor="environment-name" className="text-xs">
          Name (optional)
        </Label>
        <Input
          id="environment-name"
          type="text"
          value={name}
          readOnly={!canManage || peerSignedOut}
          onChange={event => setName(event.target.value)}
          placeholder={defaultName}
          maxLength={ENVIRONMENT_LIMITS.MAX_NAME_LENGTH}
        />
      </div>
      <fieldset disabled={!canManage || peerSignedOut} className="min-w-0">
        <EnvironmentRepositoriesField
          organizationId={organizationId}
          repositories={repositories}
          onChange={changeRepositories}
        />
      </fieldset>
      {sandboxRepository && (
        <EnvironmentSandboxField
          organizationId={organizationId}
          repository={sandboxRepository}
          value={sandboxAllocation}
          disabled={!canManage || peerSignedOut || isSaving}
          onChange={setSandboxAllocation}
        />
      )}
    </>
  );

  const agentUpdate = canManage && existing && !existing.isDraft && !peerSignedOut && (
    <EnvironmentAgentUpdateButton
      active={active}
      organizationId={organizationId}
      environmentId={existing.id}
      repositories={initialRepositories}
      hasUnsavedChanges={hasUnsavedChanges}
      onStarted={onSetupStarted}
    />
  );

  const buildPanel = existing?.isDraft ? null : existing ? (
    <EnvironmentBuildPanel
      organizationId={organizationId}
      environmentId={existing.id}
      canManage={canManage}
      hasUnsavedChanges={hasUnsavedChanges || isSaving || deletePending}
      active={active}
    />
  ) : (
    <p className="text-muted-foreground text-xs">Save to enable snapshot builds.</p>
  );

  const profileFeedback = profileQuery.isError ? (
    <p role="alert" className="text-destructive text-xs">
      Could not check profile settings.{' '}
      <button type="button" className="underline" onClick={() => void profileQuery.retry()}>
        Retry
      </button>
    </p>
  ) : profileQuery.isLoading ? (
    <p role="status" className="text-muted-foreground text-xs">
      Checking profile settings…
    </p>
  ) : (
    impact.overrides.length > 0 && (
      <div className="bg-muted rounded-md px-3 py-2 text-xs leading-5">
        <p className="font-medium">Profile values override these variables:</p>
        <ul>
          {impact.overrides.map(({ key, profileName }) => (
            <li key={key} className="break-words">
              <code>{key}</code> · {profileName}
            </li>
          ))}
        </ul>
      </div>
    )
  );

  const errorMessage = error && (
    <p role="alert" className="text-destructive text-sm">
      {error}
    </p>
  );
  const pendingNetworkNotice = pendingNetworkSecret && (
    <p role="status" className="text-muted-foreground text-xs">
      <button type="button" className="underline" onClick={() => changePage('network-secrets')}>
        Add or cancel the unfinished network secret
      </button>{' '}
      before saving.
    </p>
  );

  const saveDisabled =
    peerSignedOut ||
    isSaving ||
    deletePending ||
    profileQuery.isLoading ||
    profileQuery.isError ||
    pendingNetworkSecret;
  const secretRequests = setupRun && (
    <EnvironmentSecretRequestList
      run={setupRun}
      organizationId={organizationId}
      organizationName={organizationName}
      skipped={skippedSecrets}
      onSkippedChange={setSkippedSecrets}
      disabled={!canManage || peerSignedOut || isSaving}
    />
  );
  const saveAction = canManage && (
    <Button size="sm" onClick={handleSave} disabled={saveDisabled}>
      {isSaving && <Loader2 className="mr-2 size-4 animate-spin" />}Save environment
    </Button>
  );

  const handleTabChange = (value: string) => {
    if (isEditorPage(value)) changePage(value);
  };

  if (isInline) {
    return (
      <Tabs value={page} onValueChange={handleTabChange} className="flex h-full min-w-0 flex-col">
        <div className="shrink-0 border-b">
          <div className="flex min-h-12 items-center gap-2 px-4 py-2">
            <h3 className="truncate text-sm font-semibold">
              {existing ? existing.name : 'New environment'}
            </h3>
            {!existing && <EnvironmentDraftBadge />}
            {agentUpdate && <div className="ml-auto">{agentUpdate}</div>}
          </div>
          {!canManage && (
            <p className="text-muted-foreground border-t px-4 py-2 text-xs" role="note">
              View only. Organization owners and admins can edit this environment.
            </p>
          )}
        </div>
        <div className="shrink-0 overflow-x-auto border-b px-2 py-1">
          <TabsList aria-label="Environment configuration" className="w-max">
            <TabsTrigger
              disabled={isSaving}
              value="overview"
              className="gap-1 text-xs pointer-coarse:min-h-11"
            >
              Overview
            </TabsTrigger>
            <TabsTrigger
              disabled={isSaving}
              value="scripts"
              className="gap-1 text-xs pointer-coarse:min-h-11"
            >
              Snapshot
            </TabsTrigger>
            <TabsTrigger
              disabled={isSaving}
              value="start"
              className="gap-1 text-xs pointer-coarse:min-h-11"
            >
              Workspace start
            </TabsTrigger>
            <TabsTrigger
              disabled={isSaving}
              value="variables"
              className="gap-1 text-xs pointer-coarse:min-h-11"
            >
              Variables
            </TabsTrigger>
            <TabsTrigger value="network-secrets" className="gap-1 text-xs pointer-coarse:min-h-11">
              Network secrets
            </TabsTrigger>
          </TabsList>
        </div>
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">
          {page === 'scripts' && buildPanel}
          <fieldset
            disabled={isSaving || deletePending || peerSignedOut}
            className="min-w-0 space-y-5"
          >
            <TabsContent value="network-secrets" className="mt-0">
              <NetworkSecretsEditor
                source="environment"
                value={networkSecrets}
                onChange={setNetworkSecrets}
                form={networkSecretForm}
                onFormChange={setNetworkSecretForm}
                readOnly={!canManage || peerSignedOut}
              />
            </TabsContent>
            <TabsContent value="overview" className="mt-0 space-y-5">
              {overviewBaseFields}
            </TabsContent>
            <TabsContent value="scripts" className="mt-0">
              <EnvironmentScriptsEditor
                script={script}
                onChange={setScript}
                readOnly={!canManage || peerSignedOut}
              />
            </TabsContent>
            <TabsContent value="start" className="mt-0">
              <EnvironmentScriptsEditor
                kind="start"
                script={startScript}
                onChange={setStartScript}
                readOnly={!canManage || peerSignedOut}
              />
            </TabsContent>
            <TabsContent value="variables" className="mt-0 space-y-4">
              {secretRequests}
              <EnvironmentVariablesEditor
                text={variablesText}
                readOnly={!canManage || peerSignedOut}
                onChange={setVariablesText}
                removedKeys={variables?.removedKeys ?? []}
                error={variablesError}
              />
            </TabsContent>
          </fieldset>
          {profileFeedback}
          {pendingNetworkNotice}
          {errorMessage}
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t px-4 py-3">
          <div>
            {canManage && existing && (
              <EnvironmentDeleteDialog
                repositoryName={repositories.map(repositoryName).join(', ')}
                onDelete={handleDelete}
                isDeleting={deletePending}
                disabled={isSaving || peerSignedOut}
              />
            )}
          </div>
          <div className="ml-auto flex justify-end gap-2">
            {!existing && onCancel && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onCancel}
                disabled={isSaving}
              >
                Cancel
              </Button>
            )}
            {saveAction}
          </div>
        </div>
      </Tabs>
    );
  }

  return (
    <>
      <DialogHeader className="shrink-0 px-6 pt-6 pb-4 text-left">
        <div className="flex min-h-8 items-center gap-2 pr-8">
          {page !== 'overview' && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="-ml-2 shrink-0"
              aria-label="Back to environment"
              onClick={() => changePage('overview')}
            >
              <ArrowLeft className="size-4" />
            </Button>
          )}
          <DialogTitle>
            {page === 'scripts'
              ? 'Snapshot build script'
              : page === 'start'
                ? 'Workspace start script'
                : page === 'network-secrets'
                  ? 'Network secrets'
                  : page === 'variables'
                    ? 'Environment variables'
                    : existing
                      ? 'Environment'
                      : 'Set up environment'}
          </DialogTitle>
          {page === 'overview' && agentUpdate && <div className="ml-auto">{agentUpdate}</div>}
        </div>
        <DialogDescription className="sr-only">
          Configure repositories, snapshot build and workspace start scripts, and environment
          variables.
        </DialogDescription>
        {!canManage && (
          <p className="text-muted-foreground text-xs">
            View only. Organization owners and admins can edit this environment.
          </p>
        )}
      </DialogHeader>
      <div className="min-h-0 space-y-5 overflow-y-auto px-6 pb-6">
        <fieldset
          disabled={isSaving || deletePending || peerSignedOut}
          className="min-w-0 space-y-5"
        >
          {page === 'overview' && (
            <>
              {overviewBaseFields}
              <div className="space-y-3">
                <EditorRow
                  icon={<Terminal className="size-4" />}
                  label="Snapshot build script"
                  detail={
                    hasScript
                      ? 'Configure your snapshot build script'
                      : 'Install dependencies and prepare your repository'
                  }
                  onClick={() => changePage('scripts')}
                />
                <EditorRow
                  icon={<Play className="size-4" />}
                  label="Workspace start script"
                  detail={
                    hasStartScript
                      ? 'Configure your workspace start script'
                      : 'Start services when a workspace starts'
                  }
                  onClick={() => changePage('start')}
                />
                <EditorRow
                  icon={<KeyRound className="size-4" />}
                  label="Environment variables"
                  detail={
                    variablesError
                      ? 'Check variable format'
                      : variables?.keys.length
                        ? `${variables.keys.length} ${variables.keys.length === 1 ? 'variable' : 'variables'}`
                        : 'Configuration that commands can read'
                  }
                  onClick={() => changePage('variables')}
                />
                <EditorRow
                  icon={<KeyRound className="size-4" />}
                  label="Network secrets"
                  detail={
                    networkSecrets.length
                      ? `${networkSecrets.length} secrets`
                      : 'Keys the agent can use but cannot read'
                  }
                  onClick={() => changePage('network-secrets')}
                />
              </div>
            </>
          )}
          {page === 'scripts' && (
            <EnvironmentScriptsEditor
              script={script}
              onChange={setScript}
              readOnly={!canManage || peerSignedOut}
            />
          )}
          {page === 'start' && (
            <EnvironmentScriptsEditor
              kind="start"
              script={startScript}
              onChange={setStartScript}
              readOnly={!canManage || peerSignedOut}
            />
          )}
          {page === 'variables' && (
            <>
              {secretRequests}
              <EnvironmentVariablesEditor
                text={variablesText}
                readOnly={!canManage || peerSignedOut}
                onChange={setVariablesText}
                removedKeys={variables?.removedKeys ?? []}
                error={variablesError}
              />
            </>
          )}
          {page === 'network-secrets' && (
            <NetworkSecretsEditor
              source="environment"
              value={networkSecrets}
              onChange={setNetworkSecrets}
              form={networkSecretForm}
              onFormChange={setNetworkSecretForm}
              readOnly={!canManage || peerSignedOut}
            />
          )}
        </fieldset>
        {(page === 'overview' || page === 'scripts') && buildPanel}
        {profileFeedback}
        {pendingNetworkNotice}
        {errorMessage}
      </div>
      <DialogFooter className="shrink-0 gap-3 border-t px-6 py-4 sm:items-center sm:justify-between">
        <div>
          {canManage && existing && page === 'overview' && (
            <EnvironmentDeleteDialog
              repositoryName={repositories.map(repositoryName).join(', ')}
              onDelete={handleDelete}
              isDeleting={deletePending}
              disabled={isSaving || peerSignedOut}
            />
          )}
        </div>
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button variant="ghost" size="sm" disabled={isSaving}>
              {canManage ? 'Cancel' : 'Close'}
            </Button>
          </DialogClose>
          {saveAction}
        </div>
      </DialogFooter>
    </>
  );
}

function EditorRow({
  icon,
  label,
  detail,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  detail: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="border-input bg-input/30 hover:bg-accent hover:border-muted-foreground/50 focus-visible:ring-ring flex w-full cursor-pointer transition-colors items-center gap-3 rounded-md border px-4 py-4 text-left outline-none focus-visible:ring-2"
      onClick={onClick}
    >
      <span className="text-muted-foreground shrink-0">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{label}</span>
        <span className="text-muted-foreground mt-1 block text-xs">{detail}</span>
      </span>
      <ChevronRight className="text-muted-foreground size-4 shrink-0" />
    </button>
  );
}
