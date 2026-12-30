import { type OpenRouterClientCatalogModel } from '@kilocode/app-shared/model-variants';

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

/**
 * The capability fields one catalog model carries, read from the wire shape in
 * one place for both the picker options and the gateway catalog.
 */
export function gatewayModelFields(
  model: Pick<
    OpenRouterClientCatalogModel,
    'architecture' | 'context_length' | 'supported_parameters'
  >
) {
  return {
    context_length: model.context_length ?? null,
    supportsImages: model.architecture?.input_modalities?.includes('image') === true,
    supportsTools: model.supported_parameters?.includes('tools'),
  };
}

/** The catalog model in the shape the gateway capability store keeps. */
export function gatewayModelInput(
  model: Pick<
    OpenRouterClientCatalogModel,
    'architecture' | 'context_length' | 'id' | 'supported_parameters'
  >
): GatewayModelInput {
  const fields = gatewayModelFields(model);
  return {
    id: model.id,
    context_length: fields.context_length,
    supportsImages: fields.supportsImages,
    ...(fields.supportsTools === undefined ? {} : { supportsTools: fields.supportsTools }),
  };
}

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

const PERSONAL_SCOPE = '\u0000personal';

function scopeKeyOf(organizationId: string | null | undefined): string {
  return organizationId ?? PERSONAL_SCOPE;
}

/**
 * The gateway's capability catalogs, keyed by organization scope and then by
 * model id. The `available-models` query cache is the only writer: a model a
 * scope has not named reads as text-only and tool-capable, so an image never
 * reaches a model that would refuse it and tools keep their default.
 */
let catalogs = new Map<string, GatewayModelCatalog>();
let sources = new Map<string, readonly GatewayModelInput[]>();
const EMPTY_CATALOG: GatewayModelCatalog = new Map();
const listeners = new Set<() => void>();

/**
 * Replaces every scope's catalog atomically, preserving the map identity of
 * any scope whose capabilities are unchanged and notifying listeners once when
 * something did change.
 */
export function replaceGatewayModelCatalog(
  byOrganization: Iterable<readonly [string | undefined, readonly GatewayModelInput[]]>
): void {
  const next = new Map<string, GatewayModelCatalog>();
  const nextSources = new Map<string, readonly GatewayModelInput[]>();
  let changed = false;
  for (const [organizationId, models] of byOrganization) {
    const key = scopeKeyOf(organizationId);
    nextSources.set(key, models);
    const held = catalogs.get(key);
    if (held !== undefined && sources.get(key) === models) {
      next.set(key, held);
    } else {
      const projected: GatewayModelCatalog = new Map(
        models.map(model => [model.id, capabilitiesFrom(model)])
      );
      if (held !== undefined && sameCatalog(held, projected)) {
        next.set(key, held);
      } else {
        next.set(key, projected);
        changed = true;
      }
    }
  }
  if (!changed && next.size !== catalogs.size) {
    changed = true;
  }
  if (!changed) {
    sources = nextSources;
    return;
  }
  catalogs = next;
  sources = nextSources;
  for (const listener of listeners) {
    listener();
  }
}

/** The unified capability entry for a gateway model in an organization scope. */
export function gatewayModelCapabilities(
  modelId: string,
  organizationId?: string
): GatewayModelCapabilities | undefined {
  return (catalogs.get(scopeKeyOf(organizationId)) ?? EMPTY_CATALOG).get(modelId);
}

export function subscribeGatewayModelCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function currentGatewayModelCatalog(organizationId?: string): GatewayModelCatalog {
  return catalogs.get(scopeKeyOf(organizationId)) ?? EMPTY_CATALOG;
}
