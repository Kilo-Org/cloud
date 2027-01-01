import {
  KILO_AUTO_EFFICIENT_MODEL,
  KILO_AUTO_FREE_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model';

export type PublicDefaultModels = {
  defaultModel: string;
  defaultFreeModel: string;
};

export function getPublicDefaultModels(): PublicDefaultModels {
  return {
    defaultModel: KILO_AUTO_EFFICIENT_MODEL.id,
    defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
  };
}
