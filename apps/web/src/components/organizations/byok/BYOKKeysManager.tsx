'use client';

import { useEffect, useMemo, useReducer, useState } from 'react';
import { useTRPC } from '@/lib/trpc/utils';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/components/Button';
import { useConfirm } from '@/components/ui/confirm';
import { Switch } from '@/components/ui/switch';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Skeleton } from '@/components/ui/skeleton';
import { Trash2, Edit, Plus, AlertTriangle, ArrowUp, ArrowDown } from 'lucide-react';
import { toast } from 'sonner';
import { UserByokProviderIdSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import { isLikelySubscription } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { getCodingPlanManagedKeyLabel } from '@/components/subscriptions/coding-plans/coding-plan-provider';
import { BYOKRoutingPreview } from '@/components/organizations/byok/BYOKRoutingPreview';
import { formatByokDate } from '@/lib/byok/format-date';
import { getByokProviderDisplayName } from '@/lib/byok/provider-names';
import {
  getCatalogModeModelIds,
  isPrivateModelInCatalogMode,
} from '@/lib/byok/private-provider-form';
import { PRIVATE_PROVIDER_TYPE_SPECS } from '@/lib/byok/private-provider-kind';
import type { BYOKApiKeyResponse, ByokModel } from '@/lib/byok/types';
import { byokCardContentClass, byokCardHeaderClass } from './ByokConnections';
import { ByokKeyDialog } from './ByokKeyDialog';
import { KeyModelsDialog } from './ByokModels';
import { StoredKeyTestDialog, type ModelListState } from './ByokKeyTest';
import { isByokPrivateProviderId } from '@kilocode/db/schema-types';
import { cn } from '@/lib/utils';
import {
  usePrivateProviderCatalogModelIds,
  type PrivateProviderCatalogModelIds,
} from './usePrivateProviderCatalogModelIds';
import { canManageOrganization } from '@kilocode/app-shared/organizations';
import { useUserOrganizationRole } from '../OrganizationContext';
import { ByokPrivateProviderDialog } from './ByokPrivateProviderDialog';
import { getByokModelDetailsQueryGate } from './byok-model-details-queries';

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

function privateModels(key: BYOKApiKeyResponse): ByokModel[] {
  return (key.private_provider?.models ?? []).map(model => {
    const id = isPrivateModelInCatalogMode(model, key.serve_catalog_models)
      ? model.id
      : `${key.provider_id}/${model.id}`;
    return {
      id,
      name: model.name ?? id,
      costTracking: !!model.pricing,
    };
  });
}

/** The models of a private provider under the ids its key test takes. The first one is the default. */
function privateTestModels(key: BYOKApiKeyResponse): ByokModel[] {
  return (key.private_provider?.models ?? []).map((model, index) => ({
    id: model.id,
    name: model.name ?? model.id,
    costTracking: !!model.pricing,
    keyTest: index === 0 ? 'default' : 'supported',
  }));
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
    <div className="type-body text-muted-foreground space-y-2">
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
};

const INITIAL_BYOK_DIALOG_STATE: BYOKDialogState = {
  isDialogOpen: false,
  editingKeyId: null,
};

const EMPTY_MODELS: ByokModel[] = [];

function updateBYOKDialogState(state: BYOKDialogState, update: Partial<BYOKDialogState>) {
  return { ...state, ...update };
}

export function BYOKKeysManager({ organizationId }: BYOKKeysManagerProps) {
  const userRole = useUserOrganizationRole();
  const [dialogState, updateDialogState] = useReducer(
    updateBYOKDialogState,
    INITIAL_BYOK_DIALOG_STATE
  );
  const { isDialogOpen, editingKeyId } = dialogState;
  const setIsDialogOpen = (isDialogOpen: boolean) => updateDialogState({ isDialogOpen });
  const setEditingKeyId = (editingKeyId: string | null) => updateDialogState({ editingKeyId });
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

  const editingKey = keys?.find(key => key.id === editingKeyId);
  const canChooseCatalogMode = !organizationId || canManageOrganization(userRole);
  const listedModelDetailsKeys = keys?.filter(
    key =>
      key.provider_id !== OPENAI_CHATGPT_PROVIDER_ID &&
      !isByokPrivateProviderId(key.provider_id) &&
      UserByokProviderIdSchema.safeParse(key.provider_id).success
  );
  const listedKeysUseProviderModels =
    listedModelDetailsKeys?.some(key => !key.serve_catalog_models) ?? false;
  const listedKeysUseCatalogModels =
    listedModelDetailsKeys?.some(key => key.serve_catalog_models) ?? false;

  const listedKeysGateInput = {
    hasProviderModeListedKey: listedKeysUseProviderModels,
    hasCatalogModeListedKey: listedKeysUseCatalogModels,
    hasOrganization: Boolean(organizationId),
    canChooseCatalogMode,
    isDialogOpen: false,
    editingKeyId: null,
    editingKey: null,
    selectedProvider: '',
    isAddingDirectProvider: false,
    catalogModeSupportedModels: undefined,
    catalogModeChoice: null,
  };
  const {
    data: catalogModeSupportedModels,
    isError: catalogModeModelsFailed,
    refetch: refetchCatalogModeModels,
  } = useQuery({
    ...trpc.byok.listModelDetails.queryOptions({ catalogMode: true }),
    enabled: getByokModelDetailsQueryGate(listedKeysGateInput).catalogModelsEnabled,
  });
  const {
    providerModelsEnabled: hasProviderModelsGate,
    privateProvidersEnabled: hasPrivateProvidersGate,
  } = getByokModelDetailsQueryGate({
    ...listedKeysGateInput,
    catalogModeSupportedModels,
  });

  const {
    data: supportedModels,
    isError: supportedModelsFailed,
    refetch: refetchSupportedModels,
  } = useQuery({
    ...trpc.byok.listModelDetails.queryOptions({ catalogMode: false }),
    enabled: hasProviderModelsGate,
  });
  const { data: privateProvidersEnabled = false } = useQuery({
    ...trpc.byok.privateProvidersEnabled.queryOptions(listQueryInput),
    enabled: hasPrivateProvidersGate,
  });
  const showsCodingPlanKey =
    !organizationId && (keys?.some(key => key.management_source === 'coding_plan') ?? false);

  // Key changes alter the routes the preview shows and the models the selector lists.
  const invalidateKeys = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.byok.list.queryKey(listQueryInput) });
    void queryClient.invalidateQueries(trpc.byok.previewRouting.pathFilter());
    void queryClient.invalidateQueries({ queryKey: trpc.models.selectorList.pathKey() });
  };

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

  const closeDialog = () => {
    setIsDialogOpen(false);
    setEditingKeyId(null);
  };

  // A key in catalog mode serves catalog ids instead of the provider's prefixed ids.
  const getProviderModels = (providerId: string, serveCatalogModels = false): ByokModel[] => {
    const models = serveCatalogModels ? catalogModeSupportedModels : supportedModels;
    return models?.[providerId] ?? EMPTY_MODELS;
  };
  const modelListState = (serveCatalogModels: boolean): ModelListState => {
    if (serveCatalogModels ? catalogModeSupportedModels : supportedModels) return 'ready';
    const failed = serveCatalogModels ? catalogModeModelsFailed : supportedModelsFailed;
    return failed ? 'failed' : 'loading';
  };
  const retryModels = (serveCatalogModels: boolean) =>
    void (serveCatalogModels ? refetchCatalogModeModels() : refetchSupportedModels());

  const handleEdit = (keyId: string) => {
    const key = keys?.find(k => k.id === keyId);
    if (key && isByokPrivateProviderId(key.provider_id)) {
      setPrivateProviderDialog({ open: true, editingKeyId: keyId });
      return;
    }
    setEditingKeyId(keyId);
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
  const catalogModePrivateModelIds = useMemo(
    () =>
      keys
        ?.filter(key => key.provider_id !== OPENAI_CHATGPT_PROVIDER_ID)
        .filter(key => isByokPrivateProviderId(key.provider_id))
        .flatMap(key =>
          getCatalogModeModelIds(key.private_provider?.models ?? [], key.serve_catalog_models)
        ) ?? [],
    [keys]
  );
  const privateProviderCatalogModelIds = usePrivateProviderCatalogModelIds(
    organizationId ?? '',
    catalogModePrivateModelIds,
    !!organizationId && catalogModePrivateModelIds.length > 0
  );

  if (keysLoading) {
    return (
      <div className="space-y-3">
        <BYOKDescription showsCodingPlanKey={showsCodingPlanKey} />
        <Card aria-busy="true">
          <CardHeader className={byokCardHeaderClass}>
            <div className="flex flex-col gap-2">
              <CardTitle>BYOK API Keys</CardTitle>
            </div>
            <Skeleton className="h-8 w-24" />
          </CardHeader>
          <CardContent className={cn(byokCardContentClass, 'space-y-3')}>
            <span className="sr-only">Loading API keys</span>
            <Skeleton className="h-6 w-48" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </CardContent>
          <CardFooter className={byokCardContentClass}>
            <BYOKSetupGuideLink />
          </CardFooter>
        </Card>
      </div>
    );
  }

  if (keysError && !keys) {
    return (
      <div className="space-y-3">
        <BYOKDescription showsCodingPlanKey={showsCodingPlanKey} />
        <Card>
          <CardHeader className={byokCardHeaderClass}>
            <div className="flex flex-col gap-2">
              <CardTitle>BYOK API Keys</CardTitle>
            </div>
          </CardHeader>
          <CardContent className={byokCardContentClass}>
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
          <CardFooter className={byokCardContentClass}>
            <BYOKSetupGuideLink />
          </CardFooter>
        </Card>
      </div>
    );
  }

  const canReorder = listedKeyIds.length > 1;

  return (
    <div className="space-y-3">
      <BYOKDescription showsCodingPlanKey={showsCodingPlanKey} />
      <Card>
        <CardHeader className={byokCardHeaderClass}>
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
        <CardContent className={byokCardContentClass}>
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
                    const isPrivateProvider = isByokPrivateProviderId(key.provider_id);
                    const isSupported = UserByokProviderIdSchema.safeParse(key.provider_id).success;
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
                          <KeyModelsDialog
                            provider={displayName}
                            subscription={isLikelySubscription(key.provider_id, isManaged)}
                            models={
                              isByokPrivateProviderId(key.provider_id)
                                ? privateModels(key)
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
                            <StoredKeyTestDialog
                              organizationId={organizationId}
                              keyId={key.id}
                              keyLabel={objectLabel}
                              providerId={key.provider_id}
                              models={
                                isPrivateProvider
                                  ? privateTestModels(key)
                                  : getProviderModels(key.provider_id, key.serve_catalog_models)
                              }
                              modelsState={
                                isPrivateProvider || !isSupported
                                  ? 'ready'
                                  : modelListState(key.serve_catalog_models)
                              }
                              onRetryModels={() => retryModels(key.serve_catalog_models)}
                              emptyText={
                                !isSupported
                                  ? 'This provider is no longer supported, so its key cannot be tested.'
                                  : isPrivateProvider && !key.private_provider
                                    ? 'The configuration of this private provider is not available, so its key cannot be tested.'
                                    : 'No models are available to test this key with.'
                              }
                            />
                            {!isManaged ? (
                              <>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                                  onClick={() => handleEdit(key.id)}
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
            <div className="rounded-lg border border-dashed px-4 py-6 text-center">
              <p className="type-body text-muted-foreground">No BYOK keys configured</p>
              <p className="type-label text-muted-foreground mt-1">
                Use Add Key to route supported models through your own provider billing.
              </p>
            </div>
          )}
        </CardContent>

        {isDialogOpen ? (
          <ByokKeyDialog
            key={editingKeyId ?? 'new'}
            organizationId={organizationId}
            editingKeyId={editingKeyId}
            editingKey={editingKey}
            keys={keys}
            canChooseCatalogMode={canChooseCatalogMode}
            hasCatalogModeListedKey={listedKeysUseCatalogModels}
            hasProviderModeListedKey={listedKeysUseProviderModels}
            onClose={closeDialog}
          />
        ) : null}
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
        <CardFooter className={byokCardContentClass}>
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
