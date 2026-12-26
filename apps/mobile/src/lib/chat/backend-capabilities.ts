import { useSyncExternalStore } from 'react';

import { listChatBackends, useChatBackends } from './backend-store';
import { resolveChatTarget, type ResolvedChatTarget } from './backend-target';
import {
  currentGatewayModelCatalog,
  gatewayModelCapabilities,
  subscribeGatewayModelCatalog,
} from './gateway-model-catalog';
import { localModelProvider } from './local-models';

export { currentGatewayModelCatalog, gatewayModelCapabilities, subscribeGatewayModelCatalog };
export type {
  GatewayModelCapabilities,
  GatewayModelCatalog,
  GatewayModelInput,
} from './gateway-model-catalog';

/** Tool definitions are absent, not ignored by a text-only backend. */
export function targetSupportsTools(targetId: string, organizationId?: string): boolean {
  const target = resolveChatTarget(targetId, listChatBackends());
  if (target.kind === 'local') {
    return localModelProvider(target.provider)?.supportsTools(target.modelId) ?? false;
  }
  if (target.kind === 'kilo') {
    return gatewayModelCapabilities(target.modelId, organizationId)?.supportsTools ?? true;
  }
  return target.model.tools;
}

/** Whether a resolved target receives image parts. */
export function resolvedTargetSupportsImages(
  target: ResolvedChatTarget,
  organizationId?: string
): boolean {
  if (target.kind === 'local') {
    return localModelProvider(target.provider)?.supportsImages(target.modelId) ?? false;
  }
  return target.kind === 'kilo'
    ? (gatewayModelCapabilities(target.modelId, organizationId)?.supportsImages ?? false)
    : target.model.images;
}

/** Image parts are sent only to a target that reads them. */
export function targetSupportsImages(targetId: string, organizationId?: string): boolean {
  return resolvedTargetSupportsImages(
    resolveChatTarget(targetId, listChatBackends()),
    organizationId
  );
}

/**
 * `targetSupportsImages` for a screen: it renders again when the gateway list
 * or a stored backend changes. A target that no longer resolves reads as
 * text-only; the send path reports why.
 */
export function useTargetSupportsImages(targetId: string, organizationId?: string): boolean {
  const snapshot = () => currentGatewayModelCatalog(organizationId);
  useSyncExternalStore(subscribeGatewayModelCatalog, snapshot, snapshot);
  useChatBackends();
  try {
    return targetSupportsImages(targetId, organizationId);
  } catch {
    return false;
  }
}
