import { KILOCLAW_KILO_PROVIDER_PREFIX } from '@kilocode/app-shared/organizations/model-access';

export function stripModelPrefix(modelId: string | null | undefined): string {
  if (!modelId) {
    return '';
  }
  return modelId.startsWith(KILOCLAW_KILO_PROVIDER_PREFIX)
    ? modelId.slice(KILOCLAW_KILO_PROVIDER_PREFIX.length)
    : modelId;
}
