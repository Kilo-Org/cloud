'use client';
import type { WebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  BodyValidationField,
  type BodyValidationFieldHandle,
  type BodyValidationFieldResult,
} from './BodyValidationField';

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useBrowserViewer } from '@/components/auth/UtsSessionProvider';
import {
  sandboxAllocationSchema,
  getSandboxAllocationRequest,
  type SandboxAllocation,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { formatSandboxDestination } from '@/components/cloud-agent-next/sandbox-selection';
import {
  describeDefaultSandbox,
  getEligibleAllocationChoices,
  groupChoicesByProvider,
} from '@/components/cloud-agent-next/settings/settings-options';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { ProfileSelector } from '@/components/cloud-agent/ProfileSelector';
import { environmentMembers, useCloudAgentEnvironments } from '@/hooks/useCloudAgentEnvironments';
import { RepoProfileBindingsDialog } from '@/components/cloud-agent/RepoProfileBindingsDialog';
import { RepositoryCombobox, type RepositoryOption } from '@/components/shared/RepositoryCombobox';
import { ModeCombobox, NEXT_MODE_OPTIONS } from '@/components/shared/ModeCombobox';
import { ModelCombobox, type ModelOption } from '@/components/shared/ModelCombobox';
import { VariantCombobox } from '@/components/shared/VariantCombobox';
import { InlineDeleteConfirmation } from '@/components/ui/inline-delete-confirmation';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  MIN_WEBHOOK_SECRET_LENGTH,
  RESERVED_TRIGGER_IDS,
  TRIGGER_ID_MAX_LENGTH,
  normalizeTriggerId,
} from '@kilocode/app-shared/utils';
import { DIRECT_CLOUD_AGENT_MODES } from '@kilocode/app-shared/agent-profile';
import {
  triggerIdSchema,
  triggerIdCreateSchema,
  webhookTriggerModeSchema,
} from '@/lib/webhook-trigger-validation';
import {
  supportsSkipIfRunning,
  TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH,
  triggerChatIdSchema,
  WEBHOOK_SECRET_LENGTH_MESSAGE,
  type TriggerActivationMode,
  type WebhookTriggerTarget,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { ExistingChatField } from './ExistingChatField';
import { TimezoneSelector } from './TimezoneSelector';
import { ScheduleBuilder } from './ScheduleBuilder';
import { cn } from '@/lib/utils';
import { Check, Clock, Copy, Loader2, Webhook } from 'lucide-react';
import { toast } from 'sonner';

const CUSTOM_AGENT_OPTION = '__custom_agent__';
const BODY_SCHEMA_ERROR = 'Fix the body validation schema before saving';
const BUILTIN_TRIGGER_MODE_OPTIONS = NEXT_MODE_OPTIONS;
/**
 * A saved trigger can still carry the Kilo v1 `architect` or `build` value. It
 * dispatches as the repository agent of that name when the runtime registers
 * one, otherwise as the runtime agent the mode stands for. Editing must keep it
 * as a built-in instead of falling back to the free-form custom-agent field.
 */
const STORED_TRIGGER_MODE_VALUES = new Set<string>(DIRECT_CLOUD_AGENT_MODES);
const TRIGGER_MODE_OPTIONS = [
  ...BUILTIN_TRIGGER_MODE_OPTIONS,
  {
    value: CUSTOM_AGENT_OPTION,
    label: 'Custom agent',
    description: 'Use an agent from the repository or profile',
  },
];

type CloudAgentTarget = Exclude<WebhookTriggerTarget, 'kiloclaw_chat'>;

function normalizeWebhookAuthHeader(header: string | undefined): string {
  return (header ?? '').trim().toLowerCase();
}

function getInitialDataKey(initialData: TriggerFormProps['initialData']): string | null {
  if (!initialData) return null;
  return JSON.stringify({
    triggerId: initialData.triggerId,
    targetType: initialData.targetType,
    cloudAgentSessionId: initialData.cloudAgentSessionId,
    executionUserId: initialData.executionUserId,
    activationMode: initialData.activationMode,
    cronExpression: initialData.cronExpression,
    cronTimezone: initialData.cronTimezone,
    githubRepo: initialData.githubRepo,
    mode: initialData.mode,
    model: initialData.model,
    variant: initialData.variant,
    sandboxAllocation: initialData.sandboxAllocation,
    promptTemplate: initialData.promptTemplate,
    profileId: initialData.profileId,
    environmentId: initialData.environmentId,
    bodySchema: initialData.bodySchema,
    autoCommit: initialData.autoCommit,
    condenseOnComplete: initialData.condenseOnComplete,
    skipIfRunning: initialData.skipIfRunning,
    isActive: initialData.isActive,
    webhookAuthHeader: initialData.webhookAuthHeader,
    webhookAuthConfigured: initialData.webhookAuthConfigured,
  });
}

export type TriggerFormData = {
  triggerId: string;
  targetType?: CloudAgentTarget;
  cloudAgentSessionId?: ReturnType<typeof triggerChatIdSchema.parse>;
  runAsCreator?: boolean;
  activationMode: TriggerActivationMode;
  cronExpression?: string;
  cronTimezone?: string;
  githubRepo?: string;
  mode: string;
  model: string;
  variant?: string | null;
  sandboxAllocation?: SandboxAllocation | null;
  promptTemplate: string;
  profileId?: string | null;
  environmentId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  autoCommit?: boolean;
  condenseOnComplete?: boolean;
  skipIfRunning?: boolean;
  isActive?: boolean;
  webhookAuth?: {
    enabled: boolean;
    header?: string;
    secret?: string;
  };
};

export type TriggerFormProps = {
  mode: 'create' | 'edit';
  organizationId?: string;
  initialData?: {
    triggerId: string;
    targetType?: CloudAgentTarget;
    cloudAgentSessionId?: string | null;
    executionUserId?: string | null;
    activationMode?: TriggerActivationMode;
    cronExpression?: string | null;
    cronTimezone?: string | null;
    githubRepo: string;
    mode: string;
    model: string;
    variant?: string;
    sandboxAllocation?: SandboxAllocation | null;
    promptTemplate: string;
    profileId?: string;
    environmentId?: string | null;
    bodySchema?: WebhookBodySchema | null;
    autoCommit?: boolean;
    condenseOnComplete?: boolean;
    skipIfRunning?: boolean;
    isActive?: boolean;
    webhookAuthHeader?: string;
    webhookAuthConfigured?: boolean;
  };
  /** Repositories available for selection (should be fetched by parent) */
  repositories: RepositoryOption[];
  isLoadingRepositories?: boolean;
  repositoriesError?: string;
  /** Models available for selection (should be fetched by parent) */
  models: ModelOption[];
  isLoadingModels?: boolean;
  onSubmit: (data: TriggerFormData) => Promise<void>;
  onSaveAndInvoke?: (data: TriggerFormData) => Promise<void>;
  onCancel?: () => void;
  onDelete?: () => Promise<void>;
  isLoading?: boolean;
  canSetSandboxAllocation?: boolean;
  sandboxSelection?: SandboxSelectionCapabilities;
  onRepositoryChange?: (repository: string) => void;
  onTargetTypeChange?: (target: CloudAgentTarget) => void;
  isLoadingCapabilities?: boolean;
  hasCapabilitiesError?: boolean;
  onRetryCapabilities?: () => void;
  /** Full inbound webhook URL (only needed in edit mode) */
  inboundUrl?: string;
};

/**
 * Shared form component for creating and editing webhook triggers.
 *
 * Key behaviors:
 * - Trigger ID auto-transforms to lowercase-hyphenated format
 * - Trigger ID and GitHub repo are read-only in edit mode
 * - Profiles are optional and resolved at execution time
 * - Shows webhook URL with copy button in edit mode
 * - Shows delete button with confirmation in edit mode
 */
export function TriggerForm({
  mode: formMode,
  organizationId,
  initialData,
  repositories,
  isLoadingRepositories,
  repositoriesError,
  models,
  isLoadingModels,
  onSubmit,
  onSaveAndInvoke,
  onCancel,
  onDelete,
  isLoading = false,
  canSetSandboxAllocation = false,
  sandboxSelection,
  onRepositoryChange,
  onTargetTypeChange,
  isLoadingCapabilities = false,
  hasCapabilitiesError = false,
  onRetryCapabilities,
  inboundUrl,
}: TriggerFormProps) {
  const viewer = useBrowserViewer();
  const isEditMode = formMode === 'edit';
  const [targetType, setTargetType] = useState<CloudAgentTarget>(
    initialData?.targetType ?? 'cloud_agent'
  );
  const [cloudAgentSessionId, setCloudAgentSessionId] = useState(
    initialData?.cloudAgentSessionId ?? ''
  );
  const isExistingChat = targetType === 'cloud_agent_chat';
  const canSkipIfRunning = supportsSkipIfRunning(targetType);
  const [runAsCreator, setRunAsCreator] = useState(!!initialData?.executionUserId);
  const isOtherCreator =
    isEditMode &&
    !!initialData?.executionUserId &&
    initialData.executionUserId !== viewer.kiloUserId;
  const creatorLabel = isOtherCreator
    ? 'Webhook creator'
    : viewer.name || viewer.email || 'Your account';

  // Form state
  const [activationMode, setActivationMode] = useState<TriggerActivationMode>(
    initialData?.activationMode ?? 'webhook'
  );
  const [cronExpression, setCronExpression] = useState(initialData?.cronExpression ?? '');
  const [cronTimezone, setCronTimezone] = useState(
    initialData?.cronTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  );
  const isScheduled = activationMode === 'scheduled';
  const [triggerId, setTriggerId] = useState(initialData?.triggerId ?? '');
  const [triggerIdError, setTriggerIdError] = useState<string | null>(null);
  const [githubRepo, setGithubRepo] = useState(initialData?.githubRepo ?? '');
  const [environmentId, setEnvironmentId] = useState<string | null>(
    initialData?.environmentId ?? null
  );
  const {
    data: environments,
    isLoading: isLoadingEnvironments,
    isError: hasEnvironmentsError,
    refetch: refetchEnvironments,
  } = useCloudAgentEnvironments({
    organizationId,
    repository: githubRepo ? { platform: 'github', fullName: githubRepo } : undefined,
    enabled: !isExistingChat,
  });
  const selectedEnvironment = environments?.find(environment => environment.id === environmentId);
  const environmentIsUnchanged =
    isEditMode && environmentId === (initialData?.environmentId ?? null);
  const environmentUnavailable =
    !isExistingChat &&
    !!environmentId &&
    !isLoadingEnvironments &&
    !hasEnvironmentsError &&
    !selectedEnvironment;
  const [agentMode, setAgentMode] = useState(initialData?.mode ?? 'ask');
  const [useCustomAgent, setUseCustomAgent] = useState(
    !!initialData?.mode && !STORED_TRIGGER_MODE_VALUES.has(initialData.mode)
  );
  const agentModeResult = webhookTriggerModeSchema.safeParse(agentMode);
  const agentModeError = agentModeResult.success ? null : agentModeResult.error.issues[0].message;
  const [model, setModel] = useState(initialData?.model ?? '');
  const [variant, setVariant] = useState(initialData?.variant);
  const initialSandboxAllocation = initialData?.sandboxAllocation ?? 'automatic';
  const [sandboxAllocation, setSandboxAllocation] = useState<'automatic' | SandboxAllocation>(
    initialSandboxAllocation
  );
  const hasSavedSandboxAllocation = initialSandboxAllocation !== 'automatic';
  const sandboxChoices = getEligibleAllocationChoices(sandboxSelection);
  const sandboxIsAvailable = sandboxChoices.some(choice => choice.allocation === sandboxAllocation);
  const sandboxIsUnchanged = isEditMode && sandboxAllocation === initialSandboxAllocation;
  const showUnavailableSandbox =
    sandboxSelection !== undefined &&
    !isLoadingCapabilities &&
    !hasCapabilitiesError &&
    sandboxAllocation !== 'automatic' &&
    !sandboxIsAvailable;
  const defaultSandbox = describeDefaultSandbox(
    sandboxSelection?.effectiveDestination ?? sandboxSelection?.defaultDestination
  );
  const showSandboxAllocation =
    canSetSandboxAllocation ||
    hasSavedSandboxAllocation ||
    sandboxAllocation !== 'automatic' ||
    hasCapabilitiesError;
  let sandboxHelpText =
    'Automatic uses your Cloud Agent repository and organization defaults. Sandbox selection may affect compute charges.';
  if (isLoadingCapabilities) {
    sandboxHelpText = 'Loading sandbox options...';
  } else if (hasCapabilitiesError) {
    sandboxHelpText =
      'Sandbox options could not be loaded. Retry to change the sandbox, or choose Automatic.';
  } else if (showUnavailableSandbox) {
    sandboxHelpText = sandboxIsUnchanged
      ? 'The saved sandbox is no longer offered. It is kept unless you choose another sandbox or Automatic.'
      : 'Selected sandbox is not available. Choose another sandbox or Automatic.';
  }
  const modelVariants = useMemo(
    () => models.find(option => option.id === model)?.variants ?? [],
    [model, models]
  );
  const [showRepoDefaults, setShowRepoDefaults] = useState(false);

  const handleModelChange = useCallback(
    (nextModel: string) => {
      if (nextModel === model) return;
      setModel(nextModel);
      const nextVariants = models.find(option => option.id === nextModel)?.variants ?? [];
      setVariant(current => (current && nextVariants.includes(current) ? current : undefined));
    },
    [model, models]
  );
  const handleRepositoryChange = useCallback(
    (repository: string) => {
      setGithubRepo(repository);
      if (repository !== githubRepo) setEnvironmentId(null);
      onRepositoryChange?.(repository);
    },
    [githubRepo, onRepositoryChange]
  );
  const handleVariantClear = useCallback(() => setVariant(undefined), []);
  const handleRepoDefaultsClick = useCallback(() => setShowRepoDefaults(true), []);
  const WEBHOOK_DEFAULT_PROMPT = 'Describe this webhook request payload:\n\n{{body}}';
  const SCHEDULED_DEFAULT_PROMPT = 'Run the scheduled task. Triggered at {{scheduledTime}}.';
  const [promptTemplate, setPromptTemplate] = useState(
    initialData?.promptTemplate ??
      (activationMode === 'scheduled' ? SCHEDULED_DEFAULT_PROMPT : WEBHOOK_DEFAULT_PROMPT)
  );
  const [profileId, setProfileId] = useState<string | null>(initialData?.profileId ?? null);
  const [bodySchemaValid, setBodySchemaValid] = useState(true);
  const [autoCommit, setAutoCommit] = useState(initialData?.autoCommit ?? false);
  const [condenseOnComplete, setCondenseOnComplete] = useState(
    initialData?.condenseOnComplete ?? false
  );
  const [skipIfRunning, setSkipIfRunning] = useState(initialData?.skipIfRunning ?? false);
  const [isActive, setIsActive] = useState(initialData?.isActive ?? true);
  const initialWebhookAuthConfigured = initialData?.webhookAuthConfigured ?? false;
  const [webhookAuthEnabled, setWebhookAuthEnabled] = useState(initialWebhookAuthConfigured);
  const [webhookAuthHeader, setWebhookAuthHeader] = useState(initialData?.webhookAuthHeader ?? '');
  const [webhookAuthSecret, setWebhookAuthSecret] = useState('');
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const deleteTriggerButtonRef = useRef<HTMLDivElement>(null);
  const submissionInFlightRef = useRef(false);
  const bodyValidationRef = useRef<BodyValidationFieldHandle>(null);
  const [formResetKey, setFormResetKey] = useState(0);
  const [isSaveAndInvoking, setIsSaveAndInvoking] = useState(false);
  const initialDataKey = useMemo(() => getInitialDataKey(initialData), [initialData]);
  const previousInitialDataKeyRef = useRef<string | null | undefined>(undefined);
  const [webhookAuthBaseline, setWebhookAuthBaseline] = useState({
    configured: initialData?.webhookAuthConfigured ?? false,
    header: normalizeWebhookAuthHeader(initialData?.webhookAuthHeader),
  });

  // Reset form when initialData values change (for edit mode)
  useEffect(() => {
    if (previousInitialDataKeyRef.current === initialDataKey) return;
    previousInitialDataKeyRef.current = initialDataKey;
    setFormResetKey(current => current + 1);
    if (initialData) {
      setRunAsCreator(!!initialData.executionUserId);
      setActivationMode(initialData.activationMode ?? 'webhook');
      setCronExpression(initialData.cronExpression ?? '');
      setCronTimezone(initialData.cronTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
      setTriggerId(initialData.triggerId);
      setTargetType(initialData.targetType ?? 'cloud_agent');
      setCloudAgentSessionId(initialData.cloudAgentSessionId ?? '');
      setGithubRepo(initialData.githubRepo);
      setEnvironmentId(initialData.environmentId ?? null);
      setAgentMode(initialData.mode ?? 'ask');
      setUseCustomAgent(!!initialData.mode && !STORED_TRIGGER_MODE_VALUES.has(initialData.mode));
      setModel(initialData.model);
      setVariant(initialData.variant);
      setSandboxAllocation(initialData.sandboxAllocation ?? 'automatic');
      setPromptTemplate(initialData.promptTemplate);
      setProfileId(initialData.profileId ?? null);
      setBodySchemaValid(true);
      setAutoCommit(initialData.autoCommit ?? false);
      setCondenseOnComplete(initialData.condenseOnComplete ?? false);
      setSkipIfRunning(initialData.skipIfRunning ?? false);
      setIsActive(initialData.isActive ?? true);
      setWebhookAuthEnabled(initialData.webhookAuthConfigured ?? false);
      setWebhookAuthHeader(initialData.webhookAuthHeader ?? '');
      setWebhookAuthBaseline({
        configured: initialData.webhookAuthConfigured ?? false,
        header: normalizeWebhookAuthHeader(initialData.webhookAuthHeader),
      });
    }
    if (!initialData) {
      setRunAsCreator(false);
      setEnvironmentId(null);
      setWebhookAuthEnabled(false);
      setWebhookAuthHeader('');
      setSandboxAllocation('automatic');
      setWebhookAuthBaseline({ configured: false, header: '' });
    }
    setWebhookAuthSecret('');
  }, [initialData, initialDataKey]);

  // Update default prompt when activation mode toggles (create mode only)
  useEffect(() => {
    if (isEditMode) return;
    setPromptTemplate(prev =>
      prev === WEBHOOK_DEFAULT_PROMPT || prev === SCHEDULED_DEFAULT_PROMPT
        ? isScheduled
          ? SCHEDULED_DEFAULT_PROMPT
          : WEBHOOK_DEFAULT_PROMPT
        : prev
    );
  }, [isScheduled, isEditMode]);

  // Auto-select first model if none selected
  useEffect(() => {
    if (!model && models.length > 0) {
      setModel(models[0].id);
    }
  }, [model, models]);

  const trimmedWebhookAuthHeader = webhookAuthHeader.trim();
  const trimmedWebhookAuthSecret = webhookAuthSecret.trim();
  const webhookAuthHeaderError =
    webhookAuthEnabled && !trimmedWebhookAuthHeader ? 'Webhook auth header is required' : null;
  const webhookAuthSecretError = !webhookAuthEnabled
    ? null
    : !initialWebhookAuthConfigured && !trimmedWebhookAuthSecret
      ? 'Webhook auth secret is required when enabling authentication'
      : trimmedWebhookAuthSecret && trimmedWebhookAuthSecret.length < MIN_WEBHOOK_SECRET_LENGTH
        ? WEBHOOK_SECRET_LENGTH_MESSAGE
        : null;

  // Trigger ID validation — use stricter schema for new triggers
  const activeTriggerIdSchema = isEditMode ? triggerIdSchema : triggerIdCreateSchema;
  const validateTriggerId = useCallback(
    (value: string) => {
      const result = activeTriggerIdSchema.safeParse(value);
      if (!result.success) {
        setTriggerIdError(result.error.issues[0].message);
        return false;
      }
      setTriggerIdError(null);
      return true;
    },
    [activeTriggerIdSchema]
  );

  // Handle trigger ID change with auto-transform
  const handleTriggerIdChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const normalized = normalizeTriggerId(e.target.value);
      setTriggerId(normalized);
      if (normalized) {
        validateTriggerId(normalized);
      } else {
        setTriggerIdError(null);
      }
    },
    [validateTriggerId]
  );

  // Copy webhook URL to clipboard
  const handleCopyUrl = useCallback(async () => {
    if (!inboundUrl) return false;
    try {
      await navigator.clipboard.writeText(inboundUrl);
      toast.success('Webhook URL copied to clipboard');
      return true;
    } catch {
      toast.error('Failed to copy URL');
      return false;
    }
  }, [inboundUrl]);

  // Form validation
  const formErrors = useMemo(() => {
    const errors: string[] = [];

    if (!triggerId) {
      errors.push('Trigger Name is required');
    } else {
      const result = activeTriggerIdSchema.safeParse(triggerId);
      if (!result.success) {
        errors.push(result.error.issues[0].message);
      }
    }

    if (isScheduled) {
      if (!cronExpression.trim()) {
        errors.push('Cron expression is required for scheduled triggers');
      }
    }

    if (isExistingChat && !triggerChatIdSchema.safeParse(cloudAgentSessionId).success) {
      errors.push('Select a chat or enter a valid Cloud Agent chat ID.');
    }
    if (!isExistingChat && !githubRepo) {
      errors.push('Repository is required');
    }
    if (!isExistingChat && environmentId && !environmentIsUnchanged && !selectedEnvironment) {
      errors.push('Select an available environment or Automatic.');
    }

    if (!model) {
      errors.push('Model is required');
    }

    if (agentModeError) {
      errors.push(agentModeError);
    }

    if (!promptTemplate.trim()) {
      errors.push('Prompt template is required');
    }

    if (!isScheduled && !bodySchemaValid) {
      errors.push(BODY_SCHEMA_ERROR);
    }

    if (!isScheduled && webhookAuthHeaderError) {
      errors.push(webhookAuthHeaderError);
    }

    if (runAsCreator && !isScheduled && !webhookAuthEnabled) {
      errors.push('Webhook authentication is required when running as the creator');
    }

    if (!isScheduled && webhookAuthSecretError) {
      errors.push(webhookAuthSecretError);
    }

    const requiresSandboxAllocationEligibility =
      !isExistingChat && sandboxAllocation !== 'automatic' && !sandboxIsUnchanged;
    if (
      requiresSandboxAllocationEligibility &&
      (!canSetSandboxAllocation ||
        isLoadingCapabilities ||
        hasCapabilitiesError ||
        !sandboxIsAvailable)
    ) {
      errors.push('Selected sandbox is not available. Choose another sandbox or Automatic.');
    }

    return errors;
  }, [
    activeTriggerIdSchema,
    cloudAgentSessionId,
    isExistingChat,
    triggerId,
    isScheduled,
    cronExpression,
    githubRepo,
    environmentId,
    environmentIsUnchanged,
    selectedEnvironment,
    model,
    agentModeError,
    promptTemplate,
    profileId,
    bodySchemaValid,
    webhookAuthHeaderError,
    webhookAuthSecretError,
    runAsCreator,
    webhookAuthEnabled,
    sandboxAllocation,
    sandboxIsUnchanged,
    sandboxIsAvailable,
    canSetSandboxAllocation,
    isLoadingCapabilities,
    hasCapabilitiesError,
  ]);

  const isFormValid = formErrors.length === 0;

  const getFormData = useCallback(
    (bodyValidation?: BodyValidationFieldResult): TriggerFormData | undefined => {
      const formValid = bodyValidation
        ? bodyValidation.valid && formErrors.every(error => error === BODY_SCHEMA_ERROR)
        : isFormValid;
      if (!formValid) {
        toast.error('Please fix form errors before submitting');
        return undefined;
      }
      const webhookAuthData: TriggerFormData['webhookAuth'] = (() => {
        if (isEditMode && isScheduled) return undefined;
        if (!isScheduled && webhookAuthEnabled) {
          const headerUnchanged =
            webhookAuthBaseline.configured &&
            normalizeWebhookAuthHeader(trimmedWebhookAuthHeader) === webhookAuthBaseline.header;
          if (isEditMode && headerUnchanged && !trimmedWebhookAuthSecret) return undefined;
          return {
            enabled: true,
            header: trimmedWebhookAuthHeader,
            secret: trimmedWebhookAuthSecret ? trimmedWebhookAuthSecret : undefined,
          };
        }
        if (isEditMode && !webhookAuthBaseline.configured) return undefined;
        return { enabled: false };
      })();

      const submittedVariant = isEditMode
        ? variant === initialData?.variant
          ? undefined
          : (variant ?? null)
        : variant;
      const submittedSandboxAllocation = isEditMode
        ? sandboxAllocation === initialSandboxAllocation
          ? undefined
          : sandboxAllocation === 'automatic'
            ? null
            : sandboxAllocation
        : sandboxAllocation !== 'automatic'
          ? sandboxAllocation
          : undefined;

      return {
        triggerId,
        targetType,
        ...(isExistingChat && !isEditMode
          ? { cloudAgentSessionId: triggerChatIdSchema.parse(cloudAgentSessionId) }
          : {}),
        runAsCreator: organizationId ? runAsCreator : undefined,
        activationMode,
        cronExpression: isScheduled ? cronExpression.trim() : undefined,
        cronTimezone: isScheduled ? cronTimezone : undefined,
        ...(!isExistingChat
          ? {
              githubRepo,
              ...(submittedSandboxAllocation !== undefined
                ? { sandboxAllocation: submittedSandboxAllocation }
                : {}),
              profileId:
                isEditMode && profileId === (initialData?.profileId ?? null)
                  ? undefined
                  : profileId,
              environmentId: environmentIsUnchanged ? undefined : environmentId,
            }
          : {}),
        mode: agentMode,
        model,
        ...(submittedVariant !== undefined ? { variant: submittedVariant } : {}),
        promptTemplate: promptTemplate.trim(),
        ...(!isScheduled ? { bodySchema: bodyValidation?.schema ?? null } : {}),
        autoCommit,
        condenseOnComplete,
        skipIfRunning: canSkipIfRunning ? skipIfRunning : undefined,
        isActive: isEditMode && isActive !== (initialData?.isActive ?? true) ? isActive : undefined,
        ...(webhookAuthData !== undefined ? { webhookAuth: webhookAuthData } : {}),
      };
    },
    [
      isFormValid,
      formErrors,
      targetType,
      isExistingChat,
      cloudAgentSessionId,
      profileId,
      environmentId,
      environmentIsUnchanged,
      bodySchemaValid,
      triggerId,
      runAsCreator,
      organizationId,
      activationMode,
      cronExpression,
      cronTimezone,
      isScheduled,
      githubRepo,
      agentMode,
      model,
      variant,
      initialData?.variant,
      initialData?.profileId,
      initialData?.isActive,
      sandboxAllocation,
      initialSandboxAllocation,
      promptTemplate,
      autoCommit,
      condenseOnComplete,
      skipIfRunning,
      canSkipIfRunning,
      isEditMode,
      isActive,
      webhookAuthEnabled,
      trimmedWebhookAuthHeader,
      trimmedWebhookAuthSecret,
      webhookAuthBaseline,
    ]
  );

  const runSubmission = useCallback(
    async (
      submit: (data: TriggerFormData) => Promise<void>,
      isSaveAndInvokeAction = false,
      bodyValidation?: BodyValidationFieldResult
    ) => {
      if (isLoading || isDeleting || submissionInFlightRef.current) return;
      const formData = getFormData(bodyValidation);
      if (!formData) return;

      submissionInFlightRef.current = true;
      if (isSaveAndInvokeAction) setIsSaveAndInvoking(true);
      try {
        await submit(formData);
      } catch {
        return;
      } finally {
        submissionInFlightRef.current = false;
        if (isSaveAndInvokeAction) setIsSaveAndInvoking(false);
      }
    },
    [getFormData, isDeleting, isLoading]
  );

  const handleSubmit = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const bodyValidation = isScheduled ? undefined : bodyValidationRef.current?.flush();
      void runSubmission(onSubmit, false, bodyValidation);
    },
    [isScheduled, onSubmit, runSubmission]
  );

  const handleBodySchemaChange = useCallback(
    (_schema: WebhookBodySchema | null, valid: boolean) => {
      setBodySchemaValid(valid);
    },
    []
  );

  const handleSaveAndInvoke = useCallback(() => {
    if (!isEditMode || !isScheduled || !isActive || !onSaveAndInvoke || environmentUnavailable)
      return;
    void runSubmission(onSaveAndInvoke, true);
  }, [environmentUnavailable, isActive, isEditMode, isScheduled, onSaveAndInvoke, runSubmission]);

  // Handle delete
  const handleDelete = useCallback(async () => {
    if (!onDelete) return;

    setIsDeleting(true);
    try {
      await onDelete();
      setShowDeleteDialog(false);
    } catch {
      // Error is expected to be handled by the parent
    } finally {
      setIsDeleting(false);
    }
  }, [onDelete]);

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {isScheduled ? <Clock className="h-5 w-5" /> : <Webhook className="h-5 w-5" />}
            {isEditMode ? 'Edit Trigger' : 'Create New Trigger'}
          </CardTitle>
          <CardDescription>
            {isEditMode
              ? 'Update the configuration for this trigger'
              : 'Send a prompt to Cloud Agent on a schedule or when a webhook arrives.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-6">
            {/* Trigger ID */}
            <TriggerIdField
              value={triggerId}
              onChange={handleTriggerIdChange}
              error={triggerIdError}
              disabled={isEditMode || isLoading}
            />

            {/* Activation Mode (immutable in edit mode) */}
            <div className="space-y-2">
              <Label>Activation Mode</Label>
              {isEditMode ? (
                <div className="bg-muted flex items-center gap-2 rounded-md border px-3 py-2 text-sm">
                  {isScheduled ? (
                    <>
                      <Clock className="h-4 w-4" /> Scheduled
                    </>
                  ) : (
                    <>
                      <Webhook className="h-4 w-4" /> Webhook
                    </>
                  )}
                </div>
              ) : (
                <div className="flex gap-2">
                  <Button
                    type="button"
                    variant={!isScheduled ? 'default' : 'outline'}
                    size="sm"
                    onClick={() => setActivationMode('webhook')}
                    disabled={isLoading}
                  >
                    <Webhook className="mr-1 h-4 w-4" /> Webhook
                  </Button>
                  <Button
                    type="button"
                    variant={isScheduled ? 'default' : 'outline'}
                    size="sm"
                    onClick={() => setActivationMode('scheduled')}
                    disabled={isLoading}
                  >
                    <Clock className="mr-1 h-4 w-4" /> Scheduled
                  </Button>
                </div>
              )}
              <p className="text-muted-foreground text-xs">
                {isScheduled
                  ? 'Trigger runs on a recurring cron schedule'
                  : 'Trigger fires when an HTTP request is received'}
              </p>
            </div>

            {/* Schedule (scheduled mode only) */}
            {isScheduled && (
              <div className="space-y-3">
                <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2">
                  <ScheduleBuilder
                    cronExpression={cronExpression}
                    onCronExpressionChange={setCronExpression}
                    timezone={cronTimezone}
                    disabled={isLoading}
                  />
                  <TimezoneSelector
                    value={cronTimezone}
                    onValueChange={setCronTimezone}
                    disabled={isLoading}
                  />
                </div>
              </div>
            )}

            {/* Webhook URL (edit mode, webhook activation only) */}
            {isEditMode && !isScheduled && inboundUrl && (
              <WebhookUrlDisplay url={inboundUrl} onCopy={handleCopyUrl} />
            )}

            <div className="space-y-2">
              <Label htmlFor="triggerTarget">Target</Label>
              <Select
                value={targetType}
                disabled={isEditMode || isLoading}
                onValueChange={value => {
                  if (value !== 'cloud_agent' && value !== 'cloud_agent_chat') return;
                  setTargetType(value);
                  onTargetTypeChange?.(value);
                  if (value === 'cloud_agent_chat' && organizationId) {
                    setRunAsCreator(true);
                    setWebhookAuthEnabled(true);
                  }
                }}
              >
                <SelectTrigger id="triggerTarget" className="w-full sm:max-w-lg">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="cloud_agent">New workspace</SelectItem>
                  <SelectItem value="cloud_agent_chat">Existing chat</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {isExistingChat ? (
              <ExistingChatField
                organizationId={organizationId}
                value={cloudAgentSessionId}
                onChange={setCloudAgentSessionId}
                disabled={isLoading}
                readOnly={isEditMode}
              />
            ) : (
              <>
                <div className="space-y-2">
                  <Label>
                    Repository <span className="text-red-400">*</span>
                  </Label>
                  {isEditMode ? (
                    <>
                      <div className="bg-muted truncate rounded-md border px-3 py-2 font-mono text-sm">
                        {githubRepo || 'No repository selected'}
                      </div>
                      <p className="text-muted-foreground text-xs">
                        Repository cannot be changed after creation
                      </p>
                    </>
                  ) : (
                    <RepositoryCombobox
                      repositories={repositories}
                      value={githubRepo}
                      onValueChange={handleRepositoryChange}
                      isLoading={isLoadingRepositories}
                      error={repositoriesError}
                      placeholder="Select a repository"
                      emptyStateText="Requires a GitHub integration — configure in Integrations"
                      hideLabel
                    />
                  )}
                </div>
                <div className="space-y-2">
                  <Label htmlFor="environmentId">Environment</Label>
                  <Select
                    value={environmentId ?? 'automatic'}
                    onValueChange={value => setEnvironmentId(value === 'automatic' ? null : value)}
                    disabled={isLoading || !githubRepo || isLoadingEnvironments}
                  >
                    <SelectTrigger
                      id="environmentId"
                      className="w-full min-w-0 pointer-coarse:min-h-11 sm:max-w-lg"
                      aria-describedby="environmentHelp"
                      aria-invalid={environmentUnavailable && !environmentIsUnchanged}
                    >
                      <SelectValue placeholder="Automatic" />
                    </SelectTrigger>
                    <SelectContent className="max-w-[calc(100vw-2rem)]">
                      <SelectItem value="automatic" className="pointer-coarse:min-h-11">
                        Automatic
                      </SelectItem>
                      {environments?.map(environment => (
                        <SelectItem
                          key={environment.id}
                          value={environment.id}
                          textValue={environment.name}
                          className="pointer-coarse:min-h-11"
                        >
                          <span className="whitespace-normal break-words">{environment.name}</span>
                        </SelectItem>
                      ))}
                      {environmentId && !selectedEnvironment && (
                        <SelectItem value={environmentId} disabled>
                          Saved environment{environmentUnavailable ? ' (unavailable)' : ''}
                        </SelectItem>
                      )}
                    </SelectContent>
                  </Select>
                  <p
                    id="environmentHelp"
                    role={hasEnvironmentsError || environmentUnavailable ? 'alert' : undefined}
                    className="text-muted-foreground max-w-prose text-xs"
                  >
                    {!githubRepo
                      ? 'Select a repository to choose an environment.'
                      : isLoadingEnvironments
                        ? 'Loading environments...'
                        : hasEnvironmentsError
                          ? 'Environments could not be loaded. Retry, keep the saved selection, or choose Automatic.'
                          : environmentUnavailable
                            ? 'The saved environment is no longer available for this repository. Choose another environment or Automatic before running.'
                            : 'Automatic uses the matching environment when exactly one exists; otherwise runs without an environment. Choose an environment to use it for every run.'}
                  </p>
                  {hasEnvironmentsError && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void refetchEnvironments()}
                    >
                      Retry environments
                    </Button>
                  )}
                  {selectedEnvironment && (
                    <p className="text-muted-foreground max-w-prose text-xs break-words">
                      Repositories:{' '}
                      {environmentMembers(selectedEnvironment)
                        .map(member => member.repoFullName)
                        .join(', ')}
                    </p>
                  )}
                </div>
              </>
            )}

            <div className="space-y-2">
              <div
                className={cn(
                  'grid grid-cols-1 gap-4',
                  modelVariants.length > 0 || variant
                    ? 'lg:grid-cols-[1fr_2fr_1fr]'
                    : 'md:grid-cols-2'
                )}
              >
                <div className="min-w-0 space-y-2">
                  <ModeCombobox
                    label="Mode"
                    options={TRIGGER_MODE_OPTIONS}
                    value={useCustomAgent ? CUSTOM_AGENT_OPTION : agentMode}
                    onValueChange={value => {
                      if (value === CUSTOM_AGENT_OPTION && useCustomAgent) return;
                      setUseCustomAgent(value === CUSTOM_AGENT_OPTION);
                      setAgentMode(value === CUSTOM_AGENT_OPTION ? '' : value);
                    }}
                    disabled={isLoading}
                  />
                  {useCustomAgent && (
                    <>
                      <Label htmlFor="customAgentSlug">Agent slug</Label>
                      <Input
                        id="customAgentSlug"
                        value={agentMode}
                        onChange={event => setAgentMode(event.target.value)}
                        placeholder="foreman"
                        maxLength={50}
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        disabled={isLoading}
                        aria-invalid={!!agentModeError}
                        aria-describedby={
                          agentModeError ? 'customAgentHelp customAgentError' : 'customAgentHelp'
                        }
                      />
                      <p id="customAgentHelp" className="text-muted-foreground text-xs">
                        The agent must exist in the repository&apos;s <code>.kilo/agent/</code>{' '}
                        directory (for example, <code>.kilo/agent/foreman.md</code>) or in the
                        selected profile. Use 1-50 lowercase letters, numbers, or hyphens, starting
                        with a letter.
                      </p>
                      {agentModeError && (
                        <p id="customAgentError" role="alert" className="text-destructive text-xs">
                          {agentModeError}
                        </p>
                      )}
                    </>
                  )}
                </div>
                <ModelCombobox
                  label="Model"
                  models={models}
                  value={model}
                  onValueChange={handleModelChange}
                  isLoading={isLoadingModels}
                  required
                  disabled={isLoading}
                />
                {(modelVariants.length > 0 || variant) && (
                  <div className="min-w-0 space-y-2">
                    <Label>Reasoning Effort</Label>
                    <VariantCombobox
                      variants={modelVariants}
                      value={variant}
                      onValueChange={setVariant}
                      onClear={handleVariantClear}
                      disabled={isLoading || isLoadingModels}
                      triggerAriaLabel="Reasoning Effort"
                      className="w-full"
                    />
                  </div>
                )}
              </div>
              {(modelVariants.length > 0 || variant) && (
                <p className="text-muted-foreground text-xs">
                  Default uses the model&apos;s default reasoning effort, preserving existing
                  trigger behavior.
                </p>
              )}
            </div>

            {organizationId && (
              <div className="space-y-2">
                <Label htmlFor="runAsCreator">Run as</Label>
                <Select
                  value={runAsCreator ? 'creator' : 'organization-bot'}
                  onValueChange={value => {
                    setRunAsCreator(value === 'creator');
                    setProfileId(null);
                    if (value === 'creator') setWebhookAuthEnabled(true);
                  }}
                  disabled={isEditMode || isLoading || isExistingChat}
                >
                  <SelectTrigger
                    id="runAsCreator"
                    className="min-h-11 w-full sm:w-80"
                    aria-describedby="runAsCreatorHelp"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="organization-bot">Organization bot</SelectItem>
                    <SelectItem value="creator">{creatorLabel}</SelectItem>
                  </SelectContent>
                </Select>
                <p id="runAsCreatorHelp" className="text-muted-foreground max-w-prose text-xs">
                  {isExistingChat
                    ? 'An existing chat must run as its owner. Organization credits cover the turns.'
                    : runAsCreator
                      ? 'Runs as the user who created this trigger, using organization credits. Only the creator can edit it. Execution stops if they leave the organization or their account is blocked.'
                      : 'Runs as the organization webhook bot by default.'}
                  {isEditMode
                    ? ' Execution identity cannot be changed. Create a new trigger to use a different identity.'
                    : ' This choice cannot be changed after creation. Creator-run webhooks require authentication.'}
                </p>
                {runAsCreator && !isExistingChat && (
                  <p className="text-muted-foreground max-w-prose text-xs">
                    Organization repository and default profiles remain shared. Members who can edit
                    them can affect runs under your identity. Enable this only if you trust those
                    members.
                  </p>
                )}
              </div>
            )}

            <PromptTemplateField
              value={promptTemplate}
              onChange={setPromptTemplate}
              disabled={isLoading}
              isScheduled={isScheduled}
            />

            {!isExistingChat && showSandboxAllocation && (
              <div className="space-y-2">
                <Label htmlFor="sandboxAllocation">Sandbox</Label>
                <Select
                  value={sandboxAllocation}
                  onValueChange={value => {
                    if (value === 'automatic') return setSandboxAllocation(value);
                    const allocation = sandboxAllocationSchema.safeParse(value);
                    if (allocation.success) setSandboxAllocation(allocation.data);
                  }}
                  disabled={isLoading || isLoadingCapabilities}
                >
                  <SelectTrigger
                    id="sandboxAllocation"
                    className="w-full min-w-0 pointer-coarse:min-h-11 sm:max-w-lg"
                    aria-describedby="sandboxAllocationHelp"
                    aria-invalid={showUnavailableSandbox && !sandboxIsUnchanged}
                  >
                    <SelectValue>
                      <span className="truncate tabular-nums">
                        {sandboxAllocation === 'automatic'
                          ? defaultSandbox
                            ? `Automatic · ${defaultSandbox.summary}`
                            : 'Automatic'
                          : formatSandboxDestination(
                              getSandboxAllocationRequest(sandboxAllocation)
                            )}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent className="max-w-[calc(100vw-2rem)]">
                    <SelectItem value="automatic" className="pointer-coarse:min-h-11">
                      Automatic
                    </SelectItem>
                    {groupChoicesByProvider(sandboxChoices).map(group => (
                      <SelectGroup key={group.provider}>
                        <SelectLabel>{group.provider}</SelectLabel>
                        {group.choices.map(choice => (
                          <SelectItem
                            key={choice.allocation}
                            value={choice.allocation}
                            disabled={hasCapabilitiesError}
                            textValue={choice.instance}
                            className="pointer-coarse:min-h-11"
                          >
                            <span className="whitespace-normal tabular-nums">
                              {choice.instance}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ))}
                    {showUnavailableSandbox && (
                      <SelectItem value={sandboxAllocation} disabled>
                        {sandboxAllocation === 'isolated-standard'
                          ? 'Dedicated Standard (legacy)'
                          : formatSandboxDestination(
                              getSandboxAllocationRequest(sandboxAllocation)
                            )}
                        {' (unavailable)'}
                      </SelectItem>
                    )}
                  </SelectContent>
                </Select>
                <p
                  id="sandboxAllocationHelp"
                  role={hasCapabilitiesError ? 'alert' : undefined}
                  className="text-muted-foreground max-w-prose text-xs"
                >
                  {sandboxHelpText}
                </p>
                {hasCapabilitiesError && onRetryCapabilities && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isLoading || isLoadingCapabilities}
                    onClick={onRetryCapabilities}
                  >
                    Retry sandbox options
                  </Button>
                )}
              </div>
            )}

            {!isExistingChat && (
              <div className="space-y-2">
                <Label>Environment Profile (optional)</Label>
                {isOtherCreator ? (
                  <p className="text-sm">
                    {profileId ? 'Saved creator profile (unchanged)' : 'Use defaults'}
                  </p>
                ) : (
                  <ProfileSelector
                    organizationId={runAsCreator ? undefined : organizationId}
                    currentUserId={viewer.kiloUserId}
                    emptyLabel="Use defaults"
                    savedSelectionLabel={
                      isEditMode && profileId === initialData?.profileId
                        ? 'Saved profile (unchanged)'
                        : undefined
                    }
                    selectedProfileId={profileId}
                    onProfileSelect={setProfileId}
                    disabled={isLoading}
                    orgProfilesOnly={!!organizationId}
                    onRepoDefaultsClick={handleRepoDefaultsClick}
                  />
                )}
                <RepoProfileBindingsDialog
                  organizationId={organizationId}
                  open={showRepoDefaults}
                  onOpenChange={setShowRepoDefaults}
                />
                <p className="text-muted-foreground text-xs">
                  {isOtherCreator
                    ? 'Only the trigger creator can change its personal environment profile. The saved setting is kept.'
                    : 'Use defaults applies repository settings and the effective default profile. Selected profiles override default profile settings. Secrets resolve when the trigger runs.'}
                </p>
              </div>
            )}

            <div hidden={isScheduled}>
              <BodyValidationField
                ref={bodyValidationRef}
                initialSchema={initialData?.bodySchema}
                resetKey={formResetKey}
                disabled={isLoading}
                onChange={handleBodySchemaChange}
              />
            </div>

            {/* Webhook Authentication (webhook mode only) */}
            {!isScheduled && (
              <div className="space-y-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="space-y-1">
                    <Label>Webhook Authentication</Label>
                    <p className="text-muted-foreground text-xs">
                      Require inbound requests to include a shared secret header before they are
                      accepted.
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <Switch
                      id="webhookAuthEnabled"
                      checked={webhookAuthEnabled}
                      onCheckedChange={value => {
                        const enabled = value === true;
                        setWebhookAuthEnabled(enabled);
                        if (!enabled) {
                          setWebhookAuthSecret('');
                        }
                      }}
                      disabled={isLoading || runAsCreator}
                    />
                    <Label htmlFor="webhookAuthEnabled" className="cursor-pointer font-normal">
                      {webhookAuthEnabled ? 'Authentication enabled' : 'Authentication disabled'}
                    </Label>
                  </div>
                </div>

                {webhookAuthEnabled && (
                  <div className="grid gap-3 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="webhookAuthHeader">
                        Secret Header <span className="text-red-400">*</span>
                      </Label>
                      <Input
                        id="webhookAuthHeader"
                        value={webhookAuthHeader}
                        onChange={event => setWebhookAuthHeader(event.target.value)}
                        placeholder="x-webhook-secret"
                        autoComplete="off"
                        disabled={isLoading}
                      />
                      {webhookAuthHeaderError ? (
                        <p className="text-destructive text-xs">{webhookAuthHeaderError}</p>
                      ) : (
                        <p className="text-muted-foreground text-xs">
                          Header names are stored in lowercase and matched case-insensitively.
                        </p>
                      )}
                    </div>

                    <div className="space-y-2">
                      <Label htmlFor="webhookAuthSecret">
                        Shared Secret
                        {initialWebhookAuthConfigured ? (
                          <span className="text-muted-foreground"> (optional)</span>
                        ) : (
                          <span className="text-red-400">*</span>
                        )}
                      </Label>
                      <Input
                        id="webhookAuthSecret"
                        type="password"
                        value={webhookAuthSecret}
                        onChange={event => setWebhookAuthSecret(event.target.value)}
                        placeholder={
                          initialWebhookAuthConfigured
                            ? 'Leave blank to keep existing secret'
                            : 'Enter shared secret'
                        }
                        autoComplete="new-password"
                        disabled={isLoading}
                      />
                      {webhookAuthSecretError ? (
                        <p className="text-destructive text-xs">{webhookAuthSecretError}</p>
                      ) : initialWebhookAuthConfigured ? (
                        <p className="text-muted-foreground text-xs">
                          Leave blank to keep the current secret. Provide a new value to rotate it.
                        </p>
                      ) : (
                        <p className="text-muted-foreground text-xs">
                          Use a strong random string. This value must be supplied with each webhook
                          call.
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {!webhookAuthEnabled && initialWebhookAuthConfigured && (
                  <p className="text-muted-foreground text-xs">
                    Authentication will be disabled after you save changes.
                  </p>
                )}
              </div>
            )}

            {/* Options */}
            <div className="space-y-4">
              <Label>Options</Label>

              {/* Auto Commit */}
              <div className="flex items-center gap-3">
                <Checkbox
                  id="autoCommit"
                  checked={autoCommit}
                  onCheckedChange={checked => setAutoCommit(checked === true)}
                  disabled={isLoading}
                />
                <Label htmlFor="autoCommit" className="cursor-pointer font-normal">
                  Auto commit changes
                </Label>
              </div>

              {/* Condense on Complete */}
              <div className="flex items-center gap-3">
                <Checkbox
                  id="condenseOnComplete"
                  checked={condenseOnComplete}
                  onCheckedChange={checked => setCondenseOnComplete(checked === true)}
                  disabled={isLoading}
                />
                <Label htmlFor="condenseOnComplete" className="cursor-pointer font-normal">
                  Condense context on completion
                </Label>
              </div>

              {canSkipIfRunning && (
                <div className="flex items-start gap-3">
                  <Checkbox
                    id="skipIfRunning"
                    checked={skipIfRunning}
                    onCheckedChange={checked => setSkipIfRunning(checked === true)}
                    disabled={isLoading}
                    className="mt-0.5"
                    aria-describedby="skipIfRunningDescription"
                  />
                  <div className="space-y-1">
                    <Label htmlFor="skipIfRunning" className="cursor-pointer font-normal">
                      Skip if a previous run is still in progress
                    </Label>
                    <p id="skipIfRunningDescription" className="text-muted-foreground text-xs">
                      {isScheduled
                        ? 'Scheduled runs are skipped until the current run finishes.'
                        : 'Webhook requests are acknowledged and skipped while a run is in progress.'}
                    </p>
                  </div>
                </div>
              )}

              {/* Active Toggle (edit mode only) */}
              {isEditMode && (
                <div className="flex items-center gap-3">
                  <Switch
                    id="isActive"
                    checked={isActive}
                    onCheckedChange={setIsActive}
                    disabled={isLoading}
                  />
                  <Label htmlFor="isActive" className="cursor-pointer font-normal">
                    Trigger is active
                  </Label>
                  {!isActive && (
                    <span className="text-muted-foreground text-xs">
                      {isScheduled ? '(schedule paused)' : '(webhooks will return 404)'}
                    </span>
                  )}
                </div>
              )}
            </div>

            {/* Form Actions */}
            <div className="flex flex-col gap-4 pt-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap gap-2">
                <Button
                  type="submit"
                  disabled={!isFormValid || isLoading || isDeleting || isSaveAndInvoking}
                  className="min-w-[120px]"
                >
                  {(isLoading || isSaveAndInvoking) && (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  )}
                  {isLoading
                    ? isEditMode
                      ? 'Saving...'
                      : 'Creating...'
                    : isEditMode
                      ? 'Save Changes'
                      : 'Create Trigger'}
                </Button>
                {isEditMode && isScheduled && onSaveAndInvoke && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={handleSaveAndInvoke}
                    disabled={
                      !isFormValid ||
                      environmentUnavailable ||
                      isLoading ||
                      isDeleting ||
                      isSaveAndInvoking ||
                      !isActive
                    }
                  >
                    {isSaveAndInvoking && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {isSaveAndInvoking ? 'Saving and invoking…' : 'Save and invoke now'}
                  </Button>
                )}
                {onCancel && (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={onCancel}
                    disabled={isLoading || isDeleting || isSaveAndInvoking}
                  >
                    Cancel
                  </Button>
                )}
              </div>

              {/* Delete Button (edit mode only) */}
              {isEditMode && onDelete && (
                <div ref={deleteTriggerButtonRef} className="contents">
                  <InlineDeleteConfirmation
                    onDelete={() => setShowDeleteDialog(true)}
                    disabled={isLoading}
                    showAsButton
                    buttonText="Delete Trigger"
                  />
                </div>
              )}
            </div>
          </form>
        </CardContent>
      </Card>

      {/* Delete Confirmation Dialog */}
      <Dialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <DialogContent
          onCloseAutoFocus={event => {
            event.preventDefault();
            const button = Array.from(
              deleteTriggerButtonRef.current?.querySelectorAll('button') ?? []
            ).find(candidate => candidate.textContent?.trim() === 'Delete Trigger');
            if (button?.isConnected) button.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>Delete Trigger</DialogTitle>
            <DialogDescription>
              Are you sure you want to delete the trigger &quot;{triggerId}&quot;? This action
              cannot be undone. Any pending webhook requests will fail.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setShowDeleteDialog(false)}
              disabled={isDeleting}
            >
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleDelete} disabled={isDeleting}>
              {isDeleting ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Deleting...
                </>
              ) : (
                'Delete'
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * Trigger ID input field with auto-transform and validation
 */
type TriggerIdFieldProps = {
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  error: string | null;
  disabled?: boolean;
};

const TriggerIdField = memo(function TriggerIdField({
  value,
  onChange,
  error,
  disabled,
}: TriggerIdFieldProps) {
  return (
    <div className="space-y-2">
      <Label htmlFor="triggerId">
        Trigger Name <span className="text-red-400">*</span>
      </Label>
      <Input
        id="triggerId"
        value={value}
        onChange={onChange}
        placeholder="my-webhook-trigger"
        disabled={disabled}
        aria-invalid={!!error}
        className={cn(error && 'border-destructive')}
        maxLength={TRIGGER_ID_MAX_LENGTH}
      />
      {error ? (
        <p className="text-destructive text-xs">{error}</p>
      ) : (
        <p className="text-muted-foreground text-xs">
          8-64 characters, lowercase alphanumeric with hyphens. Reserved words:{' '}
          {RESERVED_TRIGGER_IDS.join(', ')}
        </p>
      )}
    </div>
  );
});

/**
 * Webhook URL display with copy button
 */
type WebhookUrlDisplayProps = {
  url: string;
  onCopy: () => Promise<boolean>;
};

const WebhookUrlDisplay = memo(function WebhookUrlDisplay({ url, onCopy }: WebhookUrlDisplayProps) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  const copyRequest = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (resetTimer.current !== undefined) {
        clearTimeout(resetTimer.current);
        resetTimer.current = undefined;
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    const request = ++copyRequest.current;
    const succeeded = await onCopy();
    if (!mounted.current || request !== copyRequest.current) return;
    if (resetTimer.current !== undefined) {
      clearTimeout(resetTimer.current);
      resetTimer.current = undefined;
    }
    if (!succeeded) {
      setCopied(false);
      return;
    }
    setCopied(true);
    resetTimer.current = setTimeout(() => {
      resetTimer.current = undefined;
      setCopied(false);
    }, 2000);
  }, [onCopy]);

  const copyLabel = copied ? 'Webhook URL copied' : 'Copy webhook URL';

  return (
    <div className="space-y-2">
      <Label>Webhook URL</Label>
      <div className="flex items-center gap-2">
        <div className="bg-muted flex-1 truncate rounded-md border px-3 py-2 font-mono text-sm">
          {url}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={handleCopy}
          aria-label={copyLabel}
          title={copyLabel}
        >
          {copied ? (
            <Check className="h-4 w-4 text-green-500" aria-hidden="true" />
          ) : (
            <Copy className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
      </div>
      <p className="text-muted-foreground text-xs">
        Send HTTP requests to this URL to invoke the trigger.
      </p>
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {copied ? 'Webhook URL copied to clipboard' : ''}
      </span>
    </div>
  );
});

/**
 * Prompt template textarea with variable hints
 */
type PromptTemplateFieldProps = {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  isScheduled?: boolean;
};

const PromptTemplateField = memo(function PromptTemplateField({
  value,
  onChange,
  disabled,
  isScheduled,
}: PromptTemplateFieldProps) {
  const handleChange = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      onChange(e.target.value);
    },
    [onChange]
  );

  return (
    <div className="space-y-2">
      <Label htmlFor="promptTemplate">
        Prompt Template <span className="text-red-400">*</span>
      </Label>
      <Textarea
        id="promptTemplate"
        value={value}
        onChange={handleChange}
        placeholder={
          isScheduled
            ? 'Run the scheduled task. Triggered at {{scheduledTime}}.'
            : `Process the incoming webhook request:\n\n{{body}}\n\nExtract the relevant information and take appropriate action.`
        }
        rows={6}
        className="resize-y font-mono text-sm"
        disabled={disabled}
        maxLength={TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH}
      />
      <div className="text-muted-foreground space-y-1 text-xs">
        <p>Available variables:</p>
        <ul className="ml-4 list-disc space-y-0.5">
          {isScheduled ? (
            <>
              <li>
                <code className="bg-muted rounded px-1">{'{{scheduledTime}}'}</code> - Scheduled
                trigger timestamp
              </li>
              <li>
                <code className="bg-muted rounded px-1">{'{{timestamp}}'}</code> - Request timestamp
              </li>
            </>
          ) : (
            <>
              <li>
                <code className="bg-muted rounded px-1">{'{{body}}'}</code> - Raw request body
              </li>
              <li>
                <code className="bg-muted rounded px-1">{'{{bodyJson}}'}</code> - Parsed JSON body
                (pretty-printed)
              </li>
              <li>
                <code className="bg-muted rounded px-1">{'{{headers}}'}</code> - Request headers
              </li>
              <li>
                <code className="bg-muted rounded px-1">{'{{method}}'}</code> - HTTP method (GET,
                POST, etc.)
              </li>
              <li>
                <code className="bg-muted rounded px-1">{'{{path}}'}</code> - Request path after
                trigger ID
              </li>
              <li>
                <code className="bg-muted rounded px-1">{'{{query}}'}</code> - Query string
                parameters
              </li>
              <li>
                <code className="bg-muted rounded px-1">{'{{sourceIp}}'}</code> - Client IP address
              </li>
              <li>
                <code className="bg-muted rounded px-1">{'{{timestamp}}'}</code> - Request timestamp
              </li>
            </>
          )}
        </ul>
      </div>
    </div>
  );
});
