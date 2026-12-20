'use client';

import { useEffect, useReducer, useState } from 'react';
import { useTRPC } from '@/lib/trpc/utils';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog';
import { useConfirm } from '@/components/ui/confirm';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import {
  Trash2,
  Edit,
  Eye,
  EyeOff,
  Plus,
  Info,
  Lock,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  AlertTriangle,
  ArrowUp,
  ArrowDown,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  UserByokProviderIdSchema,
  isGatewayUserByokProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  checkStructuredCredential,
  getStructuredCredentialKind,
  structuredCredentialSchema,
} from '@kilocode/app-shared/byok-credentials';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import { getCodingPlanManagedKeyLabel } from '@/components/subscriptions/coding-plans/coding-plan-provider';
import { BYOKRoutingPreview } from '@/components/organizations/byok/BYOKRoutingPreview';
import { formatByokDate } from '@/lib/byok/format-date';
import {
  ADD_BYOK_PROVIDERS,
  BYOK_PROVIDERS,
  DIRECT_BYOK_PROVIDERS_LIST,
  getByokProviderDisplayName,
} from '@/lib/byok/provider-names';
import {
  getCatalogModeModelIds,
  isPrivateModelInCatalogMode,
} from '@/lib/byok/private-provider-form';
import { PRIVATE_PROVIDER_TYPE_SPECS } from '@/lib/byok/private-provider-kind';
import type { BYOKApiKeyResponse } from '@/lib/byok/types';
import { isByokPrivateProviderId } from '@kilocode/db/schema-types';
import { cn } from '@/lib/utils';
import type { BYOKKeyTestResult } from '@/lib/byok/types';
import * as z from 'zod';
import {
  usePrivateProviderCatalogModelIds,
  type PrivateProviderCatalogModelIds,
} from './usePrivateProviderCatalogModelIds';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { useUserOrganizationRole } from '../OrganizationContext';
import { ByokPrivateProviderDialog } from './ByokPrivateProviderDialog';

export {
  getStructuredCredentialKind,
  type StructuredCredentialKind,
} from '@kilocode/app-shared/byok-credentials';

/**
 * The object of a key-row action ("Anthropic API key"). A display name that
 * already ends in 'API key' is used as-is, so an entry named for the kind of
 * credential it holds never produces 'OpenAI API key API key'.
 */
function apiKeyObjectLabel(providerName: string): string {
  return providerName.endsWith('API key') ? providerName : `${providerName} API key`;
}

type NamedKey = Pick<BYOKApiKeyResponse, 'provider_id' | 'provider_name'>;

/** A private provider is named by the organization; every other key by its provider. */
function keyDisplayName(key: NamedKey): string {
  return isByokPrivateProviderId(key.provider_id)
    ? key.provider_name
    : getByokProviderDisplayName(key.provider_id);
}

function keyObjectLabel(key: NamedKey): string {
  return isByokPrivateProviderId(key.provider_id)
    ? `${key.provider_name} private provider`
    : apiKeyObjectLabel(keyDisplayName(key));
}

function privateModelLabels(key: BYOKApiKeyResponse): string[] {
  return (key.private_provider?.models ?? []).map(model => {
    const id = isPrivateModelInCatalogMode(model, key.serve_catalog_models)
      ? model.id
      : `${key.provider_id}/${model.id}`;
    return model.name ? `${model.name} (${id})` : id;
  });
}

/** "Private provider · Amazon Bedrock · 3 models", for the key list. */
function privateProviderSummary(key: BYOKApiKeyResponse): string {
  const definition = key.private_provider;
  if (!definition) return 'Private provider';
  const count = definition.models.length;
  return [
    'Private provider',
    PRIVATE_PROVIDER_TYPE_SPECS[definition.type].label,
    `${count} model${count === 1 ? '' : 's'}`,
  ].join(' · ');
}

/** Warns about the catalog-mode models of a private provider that no catalog id names, which it does not serve. */
function PrivateProviderCatalogModelWarning({
  models,
  catalogModelIds,
}: {
  models: string[];
  catalogModelIds: PrivateProviderCatalogModelIds | null;
}) {
  if (!catalogModelIds) return null;
  const unserved = models.filter(
    id => catalogModelIds.checked.has(id) && !catalogModelIds.served.has(id)
  );
  if (unserved.length === 0) return null;
  const all = unserved.length === models.length;
  return (
    <p className="mt-1 text-xs text-amber-600 dark:text-amber-500">
      {all
        ? 'None of this private provider’s catalog-mode model IDs is a Kilo catalog model ID, so it serves no requests for them.'
        : `${unserved.length} of this private provider’s catalog-mode model IDs ${unserved.length === 1 ? 'is' : 'are'} not Kilo catalog model IDs and ${unserved.length === 1 ? 'is' : 'are'} not served in catalog mode: ${unserved.slice(0, 3).join(', ')}${unserved.length > 3 ? ', …' : ''}.`}
    </p>
  );
}

function BYOKDescription({ showsCodingPlanKey = false }: { showsCodingPlanKey?: boolean }) {
  return (
    <div className="text-muted-foreground space-y-2">
      <p>Keys you create here use provider billing instead of your Kilo balance.</p>
      {showsCodingPlanKey ? (
        <p>
          A Coding Plan configured one or more of your keys using Kilo Credits. Managed keys are
          read-only. Cancel the plan in Subscriptions to remove a managed key when the plan ends.
        </p>
      ) : null}
    </div>
  );
}

function BYOKSetupGuideLink() {
  return (
    <a
      href="https://kilo.ai/docs/getting-started/byok"
      target="_blank"
      rel="noopener noreferrer"
      className="text-muted-foreground hover:text-foreground focus-visible:ring-ring pointer-coarse:min-h-11 inline-flex items-center rounded-sm text-sm underline underline-offset-4 transition-colors focus-visible:ring-2 focus-visible:outline-none"
    >
      View the BYOK setup guide
    </a>
  );
}

function SupportedModelsList({ models }: { models: string[] }) {
  const [expanded, setExpanded] = useState(false);

  if (models.length === 0) return null;

  return (
    <div className="mt-1">
      <button
        type="button"
        onClick={() => setExpanded(v => !v)}
        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring pointer-coarse:min-h-11 flex items-center gap-1 rounded-sm text-xs transition-colors focus-visible:ring-2 focus-visible:outline-none"
      >
        {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
        {models.length} supported model{models.length !== 1 ? 's' : ''}
      </button>
      {expanded && (
        <ul className="text-muted-foreground mt-1 ml-4 space-y-0.5 text-xs">
          {models.map(model => (
            <li key={model}>{model}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function CatalogModeSetting({
  keyLabel,
  enabled,
  canChange,
  isOrganizationKey,
  isPending,
  onChange,
}: {
  keyLabel: string;
  enabled: boolean;
  canChange: boolean;
  isOrganizationKey: boolean;
  isPending: boolean;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <div className="mt-2 space-y-1">
      <div className="flex items-center gap-2">
        <Switch
          checked={enabled}
          onCheckedChange={onChange}
          disabled={!canChange || isPending}
          aria-label={`Use Kilo catalog model IDs for the ${keyLabel}`}
        />
        <span className="text-muted-foreground text-xs">Use Kilo catalog model IDs</span>
      </div>
      {!enabled && canChange ? (
        <p className="text-muted-foreground text-xs">
          Turn this on to serve catalog models such as moonshotai/kimi-k2.6 with this key, including
          for Auto models and custom routers.
          {isOrganizationKey
            ? ' Organization model and provider restrictions then apply to this key.'
            : ''}
        </p>
      ) : null}
      {enabled && isOrganizationKey ? (
        <p className="text-muted-foreground text-xs">
          Organization model and provider restrictions apply to requests through this key.
        </p>
      ) : null}
      {!canChange && isOrganizationKey ? (
        <p className="text-muted-foreground text-xs">
          Only organization owners and admins can change this setting.
        </p>
      ) : null}
    </div>
  );
}

type ReorderDirection = 'up' | 'down';

function rank(keyIds: string[], id: string) {
  const index = keyIds.indexOf(id);
  return index < 0 ? Number.MAX_SAFE_INTEGER : index;
}

function reorderButtonId(keyId: string, direction: ReorderDirection) {
  return `byok-priority-${direction}-${keyId}`;
}

function KeyPriorityControls({
  keyId,
  keyLabel,
  position,
  count,
  saving,
  onMove,
}: {
  keyId: string;
  keyLabel: string;
  position: number;
  count: number;
  /** Moves wait for the previous save. The buttons stay focusable so keyboard focus survives. */
  saving: boolean;
  onMove: (direction: ReorderDirection) => void;
}) {
  const label = keyLabel;
  return (
    <div className="flex items-center gap-2">
      <span className="text-sm tabular-nums">
        <span className="@2xl:sr-only">Priority </span>
        {position}
      </span>
      <div className="flex gap-1">
        <Button
          id={reorderButtonId(keyId, 'up')}
          variant="secondary"
          size="sm"
          className="size-9 p-0 aria-disabled:opacity-50 @2xl:size-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          onClick={() => {
            if (!saving) onMove('up');
          }}
          disabled={position === 1}
          aria-disabled={saving || undefined}
          aria-label={`Move ${label} up`}
        >
          <ArrowUp className="size-4" />
        </Button>
        <Button
          id={reorderButtonId(keyId, 'down')}
          variant="secondary"
          size="sm"
          className="size-9 p-0 aria-disabled:opacity-50 @2xl:size-8 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          onClick={() => {
            if (!saving) onMove('down');
          }}
          disabled={position === count}
          aria-disabled={saving || undefined}
          aria-label={`Move ${label} down`}
        >
          <ArrowDown className="size-4" />
        </Button>
      </div>
    </div>
  );
}

type BYOKKeysManagerProps = {
  organizationId?: string;
};

type BYOKDialogState = {
  isDialogOpen: boolean;
  editingKeyId: string | null;
  selectedProvider: string;
  apiKey: string;
  showApiKey: boolean;
  credentialError: string | null;
};

const INITIAL_BYOK_DIALOG_STATE: BYOKDialogState = {
  isDialogOpen: false,
  editingKeyId: null,
  selectedProvider: '',
  apiKey: '',
  showApiKey: false,
  credentialError: null,
};

function updateBYOKDialogState(state: BYOKDialogState, update: Partial<BYOKDialogState>) {
  return { ...state, ...update };
}

/**
 * Provider SDKs colour their error text for a terminal. A toast shows those
 * escape sequences as characters, so they are removed before the sentence is
 * rendered.
 */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex -- the escape byte is the target
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/**
 * The stored-key test reports an outcome rather than a message, so this copy
 * lives here. `rejected` names the credential problem itself and drops the
 * provider's own error text, which is SDK setup for a different audience.
 * `failed` keeps the provider's own sentence, which is where its reason lives,
 * with any terminal colour codes removed: a toast renders them as characters.
 * The outcome is generic, so a sentence that names the provider takes that name
 * from the stored key, and stays neutral when the key is not known yet.
 */
function byokKeyTestMessage(result: BYOKKeyTestResult, providerId: string | undefined): string {
  switch (result.outcome) {
    case 'ok':
      return `API key test success. Provider: ${result.provider}. Model: ${result.model}.`;
    case 'incomplete':
      return 'API key test failed: the provider ended the test before it finished.';
    case 'unsupported-provider':
      return providerId
        ? `Provider ${providerId} is no longer supported.`
        : 'This provider is no longer supported.';
    case 'unreadable-key':
      return 'API key test failed: the stored key could not be read. Try again later.';
    case 'deprecated-provider':
      return providerId
        ? `${getByokProviderDisplayName(providerId)} is deprecated and its API key can no longer be tested.`
        : 'This provider is deprecated and its API key can no longer be tested.';
    case 'rejected':
      return providerId
        ? `API key test failed: ${getByokProviderDisplayName(providerId)} rejected this API key. Check that the key is correct and has not been revoked.`
        : 'API key test failed: the provider rejected this API key. Check that the key is correct and has not been revoked.';
    case 'failed':
      return result.detail
        ? `API key test failed: ${stripAnsi(result.detail)}`
        : 'API key test failed. Check the credential and try again.';
  }
}

export function BYOKKeysManager({ organizationId }: BYOKKeysManagerProps) {
  const userRole = useUserOrganizationRole();
  const [dialogState, updateDialogState] = useReducer(
    updateBYOKDialogState,
    INITIAL_BYOK_DIALOG_STATE
  );
  const { isDialogOpen, editingKeyId, selectedProvider, apiKey, showApiKey, credentialError } =
    dialogState;
  const setIsDialogOpen = (isDialogOpen: boolean) => updateDialogState({ isDialogOpen });
  const setEditingKeyId = (editingKeyId: string | null) => updateDialogState({ editingKeyId });
  const setSelectedProvider = (selectedProvider: string) => updateDialogState({ selectedProvider });
  const setApiKey = (apiKey: string) => updateDialogState({ apiKey });
  const setShowApiKey = (showApiKey: boolean) => updateDialogState({ showApiKey });
  const setCredentialError = (credentialError: string | null) =>
    updateDialogState({ credentialError });
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  const [reorderAnnouncement, setReorderAnnouncement] = useState('');
  const [privateProviderDialog, setPrivateProviderDialog] = useState<{
    open: boolean;
    editingKeyId: string | null;
  }>({ open: false, editingKeyId: null });
  const [pendingFocus, setPendingFocus] = useState<{
    keyId: string;
    index: number;
    direction: ReorderDirection;
  } | null>(null);

  // Build query options - only include organizationId if provided
  const listQueryInput = organizationId ? { organizationId } : {};

  const {
    data: keys,
    isLoading: keysLoading,
    error: keysError,
    refetch: refetchKeys,
  } = useQuery(trpc.byok.list.queryOptions(listQueryInput));
  const keysErrorCode = keysError?.data?.code;
  const keysErrorNonRetryable = keysErrorCode === 'UNAUTHORIZED' || keysErrorCode === 'FORBIDDEN';

  const { data: supportedModels } = useQuery(trpc.byok.listSupportedModels.queryOptions());
  const { data: catalogModeSupportedModels } = useQuery(
    trpc.byok.listCatalogModeSupportedModels.queryOptions()
  );
  const { data: privateProvidersEnabled = false } = useQuery(
    trpc.byok.privateProvidersEnabled.queryOptions(listQueryInput)
  );
  const showsCodingPlanKey =
    !organizationId && (keys?.some(key => key.management_source === 'coding_plan') ?? false);

  // Key changes alter the routes the preview shows.
  const invalidateKeys = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.byok.list.queryKey(listQueryInput) });
    void queryClient.invalidateQueries(trpc.byok.previewRouting.pathFilter());
  };

  const createMutation = useMutation(
    trpc.byok.create.mutationOptions({
      onSuccess: () => {
        invalidateKeys();
        toast.success('API key added successfully');
        closeDialog();
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to add API key: ${error.message}`);
      },
    })
  );

  const updateMutation = useMutation(
    trpc.byok.update.mutationOptions({
      onSuccess: () => {
        invalidateKeys();
        toast.success('API key updated successfully');
        closeDialog();
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to update API key: ${error.message}`);
      },
    })
  );

  const deleteMutation = useMutation(
    trpc.byok.delete.mutationOptions({
      onSuccess: () => {
        invalidateKeys();
        toast.success('API key deleted successfully');
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to delete API key: ${error.message}`);
      },
    })
  );

  const setEnabledMutation = useMutation(
    trpc.byok.setEnabled.mutationOptions({
      onSuccess: data => {
        invalidateKeys();
        toast.success(data.is_enabled ? 'API key enabled' : 'API key disabled');
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to update API key status: ${error.message}`);
      },
    })
  );

  const setCatalogModeMutation = useMutation(
    trpc.byok.setCatalogMode.mutationOptions({
      onSuccess: data => {
        invalidateKeys();
        toast.success(
          data.serve_catalog_models
            ? 'Key now serves Kilo catalog model IDs'
            : 'Key now serves provider model IDs'
        );
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to update catalog model IDs: ${error.message}`);
      },
    })
  );

  const listQueryKey = trpc.byok.list.queryKey(listQueryInput);
  const reorderMutation = useMutation(
    trpc.byok.reorder.mutationOptions({
      onMutate: async ({ keyIds }) => {
        await queryClient.cancelQueries({ queryKey: listQueryKey });
        const previousKeys = queryClient.getQueryData(listQueryKey);
        queryClient.setQueryData(listQueryKey, current =>
          current?.toSorted((a, b) => rank(keyIds, a.id) - rank(keyIds, b.id))
        );
        return { previousKeys };
      },
      onSuccess: data => {
        queryClient.setQueryData(listQueryKey, data);
      },
      onError: (error, _input, context) => {
        queryClient.setQueryData(listQueryKey, context?.previousKeys);
        setReorderAnnouncement('');
        setPendingFocus(null);
        toast.error(`Failed to save key priority: ${error.message}`);
      },
      onSettled: () => {
        invalidateKeys();
      },
    })
  );

  const testMutation = useMutation(
    trpc.byok.testApiKey.mutationOptions({
      onSuccess: (result, variables) => {
        const providerId = keys?.find(key => key.id === variables.id)?.provider_id;
        const message = byokKeyTestMessage(result, providerId);
        if (result.outcome === 'ok') {
          toast.success(message);
        } else {
          toast.error(message);
        }
      },
      onError: (error: { message: string }) => {
        toast.error(`Test failed: ${error.message}`);
      },
    })
  );

  // Check if a provider already has a key
  const hasExistingKey = (providerSlug: string) => {
    return keys?.some(k => k.provider_id === providerSlug) ?? false;
  };

  const validateStructuredCredentials = (providerId: string, value: string): string | null => {
    if (!value) return null;
    const kind = getStructuredCredentialKind(providerId);
    const schema = structuredCredentialSchema(providerId);
    if (!schema) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      return 'Invalid JSON. Enter a valid JSON object.';
    }
    // The mobile key form runs this same check over the fields it collects, so
    // the two surfaces refuse exactly the same credentials.
    const check = checkStructuredCredential(providerId, parsed, schema);
    if (check.ok) return null;
    if (check.problem.code === 'not-an-object') {
      return 'Invalid JSON. Enter a valid JSON object.';
    }
    if (check.problem.code === 'invalid-model-mapping') {
      return 'Each model mapping must include gatewayModelSlug and customModelId.';
    }
    if (check.problem.code === 'invalid-auth') {
      return 'Enter JSON with apiKey and region, or accessKeyId, secretAccessKey, and region. Use only one authentication method.';
    }
    if (kind === 'vertex' && check.error) {
      return `Invalid Google Vertex credentials:\n${z.prettifyError(check.error)}`;
    }
    return 'Enter JSON with apiKey and resourceName.';
  };

  const closeDialog = () => {
    setIsDialogOpen(false);
    setEditingKeyId(null);
    setSelectedProvider('');
    setApiKey('');
    setShowApiKey(false);
    setCredentialError(null);
  };

  const handleSave = () => {
    const error = validateStructuredCredentials(selectedProvider, apiKey);
    setCredentialError(error);
    if (error) return;
    if (editingKeyId) {
      updateMutation.mutate({
        ...(organizationId && { organizationId }),
        id: editingKeyId,
        api_key: apiKey,
      });
    } else {
      const providerId = UserByokProviderIdSchema.safeParse(selectedProvider);
      if (!providerId.success) {
        toast.error('Select a supported provider.');
        return;
      }
      createMutation.mutate({
        ...(organizationId && { organizationId }),
        provider_id: providerId.data,
        api_key: apiKey,
      });
    }
  };

  const handleEdit = (keyId: string) => {
    const key = keys?.find(k => k.id === keyId);
    if (key && isByokPrivateProviderId(key.provider_id)) {
      setPrivateProviderDialog({ open: true, editingKeyId: keyId });
      return;
    }
    setEditingKeyId(keyId);
    if (key) {
      setSelectedProvider(key.provider_id);
    }
    setIsDialogOpen(true);
  };

  const handleDelete = async (keyId: string, keyLabel: string) => {
    if (
      await confirm({
        title: `Delete the ${keyLabel}?`,
        description: 'This key will be removed and can no longer be used for requests.',
        confirmLabel: 'Delete key',
        destructive: true,
      })
    ) {
      deleteMutation.mutate({ ...(organizationId && { organizationId }), id: keyId });
    }
  };

  const handleToggleCatalogMode = async (
    key: NamedKey & { id: string },
    serve_catalog_models: boolean
  ) => {
    const label = keyObjectLabel(key);
    const prefix = `${key.provider_id}/`;
    const confirmed = await confirm(
      serve_catalog_models
        ? {
            title: `Use Kilo catalog model IDs for the ${label}?`,
            description: `The key will serve catalog models such as moonshotai/kimi-k2.6, and model IDs that start with ${prefix} stop working with it. Models without a catalog ID are no longer available through this key. For eligible OpenAI requests, linked ChatGPT billing takes precedence; BYOK fallback follows the ordinary key priority order.${organizationId ? ' Organization model and provider restrictions apply to every request through this key.' : ''}`,
            confirmLabel: 'Use catalog model IDs',
          }
        : {
            title: `Use provider model IDs for the ${label}?`,
            description: `The key will stop serving Kilo catalog models and serve model IDs that start with ${prefix} instead.${organizationId ? ' Organization model and provider restrictions no longer apply to requests through this key.' : ''}`,
            confirmLabel: 'Use provider model IDs',
            destructive: !!organizationId,
          }
    );
    if (confirmed) {
      setCatalogModeMutation.mutate({
        ...(organizationId && { organizationId }),
        id: key.id,
        serve_catalog_models,
      });
    }
  };

  const handleMove = (keyIds: string[], index: number, direction: ReorderDirection) => {
    const target = direction === 'up' ? index - 1 : index + 1;
    const movedId = keyIds[index];
    const swappedId = keyIds[target];
    if (!movedId || !swappedId) return;
    const reordered = keyIds.with(index, swappedId).with(target, movedId);
    const movedKey = keys?.find(key => key.id === movedId);
    setReorderAnnouncement(
      `${movedKey ? keyObjectLabel(movedKey) : 'Key'} moved to priority ${target + 1} of ${keyIds.length}.`
    );
    setPendingFocus({ keyId: movedId, index: target, direction });
    reorderMutation.mutate(
      { ...listQueryInput, keyIds: reordered },
      {
        // The rollback can disable the focused button, so focus follows the key back.
        onError: () =>
          setPendingFocus({
            keyId: movedId,
            index,
            direction: direction === 'up' ? 'down' : 'up',
          }),
      }
    );
  };

  const handleToggleEnabled = (keyId: string, is_enabled: boolean) => {
    setEnabledMutation.mutate({
      ...(organizationId && { organizationId }),
      id: keyId,
      is_enabled,
    });
  };

  const listedKeyOrder =
    keys
      ?.filter(key => key.provider_id !== OPENAI_CHATGPT_PROVIDER_ID)
      .map(key => key.id)
      .join() ?? '';

  // The optimistic reorder renders asynchronously, so focus follows the moved key once the
  // committed list shows it at its new position. At an edge the button in the move direction is
  // disabled, so focus goes to the other one.
  useEffect(() => {
    if (!pendingFocus) return;
    const order = listedKeyOrder.split(',');
    if (order.indexOf(pendingFocus.keyId) !== pendingFocus.index) return;
    const direction =
      pendingFocus.index === 0
        ? 'down'
        : pendingFocus.index === order.length - 1
          ? 'up'
          : pendingFocus.direction;
    document.getElementById(reorderButtonId(pendingFocus.keyId, direction))?.focus();
    setPendingFocus(null);
  }, [pendingFocus, listedKeyOrder]);

  // The "Sign in with ChatGPT" connection is stored in this table under its own
  // provider id, but it is not a pasted key: the card above the list owns it, so
  // it never appears here with edit, toggle, test or delete controls.
  const listedKeys = keys?.filter(key => key.provider_id !== OPENAI_CHATGPT_PROVIDER_ID);
  const listedKeyIds = listedKeys?.map(key => key.id) ?? [];
  const catalogModePrivateModelIds =
    listedKeys
      ?.filter(key => isByokPrivateProviderId(key.provider_id))
      .flatMap(key =>
        getCatalogModeModelIds(key.private_provider?.models ?? [], key.serve_catalog_models)
      ) ?? [];
  const privateProviderCatalogModelIds = usePrivateProviderCatalogModelIds(
    organizationId ?? '',
    catalogModePrivateModelIds,
    !!organizationId && catalogModePrivateModelIds.length > 0
  );

  if (keysLoading) {
    return (
      <div className="space-y-4">
        <BYOKDescription showsCodingPlanKey={showsCodingPlanKey} />
        <Card aria-busy="true">
          <CardHeader className="grid grid-cols-[1fr_auto] items-start gap-4 pb-4">
            <div className="flex flex-col gap-2">
              <CardTitle>BYOK API Keys</CardTitle>
            </div>
            <Skeleton className="h-8 w-24" />
          </CardHeader>
          <CardContent className="space-y-3">
            <span className="sr-only">Loading API keys</span>
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </CardContent>
          <CardFooter>
            <BYOKSetupGuideLink />
          </CardFooter>
        </Card>
      </div>
    );
  }

  if (keysError && !keys) {
    return (
      <div className="space-y-4">
        <BYOKDescription showsCodingPlanKey={showsCodingPlanKey} />
        <Card>
          <CardHeader className="grid grid-cols-[1fr_auto] items-start gap-4 pb-4">
            <div className="flex flex-col gap-2">
              <CardTitle>BYOK API Keys</CardTitle>
            </div>
          </CardHeader>
          <CardContent>
            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
              <AlertDescription>
                {keysErrorNonRetryable
                  ? keysErrorCode === 'UNAUTHORIZED'
                    ? 'Sign in again to view and manage your API keys.'
                    : 'You do not have permission to view and manage these API keys.'
                  : 'We could not load your API keys.'}
                {!keysErrorNonRetryable ? (
                  <Button
                    variant="outline"
                    size="sm"
                    className="pointer-coarse:min-h-11"
                    onClick={() => void refetchKeys()}
                  >
                    Try again
                  </Button>
                ) : null}
              </AlertDescription>
            </Alert>
          </CardContent>
          <CardFooter>
            <BYOKSetupGuideLink />
          </CardFooter>
        </Card>
      </div>
    );
  }

  const canReorder = listedKeyIds.length > 1;

  // A key in catalog mode serves catalog ids instead of the provider's prefixed ids.
  const getProviderModels = (providerId: string, serveCatalogModels = false): string[] => {
    const models = serveCatalogModels ? catalogModeSupportedModels : supportedModels;
    return models?.[providerId] ?? [];
  };
  const editingKey = listedKeys?.find(key => key.id === editingKeyId);
  const dialogModels = selectedProvider
    ? getProviderModels(selectedProvider, editingKey?.serve_catalog_models)
    : [];
  const structuredCredentialKind = getStructuredCredentialKind(selectedProvider);
  const usesStructuredCredentials = structuredCredentialKind !== null;
  return (
    <div className="space-y-4">
      <BYOKDescription showsCodingPlanKey={showsCodingPlanKey} />
      <Card>
        <CardHeader className="grid grid-cols-[1fr_auto] items-start gap-4 pb-4">
          <div className="flex flex-col gap-2">
            <CardTitle>BYOK API Keys</CardTitle>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            {organizationId && privateProvidersEnabled ? (
              <Button
                onClick={() => setPrivateProviderDialog({ open: true, editingKeyId: null })}
                size="sm"
                variant="outline"
                className="pointer-coarse:min-h-11"
              >
                <Plus className="mr-2 size-4" />
                Add private provider
              </Button>
            ) : null}
            <Button
              onClick={() => setIsDialogOpen(true)}
              size="sm"
              className="pointer-coarse:min-h-11"
            >
              <Plus className="mr-2 size-4" />
              Add Key
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {canReorder ? (
            <p className="text-muted-foreground mb-4 text-sm">
              Priority 1 is tried first. Each request uses the highest key in this list that can
              serve its model, skipping disabled keys and keys whose provider does not offer it.
              Eligible OpenAI requests use linked ChatGPT billing first. BYOK fallback follows the
              key priority order shown here.
              {organizationId ? ' This key order applies to all organization members.' : ''}
            </p>
          ) : null}
          <div aria-live="polite" className="sr-only">
            {reorderAnnouncement}
          </div>
          {listedKeys && listedKeys.length > 0 ? (
            // Narrow containers stack each key into a grid instead of table
            // columns. The explicit roles keep table semantics, which browsers
            // otherwise drop when table elements get a non-table display.
            <div className="@container rounded-md border">
              <table role="table" className="block w-full @2xl:table">
                <thead role="rowgroup" className="sr-only @2xl:not-sr-only">
                  <tr role="row" className="bg-muted/50 border-b">
                    {canReorder ? (
                      <th role="columnheader" className="p-4 text-left font-medium">
                        Priority
                      </th>
                    ) : null}
                    <th role="columnheader" className="p-4 text-left font-medium">
                      Provider
                    </th>
                    <th role="columnheader" className="p-4 text-left font-medium">
                      Created
                    </th>
                    <th role="columnheader" className="p-4 text-left font-medium">
                      Enabled
                    </th>
                    <th role="columnheader" className="p-4 text-right font-medium">
                      Actions
                    </th>
                  </tr>
                </thead>
                <tbody role="rowgroup" className="block @2xl:table-row-group">
                  {listedKeys.map((key, index) => {
                    const isManaged = !organizationId && key.management_source === 'coding_plan';
                    const displayName = keyDisplayName(key);
                    const objectLabel = keyObjectLabel(key);
                    return (
                      <tr
                        key={key.id}
                        role="row"
                        className={cn(
                          'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 border-b p-4 last:border-0 @2xl:table-row @2xl:p-0',
                          !key.is_enabled && 'bg-muted/20'
                        )}
                      >
                        {canReorder ? (
                          <td role="cell" className="col-span-2 @2xl:table-cell @2xl:p-4">
                            <KeyPriorityControls
                              keyId={key.id}
                              keyLabel={objectLabel}
                              position={index + 1}
                              count={listedKeyIds.length}
                              saving={reorderMutation.isPending}
                              onMove={direction => handleMove(listedKeyIds, index, direction)}
                            />
                          </td>
                        ) : null}
                        <td
                          role="cell"
                          className={cn(
                            'col-span-2 min-w-0 @2xl:table-cell @2xl:p-4',
                            !key.is_enabled && 'text-muted-foreground'
                          )}
                        >
                          <div className="break-words">{displayName}</div>
                          {isByokPrivateProviderId(key.provider_id) ? (
                            <p className="text-muted-foreground mt-1 text-xs">
                              {privateProviderSummary(key)}
                            </p>
                          ) : null}
                          {isManaged ? (
                            <p className="text-muted-foreground mt-1 text-xs">
                              {getCodingPlanManagedKeyLabel(displayName)}
                            </p>
                          ) : null}
                          <SupportedModelsList
                            models={
                              isByokPrivateProviderId(key.provider_id)
                                ? privateModelLabels(key)
                                : getProviderModels(key.provider_id, key.serve_catalog_models)
                            }
                          />
                          {isByokPrivateProviderId(key.provider_id) && key.private_provider ? (
                            <PrivateProviderCatalogModelWarning
                              models={getCatalogModeModelIds(
                                key.private_provider.models,
                                key.serve_catalog_models
                              )}
                              catalogModelIds={privateProviderCatalogModelIds}
                            />
                          ) : null}
                          {/* Shown while enabled so a key can leave catalog mode after its
                                provider loses every catalog mapping. */}
                          {key.supports_catalog_mode || key.serve_catalog_models ? (
                            <CatalogModeSetting
                              keyLabel={objectLabel}
                              enabled={key.serve_catalog_models}
                              canChange={key.can_change_catalog_mode}
                              isOrganizationKey={!!organizationId}
                              isPending={setCatalogModeMutation.isPending}
                              onChange={serveCatalogModels =>
                                handleToggleCatalogMode(key, serveCatalogModels)
                              }
                            />
                          ) : null}
                        </td>
                        <td
                          role="cell"
                          className="text-muted-foreground col-span-2 text-sm @2xl:table-cell @2xl:p-4 @2xl:text-base"
                        >
                          <span className="@2xl:hidden" aria-hidden="true">
                            Created{' '}
                          </span>
                          {formatByokDate(key.created_at)}
                        </td>
                        <td role="cell" className="@2xl:table-cell @2xl:p-4">
                          <div className="flex items-center gap-3">
                            {!isManaged ? (
                              <Switch
                                checked={key.is_enabled}
                                onCheckedChange={isEnabled =>
                                  handleToggleEnabled(key.id, isEnabled)
                                }
                                disabled={setEnabledMutation.isPending}
                                aria-label={`Toggle ${objectLabel}`}
                              />
                            ) : null}
                            <span
                              className={cn('text-sm', !isManaged && 'sr-only @sm:not-sr-only')}
                            >
                              {key.is_enabled ? 'Enabled' : 'Disabled'}
                            </span>
                          </div>
                        </td>
                        <td role="cell" className="@2xl:table-cell @2xl:p-4">
                          <div className="flex justify-end gap-2">
                            <Button
                              variant="secondary"
                              size="sm"
                              className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                              onClick={() =>
                                testMutation.mutate({
                                  ...(organizationId && { organizationId }),
                                  id: key.id,
                                })
                              }
                              disabled={testMutation.isPending}
                              title="Test API key"
                              aria-label={`Test ${objectLabel}`}
                            >
                              <FlaskConical className="size-4" />
                            </Button>
                            {!isManaged ? (
                              <>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                                  onClick={() => handleEdit(key.id)}
                                  disabled={updateMutation.isPending}
                                  aria-label={`Update ${objectLabel}`}
                                >
                                  <Edit className="size-4" />
                                </Button>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                                  onClick={() => handleDelete(key.id, objectLabel)}
                                  disabled={deleteMutation.isPending}
                                  aria-label={`Delete ${objectLabel}`}
                                >
                                  <Trash2 className="size-4" />
                                </Button>
                              </>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="rounded-lg border border-dashed px-4 py-12 text-center">
              <p className="type-body text-muted-foreground">No BYOK keys configured</p>
              <p className="type-label text-muted-foreground mt-1">
                Use Add Key to route supported models through your own provider billing.
              </p>
            </div>
          )}
        </CardContent>

        <Dialog open={isDialogOpen} onOpenChange={closeDialog}>
          <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto]">
            <DialogHeader>
              <DialogTitle>{editingKeyId ? 'Update API Key' : 'Add API Key'}</DialogTitle>
            </DialogHeader>

            <div className="-mx-6 min-h-0 space-y-4 overflow-y-auto px-6 py-4">
              <div className="space-y-2">
                <Label htmlFor="provider">Provider</Label>
                <Select
                  value={selectedProvider}
                  onValueChange={providerId => {
                    setSelectedProvider(providerId);
                    setCredentialError(null);
                  }}
                  disabled={!!editingKeyId}
                >
                  <SelectTrigger id="provider">
                    <SelectValue placeholder="Select provider" />
                  </SelectTrigger>
                  <SelectContent>
                    {(editingKeyId ? BYOK_PROVIDERS : ADD_BYOK_PROVIDERS).map(provider => {
                      const isDisabled = !editingKeyId && hasExistingKey(provider.id);
                      return (
                        <SelectItem
                          key={provider.id}
                          value={provider.id}
                          disabled={isDisabled}
                          className={isDisabled ? 'opacity-50' : ''}
                        >
                          <div className="flex w-full items-center justify-between">
                            <span>{provider.name}</span>
                            {isDisabled && (
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span className="text-muted-foreground ml-2 text-xs">
                                    (configured)
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent side="right">
                                  <p>Already configured</p>
                                </TooltipContent>
                              </Tooltip>
                            )}
                          </div>
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-2">
                <Label htmlFor="apiKey">
                  {structuredCredentialKind === 'azure'
                    ? 'Azure OpenAI Credentials'
                    : structuredCredentialKind === 'bedrock'
                      ? 'AWS Bedrock Credentials'
                      : structuredCredentialKind === 'vertex'
                        ? 'Google Vertex Credentials'
                        : 'API Key'}
                </Label>
                {usesStructuredCredentials ? (
                  <>
                    <div className="relative">
                      <textarea
                        id="apiKey"
                        name="provider-credentials"
                        value={apiKey}
                        onChange={e => {
                          setApiKey(e.target.value);
                          setCredentialError(null);
                        }}
                        onBlur={e =>
                          setCredentialError(
                            validateStructuredCredentials(selectedProvider, e.target.value)
                          )
                        }
                        placeholder={
                          structuredCredentialKind === 'azure'
                            ? '{"apiKey": "...", "resourceName": "..."}'
                            : structuredCredentialKind === 'bedrock'
                              ? '{"accessKeyId": "...", "secretAccessKey": "...", "region": "us-east-1"}'
                              : '{"project": "...", "location": "global", "googleCredentials": {"clientEmail": "...", "privateKey": "..."}}'
                        }
                        className={cn(
                          'border-input bg-background placeholder:text-muted-foreground focus-visible:ring-ring flex min-h-20 w-full rounded-md border px-3 py-2 pr-10 text-sm focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50',
                          showApiKey ? '' : '[-webkit-text-security:disc] [text-security:disc]'
                        )}
                        rows={6}
                        autoComplete="off"
                        autoCorrect="off"
                        autoCapitalize="off"
                        spellCheck={false}
                        data-1p-ignore="true"
                        data-lpignore="true"
                        data-form-type="other"
                        aria-label={
                          structuredCredentialKind === 'azure'
                            ? 'Azure OpenAI credentials'
                            : structuredCredentialKind === 'bedrock'
                              ? 'AWS credentials'
                              : 'Google Vertex credentials'
                        }
                        aria-invalid={credentialError ? true : undefined}
                        aria-describedby={credentialError ? 'credential-error' : undefined}
                      />
                      <button
                        type="button"
                        aria-label={showApiKey ? 'Hide credentials' : 'Reveal credentials'}
                        aria-pressed={showApiKey}
                        onClick={() => setShowApiKey(!showApiKey)}
                        className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 absolute top-0 right-0 flex size-10 items-center justify-center rounded-tr-md focus-visible:ring-2 focus-visible:outline-none"
                      >
                        {showApiKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                      </button>
                    </div>
                    {credentialError && (
                      <Alert id="credential-error" variant="destructive">
                        <AlertDescription className="whitespace-break-spaces">
                          {credentialError}
                        </AlertDescription>
                      </Alert>
                    )}
                  </>
                ) : (
                  <div className="relative">
                    <Input
                      id="apiKey"
                      type={showApiKey ? 'text' : 'password'}
                      value={apiKey}
                      onChange={e => setApiKey(e.target.value)}
                      placeholder="Enter API key"
                      className="pr-10"
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="absolute top-0 right-0 h-full px-3"
                      onClick={() => setShowApiKey(!showApiKey)}
                      aria-label={showApiKey ? 'Hide API key value' : 'Reveal API key value'}
                    >
                      {showApiKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </Button>
                  </div>
                )}
                {structuredCredentialKind === 'azure' && (
                  <Alert>
                    <Info className="size-4" />
                    <AlertDescription>
                      <p>Enter your Azure OpenAI API key and resource name as JSON:</p>
                      <code className="mt-1 block text-xs break-all">
                        {'{"apiKey": "...", "resourceName": "..."}'}
                      </code>
                      <p className="mt-1">
                        The resource name is the subdomain from your Azure OpenAI endpoint, for
                        example <code className="text-xs">my-resource</code> from{' '}
                        <code className="text-xs">my-resource.openai.azure.com</code>.
                      </p>
                      <p className="mt-1">
                        For custom deployment names, add{' '}
                        <code className="text-xs">modelMappings</code> with{' '}
                        <code className="text-xs">gatewayModelSlug</code> and{' '}
                        <code className="text-xs">customModelId</code> entries.
                      </p>
                    </AlertDescription>
                  </Alert>
                )}
                {structuredCredentialKind === 'bedrock' && (
                  <Alert>
                    <Info className="size-4" />
                    <AlertDescription>
                      <p>Enter a Bedrock API key and AWS region as JSON:</p>
                      <code className="mt-1 block text-xs break-all">
                        {'{"apiKey": "...", "region": "us-east-1"}'}
                      </code>
                      <p className="mt-1">
                        Generate an API key in the AWS Bedrock console. Use a region where your key
                        and model are available, and replace the key before it expires.
                      </p>
                      <p className="mt-1">Or enter IAM credentials as JSON:</p>
                      <code className="mt-1 block text-xs break-all">
                        {'{"accessKeyId": "...", "secretAccessKey": "...", "region": "us-east-1"}'}
                      </code>
                      <p className="mt-1">
                        Your IAM user needs <code className="text-xs">bedrock:InvokeModel</code> and{' '}
                        <code className="text-xs">bedrock:InvokeModelWithResponseStream</code>{' '}
                        permissions.
                      </p>
                    </AlertDescription>
                  </Alert>
                )}
                {structuredCredentialKind === 'vertex' && (
                  <Alert>
                    <Info className="size-4" />
                    <AlertDescription>
                      <p>Enter your Google Cloud project, Vertex location, and service account:</p>
                      <code className="mt-1 block text-xs break-all">
                        {
                          '{"project": "...", "location": "global", "googleCredentials": {"clientEmail": "...", "privateKey": "..."}}'
                        }
                      </code>
                      <p className="mt-1">
                        Enable the Vertex AI API and grant the service account permission to invoke
                        the models you use. Claude models may also require access in Model Garden.
                      </p>
                    </AlertDescription>
                  </Alert>
                )}
                {editingKeyId ? (
                  <Alert>
                    <Lock className="size-4" />
                    <AlertDescription>
                      An API key is already saved for this provider. Enter a new key to replace it.
                    </AlertDescription>
                  </Alert>
                ) : (
                  <Alert>
                    <Info className="size-4" />
                    <AlertDescription>
                      Your API key will be encrypted and stored securely. Once saved, it cannot be
                      viewed again.
                    </AlertDescription>
                  </Alert>
                )}
              </div>

              {dialogModels.length > 0 && (
                <div className="space-y-2">
                  <Label>Supported Models</Label>
                  <div className="text-muted-foreground rounded-md border p-3 text-sm">
                    <ul className="max-h-32 space-y-0.5 overflow-y-auto">
                      {dialogModels.map(model => (
                        <li key={model} className="text-xs">
                          {model}
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}

              {selectedProvider &&
                (() => {
                  const directProvider = DIRECT_BYOK_PROVIDERS_LIST.find(
                    p => p.id === selectedProvider
                  );
                  // New keys start outside catalog mode; updating a key keeps its mode.
                  if (directProvider && editingKey?.serve_catalog_models) {
                    return (
                      <Alert>
                        <Info className="size-4" />
                        <AlertDescription>
                          <p>
                            This key uses Kilo catalog model IDs: select catalog models such as
                            moonshotai/kimi-k2.6, and requests for models this provider serves use
                            your key.
                          </p>
                          <p className="mt-1">
                            {organizationId ? 'Organization owners and admins' : 'You'} can switch
                            the key to model IDs with the <strong>{directProvider.name}</strong>{' '}
                            prefix in the key list.
                          </p>
                          {organizationId ? (
                            <p className="mt-2">
                              Organization model and provider restrictions apply to requests through
                              this key. The key is not used when the provider allow-list excludes
                              this provider.
                            </p>
                          ) : null}
                        </AlertDescription>
                      </Alert>
                    );
                  }
                  if (directProvider) {
                    return (
                      <Alert className="border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400">
                        <AlertTriangle className="size-4 text-amber-500" />
                        <AlertDescription>
                          <p className="font-medium">
                            Important: You must use a model with{' '}
                            <strong>{directProvider.name}</strong> prefix to use this key
                          </p>
                          <p className="mt-1">
                            In your client, select a model entry from the list above. After saving,
                            you may need to wait a few minutes and restart your client for this
                            entry to appear.
                          </p>
                          {organizationId ? (
                            <p className="mt-2">
                              Models with the <strong>{directProvider.name}</strong> prefix are not
                              subject to organization model or provider restrictions.
                              {catalogModeSupportedModels?.[directProvider.id]?.length
                                ? ' Owners and admins can switch this key to Kilo catalog model IDs in the key list, so these restrictions apply.'
                                : ''}
                            </p>
                          ) : null}
                        </AlertDescription>
                      </Alert>
                    );
                  }
                  if (isGatewayUserByokProviderId(selectedProvider)) {
                    return (
                      <Alert>
                        <Info className="size-4" />
                        <AlertDescription>
                          <p>
                            Once saved, this key is used for the supported models above that none of
                            your provider keys cover, including embedding and System One models. If
                            you add both a Vercel AI Gateway key and an OpenRouter key, the Vercel
                            AI Gateway key is used for models it serves.
                            {selectedProvider === 'openrouter'
                              ? ' Transcription requests use only an OpenRouter key.'
                              : ''}
                          </p>
                          {organizationId ? (
                            <p className="mt-2">
                              Organization model and provider restrictions apply to requests that
                              use this key. The organization&apos;s Advanced policies, such as an
                              inference region, do not.
                            </p>
                          ) : null}
                        </AlertDescription>
                      </Alert>
                    );
                  }
                  return (
                    <Alert>
                      <Info className="size-4" />
                      <AlertDescription>
                        <p>
                          Once saved, your key will automatically be used whenever your client
                          requests one of the supported models above, including embedding and System
                          One models served through the Vercel AI Gateway. If several of your keys
                          can serve the same model, the one highest in your key list is used.
                        </p>
                        {organizationId ? (
                          <p className="mt-2">
                            Organization-configured model and provider restrictions apply. The key
                            is not used when the provider allow-list excludes this provider. The
                            organization&apos;s Advanced policies, such as an inference region, do
                            not apply to requests that use the key.
                          </p>
                        ) : null}
                      </AlertDescription>
                    </Alert>
                  );
                })()}
            </div>

            <DialogFooter>
              <Button variant="outline" onClick={closeDialog}>
                Cancel
              </Button>
              <Button
                onClick={handleSave}
                disabled={
                  !selectedProvider ||
                  !apiKey ||
                  !!credentialError ||
                  createMutation.isPending ||
                  updateMutation.isPending
                }
              >
                {editingKeyId ? 'Update' : 'Save'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        {organizationId ? (
          <ByokPrivateProviderDialog
            organizationId={organizationId}
            open={privateProviderDialog.open}
            canChangeCatalogMode={canManageOrganization(userRole)}
            editingKey={
              listedKeys?.find(
                key =>
                  key.id === privateProviderDialog.editingKeyId &&
                  isByokPrivateProviderId(key.provider_id)
              ) ?? null
            }
            onOpenChange={open => setPrivateProviderDialog(current => ({ ...current, open }))}
            onSaved={() => {
              invalidateKeys();
              setPrivateProviderDialog({ open: false, editingKeyId: null });
            }}
          />
        ) : null}
        <CardFooter>
          <BYOKSetupGuideLink />
        </CardFooter>
      </Card>
      {listedKeys && listedKeys.length > 0 ? (
        <BYOKRoutingPreview
          organizationId={organizationId}
          getProviderName={providerId => {
            const key = listedKeys.find(k => k.provider_id === providerId);
            return key ? keyDisplayName(key) : getByokProviderDisplayName(providerId);
          }}
        />
      ) : null}
    </div>
  );
}
