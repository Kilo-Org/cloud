'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, ChevronDown } from 'lucide-react';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import {
  blockingEnkryptDetectorIds,
  buildEnkryptDetectRequestDetectors,
  enabledEnkryptDetectorIds,
  enforcedEnkryptInputDetectors,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { useEffectiveOrganizationRole } from '../OrganizationContextWrapper';
import { getQueryErrorCode } from '@/lib/trpc/query-error';
import { useTRPC } from '@/lib/trpc/utils';
import { cn } from '@/lib/utils';
import { OrganizationPageHeader } from '../OrganizationPageHeader';
import { McpSkillGuardrailsSection } from './mcp-and-skills/McpSkillGuardrailsSection';
import { useDebouncedValue } from './mcp-and-skills/use-debounced-value';
import { EnkryptDetectorList, type UpdateEnkryptDetector } from './EnkryptDetectorList';
import {
  configKey,
  fromDraft,
  fromDraftDetectors,
  getEnkryptGuardrailsIssues,
  toDraft,
  type EnkryptGuardrailsConfig,
  type EnkryptGuardrailsDraft,
  type EnkryptGuardrailsIssues,
  type GuardrailGroup,
} from './enkrypt-guardrails-draft';

const AUTOSAVE_DELAY_MS = 800;

const STALE_DRAFT_MESSAGE =
  'AI Guardrails changed since you loaded them. Reload the latest settings and try again.';

const isDevelopment = process.env.NODE_ENV === 'development';

type GuardrailsSnapshot = EnkryptGuardrailsConfig & { version: string };

export function OrganizationGuardrailsPage({
  organizationId,
  role,
}: {
  organizationId: string;
  role: OrganizationRole;
}) {
  const { userRole: currentRole } = useEffectiveOrganizationRole(role);

  return (
    <div className="flex w-full flex-col gap-y-4">
      <OrganizationPageHeader organizationId={organizationId} title="AI Guardrails" />
      {canManageOrganization(currentRole) ? (
        <div className="flex flex-col gap-6">
          <GuardrailsLoader organizationId={organizationId} />
          <McpSkillGuardrailsSection organizationId={organizationId} />
        </div>
      ) : (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Access denied</AlertTitle>
          <AlertDescription>
            Only organization owners and admins can manage AI Guardrails.
          </AlertDescription>
        </Alert>
      )}
    </div>
  );
}

function GuardrailsLoader({ organizationId }: { organizationId: string }) {
  const trpc = useTRPC();
  const configQuery = useQuery(trpc.organizations.guardrails.get.queryOptions({ organizationId }));

  if (configQuery.isPending) {
    return (
      <div className="flex max-w-5xl flex-col gap-6" aria-busy="true">
        <Skeleton className="h-36 w-full" />
        <Skeleton className="h-96 w-full" />
      </div>
    );
  }
  if (configQuery.isError) {
    return (
      <Alert variant="destructive" className="max-w-5xl">
        <AlertCircle />
        <AlertTitle>AI Guardrails couldn&apos;t load</AlertTitle>
        <AlertDescription className="grid gap-3">
          <span>{configQuery.error.message}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-fit"
            onClick={() => void configQuery.refetch()}
          >
            Try again
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  const {
    invalid_saved_detectors,
    invalid_saved_output_detectors: _invalidOutput,
    output_available: _outputAvailable,
    output: _output,
    groups,
    version,
    ...saved
  } = configQuery.data;
  return (
    <GuardrailsForm
      organizationId={organizationId}
      saved={saved}
      version={version}
      groups={groups}
      invalidSavedDetectors={invalid_saved_detectors}
      onReload={async () => {
        const result = await configQuery.refetch();
        if (result.isError || result.data === undefined) return undefined;
        const {
          invalid_saved_detectors: _invalid,
          invalid_saved_output_detectors: _invalidOutput,
          output_available: _outputAvailable,
          output: _output,
          groups: _groups,
          ...snapshot
        } = result.data;
        return snapshot;
      }}
    />
  );
}

function GuardrailsForm({
  organizationId,
  saved,
  version,
  groups,
  invalidSavedDetectors,
  onReload,
}: {
  organizationId: string;
  saved: EnkryptGuardrailsConfig;
  version: string;
  groups: GuardrailGroup[];
  invalidSavedDetectors: boolean;
  onReload: () => Promise<GuardrailsSnapshot | undefined>;
}) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const savedKey = useMemo(() => configKey(saved), [saved]);
  const [savedDraft, setSavedDraft] = useState(() => toDraft(saved));
  const [draft, setDraft] = useState(savedDraft);
  const [syncedKey, setSyncedKey] = useState(savedKey);
  const [syncedVersion, setSyncedVersion] = useState(version);
  const [baseVersion, setBaseVersion] = useState(version);
  const [hasConflict, setHasConflict] = useState(false);
  const [isReloading, setIsReloading] = useState(false);
  const debouncedDraft = useDebouncedValue(draft, AUTOSAVE_DELAY_MS);
  const failedKey = useRef<string | null>(null);
  const draftConfig = useMemo(() => fromDraft(draft), [draft]);
  const draftKey = useMemo(() => configKey(draftConfig), [draftConfig]);
  const savedDraftKey = useMemo(() => configKey(fromDraft(savedDraft)), [savedDraft]);
  const issues = useMemo(() => getEnkryptGuardrailsIssues(draft), [draft]);
  const debouncedConfig = useMemo(
    () => (debouncedDraft === draft ? draftConfig : fromDraft(debouncedDraft)),
    [debouncedDraft, draft, draftConfig]
  );
  const debouncedKey = useMemo(
    () => (debouncedDraft === draft ? draftKey : configKey(debouncedConfig)),
    [debouncedDraft, draft, draftKey, debouncedConfig]
  );
  const debouncedIssues = useMemo(
    () => (debouncedDraft === draft ? issues : getEnkryptGuardrailsIssues(debouncedDraft)),
    [debouncedDraft, draft, issues]
  );
  const isDirty = draftKey !== savedDraftKey;
  const firstIssue = issues.values().next().value;
  const isStaleDraft = hasConflict || version !== baseVersion;

  const saveMutation = useMutation(
    trpc.organizations.guardrails.update.mutationOptions({
      onMutate: () =>
        queryClient.cancelQueries({
          queryKey: trpc.organizations.guardrails.get.queryKey({
            organizationId,
          }),
        }),
    })
  );
  const { isPending, mutate } = saveMutation;
  const saveAttemptRef = useRef(0);
  const draftRevisionRef = useRef(0);
  const updateDraft: UpdateDraft = update => {
    draftRevisionRef.current += 1;
    setDraft(update);
  };
  const submitSave = useCallback(
    (config: EnkryptGuardrailsConfig, key: string) => {
      const attempt = saveAttemptRef.current + 1;
      saveAttemptRef.current = attempt;
      failedKey.current = null;
      mutate(
        { organizationId, ...config, expected_version: baseVersion },
        {
          onSuccess: result => {
            if (attempt !== saveAttemptRef.current) return;
            const savedConfig: EnkryptGuardrailsConfig = {
              enabled: result.enabled,
              group_id: result.group_id,
              detectors: result.detectors,
            };
            failedKey.current = null;
            setHasConflict(false);
            setSyncedKey(configKey(savedConfig));
            setSyncedVersion(result.version);
            setBaseVersion(result.version);
            setSavedDraft(toDraft(savedConfig));
            queryClient.setQueryData(
              trpc.organizations.guardrails.get.queryKey({ organizationId }),
              result
            );
          },
          onError: error => {
            if (attempt !== saveAttemptRef.current) return;
            failedKey.current = key;
            if (getQueryErrorCode(error) === 'CONFLICT') {
              setHasConflict(true);
              void onReload();
            }
          },
        }
      );
    },
    [baseVersion, mutate, onReload, organizationId, queryClient, trpc]
  );

  // A refetch that brings a configuration saved elsewhere moves the baseline. While local edits
  // are dirty or a save is in flight, keep the draft and its base version so the next save cannot
  // overwrite the newer server settings.
  if (savedKey !== syncedKey || version !== syncedVersion) {
    const next = toDraft(saved);
    setSyncedKey(savedKey);
    setSyncedVersion(version);
    setSavedDraft(next);
    if (!isDirty && !saveMutation.isPending) {
      setBaseVersion(version);
      setDraft(next);
    }
  }

  const save = (toSave: EnkryptGuardrailsDraft) => {
    const config = toSave === draft ? draftConfig : fromDraft(toSave);
    const key = toSave === draft ? draftKey : configKey(config);
    submitSave(config, key);
  };

  const reloadLatest = async () => {
    if (saveMutation.isPending || isReloading) return;
    saveAttemptRef.current += 1;
    const draftRevision = draftRevisionRef.current;
    setIsReloading(true);
    try {
      const latest = await onReload();
      if (!latest || draftRevision !== draftRevisionRef.current) return;
      const latestConfig: EnkryptGuardrailsConfig = {
        enabled: latest.enabled,
        group_id: latest.group_id,
        detectors: latest.detectors,
      };
      const next = toDraft(latestConfig);
      setDraft(next);
      setSavedDraft(next);
      setSyncedKey(configKey(latestConfig));
      setSyncedVersion(latest.version);
      setBaseVersion(latest.version);
      setHasConflict(false);
      failedKey.current = null;
      saveMutation.reset();
    } finally {
      setIsReloading(false);
    }
  };

  // Saves run one at a time. Only a settled draft is saved: while `debouncedDraft` lags `draft`,
  // it can hold edits the user has since undone or a configuration a refetch just replaced, and
  // saving it would overwrite newer settings. Invalid drafts wait for a fix, and a failed draft
  // is not retried until it changes or the user asks.
  useEffect(() => {
    if (isPending) return;
    if (isStaleDraft) return;
    if (debouncedKey !== draftKey) return;
    if (debouncedKey === savedDraftKey) return;
    if (debouncedIssues.size > 0) return;
    if (debouncedKey === failedKey.current) return;
    submitSave(debouncedConfig, debouncedKey);
  }, [
    debouncedKey,
    draftKey,
    savedDraftKey,
    debouncedIssues,
    debouncedConfig,
    isPending,
    isStaleDraft,
    submitSave,
  ]);

  const updateDetector: UpdateEnkryptDetector = (id, patch) =>
    updateDraft(current => ({
      ...current,
      detectors: {
        ...current.detectors,
        [id]: { ...current.detectors[id], ...patch },
      },
    }));

  return (
    <div className="flex max-w-5xl flex-col gap-6">
      {invalidSavedDetectors && (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Saved input detector settings can&apos;t be read</AlertTitle>
          <AlertDescription className="grid gap-3">
            <span>
              {saved.enabled
                ? 'Requests are blocked until the input detectors are saved again. '
                : ''}
              Review the input detectors below. Your changes save automatically.
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-fit"
              disabled={issues.size > 0 || isPending || isStaleDraft}
              onClick={() => save(draft)}
            >
              Save detector settings
            </Button>
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>Enkrypt AI guardrails</CardTitle>
          <CardDescription>
            Guardrails apply to Chat Completions, Anthropic Messages and Responses API requests.
            Embedding and transcription requests are not checked, and neither are auto routing
            decisions.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-6">
          <InputGuardrailSection
            draft={draft}
            groups={groups}
            issues={issues}
            onChange={updateDraft}
            onUpdateDetector={updateDetector}
          />
        </CardContent>
      </Card>

      {isDevelopment && draft.enabled && <RequestPreviewCard draft={draft} />}

      <div className="flex flex-wrap items-center gap-3 text-sm" role="status">
        {isStaleDraft ? (
          <>
            <p className="text-destructive">
              {saveMutation.isError && getQueryErrorCode(saveMutation.error) === 'CONFLICT'
                ? saveMutation.error.message
                : STALE_DRAFT_MESSAGE}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isReloading || isPending}
              onClick={() => void reloadLatest()}
            >
              Reload latest settings
            </Button>
          </>
        ) : isDirty && firstIssue ? (
          <p className="text-destructive">Not saved yet. {firstIssue}</p>
        ) : saveMutation.isError ? (
          <>
            <p className="text-destructive">
              {saveMutation.error.message || 'AI Guardrails couldn’t be saved.'}
            </p>
            <Button type="button" variant="outline" size="sm" onClick={() => save(draft)}>
              Try again
            </Button>
          </>
        ) : isPending || isDirty ? (
          <p className="text-muted-foreground">Saving…</p>
        ) : saveMutation.isSuccess ? (
          <p className="text-muted-foreground">All changes saved.</p>
        ) : (
          <p className="text-muted-foreground">Changes save automatically.</p>
        )}
      </div>
    </div>
  );
}

type UpdateDraft = (update: (current: EnkryptGuardrailsDraft) => EnkryptGuardrailsDraft) => void;

function GuardrailSection({
  title,
  description,
  enabled,
  onEnabledChange,
  children,
}: {
  title: string;
  description: string;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  children: ReactNode;
}) {
  const titleId = useId();
  const descriptionId = useId();

  return (
    <section aria-labelledby={titleId} className="grid gap-6">
      <div className="flex items-start justify-between gap-4">
        <div className="grid gap-1">
          <h3 id={titleId} className="text-base font-semibold">
            {title}
          </h3>
          <p id={descriptionId} className="text-muted-foreground text-sm">
            {description}
          </p>
        </div>
        <Switch
          checked={enabled}
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          onCheckedChange={onEnabledChange}
        />
      </div>
      {enabled && children}
    </section>
  );
}

function InputGuardrailSection({
  draft,
  groups,
  issues,
  onChange,
  onUpdateDetector,
}: {
  draft: EnkryptGuardrailsDraft;
  groups: GuardrailGroup[];
  issues: EnkryptGuardrailsIssues;
  onChange: UpdateDraft;
  onUpdateDetector: UpdateEnkryptDetector;
}) {
  const configurationError = issues.get('detectors') ?? issues.get('');

  return (
    <GuardrailSection
      title="Input guardrails"
      description="Check every input with Enkrypt AI, including tool results such as file reads and command output. If Enkrypt is unavailable, requests are sent unscanned rather than rejected."
      enabled={draft.enabled}
      onEnabledChange={enabled => onChange(current => ({ ...current, enabled }))}
    >
      {(groups.length > 0 || draft.group_id !== null) && (
        <GuardrailGroupSelect
          groups={groups}
          groupId={draft.group_id}
          onChange={group_id => onChange(current => ({ ...current, group_id }))}
        />
      )}
      {configurationError && (
        <p className="text-destructive text-sm" role="status">
          {configurationError}
        </p>
      )}
      <EnkryptDetectorList
        detectors={draft.detectors}
        issues={issues}
        onUpdate={onUpdateDetector}
      />
    </GuardrailSection>
  );
}

const ALL_MEMBERS = 'all';

function GuardrailGroupSelect({
  groups,
  groupId,
  onChange,
}: {
  groups: GuardrailGroup[];
  groupId: string | null;
  onChange: (groupId: string | null) => void;
}) {
  const labelId = useId();
  const descriptionId = useId();
  const selectedName = groupId
    ? (groups.find(group => group.id === groupId)?.name ?? 'Unknown group')
    : 'All members';

  return (
    <div className="grid gap-2">
      <Label id={labelId}>Apply to</Label>
      <Select
        value={groupId ?? ALL_MEMBERS}
        onValueChange={value => onChange(value === ALL_MEMBERS ? null : value)}
      >
        <SelectTrigger
          className="w-full sm:w-80"
          aria-labelledby={labelId}
          aria-describedby={descriptionId}
        >
          <SelectValue>{selectedName}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={ALL_MEMBERS}>All members</SelectItem>
          {groups.map(group => (
            <SelectItem key={group.id} value={group.id}>
              {group.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <p id={descriptionId} className="text-muted-foreground text-sm">
        Only requests from members of the selected group are checked, logged, or blocked.
      </p>
    </div>
  );
}

function RequestPreviewCard({ draft }: { draft: EnkryptGuardrailsDraft }) {
  const [open, setOpen] = useState(false);
  const detectors = enforcedEnkryptInputDetectors(fromDraftDetectors(draft.detectors));
  const requestBody = JSON.stringify(
    {
      text: '<checked input>',
      detectors: buildEnkryptDetectRequestDetectors(detectors),
      user_metadata: { organization_id: '<organization ID>' },
    },
    null,
    2
  );
  const blocking = blockingEnkryptDetectorIds(detectors);
  const gatewayDecision = JSON.stringify(
    {
      blocks_when_detected: blocking,
      logs_when_detected: enabledEnkryptDetectorIds(detectors).filter(id => !blocking.includes(id)),
    },
    null,
    2
  );

  return (
    <Card>
      <Collapsible open={open} onOpenChange={setOpen}>
        <CardHeader>
          <div className="flex items-start justify-between gap-4">
            <div className="grid gap-1.5">
              <CardTitle>Request preview</CardTitle>
              <CardDescription>
                The request the gateway sends to Enkrypt for each checked input with these settings,
                and what the gateway does with each detection. Block or log is decided by the
                gateway from Enkrypt&apos;s verdict, so it never appears in the Enkrypt request.
                Shown only in development.
              </CardDescription>
            </div>
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" size="sm">
                {open ? 'Hide' : 'Show'}
                <ChevronDown className={cn('transition-transform', open && 'rotate-180')} />
              </Button>
            </CollapsibleTrigger>
          </div>
        </CardHeader>
        <CollapsibleContent>
          <CardContent className="grid gap-2">
            <code className="text-muted-foreground font-mono text-xs">
              POST https://api.enkryptai.com/guardrails/detect
            </code>
            <pre className="bg-muted overflow-x-auto rounded-md p-3 font-mono text-xs">
              {requestBody}
            </pre>
            <code className="text-muted-foreground mt-2 font-mono text-xs">Gateway decision</code>
            <pre className="bg-muted overflow-x-auto rounded-md p-3 font-mono text-xs">
              {gatewayDecision}
            </pre>
          </CardContent>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}
