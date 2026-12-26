import { useSyncExternalStore } from 'react';

import { listChatBackends, useChatBackends } from './backend-store';
import { resolveChatTarget, type ResolvedChatTarget } from './backend-target';
import { localModelProvider } from './local-models';

/** Tool definitions are absent, not ignored by a text-only backend. */
export function targetSupportsTools(targetId: string): boolean {
  const target = resolveChatTarget(targetId, listChatBackends());
  if (target.kind === 'local') {
    return localModelProvider(target.provider)?.supportsTools(target.modelId) ?? false;
  }
  if (target.kind === 'kilo') {
    return gatewayModelCapabilities(target.modelId)?.supportsTools ?? true;
  }
  return target.model.tools;
}

export type GatewayModelInput = {
  readonly id: string;
  readonly context_length?: number | null;
  readonly supportsImages?: boolean;
  readonly supportsTools?: boolean;
};

export type GatewayModelCapabilities = {
  readonly supportsImages: boolean;
  readonly supportsTools: boolean;
  readonly contextWindow?: number;
};

export type GatewayModelCatalog = ReadonlyMap<string, GatewayModelCapabilities>;

function capabilitiesFrom(model: GatewayModelInput): GatewayModelCapabilities {
  return {
    supportsImages: model.supportsImages === true,
    supportsTools: model.supportsTools !== false,
    ...(model.context_length === null || model.context_length === undefined
      ? {}
      : { contextWindow: model.context_length }),
  };
}

function sameCapabilities(a: GatewayModelCapabilities, b: GatewayModelCapabilities): boolean {
  return (
    a.supportsImages === b.supportsImages &&
    a.supportsTools === b.supportsTools &&
    a.contextWindow === b.contextWindow
  );
}

function sameCatalog(a: GatewayModelCatalog, b: GatewayModelCatalog): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const [id, capabilities] of a) {
    const other = b.get(id);
    if (other === undefined || !sameCapabilities(capabilities, other)) {
      return false;
    }
  }
  return true;
}

/**
 * The gateway's model catalog, keyed by model id. It is the single store for
 * every capability derived from the gateway list: a model the catalog has not
 * named yet reads as text-only and tool-capable, so an image never reaches a
 * model that would refuse it and tools keep their backward-compatible default.
 */
let catalog: GatewayModelCatalog = new Map();
const listeners = new Set<() => void>();

function replaceCatalog(next: GatewayModelCatalog): void {
  if (sameCatalog(catalog, next)) {
    return;
  }
  catalog = next;
  for (const listener of listeners) {
    listener();
  }
}

/** Replaces the whole gateway catalog atomically and notifies listeners once. */
export function rememberModelFacts(models: readonly GatewayModelInput[]): void {
  replaceCatalog(new Map(models.map(model => [model.id, capabilitiesFrom(model)])));
}

/** The unified capability entry for a gateway model, when the catalog knows it. */
export function gatewayModelCapabilities(modelId: string): GatewayModelCapabilities | undefined {
  return catalog.get(modelId);
}

/** Whether a resolved target receives image parts. */
export function resolvedTargetSupportsImages(target: ResolvedChatTarget): boolean {
  if (target.kind === 'local') {
    return localModelProvider(target.provider)?.supportsImages(target.modelId) ?? false;
  }
  return target.kind === 'kilo'
    ? (gatewayModelCapabilities(target.modelId)?.supportsImages ?? false)
    : target.model.images;
}

/** Image parts are sent only to a target that reads them. */
export function targetSupportsImages(targetId: string): boolean {
  return resolvedTargetSupportsImages(resolveChatTarget(targetId, listChatBackends()));
}

export function subscribeGatewayModelCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function currentGatewayModelCatalog(): GatewayModelCatalog {
  return catalog;
}

/**
 * `targetSupportsImages` for a screen: it renders again when the gateway list
 * or a stored backend changes. A target that no longer resolves reads as
 * text-only; the send path reports why.
 */
export function useTargetSupportsImages(targetId: string): boolean {
  useSyncExternalStore(
    subscribeGatewayModelCatalog,
    currentGatewayModelCatalog,
    currentGatewayModelCatalog
  );
  useChatBackends();
  try {
    return targetSupportsImages(targetId);
  } catch {
    return false;
  }
}
