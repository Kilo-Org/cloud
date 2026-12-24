export type ByokModelDetailsQueryGateInput = {
  hasProviderModeListedKey: boolean;
  hasCatalogModeListedKey: boolean;
  hasOrganization: boolean;
  canChooseCatalogMode: boolean;
  isDialogOpen: boolean;
  editingKeyId: string | null;
  editingKey:
    | { serve_catalog_models?: boolean; supports_catalog_mode?: boolean }
    | null
    | undefined;
  selectedProvider: string;
  isAddingDirectProvider: boolean;
  catalogModeSupportedModels: Readonly<Record<string, readonly unknown[] | undefined>> | undefined;
  catalogModeChoice: boolean | null;
};

export function getByokModelDetailsQueryGate(input: ByokModelDetailsQueryGateInput) {
  const catalogModeOffered = input.editingKeyId
    ? !!input.editingKey?.supports_catalog_mode
    : !!input.catalogModeSupportedModels?.[input.selectedProvider]?.length;
  // New keys default to catalog mode, so they work with the models users already select. Updating a
  // key keeps its mode.
  const dialogCatalogMode = input.editingKeyId
    ? (input.editingKey?.serve_catalog_models ?? false)
    : input.canChooseCatalogMode && catalogModeOffered && (input.catalogModeChoice ?? true);
  // Without the catalog models, a new key's mode is unknown until the user picks provider model IDs.
  const catalogModeUnknown =
    !input.editingKeyId &&
    input.canChooseCatalogMode &&
    !input.catalogModeSupportedModels &&
    input.catalogModeChoice !== false &&
    input.isAddingDirectProvider;
  const catalogModelsDialogEnabled =
    input.isDialogOpen &&
    (input.editingKeyId ? !!input.editingKey?.serve_catalog_models : input.isAddingDirectProvider);
  const catalogModelsEnabled = input.hasCatalogModeListedKey || catalogModelsDialogEnabled;
  const providerModelsEnabled =
    input.hasProviderModeListedKey ||
    (input.isDialogOpen && !!input.selectedProvider && !dialogCatalogMode && !catalogModeUnknown);

  return {
    catalogModelsEnabled,
    providerModelsEnabled,
    privateProvidersEnabled: input.hasOrganization,
    catalogModeOffered,
    dialogCatalogMode,
    catalogModeUnknown,
  };
}
