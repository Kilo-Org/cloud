'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { Info, Library } from 'lucide-react';
import { toast } from 'sonner';
import type {
  ByokPrivateProviderDefinition,
  ByokPrivateProviderRequestFormat,
  CustomLlmApiKind,
} from '@kilocode/db/schema-types';
import { useTRPC } from '@/lib/trpc/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
  applyModelsDevProposal,
  buildPrivateProviderCredentials,
  buildPrivateProviderDefinition,
  getCatalogModeModelIds,
  getImportCapacity,
  mergeImportedModels,
  suggestCredentialsType,
  toPrivateModelRow,
  toPrivateProviderForm,
  type PrivateModelRow,
  type PrivateProviderForm,
} from '@/lib/byok/private-provider-form';
import {
  PRIVATE_PROVIDER_KIND_SPECS,
  applyPrivateProviderKind,
  countAdvancedProviderSettings,
  credentialsTypeForKind,
  getProviderFieldVisibility,
  inferPrivateProviderKind,
  withApiKinds,
  type PrivateProviderKind,
} from '@/lib/byok/private-provider-kind';
import { findPrivateProviderOriginChanges } from '@/lib/byok/private-provider-origin';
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
  const [form, setForm] = useState(() => initialForm(editingKey?.private_provider ?? null));
  const [kind, setKind] = useState<PrivateProviderKind>(() => inferPrivateProviderKind(form));
  const [credentials, setCredentials] = useState(() => ({
    ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
    type: credentialsTypeForKind(kind, EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM.type),
  }));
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
  // Saved credentials only go to the host they were saved for.
  const savesTo = (next: PrivateProviderForm) =>
    !!editingKey?.private_provider &&
    findPrivateProviderOriginChanges(editingKey.private_provider, next).length === 0;
  const hostChanged = isEditing && !savesTo(form);
  // Saved credentials are kept only when the user has not asked to replace them.
  const keepsSavedCredentials = isEditing && !hostChanged && !replacingCredentials;
  const visible = getProviderFieldVisibility(form, kind);
  const spec = PRIVATE_PROVIDER_KIND_SPECS[kind];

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

  const handleKindChange = (next: PrivateProviderKind) => {
    setKind(next);
    setForm(current => applyPrivateProviderKind(current, next));
    // Untouched credentials take the kind's default type; typed ones keep theirs where it fits.
    setCredentials(current => {
      const suggested = suggestCredentialsType(
        current,
        PRIVATE_PROVIDER_KIND_SPECS[next].credentialsTypes[0]
      );
      return { ...suggested, type: credentialsTypeForKind(next, suggested.type) };
    });
  };
  const handleRequestFormatChange = (format: ByokPrivateProviderRequestFormat) =>
    setForm(current => applyPrivateProviderKind(current, kind, format));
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

  const handleImport = () => {
    const builtCredentials = buildPrivateProviderCredentials(credentials, {
      keepSaved: keepsSavedCredentials,
    });
    if (!builtCredentials.success) {
      setErrors(builtCredentials.errors);
      return;
    }
    setErrors([]);
    listModelsMutation.mutate({
      organizationId,
      base_url: form.base_url.trim(),
      ...(builtCredentials.data
        ? { credentials: builtCredentials.data }
        : editingKey && { id: editingKey.id }),
    });
  };

  const handleSave = () => {
    const definition = buildPrivateProviderDefinition(form);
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
  const advancedCredentialsType = visible.credentialsTypeIsAdvanced ? credentialsTypeSelect : null;
  const advancedSetCount =
    countAdvancedProviderSettings(form, kind) +
    (advancedCredentialsType && credentials.type !== spec.credentialsTypes[0] ? 1 : 0);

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
            kind={kind}
            visible={visible}
            onKindChange={handleKindChange}
            onRequestFormatChange={handleRequestFormatChange}
            onChange={updateForm}
            onApiKindsChange={handleApiKindsChange}
          />
        </section>

        {keepsSavedCredentials ? (
          <SavedCredentials
            onReplace={() => {
              setCredentials({
                ...EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM,
                type: spec.credentialsTypes[0],
              });
              setReplacingCredentials(true);
            }}
          />
        ) : (
          <CredentialsFields
            value={credentials}
            onChange={update => setCredentials(current => ({ ...current, ...update }))}
            typeSelect={visible.credentialsTypeIsAdvanced ? undefined : credentialsTypeSelect}
            notice={
              isEditing && hostChanged ? (
                <Alert>
                  <Info className="size-4" />
                  <AlertDescription>
                    The base URL points to another host than the saved credentials were saved for.
                    Enter them again; saved credentials are never sent to another host.
                  </AlertDescription>
                </Alert>
              ) : undefined
            }
            onKeepSaved={
              isEditing && !hostChanged
                ? () => {
                    setCredentials(EMPTY_PRIVATE_PROVIDER_CREDENTIALS_FORM);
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
          keyCatalogMode={keyCatalogMode}
          catalogModelIds={catalogModelIds}
          sources={{
            onImport: visible.importFromModels ? handleImport : null,
            importPending: listModelsMutation.isPending,
            importBlocker: form.base_url.trim() ? null : 'Enter the base URL first.',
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
          kind={kind}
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
            const nextForm = applyModelsDevProposal(form, definition, models, {
              ...(removeUnlistedFrom && { removeUnlistedFrom }),
            });
            const nextKind = inferPrivateProviderKind(nextForm, credentials_type);
            setForm(nextForm);
            setKind(nextKind);
            // Saved credentials that stay in use are not shown; anything the user typed stays.
            if (!(isEditing && savesTo(nextForm) && !replacingCredentials)) {
              setCredentials(current => {
                const suggested = suggestCredentialsType(current, credentials_type);
                return { ...suggested, type: credentialsTypeForKind(nextKind, suggested.type) };
              });
            }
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
