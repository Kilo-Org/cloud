import { FREE_MODEL_DATA_LABEL } from '@kilocode/app-shared/model-data-disclosure';

export {
  BYOK_MODEL_LABEL,
  FREE_MODEL_DATA_LABEL,
  FREE_MODEL_FREE_LABEL,
  hasUserByokAvailable,
  isFreeModelOption,
  mayTrainOnYourPrompts,
  modelDataDisclosureBadges,
} from '@kilocode/app-shared/model-data-disclosure';

export function getFreeModelDataTooltip() {
  return FREE_MODEL_DATA_LABEL;
}
