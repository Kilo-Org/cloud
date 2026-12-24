import { KILO_AUTO_MODEL_TIERS } from '@kilocode/app-shared/organizations/model-access';
import { i18n } from '@/i18n';

import { stripModelPrefix } from './model-id';

export {
  BYOK_MODEL_LABEL,
  FREE_MODEL_DATA_LABEL,
  FREE_MODEL_FREE_LABEL,
  hasUserByokAvailable,
  isFreeModelOption,
  mayTrainOnYourPrompts,
  modelDataDisclosureBadges,
} from '@kilocode/app-shared/model-data-disclosure';
export type { ModelDataDisclosure } from '@kilocode/app-shared/model-data-disclosure';

export function freeModelDataLabel(): string {
  return i18n.t('models.dataCollected');
}

export function freeModelFreeLabel(): string {
  return i18n.t('models.free');
}

/** The gateway catalogue's own marker for a free model: `Laguna S 2.1 (free)`. */
const CATALOG_FREE_MARKER = /\(free\)/i;

/** Kilo's own Auto Free model: its localized name is a free name in every catalog. */
const FREE_AUTO_MODEL_ID = KILO_AUTO_MODEL_TIERS.free.id;

/**
 * Whether the displayed model name already states that the model is free.
 * The gateway catalogue names free models "… (free)", and Kilo's own Auto Free
 * model is named for it in every catalog, so a free badge beside such a name
 * would print the same fact twice on one row.
 *
 * Nine catalogs name Auto Free with a free word the badge's own label does not
 * literally contain (ru "Авто Бесплатный" vs "Бесплатно"), so the model's
 * identity decides as well: `displayId` is the model the picker resolved the
 * label from, and the free Auto model always states free.
 */
export function modelNameStatesFree(name: string, displayId?: string): boolean {
  if (displayId && stripModelPrefix(displayId) === FREE_AUTO_MODEL_ID) {
    return true;
  }
  const freeLabel = freeModelFreeLabel();
  const locale = i18n.language;
  return (
    CATALOG_FREE_MARKER.test(name) ||
    (freeLabel.length > 0 &&
      name.toLocaleLowerCase(locale).includes(freeLabel.toLocaleLowerCase(locale)))
  );
}
