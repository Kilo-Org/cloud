/**
 * Model data-disclosure facts shared by the web and mobile model pickers.
 *
 * One model row exposes three disclosure facts: whether the model is free,
 * whether prompts may be used to train it, and whether the user can serve it
 * through their own BYOK provider. The predicates are pure so the same rule
 * renders the same badge on every platform.
 */

/** Acronym the product keeps in English in every locale. */
export const BYOK_MODEL_LABEL = 'BYOK';

/** English labels for the model disclosure badges in every locale. */
export const FREE_MODEL_DATA_LABEL = 'Data collected';
export const FREE_MODEL_FREE_LABEL = 'Free';

export type ModelDataDisclosure = {
  id: string;
  isFree?: boolean;
  mayTrainOnYourPrompts?: boolean;
  hasUserByokAvailable?: boolean;
};

export type ModelFreeByokFacts = {
  id?: string;
  isFree?: boolean | undefined;
  hasUserByokAvailable?: boolean | undefined;
};

export function isFreeModelOption(model: ModelFreeByokFacts | undefined) {
  return model?.isFree === true;
}

export function mayTrainOnYourPrompts(model: ModelDataDisclosure | undefined) {
  return model?.mayTrainOnYourPrompts === true;
}

export function hasUserByokAvailable(model: ModelFreeByokFacts | undefined) {
  return model?.hasUserByokAvailable === true;
}

/** Whether a model is free or available through the user's BYOK keys. */
export function isFreeOrByokModel(model: ModelFreeByokFacts | undefined): boolean {
  return isFreeModelOption(model) || hasUserByokAvailable(model);
}

export type ModelDataDisclosureBadges = {
  /** Free badge visibility: BYOK replaces Free when the user can serve the model. */
  free: boolean;
  byok: boolean;
  collectsData: boolean;
};

/**
 * The single combined disclosure rule shared by every client's model picker.
 * BYOK replaces the Free badge; prompt-data collection stays independent.
 */
export function modelDataDisclosureBadges(
  model: ModelDataDisclosure | undefined
): ModelDataDisclosureBadges {
  const byok = hasUserByokAvailable(model);
  return {
    byok,
    free: isFreeModelOption(model) && !byok,
    collectsData: mayTrainOnYourPrompts(model),
  };
}
