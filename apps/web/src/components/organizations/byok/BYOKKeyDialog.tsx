'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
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
import { AlertTriangle, Eye, EyeOff, FlaskConical } from 'lucide-react';
import { toast } from 'sonner';
import * as z from 'zod';
import { UserByokProviderIdSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  checkStructuredCredential,
  getStructuredCredentialKind,
  structuredCredentialSchema,
} from '@kilocode/app-shared/byok-credentials';
import { isLikelySubscription } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-type-predicates';
import {
  BYOK_PROVIDERS,
  DIRECT_BYOK_PROVIDERS_LIST,
  getByokProviderDisplayName,
} from '@/lib/byok/provider-names';
import type { BYOKApiKeyResponse, ByokModel, BYOKKeyTestResult } from '@/lib/byok/types';
import { cn } from '@/lib/utils';
import { ByokKeyNotes } from './ByokKeyNotes';
import { ByokModelsTable } from './ByokModels';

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
export function byokKeyTestMessage(
  result: BYOKKeyTestResult,
  providerId: string | undefined
): string {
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

function showTestResult(result: BYOKKeyTestResult, providerId: string | undefined) {
  const message = byokKeyTestMessage(result, providerId);
  if (result.outcome === 'ok') {
    toast.success(message);
  } else {
    toast.error(message);
  }
}

function validateStructuredCredentials(providerId: string, value: string): string | null {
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
}

type ByokModelsByProvider = Record<string, ByokModel[]> | undefined;

type BYOKKeyDialogProps = {
  open: boolean;
  organizationId?: string;
  editingKey: BYOKApiKeyResponse | null;
  keys: BYOKApiKeyResponse[] | undefined;
  canChooseCatalogMode: boolean;
  supportedModels: ByokModelsByProvider;
  catalogModeSupportedModels: ByokModelsByProvider;
  catalogModeModelsFailed: boolean;
  refetchCatalogModeModels: () => void;
  onClose: () => void;
  onKeysChanged: () => void;
};

export function BYOKKeyDialog({
  open,
  organizationId,
  editingKey,
  keys,
  canChooseCatalogMode,
  supportedModels,
  catalogModeSupportedModels,
  catalogModeModelsFailed,
  refetchCatalogModeModels,
  onClose,
  onKeysChanged,
}: BYOKKeyDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-2xl grid-rows-[auto_minmax(0,1fr)_auto] gap-3 p-4">
        {open ? (
          <BYOKKeyDialogContent
            key={editingKey?.id ?? 'new'}
            organizationId={organizationId}
            editingKey={editingKey}
            keys={keys}
            canChooseCatalogMode={canChooseCatalogMode}
            supportedModels={supportedModels}
            catalogModeSupportedModels={catalogModeSupportedModels}
            catalogModeModelsFailed={catalogModeModelsFailed}
            refetchCatalogModeModels={refetchCatalogModeModels}
            onClose={onClose}
            onKeysChanged={onKeysChanged}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function BYOKKeyDialogContent({
  organizationId,
  editingKey,
  keys,
  canChooseCatalogMode,
  supportedModels,
  catalogModeSupportedModels,
  catalogModeModelsFailed,
  refetchCatalogModeModels,
  onClose,
  onKeysChanged,
}: Omit<BYOKKeyDialogProps, 'open'>) {
  const editingKeyId = editingKey?.id ?? null;
  const [selectedProvider, setSelectedProvider] = useState(editingKey?.provider_id ?? '');
  const [catalogModeChoice, setCatalogModeChoice] = useState<boolean | null>(null);

  const hasExistingKey = (providerSlug: string) => {
    return keys?.some(key => key.provider_id === providerSlug) ?? false;
  };

  const changeProvider = (nextProvider: string) => {
    setSelectedProvider(nextProvider);
    setCatalogModeChoice(null);
  };

  const catalogModeOffered = !!catalogModeSupportedModels?.[selectedProvider]?.length;
  // New keys default to catalog mode, so they work with the models users already select. Updating a
  // key keeps its mode.
  const dialogCatalogMode = editingKeyId
    ? (editingKey?.serve_catalog_models ?? false)
    : canChooseCatalogMode && catalogModeOffered && (catalogModeChoice ?? true);

  // Without the catalog models, a new key's mode is unknown until the user picks provider model IDs.
  const catalogModeUnknown =
    !editingKeyId &&
    canChooseCatalogMode &&
    !catalogModeSupportedModels &&
    catalogModeChoice !== false &&
    DIRECT_BYOK_PROVIDERS_LIST.some(provider => provider.id === selectedProvider);

  const getProviderModels = (providerId: string, serveCatalogModels = false): ByokModel[] => {
    const models = serveCatalogModels ? catalogModeSupportedModels : supportedModels;
    return models?.[providerId] ?? [];
  };
  const dialogModels = selectedProvider
    ? getProviderModels(selectedProvider, dialogCatalogMode)
    : [];

  // These elements are created here and passed to the credential form as stable
  // props, so its keystroke state changes do not rerender them.
  const providerSection = (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
      <div className="flex items-center gap-3">
        <Label htmlFor="provider">Provider</Label>
        <Select value={selectedProvider} onValueChange={changeProvider} disabled={!!editingKeyId}>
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
                          <span className="text-muted-foreground ml-2 text-xs">(configured)</span>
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
  );

  const notesSection = selectedProvider ? (
    !catalogModeUnknown ? (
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
    )
  ) : null;

  const modelsTable =
    selectedProvider && !catalogModeUnknown && dialogModels.length > 0 ? (
      <ByokModelsTable
        key={selectedProvider}
        models={dialogModels}
        subscription={isLikelySubscription(selectedProvider)}
        compact
      />
    ) : null;

  return (
    <BYOKKeyCredentialForm
      providerId={selectedProvider}
      editingKeyId={editingKeyId}
      organizationId={organizationId}
      catalogMode={dialogCatalogMode}
      catalogModeUnknown={catalogModeUnknown}
      providerSection={providerSection}
      notesSection={notesSection}
      modelsTable={modelsTable}
      onClose={onClose}
      onKeysChanged={onKeysChanged}
    />
  );
}

type BYOKKeyCredentialFormProps = {
  providerId: string;
  editingKeyId: string | null;
  organizationId?: string;
  catalogMode: boolean;
  catalogModeUnknown: boolean;
  providerSection: ReactNode;
  notesSection: ReactNode;
  modelsTable: ReactNode;
  onClose: () => void;
  onKeysChanged: () => void;
};

function BYOKKeyCredentialForm({
  providerId,
  editingKeyId,
  organizationId,
  catalogMode,
  catalogModeUnknown,
  providerSection,
  notesSection,
  modelsTable,
  onClose,
  onKeysChanged,
}: BYOKKeyCredentialFormProps) {
  const trpc = useTRPC();
  const [apiKey, setApiKey] = useState('');
  const [showApiKey, setShowApiKey] = useState(false);
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [lastProviderId, setLastProviderId] = useState(providerId);

  if (lastProviderId !== providerId) {
    setLastProviderId(providerId);
    setApiKey('');
    setShowApiKey(false);
    setCredentialError(null);
  }

  const createMutation = useMutation(
    trpc.byok.create.mutationOptions({
      onSuccess: () => {
        onKeysChanged();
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
        onKeysChanged();
        toast.success('API key updated successfully');
        onClose();
      },
      onError: (error: { message: string }) => {
        toast.error(`Failed to update API key: ${error.message}`);
      },
    })
  );

  const testUnsavedMutation = useMutation(trpc.byok.testUnsavedApiKey.mutationOptions());

  // A key belongs to one provider, so it must not be tested against or saved for another.
  const resetTestUnsavedRef = useRef(testUnsavedMutation.reset);
  resetTestUnsavedRef.current = testUnsavedMutation.reset;
  const previousProviderIdRef = useRef(providerId);
  useEffect(() => {
    if (previousProviderIdRef.current === providerId) return;
    previousProviderIdRef.current = providerId;
    resetTestUnsavedRef.current();
  }, [providerId]);

  const changeApiKey = (value: string) => {
    setApiKey(value);
    setCredentialError(null);
    // Drops the result of a test of the previous key, which would read as this key's.
    testUnsavedMutation.reset();
  };

  const credentialReady = !!providerId && !!apiKey && !credentialError;
  const structuredCredentialKind = getStructuredCredentialKind(providerId);
  const usesStructuredCredentials = structuredCredentialKind !== null;

  const handleTestUnsaved = () => {
    const error = validateStructuredCredentials(providerId, apiKey);
    setCredentialError(error);
    if (error) return;
    const parsedProviderId = UserByokProviderIdSchema.safeParse(providerId);
    if (!parsedProviderId.success) {
      toast.error('Select a supported provider.');
      return;
    }
    testUnsavedMutation.mutate(
      {
        ...(organizationId && { organizationId }),
        provider_id: parsedProviderId.data,
        api_key: apiKey,
      },
      {
        onSuccess: result => showTestResult(result, parsedProviderId.data),
        onError: (error: { message: string }) => {
          toast.error(`Test failed: ${error.message}`);
        },
      }
    );
  };

  const handleSave = () => {
    const error = validateStructuredCredentials(providerId, apiKey);
    setCredentialError(error);
    if (error) return;
    if (editingKeyId) {
      updateMutation.mutate({
        ...(organizationId && { organizationId }),
        id: editingKeyId,
        api_key: apiKey,
      });
    } else {
      const parsedProviderId = UserByokProviderIdSchema.safeParse(providerId);
      if (!parsedProviderId.success) {
        toast.error('Select a supported provider.');
        return;
      }
      createMutation.mutate({
        ...(organizationId && { organizationId }),
        provider_id: parsedProviderId.data,
        api_key: apiKey,
        ...(catalogMode && { serve_catalog_models: true }),
      });
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{editingKeyId ? 'Update API Key' : 'Add API Key'}</DialogTitle>
      </DialogHeader>

      <div className="-mx-4 min-h-0 space-y-3 overflow-y-auto px-4 py-1">
        {providerSection}

        {providerId ? (
          <>
            {notesSection}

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
                        setCredentialError(
                          validateStructuredCredentials(providerId, e.target.value)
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
                    onClick={() => setShowApiKey(!showApiKey)}
                    aria-label={showApiKey ? 'Hide API key value' : 'Reveal API key value'}
                  >
                    {showApiKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </Button>
                </div>
              )}
            </div>

            {modelsTable}
          </>
        ) : null}
      </div>

      <DialogFooter className="gap-2 sm:space-x-0">
        {providerId ? (
          <Button
            variant="secondary"
            className="sm:mr-auto"
            onClick={handleTestUnsaved}
            disabled={!credentialReady || testUnsavedMutation.isPending}
          >
            <FlaskConical className="size-4" />
            {testUnsavedMutation.isPending ? 'Testing…' : 'Test key'}
          </Button>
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
    </>
  );
}
