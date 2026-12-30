import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { providerApiKeyHeaderValue } from '@kilocode/web-shared/lib/ai-gateway/providers/provider-api-key-header';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  ORGANIZATION_BILLING_ROLES,
  ORGANIZATION_MANAGE_ROLES,
  canManageOrganization,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import {
  assertOrganizationSso,
  assertSignedOrganizationScope,
  ensureMemberOrganizationAccess,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  MANAGED_KEY_PROVIDER_OCCUPIED_MESSAGE,
  MANAGED_KEY_READ_ONLY_MESSAGE,
} from '@kilocode/app-shared/byok-errors';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  ByokRoutingPreviewSchema,
  previewByokRouting,
} from '@kilocode/web-shared/lib/ai-gateway/providers/get-provider';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { untilAborted } from '@kilocode/web-shared/lib/until-aborted';
import { throwIfCallerAborted } from '@/lib/session-trpc-errors';
import { byok_api_keys, kilocode_users, MODELS_BY_PROVIDER_ADMIN_URL } from '@kilocode/db/schema';
import {
  getOrganizationById,
  mutateOrganizationSettings,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { resolveByokKiloCreditsFallback } from '@kilocode/web-shared/lib/ai-gateway/byok/kilo-credits-fallback';
import { and, eq, ne, sql } from 'drizzle-orm';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import {
  CreateBYOKKeyInputSchema,
  UpdateBYOKKeyInputSchema,
  DeleteBYOKKeyInputSchema,
  SetBYOKKeyEnabledInputSchema,
  SetBYOKKeyCatalogModeInputSchema,
  ListBYOKKeysInputSchema,
  ReorderBYOKKeysInputSchema,
  TestBYOKKeyInputSchema,
  TestUnsavedBYOKKeyInputSchema,
  PreviewBYOKRoutingInputSchema,
  KiloCreditsFallbackSchema,
  SetKiloCreditsFallbackInputSchema,
  BYOKApiKeyResponseSchema,
  CreateByokPrivateProviderInputSchema,
  UpdateByokPrivateProviderInputSchema,
  ListByokPrivateProviderModelsInputSchema,
  ListByokPrivateProviderModelsResponseSchema,
  ListModelsDevProvidersForPrivateProviderInputSchema,
  ListModelsDevProvidersForPrivateProviderResponseSchema,
  ProposeByokPrivateProviderFromModelsDevInputSchema,
  ByokPrivateProviderModelsDevProposalSchema,
  BYOKKeyTestResultSchema,
  ByokModelSchema,
  type ByokModel,
  type BYOKApiKeyResponse,
  type BYOKKeyTestResult,
} from '@/lib/byok/types';
import { isUniqueViolation } from '@/lib/db-errors';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';
import {
  GatewayUserByokProviderIdSchema,
  UserByokProviderIdSchema,
  type UserByokProviderId,
  getVercelUserByokProviderIdForEndpoint,
  VercelUserByokInferenceProviderIdSchema,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  getVercelModelsMetadataFromDatabase,
  getOpenRouterModelsMetadataFromDatabase,
  getSystemOneModelIds,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { createGateway, generateText } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import { resolveProviderApiKey } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import { serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { ATTRIBUTION_HEADERS } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/attribution-headers';
import { getVercelInferenceProviderConfigForUserByok } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import {
  BYOK_KEY_ORDER,
  byokOwner,
  getByokKeyPriority,
  decryptByokRow,
  getByokKmsContext,
  getModelGatewayUserByokProviders,
  readByokPrivateProviderDefinition,
  isGatewayUserByokEligibleModel,
  parseByokSettings,
  servesCatalogModels,
  StoredPrivateProviderSettingsSchema,
  type ByokOwner,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { encryptByokForStorage } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-client';
import { GatewayAuthenticationError, type GatewayProviderOptions } from '@ai-sdk/gateway';
import {
  getVercelModelIdOverrides,
  mapModelIdToVercel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { findVercelOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';
import { isAutoSmallFreeModel } from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import type { NonChatVercelModelType } from '@kilocode/web-shared/lib/ai-gateway/providers/non-chat-routes';
import { getKiloEmbeddingModelCatalogFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import {
  getEnhancedOpenRouterModels,
  getOpenRouterTranscriptionModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import {
  isCustomLlmDeniedInCountry,
  requestCountryCode,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/country-deny-list';
import { isEligibleForCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/access';
import { findCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { connectionModels } from '@/lib/byok/connection-models';
import {
  directKeyTestTraits,
  gatewayKeyTestTraits,
  markKeyTestModels,
  type KeyTestCandidate,
  type KeyTestTraits,
} from '@/lib/byok/key-test-model';
import { getPreferredModels } from '@kilocode/web-shared/lib/ai-gateway/preferred-models';
import type {
  DirectByokModel,
  DirectByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/types';
import DIRECT_BYOK_PROVIDERS from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-definitions';
import {
  createAiSdkProvider,
  directByokProviderForKey,
  directByokEstimatePricing,
  findDirectByokProvider,
  formatDirectByokModelId,
  getDirectByokModel,
  getDirectByokModelChatApis,
  getDirectByokUpstreamModelId,
  listCatalogModelsOfProvider,
  offersCatalogMode,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { isByokPrivateProvidersEnabled } from '@/lib/byok/private-provider-feature';
import { BYOK_PROVIDERS, getByokProviderDisplayName } from '@/lib/byok/provider-names';
import { sortByokKeysInRouteOrder } from '@kilocode/web-shared/lib/ai-gateway/byok/route-order';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import {
  generateByokPrivateProviderId,
  isByokPrivateProviderId,
  parseByokPrivateProviderCredentials,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import { isByokServableCatalogModelId } from '@kilocode/web-shared/lib/ai-gateway/byok/servable-catalog-model';
import {
  BYOK_PRIVATE_PROVIDER_MAX_MODELS,
  type ByokPrivateProviderCredentials,
  type ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import {
  ByokPrivateProviderRequestError,
  fetchByokPrivateProviderModels,
  findByokPrivateProviderBaseUrlViolation,
} from '@/lib/byok/private-provider-upstream';
import { testByokPrivateProvider } from '@/lib/byok/private-provider-test';
import {
  loadModelsDevCatalogForPrivateProvider,
  loadModelsDevProvidersForPrivateProvider,
  proposeByokPrivateProviderFromModelsDev,
} from '@/lib/byok/private-provider-models-dev';
import { loadModelsDevPricingCatalog } from '@/lib/providers/direct-byok/models-dev';
import {
  findPrivateProviderCredentialsChange,
  findPrivateProviderModelsUrlChange,
  getPrivateProviderOrigin,
  PRIVATE_PROVIDER_CREDENTIALS_CHANGE_MESSAGES,
} from '@/lib/byok/private-provider-origin';
import {
  getByokPrivateModelBaseUrls,
  getByokPrivateProviderModelsUrl,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/route';

const KEYS_CHANGED_MESSAGE = 'Your API keys changed. Reload the page and try again.';
const CATALOG_MODE_FORBIDDEN_MESSAGE =
  'Only organization owners and admins can change the Kilo catalog model ID setting.';
const PRIVATE_PROVIDER_NOT_FOUND_MESSAGE = 'BYOK private provider not found';
const PRIVATE_PROVIDER_CHANGED_MESSAGE = 'The private provider changed; reload and try again';
const PRIVATE_PROVIDER_UNREADABLE_DEFINITION_MESSAGE =
  'The saved private provider configuration is no longer valid; enter the credentials again';
const PRIVATE_PROVIDER_CREDENTIALS_UNREADABLE_MESSAGE =
  'The stored private provider credentials could not be read. Try again, or enter the credentials again.';
/** Bounds one key test end to end so a stalled provider cannot outlive the runtime budget. */
export const BYOK_KEY_TEST_TIMEOUT_MS = 30_000;
const logByokWarning = sentryLogger('byok-key-test', 'warning');
const logByokWriteWarning = sentryLogger('byok-key-write', 'warning');

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type BYOKKeyTestOutcome = DistributiveOmit<BYOKKeyTestResult, 'success' | 'message'>;

/**
 * `success` and `message` are legacy: installed app builds predate the outcome
 * union and read only these two fields, so they receive the sentence those
 * builds showed before the union existed. Remove the pair with the next
 * release train.
 */
function testResultWithLegacyCopy(
  result: BYOKKeyTestOutcome,
  context: { providerId?: string; finishReason?: string } = {}
): BYOKKeyTestResult {
  switch (result.outcome) {
    case 'ok':
      return {
        ...result,
        success: true,
        message: `API key test success. Provider: ${result.provider}. Model: ${result.model}.`,
      };
    case 'incomplete':
      return {
        ...result,
        success: false,
        message: `API key test failed: ${context.finishReason}`,
      };
    case 'unsupported-provider':
      return {
        ...result,
        success: false,
        message: `Provider ${context.providerId} is no longer supported.`,
      };
    case 'unreadable-key':
      return {
        ...result,
        success: false,
        message: 'API key test failed: the stored key could not be read. Try again later.',
      };
    case 'rejected':
      return {
        ...result,
        success: false,
        message:
          'API key test failed: Vercel AI Gateway rejected this API key. Check that the key is correct and has not been revoked.',
      };
    case 'failed':
      return {
        ...result,
        success: false,
        message: result.detail
          ? `API key test failed: ${result.detail}`
          : 'API key test failed. Check the credential and try again.',
      };
  }
}

function validateUserByokCredential(providerId: string, credential: string) {
  const parsedProviderId = VercelUserByokInferenceProviderIdSchema.safeParse(providerId);
  if (!parsedProviderId.success) return;

  try {
    getVercelInferenceProviderConfigForUserByok({
      providerId: parsedProviderId.data,
      decryptedAPIKey: credential,
    });
  } catch {
    throw new TRPCError({
      code: 'UNPROCESSABLE_CONTENT',
      message: `Invalid credentials for provider: ${providerId}`,
    });
  }
}

const BYOK_KEY_COLUMNS = {
  id: byok_api_keys.id,
  provider_id: byok_api_keys.provider_id,
  created_at: byok_api_keys.created_at,
  updated_at: byok_api_keys.updated_at,
  created_by: byok_api_keys.created_by,
  management_source: byok_api_keys.management_source,
  is_enabled: byok_api_keys.is_enabled,
  settings: byok_api_keys.settings,
  organization_id: byok_api_keys.organization_id,
};

function inRouteOrder<T extends { provider_id: string; settings: unknown }>(keys: T[]): T[] {
  const prioritized = keys.map(key => ({
    key,
    providerId: key.provider_id,
    priority: getByokKeyPriority(parseByokSettings(key.settings)),
  }));
  return sortByokKeysInRouteOrder(prioritized, entry => entry).map(({ key }) => key);
}

function ownedKeys(owner: ByokOwner) {
  return eq(
    owner.type === 'organization' ? byok_api_keys.organization_id : byok_api_keys.kilo_user_id,
    owner.id
  );
}

async function writeKeyPriorities(
  tx: DrizzleTransaction,
  owner: ByokOwner,
  keyIds: readonly string[]
) {
  for (const [priority, id] of keyIds.entries()) {
    await tx
      .update(byok_api_keys)
      .set({ settings: sql`${byok_api_keys.settings} || ${JSON.stringify({ priority })}::jsonb` })
      .where(and(eq(byok_api_keys.id, id), ownedKeys(owner)));
  }
}

type BYOKKeyRow = Omit<
  BYOKApiKeyResponse,
  | 'provider_name'
  | 'serve_catalog_models'
  | 'supports_catalog_mode'
  | 'can_change_catalog_mode'
  | 'private_provider'
> & { settings: unknown; organization_id: string | null };

/**
 * Catalog mode decides whether organization model and provider policies apply to the key, so on organization
 * keys only the roles that edit those policies may change it.
 */
function canChangeCatalogMode(organizationRole: OrganizationRole | null) {
  return organizationRole === null || canManageOrganization(organizationRole);
}

/** The private provider definition names the organization's upstream, so only the roles that manage keys see it. */
function canReadPrivateProviderDefinition(organizationRole: OrganizationRole | null) {
  return (
    organizationRole === null ||
    (ORGANIZATION_BILLING_ROLES as readonly OrganizationRole[]).includes(organizationRole)
  );
}

async function supportsCatalogMode(providerId: string) {
  if (isByokPrivateProviderId(providerId)) return true;
  const provider = findDirectByokProvider(providerId);
  return provider !== undefined && offersCatalogMode(provider);
}

async function rejectUnsupportedCatalogMode(providerId: string) {
  if (!(await supportsCatalogMode(providerId))) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Provider ${providerId} does not support Kilo catalog model IDs.`,
    });
  }
}

async function toBYOKApiKeyResponse(
  { settings, organization_id, ...key }: BYOKKeyRow,
  organizationRole: OrganizationRole | null
): Promise<BYOKApiKeyResponse> {
  // A stored definition that no longer parses is listed without it, so the rest of the list still loads.
  const definition = readByokPrivateProviderDefinition({
    provider_id: key.provider_id,
    organization_id,
    settings,
  });
  const supportsCatalog = await supportsCatalogMode(key.provider_id);
  const serveCatalogModels = servesCatalogModels(parseByokSettings(settings));
  return {
    ...key,
    provider_name: definition?.name ?? getByokProviderDisplayName(key.provider_id),
    private_provider:
      definition && canReadPrivateProviderDefinition(organizationRole) ? definition : null,
    serve_catalog_models: serveCatalogModels,
    supports_catalog_mode: supportsCatalog,
    // An enabled key can always leave catalog mode, even after its provider loses its mappings.
    can_change_catalog_mode:
      (supportsCatalog || serveCatalogModels) &&
      key.management_source === 'user' &&
      canChangeCatalogMode(organizationRole),
  };
}

async function rejectUnavailablePrivateProviders(organizationId: string) {
  if (!(await isByokPrivateProvidersEnabled(organizationId))) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'BYOK private providers are not available yet.',
    });
  }
}

/**
 * Applies the upstream URL policy to every base URL `definition`'s models use. The policy depends
 * only on the scheme and host, so each origin is checked once.
 */
async function rejectDisallowedPrivateProviderUrls(definition: ByokPrivateProviderDefinition) {
  const byOrigin = new Map<string, string>();
  for (const baseUrl of getByokPrivateModelBaseUrls(definition)) {
    const origin = getPrivateProviderOrigin(baseUrl) ?? baseUrl;
    if (!byOrigin.has(origin)) byOrigin.set(origin, baseUrl);
  }
  const violations = await Promise.all(
    [...byOrigin.values()].map(findByokPrivateProviderBaseUrlViolation)
  );
  const violation = violations.find(found => found !== null);
  if (violation) throw new TRPCError({ code: 'BAD_REQUEST', message: violation });
}

/**
 * A model's own catalog mode decides, like the key's, whether organization model and provider
 * policies apply to it, so only the roles that may change catalog mode may set or change it.
 */
function rejectModelCatalogModeChanges(
  organizationRole: OrganizationRole | null,
  stored: ByokPrivateProviderDefinition | null,
  definition: ByokPrivateProviderDefinition
) {
  if (canChangeCatalogMode(organizationRole)) return;
  const storedModes = new Map(
    (stored?.models ?? []).map(model => [model.id, model.serve_catalog_models])
  );
  const changed = definition.models.some(
    model => model.serve_catalog_models !== storedModes.get(model.id)
  );
  if (changed) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: CATALOG_MODE_FORBIDDEN_MESSAGE,
    });
  }
}

/** The organization's private provider key `id`, or NOT_FOUND for any other key. */
async function findOrganizationPrivateProviderKey(organizationId: string, id: string) {
  const [key] = await db
    .select({
      id: byok_api_keys.id,
      organization_id: byok_api_keys.organization_id,
      kilo_user_id: byok_api_keys.kilo_user_id,
      provider_id: byok_api_keys.provider_id,
      encrypted_api_key_envelope: byok_api_keys.encrypted_api_key_envelope,
      management_source: byok_api_keys.management_source,
      settings: byok_api_keys.settings,
    })
    .from(byok_api_keys)
    .where(and(eq(byok_api_keys.id, id), eq(byok_api_keys.organization_id, organizationId)));
  if (!key || !isByokPrivateProviderId(key.provider_id)) {
    throw new TRPCError({ code: 'NOT_FOUND', message: PRIVATE_PROVIDER_NOT_FOUND_MESSAGE });
  }
  return key;
}

/**
 * The stored definition of private provider key `key`, or BAD_REQUEST when it no longer parses: its
 * credentials can then only be replaced, together with the definition.
 */
function readStoredPrivateProviderDefinition(
  key: Parameters<typeof readByokPrivateProviderDefinition>[0]
): ByokPrivateProviderDefinition {
  const stored = readByokPrivateProviderDefinition(key);
  if (!stored) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: PRIVATE_PROVIDER_UNREADABLE_DEFINITION_MESSAGE,
    });
  }
  return stored;
}

/**
 * Stored credentials may only be kept for the same provider type and credentials type, and sent
 * only to the hosts they were saved for (`findPrivateProviderCredentialsChange`).
 */
function rejectPrivateProviderCredentialsChange(
  key: Parameters<typeof readByokPrivateProviderDefinition>[0],
  definition: ByokPrivateProviderDefinition
): void {
  const change = findPrivateProviderCredentialsChange(
    readStoredPrivateProviderDefinition(key),
    definition
  );
  if (change) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: PRIVATE_PROVIDER_CREDENTIALS_CHANGE_MESSAGES[change],
    });
  }
}

/** The credentials must be of the type the definition says they are. */
function rejectCredentialsTypeMismatch(
  credentials: ByokPrivateProviderCredentials,
  connection: Pick<ByokPrivateProviderDefinition, 'credentials_type'>
): void {
  if (credentials.type !== connection.credentials_type) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `The credentials must be of type ${connection.credentials_type}, as the private provider says`,
    });
  }
}

async function decryptPrivateProviderCredentials(
  row: Parameters<typeof decryptByokRow>[0]
): Promise<ByokPrivateProviderCredentials | null> {
  try {
    return parseByokPrivateProviderCredentials((await decryptByokRow(row)).decryptedAPIKey);
  } catch (e) {
    logByokWarning('Could not decrypt BYOK private provider credentials', {
      providerId: row.provider_id,
      message: e instanceof Error ? e.message : undefined,
    });
    return null;
  }
}

function rejectManagedKeyMutation(managementSource: 'user' | 'coding_plan') {
  if (managementSource === 'coding_plan') {
    throw new TRPCError({
      code: 'CONFLICT',
      message: MANAGED_KEY_READ_ONLY_MESSAGE,
    });
  }
}

/**
 * The owner's fall-back-to-Kilo-credits setting, read from the primary so the settings page shows
 * what was just saved.
 */
async function readKiloCreditsFallback(userId: string, organizationId: string | undefined) {
  if (organizationId) {
    const organization = await getOrganizationById(organizationId);
    if (!organization) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
    }
    return {
      enabled: resolveByokKiloCreditsFallback({
        kind: 'organization',
        settings: organization.settings,
      }),
    };
  }
  const [user] = await db
    .select({ byok_kilo_credits_fallback: kilocode_users.byok_kilo_credits_fallback })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId));
  if (!user) throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
  return { enabled: resolveByokKiloCreditsFallback({ kind: 'user', user }) };
}

type ModelsByProvider = Record<string, ByokModel[]>;

function compareModels(a: ByokModel, b: ByokModel) {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

// Preserve the existing name (id) responses for API and MCP clients.
function modelLabels(providers: ModelsByProvider) {
  return Object.fromEntries(
    Object.entries(providers).map(([provider, models]) => [
      provider,
      models.map(({ name, id }) => `${name} (${id})`).sort(),
    ])
  );
}

/** Key tests call direct providers over Chat Completions (`createAiSdkProvider`). */
function canTestDirectModel(provider: DirectByokProvider, model: DirectByokModel) {
  return getDirectByokModelChatApis(provider, model).includes('chat_completions');
}

async function listDirectModels(
  provider: DirectByokProvider,
  entries: ReadonlyArray<{ id: string; name: string; model: DirectByokModel }>
): Promise<ByokModel[]> {
  const recommended = new Set(await getPreferredModels());
  return markKeyTestModels(
    entries
      .map(({ id, name, model }) => ({
        id,
        name,
        costTracking: !!directByokEstimatePricing(provider.id, model),
        test: canTestDirectModel(provider, model)
          ? directKeyTestTraits(model, recommended.has(model.catalog_model_id ?? ''))
          : undefined,
      }))
      .sort(compareModels)
  );
}

async function fetchCatalogModeSupportedModels(): Promise<ModelsByProvider> {
  const openRouterModelMetadata = await getOpenRouterModelsMetadataFromDatabase();
  const result: ModelsByProvider = {};
  for (const provider of DIRECT_BYOK_PROVIDERS) {
    const entries = await listCatalogModelsOfProvider(provider);
    if (entries.length === 0) continue;
    result[provider.id] = await listDirectModels(
      provider,
      entries.map(({ catalogModelId, model }) => ({
        id: catalogModelId,
        name: openRouterModelMetadata[catalogModelId]?.name ?? model.name,
        model,
      }))
    );
  }
  return result;
}

/** The models a direct provider serves under its own prefixed ids. */
async function fetchDirectModels(provider: DirectByokProvider): Promise<ByokModel[]> {
  const models = await provider.models();
  return listDirectModels(
    provider,
    models.map(model => ({
      id: formatDirectByokModelId(provider, model),
      name: model.name,
      model,
    }))
  );
}

async function readGatewayModelMetadata() {
  const [vercelModelMetadata, openRouterModelMetadata] = await Promise.all([
    getVercelModelsMetadataFromDatabase(),
    getOpenRouterModelsMetadataFromDatabase(),
  ]);

  if (Object.keys(vercelModelMetadata).length === 0) {
    throw new Error(
      'No Vercel model metadata in the database, refresh the metadata cache in the admin panel at ' +
        MODELS_BY_PROVIDER_ADMIN_URL
    );
  }

  if (Object.keys(openRouterModelMetadata).length === 0) {
    throw new Error(
      'No OpenRouter model metadata in the database, refresh the metadata cache in the admin panel at ' +
        MODELS_BY_PROVIDER_ADMIN_URL
    );
  }

  return { vercelModelMetadata, openRouterModelMetadata };
}

type GatewayModelMetadata = Awaited<ReturnType<typeof readGatewayModelMetadata>>;

/** The chat models of gateway keys and of provider keys sent through Vercel. */
async function fetchGatewayChatModels({
  vercelModelMetadata,
  openRouterModelMetadata,
}: GatewayModelMetadata): Promise<ModelsByProvider> {
  const recommended = new Set(await getPreferredModels());
  const candidates: Record<string, KeyTestCandidate[]> = {};

  // OpenRouter and Vercel report costs, including for provider keys routed through Vercel.
  const addSupportedModel = (
    providerId: string,
    { id, name }: { id: string; name: string },
    test: KeyTestTraits | undefined
  ) => {
    (candidates[providerId] ??= []).push({ id, name, costTracking: true, test });
  };

  const addGatewayModel = async (model: { id: string; name: string }) => {
    const vercelModel = vercelModelMetadata[await mapModelIdToVercel(model.id)];
    for (const providerId of await getModelGatewayUserByokProviders(model.id)) {
      const served = providerId === 'openrouter' ? openRouterModelMetadata[model.id] : vercelModel;
      const test =
        served &&
        gatewayKeyTestTraits(served, {
          modelId: model.id,
          endpoints: served.endpoints,
          recommended: recommended.has(model.id),
        });
      addSupportedModel(providerId, model, test);
    }
    if (vercelModel?.type !== 'language') return;
    const endpointsByProvider = Map.groupBy(vercelModel.endpoints, endpoint =>
      getVercelUserByokProviderIdForEndpoint(endpoint.provider_name ?? endpoint.tag)
    );
    for (const [providerId, endpoints] of endpointsByProvider) {
      if (!providerId) continue;
      // Kilo recommends the most capable model of a vendor, so its cheapest one tests a key faster.
      const test = gatewayKeyTestTraits(vercelModel, {
        modelId: model.id,
        endpoints,
        recommended: false,
      });
      addSupportedModel(providerId, model, test);
    }
  };

  // System One models are listed with their label below.
  const systemOneModelIds = new Set(getSystemOneModelIds(openRouterModelMetadata));
  const openRouterModels = Object.values(openRouterModelMetadata);
  for (const openRouterModel of openRouterModels) {
    if (isAutoSmallFreeModel(openRouterModel.id) || systemOneModelIds.has(openRouterModel.id)) {
      continue;
    }
    await addGatewayModel(openRouterModel);
  }

  const vercelOnlyModels = findVercelOnlyModels({
    openRouterModelIds: Object.keys(openRouterModelMetadata),
    openRouterModels,
    vercelMetadata: vercelModelMetadata,
    overrides: await getVercelModelIdOverrides(),
  });
  for (const vercelOnlyModel of vercelOnlyModels) {
    await addGatewayModel({ id: vercelOnlyModel.id, name: vercelOnlyModel.name });
  }

  return Object.fromEntries(
    Object.entries(candidates).map(([providerId, models]) => [
      providerId,
      markKeyTestModels(models.sort(compareModels)),
    ])
  );
}

async function fetchSupportedModels(): Promise<ModelsByProvider> {
  const metadata = await readGatewayModelMetadata();
  const { vercelModelMetadata, openRouterModelMetadata } = metadata;
  const result = await fetchGatewayChatModels(metadata);

  const addSupportedModel = (providerId: string, { id, name }: { id: string; name: string }) => {
    (result[providerId] ??= []).push({ id, name, costTracking: true });
  };

  // Embeddings and System One use the OpenRouter key, the Vercel AI Gateway key, and provider keys
  // sent through Vercel, but only for OpenRouter catalog ids Vercel serves under the mapped id.
  // Direct BYOK keys never serve them. Transcriptions use only the OpenRouter key.
  const addNonChatModel = async (
    model: { id: string; name: string },
    endpoint: { label: string; vercelType?: NonChatVercelModelType }
  ) => {
    if (!(await isGatewayUserByokEligibleModel(model.id))) return;
    const labelled = { id: model.id, name: `${model.name}, ${endpoint.label}` };
    addSupportedModel('openrouter', labelled);
    if (!endpoint.vercelType) return;
    const vercelModel = vercelModelMetadata[await mapModelIdToVercel(model.id)];
    if (vercelModel?.type !== endpoint.vercelType) return;
    addSupportedModel('vercel-ai-gateway', labelled);
    for (const vercelEndpoint of vercelModel.endpoints) {
      const providerId = getVercelUserByokProviderIdForEndpoint(
        vercelEndpoint.provider_name ?? vercelEndpoint.tag
      );
      if (providerId) addSupportedModel(providerId, labelled);
    }
  };
  for (const modelId of getSystemOneModelIds(openRouterModelMetadata)) {
    if (modelId.startsWith('~')) continue;
    const model = openRouterModelMetadata[modelId];
    await addNonChatModel(
      { id: modelId, name: model?.name ?? modelId },
      { label: 'System One', vercelType: 'evaluation' }
    );
  }
  for (const model of (await getKiloEmbeddingModelCatalogFromDatabase())?.models ?? []) {
    await addNonChatModel(model, { label: 'embeddings', vercelType: 'embedding' });
  }
  const transcriptionModels = await getOpenRouterTranscriptionModels().catch(() => null);
  for (const model of transcriptionModels?.data ?? []) {
    await addNonChatModel(model, { label: 'transcription' });
  }

  for (const provider of DIRECT_BYOK_PROVIDERS) {
    const models = await fetchDirectModels(provider);
    if (models.length > 0) result[provider.id] = models;
  }

  for (const models of Object.values(result)) {
    models.sort(compareModels);
  }

  return result;
}

/** The direct model listed as `modelId`, under its prefixed id or the catalog id it serves. */
async function findDirectTestModel(provider: DirectByokProvider, modelId: string) {
  const served = await getDirectByokModel(modelId, [provider]);
  if (served) return served.model;
  const entries = await listCatalogModelsOfProvider(provider);
  return entries.find(entry => entry.catalogModelId === modelId)?.model;
}

type KeyTestTarget =
  | { kind: 'direct'; provider: DirectByokProvider; model: DirectByokModel }
  /** `modelId` is the id the gateway knows the model by. */
  | { kind: 'gateway'; modelId: string };

/** A fetch that carries `signal` on every request, including ones the SDK makes on its own. */
function fetchWithSignal(signal: AbortSignal) {
  return (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    globalThis.fetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    });
}

/**
 * The model to test a key of `providerId` with: the one listed as `modelId`, or the provider's
 * default. Null when the provider does not serve `modelId`, or no model that a test can call.
 */
async function resolveKeyTestTarget(
  providerId: UserByokProviderId,
  modelId: string | undefined
): Promise<KeyTestTarget | null> {
  const provider = findDirectByokProvider(providerId);
  if (provider) {
    const id =
      modelId ?? (await fetchDirectModels(provider)).find(model => model.keyTest === 'default')?.id;
    const model = id && (await findDirectTestModel(provider, id));
    return model && canTestDirectModel(provider, model)
      ? { kind: 'direct', provider, model }
      : null;
  }
  const models = (await fetchGatewayChatModels(await readGatewayModelMetadata()))[providerId] ?? [];
  const model = models.find(({ id, keyTest }) =>
    modelId === undefined ? keyTest === 'default' : id === modelId && keyTest !== undefined
  );
  if (!model) return null;
  return {
    kind: 'gateway',
    modelId: providerId === 'openrouter' ? model.id : await mapModelIdToVercel(model.id),
  };
}

/**
 * Tests a credential of any provider except a private one with a small request to `modelId`, an id
 * `listModelDetails` lists for the provider, or to the provider's default test model.
 */
async function testProviderCredential(
  credential: { providerId: UserByokProviderId; decryptedAPIKey: string },
  modelId: string | undefined,
  callerSignal?: AbortSignal
): Promise<BYOKKeyTestResult> {
  const timeoutSignal = AbortSignal.timeout(BYOK_KEY_TEST_TIMEOUT_MS);
  const requestSignal = callerSignal
    ? AbortSignal.any([timeoutSignal, callerSignal])
    : timeoutSignal;
  let target: KeyTestTarget | null;
  try {
    target = await untilAborted(
      resolveKeyTestTarget(credential.providerId, modelId),
      requestSignal
    );
  } catch (e) {
    throwIfCallerAborted(callerSignal, e);
    if (timeoutSignal.aborted) {
      logByokWarning('BYOK key test request timed out', {
        providerId: credential.providerId,
        timeoutMs: BYOK_KEY_TEST_TIMEOUT_MS,
      });
      return testResultWithLegacyCopy({
        outcome: 'failed',
        detail: 'the provider did not respond in time. Try again.',
      });
    }
    logByokWarning('BYOK key test could not load the models of the provider', {
      providerId: credential.providerId,
      message: e instanceof Error ? e.message : undefined,
    });
    return testResultWithLegacyCopy({
      outcome: 'failed',
      detail: 'the models of this provider could not be loaded. Try again later.',
    });
  }
  if (!target) {
    if (modelId !== undefined) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `${getByokProviderDisplayName(credential.providerId)} keys cannot be tested with ${modelId}. Choose another model.`,
      });
    }
    return testResultWithLegacyCopy({
      outcome: 'failed',
      detail: 'no model is available to test keys of this provider.',
    });
  }
  return testProviderCredentialWithTarget(credential, target, {
    timeoutSignal,
    requestSignal,
    callerSignal,
  });
}

async function testProviderCredentialWithTarget(
  credential: { providerId: UserByokProviderId; decryptedAPIKey: string },
  target: KeyTestTarget,
  {
    timeoutSignal,
    requestSignal,
    callerSignal,
  }: {
    timeoutSignal: AbortSignal;
    requestSignal: AbortSignal;
    callerSignal?: AbortSignal;
  }
): Promise<BYOKKeyTestResult> {
  const platformCredentialUnavailable = new Error('Gateway platform credential is unavailable');
  const boundedFetch = fetchWithSignal(requestSignal);

  async function setup() {
    const provider = credential.providerId;
    if (target.kind === 'direct') {
      const aiSdkProvider = await untilAborted(
        createAiSdkProvider(
          target.provider,
          providerApiKeyHeaderValue(credential.decryptedAPIKey, 'raw'),
          target.model.id
        ),
        requestSignal
      );
      return {
        finalProvider: provider,
        model: aiSdkProvider(getDirectByokUpstreamModelId(target.provider, target.model)),
      };
    }
    const model = target.modelId;

    if (provider === GatewayUserByokProviderIdSchema.enum['vercel-ai-gateway']) {
      const userGateway = createGateway({
        apiKey: providerApiKeyHeaderValue(credential.decryptedAPIKey, 'raw'),
        fetch: boundedFetch,
      });
      return {
        finalProvider: provider,
        model: userGateway(model),
        // generateText replaces a gateway authentication error with
        // developer setup instructions; the credits lookup surfaces a
        // rejected key as the gateway's own error instead.
        verifyCredential: () => userGateway.getCredits(),
      };
    }

    if (provider === GatewayUserByokProviderIdSchema.enum.openrouter) {
      return {
        finalProvider: provider,
        model: createOpenAICompatible({
          name: 'openrouter',
          baseURL: OPENROUTER.apiUrl,
          apiKey: providerApiKeyHeaderValue(credential.decryptedAPIKey, 'raw'),
          headers: ATTRIBUTION_HEADERS,
          fetch: boundedFetch,
        })(model),
      };
    }

    const [finalProvider, byokList] = getVercelInferenceProviderConfigForUserByok(credential);
    const apiKey = await untilAborted(
      resolveProviderApiKey(VERCEL_AI_GATEWAY.apiKey),
      requestSignal
    ).catch((error: unknown) => {
      if (requestSignal.aborted) throw error;
      if (!serverSecretFromSts('AI_GATEWAY_PROVIDER_API_KEY')) throw error;
      throw platformCredentialUnavailable;
    });
    return {
      finalProvider,
      model: createGateway({ apiKey, fetch: boundedFetch })(model),
      providerOptions: {
        gateway: {
          only: [finalProvider],
          byok: { [finalProvider]: byokList },
        } satisfies GatewayProviderOptions,
      },
    };
  }

  try {
    const { finalProvider, model, providerOptions, verifyCredential } = await setup();
    await verifyCredential?.();
    const output = await generateText({
      model,
      prompt: 'Say hi',
      maxOutputTokens: 1000,
      maxRetries: 0,
      abortSignal: requestSignal,
      providerOptions,
    });

    // A reasoning model can spend all output tokens before it answers, which still proves the key works.
    if (output.finishReason !== 'stop' && output.finishReason !== 'length') {
      logByokWarning('BYOK key test returned an unsuccessful completion', {
        providerId: credential.providerId,
      });
      return testResultWithLegacyCopy(
        { outcome: 'incomplete' },
        { finishReason: output.finishReason }
      );
    }

    const metadata = output.providerMetadata?.gateway?.routing as
      | { originalModelId?: string; finalProvider?: string }
      | undefined;

    const testedProvider = metadata?.finalProvider ?? finalProvider;
    const testedModel = metadata?.originalModelId ?? model.modelId;

    return testResultWithLegacyCopy({
      outcome: 'ok',
      provider: testedProvider,
      model: testedModel,
    });
  } catch (e) {
    throwIfCallerAborted(callerSignal, e);
    if (timeoutSignal.aborted) {
      logByokWarning('BYOK key test request timed out', {
        providerId: credential.providerId,
        timeoutMs: BYOK_KEY_TEST_TIMEOUT_MS,
      });
      return testResultWithLegacyCopy({
        outcome: 'failed',
        detail: 'the provider did not respond in time. Try again.',
      });
    }
    const message =
      e === platformCredentialUnavailable
        ? platformCredentialUnavailable.message
        : 'BYOK key test request failed';
    logByokWarning('BYOK key test request failed', {
      providerId: credential.providerId,
      message,
    });
    if (
      credential.providerId === GatewayUserByokProviderIdSchema.enum['vercel-ai-gateway'] &&
      GatewayAuthenticationError.isInstance(e)
    ) {
      return testResultWithLegacyCopy({ outcome: 'rejected' });
    }
    return testResultWithLegacyCopy({ outcome: 'failed', detail: message });
  }
}

export const byokRouter = createTRPCRouter({
  listSupportedModels: baseProcedure
    .output(z.record(z.string(), z.array(z.string())))
    .query(async () => modelLabels(await fetchSupportedModels())),

  /** The models a key of each direct BYOK provider serves in catalog mode, listed by catalog id. */
  listCatalogModeSupportedModels: baseProcedure
    .output(z.record(z.string(), z.array(z.string())))
    .query(async () => modelLabels(await fetchCatalogModeSupportedModels())),

  listModelDetails: baseProcedure
    .input(z.object({ catalogMode: z.boolean() }))
    .output(z.record(z.string(), z.array(ByokModelSchema)))
    .query(({ input }) =>
      input.catalogMode ? fetchCatalogModeSupportedModels() : fetchSupportedModels()
    ),

  listConnectionModels: baseProcedure
    .input(z.object({ connection: z.enum(['chatgpt', 'claude']) }))
    .output(z.array(ByokModelSchema))
    .query(async ({ ctx, input }) => {
      const catalog = await getEnhancedOpenRouterModels({
        countryCode: requestCountryCode(ctx.headersList),
        includeEnkrypt: false,
      });
      return connectionModels(input.connection, catalog.data);
    }),

  /** Whether BYOK private providers can be added. */
  privateProvidersEnabled: baseProcedure
    .input(ListBYOKKeysInputSchema)
    .output(z.boolean())
    .query(async ({ input, ctx }) => {
      // A tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      return isByokPrivateProvidersEnabled(input.organizationId);
    }),

  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokRead })
    .input(ListBYOKKeysInputSchema)
    .output(z.array(BYOKApiKeyResponseSchema))
    .query(async ({ input, ctx }): Promise<BYOKApiKeyResponse[]> => {
      const { organizationId } = input;
      // A tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, organizationId);

      // If organizationId provided, verify membership; otherwise use user's own keys
      const organizationRole = organizationId
        ? await ensureOrganizationAccess(ctx, organizationId)
        : null;

      const keys = await db
        .select(BYOK_KEY_COLUMNS)
        .from(byok_api_keys)
        .where(
          organizationId
            ? eq(byok_api_keys.organization_id, organizationId)
            : eq(byok_api_keys.kilo_user_id, ctx.user.id)
        )
        .orderBy(...BYOK_KEY_ORDER);

      // Map provider_id to provider_name (will be enhanced in UI with actual provider names)
      return Promise.all(
        inRouteOrder(keys).map(key => toBYOKApiKeyResponse(key, organizationRole))
      );
    }),

  /**
   * The providers a key can be added for, in the add form's order. Resolved on
   * the server so every client offers the same list and validation: the mobile
   * picker and the web select read this one query instead of each carrying a
   * copy of the provider table.
   */
  listProviders: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokRead })
    .input(ListBYOKKeysInputSchema)
    .output(z.array(z.object({ id: UserByokProviderIdSchema, name: z.string() })))
    .query(async ({ input, ctx }) => {
      // A tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      return [...BYOK_PROVIDERS];
    }),

  /**
   * Sets the priority of every scoped key: each request uses the first key in this order that can
   * serve it. The ChatGPT connection is not a listed key and keeps its own step.
   */
  reorder: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokWrite })
    .input(ReorderBYOKKeysInputSchema)
    .output(z.array(BYOKApiKeyResponseSchema))
    .mutation(async ({ input, ctx }): Promise<BYOKApiKeyResponse[]> => {
      const { organizationId } = input;
      // A tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, organizationId);
      const organizationRole = organizationId
        ? await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_MANAGE_ROLES)
        : null;
      const owner = byokOwner(ctx.user.id, organizationId);
      const keys = await db.transaction(async tx => {
        const owned = await tx
          .select({ id: byok_api_keys.id })
          .from(byok_api_keys)
          .where(and(ownedKeys(owner), ne(byok_api_keys.provider_id, OPENAI_CHATGPT_PROVIDER_ID)))
          .for('update');
        const ownedIds = new Set(owned.map(key => key.id));
        if (owned.length !== input.keyIds.length || input.keyIds.some(id => !ownedIds.has(id))) {
          throw new TRPCError({ code: 'CONFLICT', message: KEYS_CHANGED_MESSAGE });
        }
        await writeKeyPriorities(tx, owner, input.keyIds);
        if (organizationId) {
          await createAuditLog({
            action: 'organization.settings.change',
            actor_email: ctx.user.google_user_email,
            actor_id: ctx.user.id,
            actor_name: ctx.user.google_user_name,
            details: { id: 'setting.byokPriorities' },
            message: 'Updated BYOK key priorities',
            organization_id: organizationId,
            tx,
          });
        }
        return tx
          .select(BYOK_KEY_COLUMNS)
          .from(byok_api_keys)
          .where(ownedKeys(owner))
          .orderBy(...BYOK_KEY_ORDER);
      });
      return Promise.all(
        inRouteOrder(keys).map(key => toBYOKApiKeyResponse(key, organizationRole))
      );
    }),

  /**
   * The routes a request for a catalog model would try with the owner's keys, in order. Reads key
   * metadata only and never decrypts a key.
   */
  previewRouting: baseProcedure
    .input(PreviewBYOKRoutingInputSchema)
    .output(ByokRoutingPreviewSchema)
    .query(async ({ input, ctx }) => {
      const { organizationId, modelId, apiKind } = input;
      // A tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, organizationId);
      if (organizationId) {
        await ensureOrganizationAccess(ctx, organizationId);
      }
      const { enabled } = await readKiloCreditsFallback(ctx.user.id, organizationId);
      return previewByokRouting({
        fromDb: db,
        owner: byokOwner(ctx.user.id, organizationId),
        requestedModel: modelId.toLowerCase(),
        apiKind,
        kiloCreditsFallback: enabled,
        canUseCustomLlm: async () => {
          const customLlm = await findCustomLlm(modelId);
          return (
            customLlm !== null &&
            // As in the model lists, an unknown country hides nothing.
            !isCustomLlmDeniedInCountry(
              customLlm.definition,
              requestCountryCode(ctx.headersList)
            ) &&
            (await isEligibleForCustomLlm(customLlm, ctx.user, organizationId))
          );
        },
      });
    }),

  /**
   * Whether a request the owner's BYOK cannot serve continues on Kilo credits. Any organization
   * member reads it, because it governs their requests too.
   */
  getKiloCreditsFallback: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokRead })
    .input(ListBYOKKeysInputSchema)
    .output(KiloCreditsFallbackSchema)
    .query(async ({ input, ctx }) => {
      const { organizationId } = input;
      assertSignedOrganizationScope(ctx, organizationId);
      if (organizationId) {
        await ensureOrganizationAccess(ctx, organizationId);
      }
      return readKiloCreditsFallback(ctx.user.id, organizationId);
    }),

  /** Turns the Kilo credits fallback on or off. Only organization owners and admins change an organization's. */
  setKiloCreditsFallback: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokWrite })
    .input(SetKiloCreditsFallbackInputSchema)
    .output(KiloCreditsFallbackSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, enabled } = input;
      assertSignedOrganizationScope(ctx, organizationId);
      if (!organizationId) {
        await db
          .update(kilocode_users)
          .set({ byok_kilo_credits_fallback: enabled })
          .where(eq(kilocode_users.id, ctx.user.id));
        return { enabled };
      }
      await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_MANAGE_ROLES);
      await db.transaction(async tx => {
        let previouslyEnabled = enabled;
        await mutateOrganizationSettings(
          organizationId,
          organization => {
            previouslyEnabled = resolveByokKiloCreditsFallback({
              kind: 'organization',
              settings: organization.settings,
            });
            return {
              ...organization.settings,
              byok_kilo_credits_fallback: enabled,
            };
          },
          tx
        );
        if (previouslyEnabled === enabled) return;
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          message: `BYOK fallback to Kilo credits turned ${enabled ? 'on' : 'off'}`,
          organization_id: organizationId,
          tx,
        });
      });
      return { enabled };
    }),

  create: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokWrite })
    .input(CreateBYOKKeyInputSchema)
    .use(async ({ ctx, input, next }) => {
      // The credential's signed organization decides the target before the resolver reads or
      // stores anything; a tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, input.organizationId);
      return next();
    })
    .output(BYOKApiKeyResponseSchema)
    .mutation(async ({ input, ctx }): Promise<BYOKApiKeyResponse> => {
      const { organizationId, provider_id, api_key } = input;

      // Storing an organization credential needs a real owner or billing-manager
      // membership: no staff admission or support grant stands in. The credential's signed
      // organization decided above; the organization's live SSO policy decides below.
      const organizationRole = organizationId
        ? await ensureMemberOrganizationAccess(ctx.user, organizationId, ORGANIZATION_BILLING_ROLES)
        : null;
      if (organizationId !== undefined) await assertOrganizationSso(ctx, organizationId);

      if (isByokPrivateProviderId(provider_id)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Private providers are added with createPrivateProvider.',
        });
      }
      validateUserByokCredential(provider_id, api_key);
      const serveCatalogModels = input.serve_catalog_models ?? false;
      if (serveCatalogModels) {
        if (!canChangeCatalogMode(organizationRole)) {
          throw new TRPCError({ code: 'FORBIDDEN', message: CATALOG_MODE_FORBIDDEN_MESSAGE });
        }
        await rejectUnsupportedCatalogMode(provider_id);
      }

      const keyId = crypto.randomUUID();
      const envelope = await encryptByokForStorage({
        apiKey: api_key,
        context: {
          key_id: keyId,
          owner_type: organizationId ? 'organization' : 'user',
          owner_id: organizationId ?? ctx.user.id,
          provider_id,
        },
        actorUserId: ctx.user.id,
      });

      // Insert into database - either org-owned or user-owned
      let newKey: BYOKKeyRow;
      try {
        [newKey] = await db
          .insert(byok_api_keys)
          .values({
            id: keyId,
            organization_id: organizationId ?? null,
            kilo_user_id: organizationId ? null : ctx.user.id,
            provider_id,
            encrypted_api_key_envelope: envelope,
            created_by: ctx.user.id,
            ...(serveCatalogModels && { settings: { serve_catalog_models: true } }),
          })
          .returning(BYOK_KEY_COLUMNS);
      } catch (error) {
        // A second key for the same owner and provider violates the unique
        // constraint. The driver error carries the SQL, its parameters and the
        // envelope, so neither it nor its message may reach the client.
        if (isUniqueViolation(error)) {
          // A coding-plan row owns the provider for this owner, so the refusal
          // names the plan instead of asking for a removal the owner cannot do.
          // This lookup can fail on its own, and a failure here would put the
          // driver's message on the wire, so it answers the generic sentence.
          let existingKey: { management_source: string } | undefined;
          try {
            [existingKey] = await db
              .select({ management_source: byok_api_keys.management_source })
              .from(byok_api_keys)
              .where(
                and(
                  ownedKeys(byokOwner(ctx.user.id, organizationId)),
                  eq(byok_api_keys.provider_id, provider_id)
                )
              );
          } catch (lookupError) {
            logByokWriteWarning('BYOK key conflict lookup failed', {
              providerId: provider_id,
              message: sanitizeErrorForTelemetry(lookupError).message,
            });
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'The key could not be stored. Try again.',
            });
          }
          if (existingKey?.management_source === 'coding_plan') {
            throw new TRPCError({
              code: 'PRECONDITION_FAILED',
              message: MANAGED_KEY_PROVIDER_OCCUPIED_MESSAGE,
            });
          }
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A key for this provider already exists. Remove it before you add another.',
          });
        }
        logByokWriteWarning('BYOK key create failed', {
          providerId: provider_id,
          message: sanitizeErrorForTelemetry(error).message,
        });
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'The key could not be stored. Try again.',
        });
      }

      // Create audit log only for organization keys
      if (organizationId) {
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: { id: 'integration.keyAdded', integration: 'byok', provider: provider_id },
          message: `Added BYOK key for provider: ${provider_id}${serveCatalogModels ? ', with Kilo catalog model IDs' : ''}`,
          organization_id: organizationId,
        });
      }

      return toBYOKApiKeyResponse(newKey, organizationRole);
    }),

  update: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokWrite })
    .input(UpdateBYOKKeyInputSchema)
    .use(async ({ ctx, input, next }) => {
      // The credential's signed organization decides the target before the resolver reads or
      // stores anything; a tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, input.organizationId);
      return next();
    })
    .output(BYOKApiKeyResponseSchema)
    .mutation(async ({ input, ctx }): Promise<BYOKApiKeyResponse> => {
      const { organizationId, id, api_key } = input;

      // Replacing an organization credential needs a real owner or billing-manager
      // membership: no staff admission or support grant stands in. The credential's signed
      // organization decided above; the organization's live SSO policy decides below.
      const organizationRole = organizationId
        ? await ensureMemberOrganizationAccess(ctx.user, organizationId, ORGANIZATION_BILLING_ROLES)
        : null;
      if (organizationId !== undefined) await assertOrganizationSso(ctx, organizationId);

      // Verify key exists and belongs to the organization or user
      const [existingKey] = await db
        .select({
          id: byok_api_keys.id,
          organization_id: byok_api_keys.organization_id,
          kilo_user_id: byok_api_keys.kilo_user_id,
          provider_id: byok_api_keys.provider_id,
          management_source: byok_api_keys.management_source,
        })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, id));

      if (!existingKey) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'BYOK key not found',
        });
      }

      // Verify ownership: org key must match org, user key must match user
      if (organizationId) {
        if (existingKey.organization_id !== organizationId) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'BYOK key not found',
          });
        }
      } else {
        if (existingKey.kilo_user_id !== ctx.user.id) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'BYOK key not found',
          });
        }
      }

      rejectManagedKeyMutation(existingKey.management_source);
      // A key whose provider was removed serves no request, so a new credential would be stored for nothing.
      if (!UserByokProviderIdSchema.safeParse(existingKey.provider_id).success) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Provider ${existingKey.provider_id} is no longer supported. Delete this key instead.`,
        });
      }
      if (isByokPrivateProviderId(existingKey.provider_id)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Private providers are updated with updatePrivateProvider.',
        });
      }
      validateUserByokCredential(existingKey.provider_id, api_key);

      const envelope = await encryptByokForStorage({
        apiKey: api_key,
        context: getByokKmsContext(existingKey),
        actorUserId: ctx.user.id,
      });
      // The update never writes the owner or provider columns, so neither unique
      // (owner, provider) constraint can fire here and there is no conflict
      // branch. Any other driver error must not reach the client with its SQL
      // or parameters.
      let updatedKey: BYOKKeyRow;
      try {
        [updatedKey] = await db
          .update(byok_api_keys)
          .set({ encrypted_api_key_envelope: envelope })
          .where(eq(byok_api_keys.id, id))
          .returning(BYOK_KEY_COLUMNS);
      } catch (error) {
        logByokWriteWarning('BYOK key update failed', {
          providerId: existingKey.provider_id,
          message: sanitizeErrorForTelemetry(error).message,
        });
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'The key could not be saved. Try again.',
        });
      }

      if (!updatedKey) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'BYOK key not found' });
      }

      // Create audit log only for organization keys
      if (existingKey.organization_id) {
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'integration.keyUpdated',
            integration: 'byok',
            provider: existingKey.provider_id,
          },
          message: `Updated BYOK key for provider: ${existingKey.provider_id}`,
          organization_id: existingKey.organization_id,
        });
      }

      return toBYOKApiKeyResponse(updatedKey, organizationRole);
    }),

  setEnabled: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokWrite })
    .input(SetBYOKKeyEnabledInputSchema)
    .output(BYOKApiKeyResponseSchema)
    .mutation(async ({ input, ctx }): Promise<BYOKApiKeyResponse> => {
      const { organizationId, id, is_enabled } = input;
      // A tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, organizationId);

      const organizationRole = organizationId
        ? await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_BILLING_ROLES)
        : null;

      const [existingKey] = await db
        .select({
          organization_id: byok_api_keys.organization_id,
          kilo_user_id: byok_api_keys.kilo_user_id,
          provider_id: byok_api_keys.provider_id,
          management_source: byok_api_keys.management_source,
        })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, id));

      if (!existingKey) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'BYOK key not found',
        });
      }

      if (organizationId) {
        if (existingKey.organization_id !== organizationId) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'BYOK key not found',
          });
        }
      } else {
        if (existingKey.kilo_user_id !== ctx.user.id) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'BYOK key not found',
          });
        }
      }

      rejectManagedKeyMutation(existingKey.management_source);

      const [updatedKey] = await db
        .update(byok_api_keys)
        .set({
          is_enabled,
        })
        .where(eq(byok_api_keys.id, id))
        .returning(BYOK_KEY_COLUMNS);

      if (existingKey.organization_id) {
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'integration.keyToggled',
            integration: 'byok',
            provider: existingKey.provider_id,
            enabled: is_enabled,
          },
          message: `${is_enabled ? 'Enabled' : 'Disabled'} BYOK key for provider: ${existingKey.provider_id}`,
          organization_id: existingKey.organization_id,
        });
      }

      return toBYOKApiKeyResponse(updatedKey, organizationRole);
    }),

  setCatalogMode: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokWrite })
    .input(SetBYOKKeyCatalogModeInputSchema)
    .output(BYOKApiKeyResponseSchema)
    .mutation(async ({ input, ctx }): Promise<BYOKApiKeyResponse> => {
      const { organizationId, id, serve_catalog_models } = input;
      // A tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, organizationId);

      const organizationRole = organizationId
        ? await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_MANAGE_ROLES)
        : null;

      const [existingKey] = await db
        .select({
          organization_id: byok_api_keys.organization_id,
          kilo_user_id: byok_api_keys.kilo_user_id,
          provider_id: byok_api_keys.provider_id,
          management_source: byok_api_keys.management_source,
        })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, id));

      const ownsKey = organizationId
        ? existingKey?.organization_id === organizationId
        : existingKey?.kilo_user_id === ctx.user.id;
      if (!existingKey || !ownsKey) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'BYOK key not found' });
      }

      rejectManagedKeyMutation(existingKey.management_source);
      // Turning catalog mode off stays possible after a provider loses its catalog mappings.
      if (serve_catalog_models) await rejectUnsupportedCatalogMode(existingKey.provider_id);

      const [updatedKey] = await db
        .update(byok_api_keys)
        .set({
          settings: sql`${byok_api_keys.settings} || ${JSON.stringify({ serve_catalog_models })}::jsonb`,
        })
        .where(eq(byok_api_keys.id, id))
        .returning(BYOK_KEY_COLUMNS);

      if (existingKey.organization_id) {
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'integration.keyToggled',
            integration: 'byok',
            provider: existingKey.provider_id,
            enabled: updatedKey.is_enabled,
            catalogModels: serve_catalog_models,
          },
          message: `${serve_catalog_models ? 'Enabled' : 'Disabled'} Kilo catalog model IDs for BYOK key for provider: ${existingKey.provider_id}`,
          organization_id: existingKey.organization_id,
        });
      }

      return toBYOKApiKeyResponse(updatedKey, organizationRole);
    }),

  testApiKey: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokWrite })
    .input(TestBYOKKeyInputSchema)
    .output(BYOKKeyTestResultSchema)
    .mutation(async ({ input, ctx, signal }): Promise<BYOKKeyTestResult> => {
      const { organizationId, id, modelId } = input;
      // A tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, organizationId);

      if (organizationId) {
        await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
      }

      const [existingKey] = await db
        .select({
          id: byok_api_keys.id,
          organization_id: byok_api_keys.organization_id,
          kilo_user_id: byok_api_keys.kilo_user_id,
          provider_id: byok_api_keys.provider_id,
          encrypted_api_key_envelope: byok_api_keys.encrypted_api_key_envelope,
          management_source: byok_api_keys.management_source,
          settings: byok_api_keys.settings,
        })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, id));

      if (!existingKey) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'BYOK key not found' });
      }

      if (organizationId) {
        if (existingKey.organization_id !== organizationId) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'BYOK key not found' });
        }
      } else {
        if (existingKey.kilo_user_id !== ctx.user.id) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'BYOK key not found' });
        }
      }

      const providerId = UserByokProviderIdSchema.safeParse(existingKey.provider_id);
      if (!providerId.success) {
        return testResultWithLegacyCopy(
          { outcome: 'unsupported-provider' },
          { providerId: existingKey.provider_id }
        );
      }

      let decryptedKey: Awaited<ReturnType<typeof decryptByokRow>>;
      try {
        decryptedKey = await decryptByokRow(existingKey);
      } catch (e) {
        logByokWarning('BYOK key test could not decrypt the stored key', {
          providerId: existingKey.provider_id,
          message: e instanceof Error ? e.message : undefined,
        });
        return testResultWithLegacyCopy({ outcome: 'unreadable-key' });
      }

      if (isByokPrivateProviderId(existingKey.provider_id)) {
        const privateProvider = readByokPrivateProviderDefinition(existingKey) ?? undefined;
        const provider = directByokProviderForKey({ providerId: providerId.data, privateProvider });
        if (!provider || !existingKey.organization_id) {
          return testResultWithLegacyCopy({
            outcome: 'failed',
            detail: 'the stored private provider configuration is invalid.',
          });
        }
        try {
          return testResultWithLegacyCopy(
            await testByokPrivateProvider({
              provider,
              credential: decryptedKey.decryptedAPIKey,
              modelId,
              userId: ctx.user.id,
              organizationId: existingKey.organization_id,
              signal,
              timeoutMs: BYOK_KEY_TEST_TIMEOUT_MS,
            })
          );
        } catch (e) {
          throwIfCallerAborted(signal, e);
          logByokWarning('BYOK private provider test request failed', {
            providerId: existingKey.provider_id,
            message: e instanceof Error ? e.message : undefined,
          });
          return testResultWithLegacyCopy({ outcome: 'failed' });
        }
      }

      return testProviderCredential(decryptedKey, modelId, signal);
    }),

  /**
   * Tests a credential entered in the key form, without storing it. Private providers have their own
   * form.
   */
  testUnsavedApiKey: baseProcedure
    .input(TestUnsavedBYOKKeyInputSchema)
    .output(BYOKKeyTestResultSchema)
    .mutation(async ({ input, ctx, signal }): Promise<BYOKKeyTestResult> => {
      const { organizationId, provider_id, api_key, modelId } = input;
      // A tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, organizationId);
      if (organizationId) {
        await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
      }
      if (isByokPrivateProviderId(provider_id)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Private providers can only be tested after they are saved.',
        });
      }
      validateUserByokCredential(provider_id, api_key);
      return testProviderCredential(
        { providerId: provider_id, decryptedAPIKey: api_key },
        modelId,
        signal
      );
    }),

  /**
   * Which of the given private provider model ids a catalog-mode private provider would serve, that is, which are
   * live Kilo catalog ids that the private provider may take over.
   */
  listPrivateProviderCatalogModelIds: baseProcedure
    .input(
      z.object({
        organizationId: z.string(),
        modelIds: z.array(z.string().max(200)).max(BYOK_PRIVATE_PROVIDER_MAX_MODELS * 10),
      })
    )
    .output(z.array(z.string()))
    .query(async ({ input, ctx }) => {
      await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_BILLING_ROLES);
      const modelIds = [...new Set(input.modelIds)];
      const served = await Promise.all(modelIds.map(isByokServableCatalogModelId));
      return modelIds.filter((_, index) => served[index]);
    }),

  /**
   * The models.dev providers that a private provider can be proposed from, by name, each with the
   * number of models the proposal would hold.
   */
  listModelsDevProvidersForPrivateProvider: baseProcedure
    .input(ListModelsDevProvidersForPrivateProviderInputSchema)
    .output(ListModelsDevProvidersForPrivateProviderResponseSchema)
    .query(async ({ input, ctx }) => {
      const { organizationId } = input;
      await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
      await rejectUnavailablePrivateProviders(organizationId);

      return loadModelsDevProvidersForPrivateProvider();
    }),

  /**
   * An initial private provider configuration from a models.dev provider, for a one-time fill of
   * the form: nothing is stored and no credentials are used. Base URLs may hold `${NAME}`
   * templates, listed in `placeholders`, for the client to fill in.
   */
  proposePrivateProviderFromModelsDev: baseProcedure
    .input(ProposeByokPrivateProviderFromModelsDevInputSchema)
    .output(ByokPrivateProviderModelsDevProposalSchema)
    .query(async ({ input, ctx }) => {
      const { organizationId, modelsDevProviderId } = input;
      await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
      await rejectUnavailablePrivateProviders(organizationId);

      const [catalog, pricingCatalog] = await Promise.all([
        loadModelsDevCatalogForPrivateProvider(),
        loadModelsDevPricingCatalog(),
      ]);
      const proposal = await proposeByokPrivateProviderFromModelsDev(catalog, modelsDevProviderId, {
        isServableCatalogModelId: isByokServableCatalogModelId,
        pricingCatalog,
      });
      if (!proposal) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'models.dev has no models to import for this provider.',
        });
      }
      return proposal;
    }),

  /** Adds an organization's own private provider as a BYOK key. */
  createPrivateProvider: baseProcedure
    .input(CreateByokPrivateProviderInputSchema)
    .output(BYOKApiKeyResponseSchema)
    .mutation(async ({ input, ctx }): Promise<BYOKApiKeyResponse> => {
      const { organizationId, definition, credentials } = input;
      const organizationRole = await ensureOrganizationAccess(
        ctx,
        organizationId,
        ORGANIZATION_BILLING_ROLES
      );
      await rejectUnavailablePrivateProviders(organizationId);
      rejectCredentialsTypeMismatch(credentials, definition);
      rejectModelCatalogModeChanges(organizationRole, null, definition);
      await rejectDisallowedPrivateProviderUrls(definition);

      const keyId = crypto.randomUUID();
      const providerId = generateByokPrivateProviderId();
      const envelope = await encryptByokForStorage({
        apiKey: JSON.stringify(credentials),
        context: {
          key_id: keyId,
          owner_type: 'organization',
          owner_id: organizationId,
          provider_id: providerId,
        },
        actorUserId: ctx.user.id,
      });

      const [newKey] = await db
        .insert(byok_api_keys)
        .values({
          id: keyId,
          organization_id: organizationId,
          provider_id: providerId,
          encrypted_api_key_envelope: envelope,
          settings: { private_provider: definition },
          created_by: ctx.user.id,
        })
        .returning(BYOK_KEY_COLUMNS);

      await createAuditLog({
        action: 'organization.settings.change',
        actor_email: ctx.user.google_user_email,
        actor_id: ctx.user.id,
        actor_name: ctx.user.google_user_name,
        message: `Added BYOK private provider ${definition.name} (${providerId})`,
        organization_id: organizationId,
      });

      return toBYOKApiKeyResponse(newKey, organizationRole);
    }),

  /** Replaces a private provider's definition, and its credentials when given. */
  updatePrivateProvider: baseProcedure
    .input(UpdateByokPrivateProviderInputSchema)
    .output(BYOKApiKeyResponseSchema)
    .mutation(async ({ input, ctx }): Promise<BYOKApiKeyResponse> => {
      const { organizationId, id, definition, credentials } = input;
      const organizationRole = await ensureOrganizationAccess(
        ctx,
        organizationId,
        ORGANIZATION_BILLING_ROLES
      );
      await rejectUnavailablePrivateProviders(organizationId);
      const existingKey = await findOrganizationPrivateProviderKey(organizationId, id);
      rejectManagedKeyMutation(existingKey.management_source);
      rejectModelCatalogModeChanges(
        organizationRole,
        readByokPrivateProviderDefinition(existingKey),
        definition
      );
      const keepsCredentials = !credentials;
      // Without new credentials, the write is valid only while the definition the check read, and
      // with it every host the saved credentials may be sent to, is still in place.
      if (credentials) rejectCredentialsTypeMismatch(credentials, definition);
      else rejectPrivateProviderCredentialsChange(existingKey, definition);
      // The stored definition as written, which the conditional write compares against.
      const checkedDefinition = keepsCredentials
        ? StoredPrivateProviderSettingsSchema.parse(existingKey.settings).private_provider
        : undefined;
      await rejectDisallowedPrivateProviderUrls(definition);

      const envelope = credentials
        ? await encryptByokForStorage({
            apiKey: JSON.stringify(credentials),
            context: getByokKmsContext(existingKey),
            actorUserId: ctx.user.id,
          })
        : undefined;
      const [updatedKey] = await db
        .update(byok_api_keys)
        .set({
          // Merged like the other settings writes, so priority and catalog mode stay.
          settings: sql`${byok_api_keys.settings} || ${JSON.stringify({ private_provider: definition })}::jsonb`,
          ...(envelope && { encrypted_api_key_envelope: envelope }),
        })
        .where(
          and(
            eq(byok_api_keys.id, id),
            eq(byok_api_keys.organization_id, organizationId),
            keepsCredentials
              ? sql`${byok_api_keys.settings}->'private_provider' = ${JSON.stringify(checkedDefinition)}::jsonb`
              : undefined
          )
        )
        .returning(BYOK_KEY_COLUMNS);
      if (!updatedKey) {
        throw new TRPCError(
          keepsCredentials
            ? { code: 'CONFLICT', message: PRIVATE_PROVIDER_CHANGED_MESSAGE }
            : { code: 'NOT_FOUND', message: PRIVATE_PROVIDER_NOT_FOUND_MESSAGE }
        );
      }

      await createAuditLog({
        action: 'organization.settings.change',
        actor_email: ctx.user.google_user_email,
        actor_id: ctx.user.id,
        actor_name: ctx.user.google_user_name,
        message: `Updated BYOK private provider ${definition.name} (${existingKey.provider_id})${credentials ? ' and its credentials' : ''}`,
        organization_id: organizationId,
      });

      return toBYOKApiKeyResponse(updatedKey, organizationRole);
    }),

  /**
   * The models a private provider connection lists (`getByokPrivateProviderModelsUrl`), ready to add
   * to its definition. Uses the given credentials, or the stored credentials of private provider key
   * `id`, which must have been saved for the same provider type, credentials type and host.
   */
  listModelsFromPrivateProvider: baseProcedure
    .input(ListByokPrivateProviderModelsInputSchema)
    .output(ListByokPrivateProviderModelsResponseSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, connection, id } = input;
      await ensureOrganizationAccess(ctx, organizationId, ORGANIZATION_BILLING_ROLES);
      await rejectUnavailablePrivateProviders(organizationId);
      const modelsUrl = getByokPrivateProviderModelsUrl(connection);
      if (!modelsUrl) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This private provider cannot list its models; add them by hand.',
        });
      }

      let credentials = input.credentials;
      if (credentials) rejectCredentialsTypeMismatch(credentials, connection);
      else if (id) {
        const key = await findOrganizationPrivateProviderKey(organizationId, id);
        const definition = readStoredPrivateProviderDefinition(key);
        const change = findPrivateProviderModelsUrlChange(definition, connection, modelsUrl);
        if (change) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: PRIVATE_PROVIDER_CREDENTIALS_CHANGE_MESSAGES[change],
          });
        }
        const stored = await decryptPrivateProviderCredentials(key);
        if (stored?.type !== definition.credentials_type) {
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: PRIVATE_PROVIDER_CREDENTIALS_UNREADABLE_MESSAGE,
          });
        }
        credentials = stored;
      }
      if (!credentials) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Enter credentials to import models' });
      }

      try {
        return await fetchByokPrivateProviderModels({ connection, credentials });
      } catch (e) {
        if (e instanceof ByokPrivateProviderRequestError) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: e.message });
        }
        logByokWarning('BYOK private provider model import failed', {
          message: e instanceof Error ? e.message : undefined,
        });
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'The private provider models could not be imported. Check the URL and credentials.',
        });
      }
    }),

  delete: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.byokWrite })
    .input(DeleteBYOKKeyInputSchema)
    .use(async ({ ctx, input, next }) => {
      // The credential's signed organization decides the target before the resolver reads or
      // deletes anything; a tenant-bound credential may not fall through to the personal namespace.
      assertSignedOrganizationScope(ctx, input.organizationId);
      return next();
    })
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ input, ctx }) => {
      const { organizationId, id } = input;

      // Removing an organization credential needs a real owner or billing-manager
      // membership: no staff admission or support grant stands in. The credential's signed
      // organization decided above; the organization's live SSO policy decides below.
      if (organizationId) {
        await ensureMemberOrganizationAccess(ctx.user, organizationId, ORGANIZATION_BILLING_ROLES);
      }
      if (organizationId !== undefined) await assertOrganizationSso(ctx, organizationId);

      // Verify key exists and belongs to the organization or user
      const [existingKey] = await db
        .select({
          organization_id: byok_api_keys.organization_id,
          kilo_user_id: byok_api_keys.kilo_user_id,
          provider_id: byok_api_keys.provider_id,
          management_source: byok_api_keys.management_source,
        })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, id));

      if (!existingKey) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'BYOK key not found',
        });
      }

      // Verify ownership: org key must match org, user key must match user
      if (organizationId) {
        if (existingKey.organization_id !== organizationId) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'BYOK key not found',
          });
        }
      } else {
        if (existingKey.kilo_user_id !== ctx.user.id) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'BYOK key not found',
          });
        }
      }

      rejectManagedKeyMutation(existingKey.management_source);

      // Delete from database
      await db.delete(byok_api_keys).where(eq(byok_api_keys.id, id));

      // Create audit log only for organization keys
      if (existingKey.organization_id) {
        await createAuditLog({
          action: 'organization.settings.change',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: {
            id: 'integration.keyDeleted',
            integration: 'byok',
            provider: existingKey.provider_id,
          },
          message: `Deleted BYOK key for provider: ${existingKey.provider_id}`,
          organization_id: existingKey.organization_id,
        });
      }

      return { success: true };
    }),
});
