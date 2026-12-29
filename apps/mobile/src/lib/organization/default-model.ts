import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';

/** The catalog fields the default-model picker reads. */
export type DefaultModelOption = Readonly<{
  id: string;
  name: string;
}>;

/** The one update the mobile default-model sheet can send to the server. */
export type DefaultModelUpdate =
  | Readonly<{ behavior: 'specific'; specific_model: string }>
  | Readonly<{ behavior: 'global' }>;

/** What the sheet has selected: a concrete model, the global default, or neither. */
export type DefaultModelSelection =
  | Readonly<{ kind: 'global' }>
  | Readonly<{ kind: 'specific'; modelId: string }>
  | null;

/** Whether an id names the feature-flagged Organization Auto routing behavior. */
export function isOrganizationAutoModel(modelId: string | undefined): boolean {
  return modelId === KILO_AUTO_MODEL_TIERS.organization.id;
}

/**
 * The selectable default-model choices: Organization Auto is a routing
 * behavior rather than a concrete model, so the mobile sheet never offers it.
 */
export function filterDefaultModelChoices(
  models: readonly DefaultModelOption[]
): DefaultModelOption[] {
  return models.filter(model => !isOrganizationAutoModel(model.id));
}

/**
 * The selection a sheet opens on. An organization already on Organization Auto
 * starts unselected: the admin chooses a concrete model or the global default.
 */
export function initialDefaultModelSelection(
  currentModel: string | undefined
): DefaultModelSelection {
  if (currentModel === undefined || currentModel === '') {
    return { kind: 'global' };
  }
  if (isOrganizationAutoModel(currentModel)) {
    return null;
  }
  return { kind: 'specific', modelId: currentModel };
}

/** Whether two selections would commit the same default-model behavior. */
export function defaultModelSelectionEquals(
  a: DefaultModelSelection,
  b: DefaultModelSelection
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  if (a.kind === 'global' && b.kind === 'global') {
    return true;
  }
  return a.kind === 'specific' && b.kind === 'specific' && a.modelId === b.modelId;
}

/** Builds the server mutation input for one concrete model or the global default. */
export function defaultModelUpdate(
  selection: Exclude<DefaultModelSelection, null>
): DefaultModelUpdate {
  return selection.kind === 'global'
    ? { behavior: 'global' }
    : { behavior: 'specific', specific_model: selection.modelId };
}
