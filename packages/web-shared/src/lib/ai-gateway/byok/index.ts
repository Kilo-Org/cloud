import { type db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { byok_api_keys } from '@kilocode/db/schema';
import {
  ByokApiKeySettingsSchema,
  ByokPrivateProviderDefinitionSchema,
  isByokPrivateProviderId,
  type ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import { and, eq, inArray, sql } from 'drizzle-orm';
import * as z from 'zod';
import { captureException } from '@sentry/nextjs';
import type { BYOKApiKeyEnvelope } from '@kilocode/db/schema-types';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { readKmsCredential } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import type { ByokKmsContext } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-context';
import {
  GatewayUserByokProviderIdSchema,
  UserByokProviderIdSchema,
  getVercelUserByokProviderIdForEndpoint,
  isGatewayUserByokProviderId,
  isVercelUserByokProviderAllowed,
  type GatewayUserByokProviderId,
  type UserByokProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { isCodestralModel } from '@kilocode/web-shared/lib/ai-gateway/providers/mistral';
import {
  mapModelIdToVercel,
  resolveVercelModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import {
  AI_SDK_PROVIDER_FOR_CHAT_API,
  getChatApiForAiSdkProvider,
  type BYOKResult,
  type GatewayChatApiKind,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { toLegacyVariants } from '@kilocode/web-shared/lib/ai-gateway/providers/legacy-variants';
import {
  getVercelLanguageModelIdsFromDatabase,
  getVercelModelsMetadataFromDatabase,
  missingGatewayEndpoints,
  resolveOpenRouterModelAlias,
  isValidOpenRouterModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { isAutoSmallFreeModel } from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import { isKiloFundedModel } from '@kilocode/web-shared/lib/ai-gateway/kilo-funded-model';
import { markByokAvailable } from '@kilocode/web-shared/lib/ai-gateway/byok/available-model';
import { hasEnabledUserByokForModel } from '@kilocode/web-shared/lib/ai-gateway/byok/availability';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';

// A BYOK key belongs to exactly one owner, either a user or an organization.
type ByokOwnerColumn = typeof byok_api_keys.kilo_user_id | typeof byok_api_keys.organization_id;
export type ByokSourceDb = typeof db | DrizzleTransaction;

function deriveModelInferenceUserByokProviders(
  modelId: string,
  vercelModelMetadata: GatewayModelMap,
  vercelModelId: string
): UserByokProviderId[] {
  const providers: UserByokProviderId[] = [
    ...new Set(
      vercelModelMetadata[vercelModelId]?.endpoints
        .map(ep => getVercelUserByokProviderIdForEndpoint(ep.provider_name ?? ep.tag))
        .filter(providerId => providerId !== undefined) ?? []
    ),
  ];
  if (providers.length === 0) {
    return [];
  }
  if (isCodestralModel(modelId)) {
    providers.unshift('codestral');
  }
  return providers;
}

/**
 * Free models stay on Kilo's own accounts: they are served through
 * Kilo-specific routes or paid for by Kilo, so a gateway key must not take
 * them over. A model Kilo funds (free, or the Kilo-funded auto-small fallback)
 * stays on Kilo's accounts the same way. A custom LLM can share an id with a
 * gateway catalog model, so callers that may see custom LLM ids exclude them
 * separately.
 */
export async function isGatewayUserByokEligibleModel(modelId: string): Promise<boolean> {
  const target = modelId.startsWith('~') ? await resolveOpenRouterModelAlias(modelId) : modelId;
  return !(await isKiloFundedModel(target));
}

export async function getModelGatewayUserByokProviders(
  modelId: string,
  onUnavailable?: (provider: GatewayUserByokProviderId) => void
): Promise<GatewayUserByokProviderId[]> {
  if (!(await isGatewayUserByokEligibleModel(modelId))) {
    return [];
  }
  const [vercelModels, vercelModelId, isOpenRouterModel] = await Promise.all([
    getVercelLanguageModelIdsFromDatabase(),
    mapModelIdToVercel(modelId),
    isValidOpenRouterModelId(modelId, () => onUnavailable?.('openrouter')),
  ]);
  return GatewayUserByokProviderIdSchema.options.filter(providerId =>
    providerId === 'vercel-ai-gateway' ? vercelModels.has(vercelModelId) : isOpenRouterModel
  );
}

async function getVercelModelMetadata(caller: string): Promise<GatewayModelMap | null> {
  const vercelModelMetadata = await getVercelModelsMetadataFromDatabase();
  if (Object.keys(vercelModelMetadata).length === 0) {
    console.error('[%s] no Vercel model metadata', caller);
    return null;
  }
  return vercelModelMetadata;
}

/** The inference providers for `modelId`, or null when the Vercel metadata is unavailable. */
async function lookupInferenceUserByokProviders(
  modelId: string,
  caller: string
): Promise<UserByokProviderId[] | null> {
  const metadata = await getVercelModelMetadata(caller);
  if (!metadata) return null;
  const { vercelModelId, overridesUnavailable, aliasUnavailable } =
    await resolveVercelModelId(modelId);
  if (aliasUnavailable || overridesUnavailable || missingGatewayEndpoints(metadata, vercelModelId))
    return null;
  return deriveModelInferenceUserByokProviders(modelId, metadata, vercelModelId);
}

/**
 * The inference providers routed through Vercel whose key can serve `modelId`.
 * Null means Vercel coverage is unknown, not that the owner has no matching key.
 */
export async function getModelInferenceUserByokProviders(
  modelId: string
): Promise<UserByokProviderId[] | null> {
  const providers = await lookupInferenceUserByokProviders(
    modelId,
    'getModelInferenceUserByokProviders'
  );
  if (providers?.length === 0) {
    console.debug(`[getModelInferenceUserByokProviders] no user byok providers for ${modelId}`);
  }
  return providers;
}

/** Whether any key in `providerIds` is an inference provider key rather than a gateway key. */
function hasInferenceProviderKey(providerIds: readonly UserByokProviderId[]): boolean {
  return providerIds.some(providerId => !isGatewayUserByokProviderId(providerId));
}

/** Whether `providerIds` holds a gateway key, which serves the catalog under its own ids. */
function hasGatewayKey(providerIds: readonly UserByokProviderId[]): boolean {
  return providerIds.some(isGatewayUserByokProviderId);
}

/**
 * Returns every user BYOK provider whose key can serve `modelId`: first the
 * inference providers routed through Vercel, then the gateway keys in order of
 * preference. With `enabledProviderIds`, skips the catalog lookups that cannot
 * match an enabled key. This discovery helper omits unverified inference providers. Billing
 * decisions must use the nullable lookup above, not this list, to determine coverage.
 */
export async function getModelUserByokProviders(
  modelId: string,
  enabledProviderIds?: ReadonlySet<UserByokProviderId>
): Promise<UserByokProviderId[]> {
  const enabled = enabledProviderIds ? [...enabledProviderIds] : undefined;
  const [inferenceProviders, gatewayProviders] = await Promise.all([
    !enabled || hasInferenceProviderKey(enabled) ? getModelInferenceUserByokProviders(modelId) : [],
    !enabled || hasGatewayKey(enabled) ? getModelGatewayUserByokProviders(modelId) : [],
  ]);
  return [...(inferenceProviders ?? []), ...gatewayProviders];
}

export type ByokOwner = { type: 'user'; id: string } | { type: 'organization'; id: string };

export function byokOwner(userId: string, organizationId: string | null | undefined): ByokOwner {
  return organizationId
    ? { type: 'organization', id: organizationId }
    : { type: 'user', id: userId };
}

function ownerColumn(owner: ByokOwner): ByokOwnerColumn {
  return owner.type === 'organization' ? byok_api_keys.organization_id : byok_api_keys.kilo_user_id;
}

/** The private provider definition as stored, unparsed. */
export const StoredPrivateProviderSettingsSchema = z.object({ private_provider: z.unknown() });

/**
 * The stored settings other than the private provider definition, which
 * `readByokPrivateProviderDefinition` parses on its own so that an invalid one cannot hide the rest.
 */
const StoredByokSettingsSchema = ByokApiKeySettingsSchema.omit({ private_provider: true });

export type StoredByokSettings = z.infer<typeof StoredByokSettingsSchema>;

/** The owner scoping every read of that owner's keys shares; `enabledOnly` and `providerIds` narrow it. */
function byokOwnerWhere(
  owner: ByokOwner,
  {
    enabledOnly = false,
    providerIds,
  }: { enabledOnly?: boolean; providerIds?: UserByokProviderId[] } = {}
) {
  return and(
    eq(ownerColumn(owner), owner.id),
    enabledOnly ? eq(byok_api_keys.is_enabled, true) : undefined,
    providerIds ? inArray(byok_api_keys.provider_id, providerIds) : undefined
  );
}

/** Stored per-key settings, with invalid or missing settings read as empty. */
export function parseByokSettings(settings: unknown): StoredByokSettings {
  return StoredByokSettingsSchema.safeParse(settings).data ?? {};
}

/** Whether stored key settings put the key in catalog mode. */
export function servesCatalogModels(settings: StoredByokSettings): boolean {
  return settings.serve_catalog_models === true;
}

/** The owner's chosen priority of a key, or undefined when the key keeps its default order. */
export function getByokKeyPriority(settings: StoredByokSettings): number | undefined {
  return settings.priority;
}

/**
 * The definition of an organization's private provider key, stored in its settings. Null for every other
 * key, so a definition in the settings of a personal or provider key is never honoured, and for a
 * definition that no longer parses, which is logged.
 */
export function readByokPrivateProviderDefinition(row: {
  provider_id: string;
  organization_id: string | null;
  settings: unknown;
}): ByokPrivateProviderDefinition | null {
  if (!isByokPrivateProviderId(row.provider_id) || !row.organization_id) return null;
  const parsed = ByokPrivateProviderDefinitionSchema.safeParse(
    StoredPrivateProviderSettingsSchema.safeParse(row.settings).data?.private_provider
  );
  if (!parsed.success) {
    console.error('[byok] Ignoring a private provider key with an invalid definition', {
      providerId: row.provider_id,
      issues: parsed.error.issues.map(issue => ({ path: issue.path, code: issue.code })),
    });
    return null;
  }
  return parsed.data;
}

const byokKeyPriority = sql`case when jsonb_typeof(${byok_api_keys.settings}->'priority') = 'number' then (${byok_api_keys.settings}->>'priority')::numeric end`;

/** Prioritized keys first, the rest oldest first. `sortByokKeysInRouteOrder` gives the
 * route order. */
export const BYOK_KEY_ORDER = [
  sql`${byokKeyPriority} asc nulls last`,
  byok_api_keys.created_at,
  byok_api_keys.id,
];

export type EnabledByokProvider = {
  providerId: UserByokProviderId;
  /** Catalog mode as stored; only providers that support it can store true. */
  serveCatalogModels: boolean;
  /** The definition of an organization's private provider key; set exactly for private provider ids. */
  privateProvider?: ByokPrivateProviderDefinition;
};

export type ByokKeyState = EnabledByokProvider & { isEnabled: boolean; priority?: number };

/** The byok_api_keys columns the credential readers parse. */
type ByokKeyRow = {
  id: string;
  encrypted_api_key_envelope: BYOKApiKeyEnvelope | null;
  organization_id: string | null;
  kilo_user_id: string | null;
  provider_id: string;
};
/** The owner and key fields a KMS context needs, without the envelope. */
type ByokKmsContextRow = Omit<ByokKeyRow, 'encrypted_api_key_envelope'>;

const encryptedByokKeyColumns = {
  id: byok_api_keys.id,
  encrypted_api_key_envelope: byok_api_keys.encrypted_api_key_envelope,
  organization_id: byok_api_keys.organization_id,
  kilo_user_id: byok_api_keys.kilo_user_id,
  provider_id: byok_api_keys.provider_id,
};

function reportByokDecryptFailure(keyId: string, error: unknown): void {
  // A key that stays undecryptable reports once per window instead of once per lookup.
  if (claimReportWindow(keyId, Date.now())) {
    captureException(error, { tags: { source: 'byok_decrypt' } });
  }
}

const byokKeyStateColumns = {
  provider_id: byok_api_keys.provider_id,
  organization_id: byok_api_keys.organization_id,
  settings: byok_api_keys.settings,
  is_enabled: byok_api_keys.is_enabled,
};

function toByokKeyState(row: {
  provider_id: string;
  organization_id: string | null;
  settings: unknown;
  is_enabled: boolean;
}): ByokKeyState | null {
  const providerId = UserByokProviderIdSchema.safeParse(row.provider_id);
  if (!providerId.success) return null;
  const settings = parseByokSettings(row.settings);
  const state: ByokKeyState = {
    providerId: providerId.data,
    serveCatalogModels: servesCatalogModels(settings),
    isEnabled: row.is_enabled,
    priority: getByokKeyPriority(settings),
  };
  if (!isByokPrivateProviderId(providerId.data)) return state;
  const privateProvider = readByokPrivateProviderDefinition(row);
  return privateProvider ? { ...state, privateProvider } : null;
}

async function selectByokKeyStates(
  fromDb: ByokSourceDb,
  owner: ByokOwner,
  { enabledOnly }: { enabledOnly: boolean }
): Promise<ByokKeyState[]> {
  const rows = await fromDb
    .select(byokKeyStateColumns)
    .from(byok_api_keys)
    .where(byokOwnerWhere(owner, { enabledOnly }))
    .orderBy(...BYOK_KEY_ORDER);

  return rows.flatMap(row => toByokKeyState(row) ?? []);
}

export async function getEnabledByokProviders(
  fromDb: ByokSourceDb,
  owner: ByokOwner
): Promise<EnabledByokProvider[]> {
  const keys = await selectByokKeyStates(fromDb, owner, { enabledOnly: true });
  return keys.map(({ providerId, serveCatalogModels, privateProvider }) => ({
    providerId,
    serveCatalogModels,
    ...(privateProvider && { privateProvider }),
  }));
}

/**
 * Every key the owner stored, enabled or not, in the order `getByokCredentials` returns them. Reads
 * no key material, so it suits previews that must not decrypt keys. A stored row whose provider id
 * is not a known `UserByokProviderId` is omitted.
 */
export async function getByokKeyStates(
  fromDb: ByokSourceDb,
  owner: ByokOwner
): Promise<ByokKeyState[]> {
  return selectByokKeyStates(fromDb, owner, { enabledOnly: false });
}

/**
 * The decryption of a stored key. `unreadable`: the KMS service did not open it, such as during an
 * outage. The key exists, so the request must fail rather than fall back to a route Kilo pays for.
 */
export type ByokDecryption = { kind: 'decrypted'; credential: BYOKResult } | ByokKeysUnreadable;

/** The owner's keys exist, but the KMS service opened none of the ones the request needs. */
export type ByokKeysUnreadable = { kind: 'unreadable' };

export const BYOK_KEYS_UNREADABLE: ByokKeysUnreadable = { kind: 'unreadable' };

export type StoredByokKeys = {
  /**
   * Every key the owner stored, enabled or not, in `getByokKeyStates` order; a row with an unknown
   * provider id is omitted.
   */
  keys: ByokKeyState[];
  /** Decrypts the enabled stored key of a provider in `keys`, from the same read. */
  decrypt(providerId: UserByokProviderId): Promise<ByokDecryption>;
};

/**
 * `getByokKeyStates` with the ciphertext of each key, for routing: it decides from this one read
 * and decrypts only the key it picks, so a key cannot vanish between the decision and the
 * decryption. Previews that must not touch key material use `getByokKeyStates` instead.
 */
export async function getStoredByokKeys(
  fromDb: ByokSourceDb,
  owner: ByokOwner
): Promise<StoredByokKeys> {
  const rows = await fromDb
    .select({ ...byokKeyStateColumns, ...encryptedByokKeyColumns })
    .from(byok_api_keys)
    .where(byokOwnerWhere(owner))
    .orderBy(...BYOK_KEY_ORDER);

  return {
    keys: rows.flatMap(row => toByokKeyState(row) ?? []),
    async decrypt(providerId) {
      // Keys are unique per owner and provider.
      const row = rows.find(candidate => candidate.provider_id === providerId);
      if (!row?.is_enabled) throw new Error(`No enabled BYOK key for ${providerId}`);
      try {
        const read = await toByokResult(row, parseByokSettings(row.settings));
        if (read.kind === 'unreadable') {
          reportByokDecryptFailure(row.id, read.cause);
          return BYOK_KEYS_UNREADABLE;
        }
        return { kind: 'decrypted', credential: read.credential };
      } catch (error) {
        reportByokDecryptFailure(row.id, error);
        throw error;
      }
    },
  };
}

/** The stored keys of a caller without a BYOK owner, such as an anonymous one. */
export const NO_STORED_BYOK_KEYS: StoredByokKeys = {
  keys: [],
  async decrypt(providerId) {
    throw new Error(`No enabled BYOK key for ${providerId}`);
  },
};

/** The enabled keys among `stored`, in the order it lists them. */
export function enabledStoredByokKeys(stored: StoredByokKeys): EnabledByokProvider[] {
  return stored.keys.flatMap(({ providerId, serveCatalogModels, isEnabled, privateProvider }) =>
    isEnabled
      ? [{ providerId, serveCatalogModels, ...(privateProvider && { privateProvider }) }]
      : []
  );
}

export async function getUserByokProviderIds(
  fromDb: ByokSourceDb,
  userId: string
): Promise<UserByokProviderId[]> {
  const providers = await getEnabledByokProviders(fromDb, { type: 'user', id: userId });
  return providers.map(provider => provider.providerId);
}

export async function getOrganizationByokProviderIds(
  fromDb: ByokSourceDb,
  organizationId: string
): Promise<UserByokProviderId[]> {
  const providers = await getEnabledByokProviders(fromDb, {
    type: 'organization',
    id: organizationId,
  });
  return providers.map(provider => provider.providerId);
}

/**
 * `getAllowedProviders` returns the organization's allowed providers for a
 * model, or undefined when every provider is allowed. No key serves an id a
 * custom LLM owns, because `getProvider` serves the custom LLM first. This is
 * authoritative for BYOK availability and must run before the other taggers
 * (`addDirectByokCatalogAvailability`, `tagOpenAiChatGptByokModels`,
 * `tagClaudeBillingByokModels`), which only add a badge.
 */
export async function addUserByokAvailability(
  models: OpenRouterCatalogModel[],
  enabledProviderIds: UserByokProviderId[],
  getAllowedProviders: (modelId: string) => ReadonlySet<string> | undefined = () => undefined
): Promise<OpenRouterCatalogModel[]> {
  const enabledProviders = new Set(enabledProviderIds);
  const enabled = [...enabledProviders];
  const vercelModelMetadata = hasInferenceProviderKey(enabled)
    ? await getVercelModelMetadata('addUserByokAvailability')
    : null;
  const gatewayKeyEnabled = hasGatewayKey(enabled);
  const derived = { examined: 0, withoutInferenceProviders: 0 };
  const modelsWithAvailability = await Promise.all(
    models.map(async model => {
      if (enabledProviders.size === 0 || (await isCustomLlm(model.id))) {
        return { ...model, hasUserByokAvailable: false };
      }
      const inferenceProviders = vercelModelMetadata
        ? deriveModelInferenceUserByokProviders(
            model.id,
            vercelModelMetadata,
            await mapModelIdToVercel(model.id)
          )
        : [];
      if (vercelModelMetadata) {
        derived.examined += 1;
        if (inferenceProviders.length === 0) {
          derived.withoutInferenceProviders += 1;
        }
      }
      const modelProviders = [
        ...inferenceProviders,
        ...(gatewayKeyEnabled ? await getModelGatewayUserByokProviders(model.id) : []),
      ];
      const hasUserByokAvailable = await hasEnabledUserByokForModel({
        modelId: model.id,
        modelProviders,
        enabledProviderIds: enabledProviders,
        allowedProviders: getAllowedProviders(model.id),
      });
      return hasUserByokAvailable
        ? markByokAvailable(model)
        : { ...model, hasUserByokAvailable: false };
    })
  );
  // One record per pass: the availability pass touches every catalog model, so a
  // per-model record would grow with the catalog rather than with the request.
  if (derived.withoutInferenceProviders > 0) {
    console.debug(
      `[addUserByokAvailability] no user byok providers for ${derived.withoutInferenceProviders} of ${derived.examined} models`
    );
  }
  return modelsWithAvailability;
}

const NO_ALLOWED_PROVIDERS: ReadonlySet<string> = new Set();

/**
 * Whether a provider key among `enabledProviderIds` serves `modelId` through Vercel although the
 * organization provider allow-list admits none of its providers, as `getProvider` routes it: only
 * a key whose provider the allow-list cannot name counts (see `isVercelUserByokProviderAllowed`).
 * Gateway keys leave the choice of provider to the gateway, so they do not count, and neither does
 * any key for an id a custom LLM owns, which `getProvider` serves first. Catalog-mode direct BYOK
 * keys are decided per provider instead (see `getAllowedDirectByokCatalogModelIds`).
 * Catalog passes call this once per model, so it writes no per-model record of its own; the shared
 * metadata lookup still reports missing Vercel metadata. Unknown coverage cannot grant access;
 * false here does not authorize a switch to Kilo credits.
 *
 * This guard follows the route plan, which excludes only the auto-small fallback because that is the
 * Kilo-funded id the inference providers can be routed to; the gateway and catalog-mode predicates
 * exclude every Kilo-funded model instead.
 */
export async function hasInferenceProviderUserByokForModel(
  modelId: string,
  enabledProviderIds: readonly UserByokProviderId[]
): Promise<boolean> {
  if (await isCustomLlm(modelId)) return false;
  if (isAutoSmallFreeModel(modelId) || !hasInferenceProviderKey(enabledProviderIds)) {
    return false;
  }
  const modelProviders =
    (await lookupInferenceUserByokProviders(modelId, 'hasInferenceProviderUserByokForModel')) ?? [];
  return modelProviders.some(
    providerId =>
      enabledProviderIds.includes(providerId) &&
      isVercelUserByokProviderAllowed(providerId, NO_ALLOWED_PROVIDERS)
  );
}

/** Whether `userByok` are inference provider keys rather than a gateway key. */
export function isInferenceProviderUserByok(userByok: readonly BYOKResult[] | null): boolean {
  return (
    userByok !== null &&
    userByok.length > 0 &&
    !hasGatewayKey(userByok.map(byok => byok.providerId))
  );
}

/** A catalog-mode direct BYOK key that serves a catalog id: its APIs, and the one clients use. */
export type DirectByokCatalogServingKey = {
  /** The public policy slug, absent for a private provider. */
  providerSlug?: string;
  chatApis: readonly GatewayChatApiKind[];
  clientApi: GatewayChatApiKind;
};

/** The keys that serve each catalog id, by catalog id (see `getDirectByokCatalogServing`). */
export type DirectByokCatalogServing = ReadonlyMap<string, readonly DirectByokCatalogServingKey[]>;

/**
 * The client API metadata of a catalog model only catalog-mode keys serve. When none of them
 * serves the API the catalog tells clients to use, routing would refuse those requests instead of
 * billing Kilo, so clients are told to use the client API of the first key instead.
 */
function withServedClientApi(
  model: OpenRouterCatalogModel,
  keys: readonly DirectByokCatalogServingKey[]
): OpenRouterCatalogModel {
  const catalogApi = getChatApiForAiSdkProvider(model.opencode?.ai_sdk_provider);
  if (keys.length === 0 || keys.some(key => key.chatApis.includes(catalogApi))) return model;
  const ai_sdk_provider = AI_SDK_PROVIDER_FOR_CHAT_API[keys[0].clientApi];
  const { ai_sdk_provider: _catalogProvider, ...opencode } = model.opencode ?? {};
  return {
    ...model,
    opencode: {
      ...opencode,
      ...(ai_sdk_provider && { ai_sdk_provider }),
      variants: opencode.reasoning_options
        ? toLegacyVariants(opencode.reasoning_options, ai_sdk_provider)
        : opencode.variants,
    },
  };
}

/**
 * Marks catalog models the caller's direct BYOK keys in catalog mode serve
 * (`getDirectByokCatalogServing`), alongside the gateway and Vercel BYOK availability, which must
 * already be marked.
 */
export function addDirectByokCatalogAvailability(
  models: OpenRouterCatalogModel[],
  serving: DirectByokCatalogServing
): OpenRouterCatalogModel[] {
  if (serving.size === 0) return models;
  return models.map(model => {
    const keys = serving.get(model.id);
    if (!keys) return model;
    // A request over the catalog's API still reaches another BYOK key that serves the model.
    const served = model.hasUserByokAvailable ? model : withServedClientApi(model, keys);
    return markByokAvailable(served);
  });
}

export function getByokKmsContext(row: ByokKmsContextRow): ByokKmsContext {
  if (row.organization_id) {
    return {
      key_id: row.id,
      owner_type: 'organization',
      owner_id: row.organization_id,
      provider_id: row.provider_id,
    };
  }
  if (row.kilo_user_id) {
    return {
      key_id: row.id,
      owner_type: 'user',
      owner_id: row.kilo_user_id,
      provider_id: row.provider_id,
    };
  }
  throw new Error('BYOK row has no owner');
}

/** A stored key, decrypted, or the KMS failure that kept it closed. */
type ByokRowRead =
  | { kind: 'decrypted'; credential: BYOKResult }
  | { kind: 'unreadable'; cause: unknown };

/**
 * Decrypts a stored key. A KMS failure is returned as `unreadable`; a row without an envelope
 * throws, since every stored key has one.
 */
async function readByokRow(row: ByokKeyRow): Promise<ByokRowRead> {
  const context = getByokKmsContext(row);
  const read = await readKmsCredential(row.encrypted_api_key_envelope, () => context);
  if (read.kind === 'absent') throw new Error(`BYOK key ${row.id} has no encryption envelope`);
  if (read.kind === 'unreadable') return read;
  return {
    kind: 'decrypted',
    credential: {
      decryptedAPIKey: read.plaintext,
      providerId: UserByokProviderIdSchema.parse(row.provider_id),
    },
  };
}

/** Decrypts a stored key, throwing the KMS failure when it cannot. */
export async function decryptByokRow(row: ByokKeyRow): Promise<BYOKResult> {
  const read = await readByokRow(row);
  if (read.kind === 'unreadable') throw read.cause;
  return read.credential;
}

export type ByokCredential = BYOKResult & { serveCatalogModels: boolean };

/**
 * The one construction of a decrypted credential: the routing and list paths differ only in the
 * settings they add, so a new credential field needs one edit. An undefined priority is omitted.
 */
async function toByokResult(row: ByokKeyRow, settings: StoredByokSettings): Promise<ByokRowRead> {
  const read = await readByokRow(row);
  if (read.kind === 'unreadable') return read;
  const priority = getByokKeyPriority(settings);
  return {
    kind: 'decrypted',
    credential: { ...read.credential, ...(priority !== undefined && { priority }) },
  };
}

/**
 * The owner's enabled keys for `providerIds`, in `BYOK_KEY_ORDER`. A key the KMS service does
 * not open is skipped while another key opens; when none does, the result is `unreadable`, so
 * the request never falls back to a route Kilo pays for.
 */
export async function getByokCredentials(
  fromDb: ByokSourceDb,
  owner: ByokOwner,
  providerIds: UserByokProviderId[]
): Promise<{ kind: 'credentials'; credentials: ByokCredential[] } | ByokKeysUnreadable> {
  if (providerIds.length === 0) {
    return { kind: 'credentials', credentials: [] };
  }
  const rows = await fromDb
    .select({ ...encryptedByokKeyColumns, settings: byok_api_keys.settings })
    .from(byok_api_keys)
    .where(byokOwnerWhere(owner, { enabledOnly: true, providerIds }))
    .orderBy(...BYOK_KEY_ORDER);

  // Settled one by one, so a row that fails unexpectedly, such as one without an envelope, does not
  // hide the keys that decrypt.
  const results = await Promise.allSettled(
    rows.map(async row => {
      const settings = parseByokSettings(row.settings);
      return { settings, read: await toByokResult(row, settings) };
    })
  );

  const credentials: ByokCredential[] = [];
  let firstFailure: { kind: 'unreadable' } | { kind: 'error'; error: unknown } | undefined;
  for (const [index, result] of results.entries()) {
    const rowId = rows[index].id;
    if (result.status === 'rejected') {
      reportByokDecryptFailure(rowId, result.reason);
      firstFailure ??= { kind: 'error', error: result.reason };
      continue;
    }
    const { settings, read } = result.value;
    if (read.kind === 'unreadable') {
      reportByokDecryptFailure(rowId, read.cause);
      firstFailure ??= { kind: 'unreadable' };
      continue;
    }
    credentials.push({ ...read.credential, serveCatalogModels: servesCatalogModels(settings) });
  }

  if (credentials.length === 0 && firstFailure) {
    if (firstFailure.kind === 'error') throw firstFailure.error;
    return BYOK_KEYS_UNREADABLE;
  }
  return { kind: 'credentials', credentials };
}

/**
 * The owner's enabled keys for `providerIds`, empty when the owner has none, or `unreadable` when
 * the owner has some but the KMS service opened none of them.
 */
export type ByokKeysForOwner =
  | { kind: 'credentials'; credentials: BYOKResult[] }
  | ByokKeysUnreadable;

async function getByokRowsForOwner(
  fromDb: ByokSourceDb,
  owner: ByokOwner,
  providerIds: UserByokProviderId[]
): Promise<ByokKeysForOwner> {
  const read = await getByokCredentials(fromDb, owner, providerIds);
  if (read.kind === 'unreadable') return read;
  return {
    kind: 'credentials',
    credentials: read.credentials.map(
      ({ serveCatalogModels: _serveCatalogModels, ...result }) => result
    ),
  };
}

export async function getBYOKforUser(
  fromDb: ByokSourceDb,
  userId: string,
  providerIds: UserByokProviderId[]
): Promise<ByokKeysForOwner> {
  return getByokRowsForOwner(fromDb, { type: 'user', id: userId }, providerIds);
}

export async function getBYOKforOrganization(
  fromDb: ByokSourceDb,
  organizationId: string,
  providerIds: UserByokProviderId[]
): Promise<ByokKeysForOwner> {
  return getByokRowsForOwner(fromDb, { type: 'organization', id: organizationId }, providerIds);
}
