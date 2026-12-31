import { KILOCLAW_KILO_PROVIDER_PREFIX } from '@kilocode/app-shared/organizations/model-access';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

/** The provider id Kilo's own gateway catalog rows are matched and named by. */
export const KILO_PROVIDER_ID = 'kilo';

export function stripModelPrefix(modelId: string | null | undefined): string {
  if (!modelId) {
    return '';
  }
  return modelId.startsWith(KILOCLAW_KILO_PROVIDER_PREFIX)
    ? modelId.slice(KILOCLAW_KILO_PROVIDER_PREFIX.length)
    : modelId;
}

const modelRefLookupKey = (providerID: string, modelID: string) =>
  `r:${providerID}\u0000${modelID}`;
const modelGatewayLookupKey = (modelID: string) => `g:${modelID}`;

export function modelLookupKeys(providerID: string, modelID: string): string[] {
  const keys = [modelRefLookupKey(providerID, modelID)];
  if (providerID === KILO_PROVIDER_ID) {
    keys.push(modelGatewayLookupKey(modelID));
  }
  return keys;
}

export function modelOptionLookupKeys(option: SessionModelOption): string[] {
  const keys: string[] = [];
  const modelRef = option.modelRef;
  if (modelRef) {
    keys.push(modelRefLookupKey(modelRef.providerID, modelRef.modelID));
  }
  if (option.showGatewayMetadata) {
    keys.push(modelGatewayLookupKey(option.id));
  }
  return keys;
}

export function findMatchingModelOption(
  providerID: string,
  modelID: string,
  options: readonly SessionModelOption[]
) {
  const keys = modelLookupKeys(providerID, modelID);
  return options.find(option => modelOptionLookupKeys(option).some(key => keys.includes(key)));
}

export function resolveModelOptionIdentity(
  option: SessionModelOption,
  fallbackProviderID?: string | null
): { providerID: string; modelID: string } | null {
  const modelRef = option.modelRef;
  if (modelRef) {
    return modelRef;
  }
  let resolvedProviderID = fallbackProviderID;
  if (resolvedProviderID === undefined) {
    resolvedProviderID = option.showGatewayMetadata ? KILO_PROVIDER_ID : null;
  }
  return resolvedProviderID ? { providerID: resolvedProviderID, modelID: option.id } : null;
}

export type CatalogMatch = { option: SessionModelOption; index: number };

export function buildCatalogIndex(
  options: readonly SessionModelOption[],
  maxEntries: number
): Map<string, CatalogMatch> | null {
  if (options.length > maxEntries) {
    return null;
  }
  const index = new Map<string, CatalogMatch>();
  for (const [optionIndex, option] of options.entries()) {
    for (const key of modelOptionLookupKeys(option)) {
      if (!index.has(key)) {
        if (index.size >= maxEntries) {
          return null;
        }
        index.set(key, { option, index: optionIndex });
      }
    }
  }
  return index;
}

export function findIndexedModelOption(
  index: ReadonlyMap<string, CatalogMatch>,
  providerID: string,
  modelID: string
): SessionModelOption | undefined {
  let best: CatalogMatch | undefined = undefined;
  for (const key of modelLookupKeys(providerID, modelID)) {
    const candidate = index.get(key);
    if (candidate && (!best || candidate.index < best.index)) {
      best = candidate;
    }
  }
  return best?.option;
}
