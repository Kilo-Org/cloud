'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Info, Library } from 'lucide-react';
import { toast } from 'sonner';
import type {
  ByokPrivateProviderDefinition,
  ByokPrivateProviderType,
  CustomLlmApiKind,
} from '@kilocode/db/schema-types';
import { useTRPC } from '@/lib/trpc/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
  applyModelsDevProposal,
  buildPrivateProviderConnection,
  buildPrivateProviderCredentials,
  buildPrivateProviderDefinition,
  getCatalogModeModelIds,
  getImportCapacity,
  getPrivateProviderCredentialsType,
  mergeImportedModels,
  suggestCredentialsType,
  toPrivateModelRow,
  toPrivateProviderCredentialsForm,
  toPrivateProviderForm,
  type PrivateModelRow,
  type PrivateProviderCredentialsForm,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import {
  PRIVATE_PROVIDER_TYPE_SPECS,
  applyPrivateProviderType,
  countAdvancedProviderSettings,
  credentialsTypeForType,
  getProviderFieldVisibility,
  withApiKinds,
} from '@/lib/byok/private-provider-kind';
import {
  PRIVATE_PROVIDER_CREDENTIALS_CHANGE_MESSAGES,
  findPrivateProviderCredentialsChange,
  type PrivateProviderCredentialsChange,
} from '@/lib/byok/private-provider-origin';
import type { ImportedByokPrivateModel } from '@/lib/byok/types';
import { ByokPrivateProviderImportDialog } from '../ByokPrivateProviderImportDialog';
import { ByokPrivateProviderModelsDevDialog } from '../ByokPrivateProviderModelsDevDialog';
import { usePrivateProviderCatalogModelIds } from '../usePrivateProviderCatalogModelIds';
import { ConnectionFields } from './ConnectionFields';
import { CredentialsFields, CredentialsTypeSelect, SavedCredentials } from './CredentialsFields';
import { FieldHint } from './fields';
import { ModelEditorDialog } from './ModelEditorDialog';
import { ModelList } from './ModelList';
import { ProviderAdvancedSettings } from './ProviderAdvancedSettings';

export type ByokPrivateProviderDialogKey = {
  id: string;
  private_provider: ByokPrivateProviderDefinition | null;
  serve_catalog_models: boolean;
  /** Whether the caller may change catalog mode; for a private provider key it follows the role. */
  can_change_catalog_mode: boolean;
};

function initialForm(definition: ByokPrivateProviderDefinition | null): PrivateProviderForm {
  const form = toPrivateProviderForm(definition);
  // A new private provider starts without models; the list offers the ways to add them.
  return definition ? form : { ...form, models: [] };
}

function initialCredentials(
  definition: ByokPrivateProviderDefinition | null,
  type: ByokPrivateProviderType
): PrivateProviderCredentialsForm {
  // Replacing saved credentials starts with their type.
  if (definition) return toPrivateProviderCredentialsForm(definition);
  return {
    ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
    type: credentialsTypeForType(type, EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM.type),
  };
}

/** Untouched credentials take the suggested type; typed ones keep theirs where the type takes it. */
function credentialsForType(
  credentials: PrivateProviderCredentialsForm,
  type: ByokPrivateProviderType,
  suggested: PrivateProviderCredentialsForm['type']
): PrivateProviderCredentialsForm {
  const next = suggestCredentialsType(credentials, suggested);
  return { ...next, type: credentialsTypeForType(type, next.type) };
}

/**
 * Why the form cannot keep the credentials saved with `stored`, or null when it can. A connection
 * that does not build yet, such as one with an empty base URL, does not save either, so it is
 * checked once it does.
 */
function findCredentialsChange(
  stored: ByokPrivateProviderDefinition,
  form: PrivateProviderForm
): PrivateProviderCredentialsChange | null {
  if (form.type !== stored.type) return 'type';
  const connection = buildPrivateProviderConnection(form, stored.credentials_type);
  return connection.success ? findPrivateProviderCredentialsChange(stored, connection.data) : null;
}

export function ByokPrivateProviderForm({
  organizationId,
  editingKey,
  canChangeCatalogMode: callerCanChangeCatalogMode,
  onClose,
  onSaved,
}: {
  organizationId: string;
  editingKey: ByokPrivateProviderDialogKey | null;
  canChangeCatalogMode: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const trpc = useTRPC();
  const isEditing = editingKey !== null;
  // Null for a new private provider, and for a key whose saved configuration no longer reads.
  const stored = editingKey?.private_provider ?? null;
  const [form, setForm] = useState(() => initialForm(stored));
  const [credentials, setCredentials] = useState(() => initialCredentials(stored, form.type));
  const [replacingCredentials, setReplacingCredentials] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [importedModels, setImportedModels] = useState<{
    models: ImportedByokPrivateModel[];
    truncated: boolean;
  } | null>(null);
  const [modelsDevOpen, setModelsDevOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<{ row: PrivateModelRow; isNew: boolean } | null>(
    null
  );
  const errorsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (errors.length > 0) errorsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [errors]);

  const updateForm = (update: Partial<PrivateProviderForm>) =>
    setForm(current => ({ ...current, ...update }));
  const credentialsChange = stored ? findCredentialsChange(stored, form) : null;
  const canKeepSavedCredentials = stored !== null && credentialsChange === null;
  // Saved credentials are kept only when they can be and the user has not asked to replace them.
  const keepsSavedCredentials = canKeepSavedCredentials && !replacingCredentials;
  const credentialsType = getPrivateProviderCredentialsType({
    credentials,
    keepSaved: keepsSavedCredentials,
    stored,
  });
  const visible = getProviderFieldVisibility(form);
  const spec = PRIVATE_PROVIDER_TYPE_SPECS[form.type];

  const keyCatalogMode = editingKey?.serve_catalog_models ?? false;
  const canChangeCatalogMode = editingKey
    ? editingKey.can_change_catalog_mode
    : callerCanChangeCatalogMode;
  const catalogModeModelIds = getCatalogModeModelIds(form.models, keyCatalogMode);
  const catalogModelIds = usePrivateProviderCatalogModelIds(
    organizationId,
    catalogModeModelIds,
    catalogModeModelIds.length > 0
  );

  const handleTypeChange = (type: ByokPrivateProviderType) => {
    setForm(current => applyPrivateProviderType(current, type));
    setCredentials(current =>
      credentialsForType(current, type, PRIVATE_PROVIDER_TYPE_SPECS[type].credentialsTypes[0])
    );
  };
  const handleApiKindsChange = (apiKinds: CustomLlmApiKind[]) =>
    setForm(current => withApiKinds(current, apiKinds));

  const mutationOptions = {
    onSuccess: () => {
      toast.success(isEditing ? 'Private provider updated' : 'Private provider added');
      onSaved();
    },
    onError: (error: { message: string }) => setErrors([error.message]),
  };
  const createMutation = useMutation(
    trpc.byok.createPrivateProvider.mutationOptions(mutationOptions)
  );
  const updateMutation = useMutation(
    trpc.byok.updatePrivateProvider.mutationOptions(mutationOptions)
  );
  const listModelsMutation = useMutation(
    trpc.byok.listModelsFromPrivateProvider.mutationOptions({
      onSuccess: ({ models, truncated }) => {
        if (models.length === 0) {
          toast.error('The private provider lists no chat models.');
          return;
        }
        setImportedModels({ models, truncated });
      },
      onError: error => toast.error(`Failed to import models: ${error.message}`),
    })
  );
  const isSaving = createMutation.isPending || updateMutation.isPending;

  const connection = buildPrivateProviderConnection(form, credentialsType);
  const handleImport = () => {
    const builtCredentials = buildPrivateProviderCredentials(credentials, {
      keepSaved: keepsSavedCredentials,
    });
    const nextErrors = [
      ...(connection.success ? [] : connection.errors),
      ...(builtCredentials.success ? [] : builtCredentials.errors),
    ];
    setErrors(nextErrors);
    if (!connection.success || !builtCredentials.success) return;
    listModelsMutation.mutate({
      organizationId,
      connection: connection.data,
      ...(builtCredentials.data
        ? { credentials: builtCredentials.data }
        : editingKey && { id: editingKey.id }),
    });
  };

  const handleSave = () => {
    const definition = buildPrivateProviderDefinition(form, credentialsType);
    const builtCredentials = buildPrivateProviderCredentials(credentials, {
      keepSaved: keepsSavedCredentials,
    });
    const nextErrors = [
      ...(form.models.length === 0 ? ['Add at least one model.'] : []),
      ...(definition.success || form.models.length === 0 ? [] : definition.errors),
      ...(builtCredentials.success ? [] : builtCredentials.errors),
    ];
    setErrors(nextErrors);
    if (nextErrors.length > 0 || !definition.success || !builtCredentials.success) return;
    if (editingKey) {
      updateMutation.mutate({
        organizationId,
        id: editingKey.id,
        definition: definition.data,
        ...(builtCredentials.data && { credentials: builtCredentials.data }),
      });
    } else if (builtCredentials.data) {
      createMutation.mutate({
        organizationId,
        definition: definition.data,
        credentials: builtCredentials.data,
      });
    }
  };

  const credentialsTypeSelect =
    visible.credentialsTypes && !keepsSavedCredentials ? (
      <CredentialsTypeSelect
        types={visible.credentialsTypes}
        value={credentials.type}
        onChange={type => setCredentials(current => ({ ...current, type }))}
      />
    ) : null;
  // Only Custom providers commonly need another credentials type than the default.
  const credentialsTypeIsAdvanced = form.type !== 'custom';
  const advancedCredentialsType = credentialsTypeIsAdvanced ? credentialsTypeSelect : null;
  const advancedSetCount =
    countAdvancedProviderSettings(form) +
    (advancedCredentialsType && credentials.type !== spec.credentialsTypes[0] ? 1 : 0);
  const credentialsNotice = !isEditing
    ? null
    : stored === null
      ? 'The saved settings of this private provider could not be read. Enter them and the credentials again.'
      : credentialsChange
        ? `${PRIVATE_PROVIDER_CREDENTIALS_CHANGE_MESSAGES[credentialsChange]}.`
        : null;

  return (
    <>
      <DialogHeader>
        <DialogTitle>{isEditing ? 'Edit private provider' : 'Add private provider'}</DialogTitle>
        <DialogDescription>
          Route requests to your own model provider. Your provider bills them instead of your Kilo
          balance.
        </DialogDescription>
      </DialogHeader>

      <div className="-mx-6 min-h-0 space-y-6 overflow-y-auto px-6 py-4">
        <section className="space-y-4" aria-labelledby="private-provider-connection-heading">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id="private-provider-connection-heading" className="type-label">
              Connection
            </h3>
            <Button type="button" variant="ghost" size="sm" onClick={() => setModelsDevOpen(true)}>
              <Library />
              Fill from models.dev
            </Button>
          </div>
          <ConnectionFields
            form={form}
            visible={visible}
            onTypeChange={handleTypeChange}
            onChange={updateForm}
            onApiKindsChange={handleApiKindsChange}
          />
        </section>

        {keepsSavedCredentials && stored ? (
          <SavedCredentials
            type={stored.credentials_type}
            onReplace={() => {
              setCredentials(toPrivateProviderCredentialsForm(stored));
              setReplacingCredentials(true);
            }}
          />
        ) : (
          <CredentialsFields
            value={credentials}
            onChange={update => setCredentials(current => ({ ...current, ...update }))}
            typeSelect={credentialsTypeIsAdvanced ? undefined : credentialsTypeSelect}
            notice={
              credentialsNotice ? (
                <Alert>
                  <Info className="size-4" />
                  <AlertDescription>{credentialsNotice}</AlertDescription>
                </Alert>
              ) : undefined
            }
            onKeepSaved={
              canKeepSavedCredentials
                ? () => {
                    setCredentials(toPrivateProviderCredentialsForm(stored));
                    setReplacingCredentials(false);
                  }
                : undefined
            }
          />
        )}

        <ProviderAdvancedSettings
          form={form}
          visible={visible}
          setCount={advancedSetCount}
          credentialsTypeSelect={advancedCredentialsType}
          onChange={updateForm}
        />

        <ModelList
          rows={form.models}
          type={form.type}
          keyCatalogMode={keyCatalogMode}
          catalogModelIds={catalogModelIds}
          sources={{
            onImport: visible.importModels ? handleImport : null,
            importPending: listModelsMutation.isPending,
            importBlocker: connection.success ? null : connection.errors.join('\n'),
            onModelsDev: () => setModelsDevOpen(true),
            onAdd: () => setEditingModel({ row: toPrivateModelRow(), isNew: true }),
          }}
          onEdit={rowKey => {
            const row = form.models.find(candidate => candidate.rowKey === rowKey);
            if (row) setEditingModel({ row, isNew: false });
          }}
          onRemove={rowKey =>
            updateForm({ models: form.models.filter(row => row.rowKey !== rowKey) })
          }
        />

        {errors.length > 0 ? (
          <div ref={errorsRef}>
            <Alert variant="destructive" id="private-provider-errors">
              <AlertDescription>
                <ul className="list-disc space-y-0.5 pl-4">
                  {errors.map(error => (
                    <li key={error} className="whitespace-break-spaces">
                      {error}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          </div>
        ) : null}

        <FieldHint>
          Kilo does not verify the provider&apos;s data retention, including for Kilo catalog model
          IDs it serves. Your organization is responsible for choosing a provider that meets its
          requirements.
        </FieldHint>
      </div>

      <DialogFooter className="gap-2">
        <Button variant="outline" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={handleSave} disabled={isSaving}>
          {isSaving ? 'Saving…' : isEditing ? 'Save private provider' : 'Add private provider'}
        </Button>
      </DialogFooter>

      {editingModel ? (
        <ModelEditorDialog
          key={editingModel.row.rowKey}
          initialRow={editingModel.row}
          isNew={editingModel.isNew}
          form={form}
          keyCatalogMode={keyCatalogMode}
          canChangeCatalogMode={canChangeCatalogMode}
          onClose={() => setEditingModel(null)}
          onSave={row => {
            setForm(current => ({
              ...current,
              models: editingModel.isNew
                ? [...current.models, row]
                : current.models.map(candidate =>
                    candidate.rowKey === row.rowKey ? row : candidate
                  ),
            }));
            setEditingModel(null);
          }}
        />
      ) : null}

      {modelsDevOpen ? (
        <ByokPrivateProviderModelsDevDialog
          organizationId={organizationId}
          form={form}
          capacity={getImportCapacity(form.models)}
          onClose={() => setModelsDevOpen(false)}
          onApply={({ definition, models, removeUnlistedFrom, credentials_type }) => {
            setForm(current =>
              applyModelsDevProposal(current, definition, models, {
                ...(removeUnlistedFrom && { removeUnlistedFrom }),
              })
            );
            // Hidden while saved credentials stay in use; anything the user typed stays.
            setCredentials(current =>
              credentialsForType(current, definition.type, credentials_type)
            );
            setModelsDevOpen(false);
          }}
        />
      ) : null}

      {importedModels ? (
        <ByokPrivateProviderImportDialog
          models={importedModels.models}
          truncated={importedModels.truncated}
          rows={form.models}
          capacity={getImportCapacity(form.models)}
          onClose={() => setImportedModels(null)}
          onImport={(models, removeUnlistedFrom) => {
            setForm(current => ({
              ...current,
              models: mergeImportedModels(current.models, models, {
                ...(removeUnlistedFrom && { removeUnlistedFrom }),
              }),
            }));
            setImportedModels(null);
          }}
        />
      ) : null}
    </>
  );
}
