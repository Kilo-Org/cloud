'use client';

import { useReducer } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTRPC } from '@/lib/trpc/utils';
import { Button } from '@/components/Button';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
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
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { Eye, EyeOff, FlaskConical, AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { UserByokProviderIdSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  checkStructuredCredential,
  getStructuredCredentialKind,
  structuredCredentialSchema,
} from '@kilocode/app-shared/byok-credentials';
import { isLikelySubscription } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import { DIRECT_BYOK_PROVIDERS_LIST, BYOK_PROVIDERS } from '@/lib/byok/provider-names';
import type { BYOKApiKeyResponse, ByokModel } from '@/lib/byok/types';
import { ByokKeyNotes } from './ByokKeyNotes';
import { ByokModelsTable } from './ByokModels';
import {
  MissingModels,
  selectTestModel,
  showKeyTestError,
  showKeyTestResult,
  TestModelPicker,
  type ModelListState,
} from './ByokKeyTest';
import { cn } from '@/lib/utils';
import * as z from 'zod';
import { getByokModelDetailsQueryGate } from './byok-model-details-queries';

const EMPTY_MODELS: ByokModel[] = [];

type ByokKeyDialogFormState = {
  selectedProvider: string;
  apiKey: string;
  showApiKey: boolean;
  credentialError: string | null;
  /** The chosen catalog mode of a new key, or null while the form's default applies. */
  catalogModeChoice: boolean | null;
  /** The chosen test model, or null while the provider's default applies. */
  testModelChoice: string | null;
};

function initialFormState(editingKey: BYOKApiKeyResponse | undefined): ByokKeyDialogFormState {
  return {
    selectedProvider: editingKey?.provider_id ?? '',
    apiKey: '',
    showApiKey: false,
    credentialError: null,
    catalogModeChoice: null,
    testModelChoice: null,
  };
}

function updateFormState(
  state: ByokKeyDialogFormState,
  update: Partial<ByokKeyDialogFormState>
): ByokKeyDialogFormState {
  return { ...state, ...update };
}

type ByokKeyDialogProps = {
  organizationId?: string;
  editingKeyId: string | null;
  editingKey: BYOKApiKeyResponse | undefined;
  keys: BYOKApiKeyResponse[] | undefined;
  canChooseCatalogMode: boolean;
  /** Listed keys already keep the catalog-model query alive in the manager. */
  hasCatalogModeListedKey: boolean;
  /** Listed keys already keep the provider-model query alive in the manager. */
  hasProviderModeListedKey: boolean;
  onClose: () => void;
};

export function ByokKeyDialog({
  organizationId,
  editingKeyId,
  editingKey,
  keys,
  canChooseCatalogMode,
  hasCatalogModeListedKey,
  hasProviderModeListedKey,
  onClose,
}: ByokKeyDialogProps) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const [formState, updateFormStateValue] = useReducer(
    updateFormState,
    editingKey,
    initialFormState
  );
  const {
    selectedProvider,
    apiKey,
    showApiKey,
    credentialError,
    catalogModeChoice,
    testModelChoice,
  } = formState;
  const updateForm = (update: Partial<ByokKeyDialogFormState>) => updateFormStateValue(update);

  const listQueryInput = organizationId ? { organizationId } : {};
  const isAddingDirectProvider =
    !editingKeyId && DIRECT_BYOK_PROVIDERS_LIST.some(provider => provider.id === selectedProvider);

  const {
    data: catalogModeSupportedModels,
    isError: catalogModeModelsFailed,
    refetch: refetchCatalogModeModels,
  } = useQuery({
    ...trpc.byok.listModelDetails.queryOptions({ catalogMode: true }),
    enabled: getByokModelDetailsQueryGate({
      hasProviderModeListedKey,
      hasCatalogModeListedKey,
      hasOrganization: Boolean(organizationId),
      canChooseCatalogMode,
      isDialogOpen: true,
      editingKeyId,
      editingKey,
      selectedProvider,
      isAddingDirectProvider,
      catalogModeSupportedModels: undefined,
      catalogModeChoice,
    }).catalogModelsEnabled,
    // The manager already observes this catalog for listed keys, so mounting the dialog must not
    // refetch the same cache entry just because its observer is new.
    refetchOnMount: hasCatalogModeListedKey ? false : undefined,
    retryOnMount: hasCatalogModeListedKey ? false : undefined,
  });
  const { catalogModeOffered, dialogCatalogMode, catalogModeUnknown, providerModelsEnabled } =
    getByokModelDetailsQueryGate({
      hasProviderModeListedKey,
      hasCatalogModeListedKey,
      hasOrganization: Boolean(organizationId),
      canChooseCatalogMode,
      isDialogOpen: true,
      editingKeyId,
      editingKey,
      selectedProvider,
      isAddingDirectProvider,
      catalogModeSupportedModels,
      catalogModeChoice,
    });

  const {
    data: supportedModels,
    isError: supportedModelsFailed,
    refetch: refetchSupportedModels,
  } = useQuery({
    ...trpc.byok.listModelDetails.queryOptions({ catalogMode: false }),
    enabled: providerModelsEnabled,
    refetchOnMount: hasProviderModeListedKey ? false : undefined,
    retryOnMount: hasProviderModeListedKey ? false : undefined,
  });

  const invalidateKeys = () => {
    void queryClient.invalidateQueries({ queryKey: trpc.byok.list.queryKey(listQueryInput) });
    void queryClient.invalidateQueries(trpc.byok.previewRouting.pathFilter());
  };

  const createMutation = useMutation(
    trpc.byok.create.mutationOptions({
      onSuccess: () => {
        invalidateKeys();
        toast.success('API key added successfully');
        onClose();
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
        onClose();
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to update API key: ${error.message}`);
      },
    })
  );

  const testUnsavedMutation = useMutation(trpc.byok.testUnsavedApiKey.mutationOptions());

  const changeApiKey = (apiKey: string) => {
    updateForm({ apiKey, credentialError: null });
    // Drops the result of a test of the previous key, which would read as this key's.
    testUnsavedMutation.reset();
  };

  const changeProvider = (selectedProvider: string) => {
    // A key belongs to one provider, so it must not be tested against or saved for another.
    updateForm({
      apiKey: '',
      credentialError: null,
      selectedProvider,
      showApiKey: false,
      catalogModeChoice: null,
      testModelChoice: null,
    });
    testUnsavedMutation.reset();
  };

  const setCatalogModeChoice = (catalogModeChoice: boolean) => {
    updateForm({ catalogModeChoice });
    // The catalog mode decides which models are offered, so the tested one no longer applies.
    testUnsavedMutation.reset();
  };

  const changeTestModel = (testModelChoice: string) => {
    updateForm({ testModelChoice });
    testUnsavedMutation.reset();
  };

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
  const dialogModels = selectedProvider
    ? getProviderModels(selectedProvider, dialogCatalogMode)
    : EMPTY_MODELS;
  // While the new key's mode is unknown, only the catalog query is enabled. Once it fails the
  // provider query stays disabled until the user picks provider model IDs, so neither is pending.
  const dialogModelsLoading = catalogModeUnknown
    ? !catalogModeModelsFailed
    : modelListState(dialogCatalogMode) === 'loading';
  const testModel = dialogModelsLoading
    ? undefined
    : selectTestModel(dialogModels, testModelChoice);

  const handleTestUnsaved = () => {
    if (!testModel) return;
    const error = validateStructuredCredentials(selectedProvider, apiKey);
    updateForm({ credentialError: error });
    if (error) return;
    const providerId = UserByokProviderIdSchema.safeParse(selectedProvider);
    if (!providerId.success) {
      toast.error('Select a supported provider.');
      return;
    }
    testUnsavedMutation.mutate(
      {
        ...(organizationId && { organizationId }),
        provider_id: providerId.data,
        api_key: apiKey,
        modelId: testModel.id,
      },
      {
        onSuccess: result => showKeyTestResult(result, providerId.data),
        onError: showKeyTestError,
      }
    );
  };

  const handleSave = () => {
    const error = validateStructuredCredentials(selectedProvider, apiKey);
    updateForm({ credentialError: error });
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
        ...(dialogCatalogMode && { serve_catalog_models: true }),
      });
    }
  };

  const structuredCredentialKind = getStructuredCredentialKind(selectedProvider);
  const usesStructuredCredentials = structuredCredentialKind !== null;
  const credentialReady = !!selectedProvider && !!apiKey && !credentialError;

  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto] gap-3 p-4">
        <DialogHeader>
          <DialogTitle>{editingKeyId ? 'Update API Key' : 'Add API Key'}</DialogTitle>
        </DialogHeader>

        <div className="-mx-4 min-h-0 space-y-3 overflow-y-auto px-4 py-1">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <div className="flex items-center gap-3">
              <Label htmlFor="provider">Provider</Label>
              <Select
                value={selectedProvider}
                onValueChange={changeProvider}
                disabled={!!editingKeyId}
              >
                <SelectTrigger id="provider">
                  <SelectValue placeholder="Select provider" />
                </SelectTrigger>
                <SelectContent>
                  {BYOK_PROVIDERS.map(provider => {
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
            {!editingKeyId && canChooseCatalogMode && catalogModeOffered ? (
              <div className="flex items-center gap-2 pointer-coarse:min-h-11">
                <Switch
                  id="catalogMode"
                  checked={dialogCatalogMode}
                  onCheckedChange={setCatalogModeChoice}
                />
                <Label htmlFor="catalogMode">Use Kilo catalog model IDs</Label>
              </div>
            ) : null}
          </div>

          {selectedProvider ? (
            <>
              {!catalogModeUnknown ? (
                <ByokKeyNotes
                  providerId={selectedProvider}
                  models={dialogModels}
                  catalogMode={dialogCatalogMode}
                  catalogModeOffered={catalogModeOffered}
                  canChangeCatalogMode={canChooseCatalogMode}
                  isOrganizationKey={!!organizationId}
                  isEditing={!!editingKeyId}
                />
              ) : catalogModeModelsFailed ? (
                <Alert variant="destructive" className="px-3 py-2">
                  <AlertTriangle className="size-4" />
                  <AlertDescription>
                    <p>We could not load the Kilo catalog models this provider serves.</p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        className="pointer-coarse:min-h-11"
                        onClick={() => void refetchCatalogModeModels()}
                      >
                        Try again
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        className="pointer-coarse:min-h-11"
                        onClick={() => setCatalogModeChoice(false)}
                      >
                        Use provider model IDs
                      </Button>
                    </div>
                  </AlertDescription>
                </Alert>
              ) : (
                <p role="status" className="text-muted-foreground text-xs">
                  Loading models…
                </p>
              )}

              <div className={usesStructuredCredentials ? 'space-y-2' : 'flex items-center gap-3'}>
                <Label htmlFor="apiKey" className="shrink-0">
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
                        onChange={e => changeApiKey(e.target.value)}
                        onBlur={e =>
                          updateForm({
                            credentialError: validateStructuredCredentials(
                              selectedProvider,
                              e.target.value
                            ),
                          })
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
                        rows={4}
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
                        onClick={() => updateForm({ showApiKey: !showApiKey })}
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
                  <div className="relative flex-1">
                    <Input
                      id="apiKey"
                      type={showApiKey ? 'text' : 'password'}
                      value={apiKey}
                      onChange={e => changeApiKey(e.target.value)}
                      placeholder="Enter API key"
                      className="pr-10"
                    />
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="absolute top-0 right-0 h-full px-3"
                      onClick={() => updateForm({ showApiKey: !showApiKey })}
                      aria-label={showApiKey ? 'Hide API key value' : 'Reveal API key value'}
                    >
                      {showApiKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                    </Button>
                  </div>
                )}
              </div>

              {catalogModeUnknown ? null : dialogModels.length > 0 ? (
                <ByokModelsTable
                  key={selectedProvider}
                  models={dialogModels}
                  subscription={isLikelySubscription(selectedProvider)}
                  compact
                />
              ) : (
                <div className="space-y-1">
                  <h3 className="text-sm font-medium">Supported models</h3>
                  <MissingModels
                    state={modelListState(dialogCatalogMode)}
                    emptyText="No models are listed for this provider at the moment. You can save the key, but not test it."
                    onRetry={() => retryModels(dialogCatalogMode)}
                  />
                </div>
              )}
            </>
          ) : null}
        </div>

        <DialogFooter className="gap-2 sm:space-x-0">
          {selectedProvider ? (
            <div className="flex min-w-0 gap-2 sm:mr-auto">
              <Button
                variant="secondary"
                onClick={handleTestUnsaved}
                disabled={!credentialReady || !testModel || testUnsavedMutation.isPending}
              >
                <FlaskConical className="size-4" />
                {testUnsavedMutation.isPending ? 'Testing…' : 'Test key'}
              </Button>
              {testModel || dialogModelsLoading ? (
                <TestModelPicker
                  id="testModel"
                  models={dialogModels}
                  value={testModel}
                  onChange={changeTestModel}
                  variant="compact"
                  isLoading={dialogModelsLoading}
                  className="h-auto min-h-9 min-w-0 flex-1 sm:w-52 sm:flex-none"
                />
              ) : null}
            </div>
          ) : null}
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={handleSave}
            disabled={
              !credentialReady ||
              catalogModeUnknown ||
              createMutation.isPending ||
              updateMutation.isPending
            }
          >
            {editingKeyId ? 'Update' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
