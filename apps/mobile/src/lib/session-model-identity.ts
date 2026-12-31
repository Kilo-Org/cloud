import { type SessionModelOption } from './hooks/use-session-model-options';

/** The provider id Kilo's own gateway catalog rows are matched and named by. */
export const KILO_PROVIDER_ID = 'kilo';

export type ModelIdentity = { providerID: string; modelID: string };

/**
 * A catalog option's canonical (providerID, modelID) identity: its explicit
 * modelRef when present, else a Kilo gateway identity when it exposes gateway
 * metadata.
 */
export function modelOptionIdentity(option: SessionModelOption): ModelIdentity | null {
  const modelRef = option.modelRef;
  if (modelRef) {
    return { providerID: modelRef.providerID, modelID: modelRef.modelID };
  }
  if (option.showGatewayMetadata) {
    return { providerID: KILO_PROVIDER_ID, modelID: option.id };
  }
  return null;
}

export function modelIdentityKey(providerID: string, modelID: string): string {
  return `r:${providerID}\u0000${modelID}`;
}

function gatewayModelKey(modelID: string): string {
  return `g:${modelID}`;
}

/** Lookup keys matching a (providerID, modelID) query against catalog keys. */
export function modelIdentityKeys(providerID: string, modelID: string): string[] {
  const keys = [modelIdentityKey(providerID, modelID)];
  if (providerID === KILO_PROVIDER_ID) {
    keys.push(gatewayModelKey(modelID));
  }
  return keys;
}

/** Catalog keys an option registers under, including gateway-overlap aliases. */
export function modelOptionIdentityKeys(option: SessionModelOption): string[] {
  const modelRef = option.modelRef;
  if (modelRef) {
    const keys = [modelIdentityKey(modelRef.providerID, modelRef.modelID)];
    if (option.showGatewayMetadata) {
      keys.push(gatewayModelKey(option.id));
    }
    return keys;
  }
  if (option.showGatewayMetadata) {
    return [modelIdentityKey(KILO_PROVIDER_ID, option.id)];
  }
  return [];
}
