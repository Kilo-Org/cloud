import 'server-only';
import { type db } from '@kilocode/web-shared/lib/drizzle';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import {
  getEnabledByokProviders,
  getModelUserByokProviders,
  getOrganizationByokProviderIds,
  getUserByokProviderIds,
  type ByokOwner,
  type EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { hasEnabledUserByokForModel } from '@kilocode/web-shared/lib/ai-gateway/byok/availability';
import type { UserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { CredentialKmsError } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-credential';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getAllowedDirectByokCatalogModelIds } from '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok';
import {
  findDirectByokProvider,
  getByokPrivateProviders,
  getDirectByokCatalogModelIds,
  getDirectByokModel,
  servesModelInCatalogMode,
  supportsCatalogMode,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getOpenAiChatGptCandidateModel } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { openAiChatGptConnectorGone } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector';
import {
  getOpenAiChatGptStoredConnection,
  openAiChatGptOwnerKey,
  openAiChatGptSharedServicesOwner,
  type OpenAiChatGptOwner,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import { resolveClaudeBillingModel } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/routing';
import { resolveConnectionConnector } from '@kilocode/web-shared/lib/ai-gateway/connector';
import {
  claudeBillingEffectiveConnection,
  getGrantedClaudeBillingConnection,
  type ClaudeBillingOwner,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import {
  getEffectiveModelDecision,
  resolveOrganizationMemberModelPolicy,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import {
  isByokPrivateModelId,
  isByokPrivateProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider';
import type { User } from '@kilocode/db/schema';

export type BalanceCheckModelEligibility = {
  isFree: boolean;
  hasUserByokAvailable: boolean;
  /**
   * Set when the model cannot bill until an organization owner reconnects the
   * organization's Claude connection, because the account that linked it is
   * gone. Routing refuses every request for the model in that state, so no
   * balance and no other credential runs it; a caller that refuses on the
   * balance reports this requirement instead.
   *
   * A shared "Sign in with ChatGPT" row whose connector is gone never sets
   * this: that row simply stops counting as a billing path, and the caller's
   * own connection serves the request instead.
   */
  reconnectRequired?: 'claude_billing';
};

/**
 * Decide whether `prepareSession` should skip the worker-side $1 balance
 * minimum for the chosen model.
 *
 * Skips the check when either:
 * - the model is free for the user, or
 * - the user has a BYOK credential that serves it: a Vercel-routed inference
 *   provider key, a gateway key, a direct BYOK key or organization private provider
 *   (bespoke or catalog mode), a "Sign in with ChatGPT" connection, or a
 *   Claude billing link, so the session is billed against the user's own key,
 *   plan, or Claude organization rather than their balance. A service run's
 *   organization shared ChatGPT row counts only while the person who connected
 *   it is still usable.
 */
export async function computeCloudAgentNextBalanceCheckEligibility(params: {
  fromDb: typeof db;
  user: Pick<User, 'id'>;
  modelId: string;
  organizationId?: string;
  includeSharedServicesConnection?: boolean;
}): Promise<BalanceCheckModelEligibility> {
  const [eligibility] = await computeCloudAgentNextBalanceCheckEligibilities({
    fromDb: params.fromDb,
    user: params.user,
    modelIds: [params.modelId],
    organizationId: params.organizationId,
    includeSharedServicesConnection: params.includeSharedServicesConnection,
  });
  return eligibility;
}

type OwnerBillingContext = {
  owner: ByokOwner;
  organizationId?: string;
  loadProviderIds: () => Promise<UserByokProviderId[]>;
  loadEnabledKeys: () => Promise<EnabledByokProvider[]>;
  loadMemberPolicy: (organizationId: string) => Promise<EffectiveOrganizationModelPolicy>;
  loadDirectByokCatalogModelIds: () => Promise<ReadonlySet<string>>;
  hasChatGptAvailableForModel: (modelId: string) => Promise<boolean>;
  resolveClaudeBillingForModel: (modelId: string) => Promise<ClaudeBillingModelEligibility>;
};

/**
 * Memoize owner-level lookups within one call so every distinct model in a
 * council review shares them instead of re-reading them per model. Lookups
 * stay lazy: a free-only review never issues an owner-level query.
 */
function createOwnerBillingContext(params: {
  fromDb: typeof db;
  user: Pick<User, 'id'>;
  organizationId?: string;
  includeSharedServicesConnection?: boolean;
}): OwnerBillingContext {
  const { fromDb, user, organizationId, includeSharedServicesConnection } = params;
  const owner: ByokOwner = organizationId
    ? { type: 'organization', id: organizationId }
    : { type: 'user', id: user.id };

  let providerIds: Promise<UserByokProviderId[]> | undefined;
  const loadProviderIds = () =>
    (providerIds ??= organizationId
      ? getOrganizationByokProviderIds(fromDb, organizationId)
      : getUserByokProviderIds(fromDb, user.id));

  let enabledKeys: Promise<EnabledByokProvider[]> | undefined;
  const loadEnabledKeys = () => (enabledKeys ??= getEnabledByokProviders(fromDb, owner));

  // Callers authorize organization access first, which also admits Kilo admins
  // and parent-organization owners who hold no membership row.
  let memberPolicy: Promise<EffectiveOrganizationModelPolicy> | undefined;
  const loadMemberPolicy = (orgId: string) =>
    (memberPolicy ??= resolveOrganizationMemberModelPolicy({
      organizationId: orgId,
      kiloUserId: user.id,
      allowNonMember: true,
      fromDb,
    }));

  let directByokCatalogModelIds: Promise<ReadonlySet<string>> | undefined;
  const loadDirectByokCatalogModelIds = () => {
    directByokCatalogModelIds ??= (async () => {
      if (organizationId) {
        return getAllowedDirectByokCatalogModelIds(
          organizationId,
          await loadMemberPolicy(organizationId)
        );
      }
      return getDirectByokCatalogModelIds(owner);
    })();
    return directByokCatalogModelIds;
  };

  const chatGptOwnerAvailability = new Map<string, Promise<boolean>>();
  const hasUsableChatGptOwner = (chatGptOwner: OpenAiChatGptOwner) => {
    const key = openAiChatGptOwnerKey(chatGptOwner);
    let available = chatGptOwnerAvailability.get(key);
    if (!available) {
      available = (async () => {
        // A payload the KMS service cannot open counts as no usable connection, so the
        // ordinary balance check applies. A database failure still propagates.
        const stored = await getOpenAiChatGptStoredConnection(chatGptOwner).catch(
          (error: unknown) => {
            if (!(error instanceof CredentialKmsError)) throw error;
            console.warn(
              '[openai-chatgpt] balance check skips an unreadable stored connection: %s (%s)',
              error.causeName,
              key
            );
            return null;
          }
        );
        if (!stored?.isEnabled || stored.connection.status !== 'connected') return false;
        // The shared row bills the organization only while the person who connected
        // it is usable. A row that records no connector still counts.
        if (
          chatGptOwner.scope === 'shared_services' &&
          (await openAiChatGptConnectorGone(stored, fromDb))
        ) {
          return false;
        }
        return true;
      })();
      chatGptOwnerAvailability.set(key, available);
    }
    return available;
  };
  const hasChatGptAvailableForModel = async (modelId: string) => {
    if (!(await getOpenAiChatGptCandidateModel('responses', modelId))) return false;

    const owners: OpenAiChatGptOwner[] = [];
    if (includeSharedServicesConnection && organizationId) {
      owners.push(openAiChatGptSharedServicesOwner(organizationId));
    }
    owners.push({ kiloUserId: user.id, organizationId: organizationId ?? null });

    for (const chatGptOwner of owners) {
      if (await hasUsableChatGptOwner(chatGptOwner)) return true;
    }
    return false;
  };

  const claudeOwner: ClaudeBillingOwner = organizationId
    ? { kind: 'organization', organizationId }
    : { kind: 'personal', kiloUserId: user.id };
  let claudeOwnerEligibility: Promise<ClaudeBillingModelEligibility> | undefined;
  const loadClaudeOwnerEligibility = () =>
    (claudeOwnerEligibility ??= (async (): Promise<ClaudeBillingModelEligibility> => {
      const granted = await getGrantedClaudeBillingConnection(claudeOwner, fromDb);
      const row = granted ? claudeBillingEffectiveConnection(granted) : null;
      if (row?.status === ClaudeBillingConnectionStatus.BillingUnavailable) return 'none';
      if (row?.status !== ClaudeBillingConnectionStatus.Connected) return 'none';
      if (claudeOwner.kind === 'organization') {
        const connector = await resolveConnectionConnector(row.created_by, fromDb);
        if (connector.kind === 'gone') return 'reconnect';
      }
      return 'byok';
    })());
  const resolveClaudeBillingForModel = async (
    modelId: string
  ): Promise<ClaudeBillingModelEligibility> => {
    if (!(await resolveClaudeBillingModel(modelId))) return 'none';
    return loadClaudeOwnerEligibility();
  };

  return {
    owner,
    organizationId,
    loadProviderIds,
    loadEnabledKeys,
    loadMemberPolicy,
    loadDirectByokCatalogModelIds,
    hasChatGptAvailableForModel,
    resolveClaudeBillingForModel,
  };
}

/**
 * Evaluate distinct models concurrently while sharing one owner-level billing
 * context across them. Free models short-circuit before any owner lookup runs.
 */
export async function computeCloudAgentNextBalanceCheckEligibilities(params: {
  fromDb: typeof db;
  user: Pick<User, 'id'>;
  modelIds: readonly string[];
  organizationId?: string;
  includeSharedServicesConnection?: boolean;
}): Promise<BalanceCheckModelEligibility[]> {
  const uniqueModelIds = [...new Set(params.modelIds)];
  if (uniqueModelIds.length === 0) return [];

  // Naming a custom LLM the user cannot call skips this check too, but the
  // gateway refuses every request for it, so the session cannot run inference.
  const freeFlags = await Promise.all(uniqueModelIds.map(modelId => isFreeModel(modelId)));
  const results: Record<string, BalanceCheckModelEligibility> = Object.create(null);
  const paidModelIds: string[] = [];
  uniqueModelIds.forEach((modelId, index) => {
    if (freeFlags[index]) results[modelId] = { isFree: true, hasUserByokAvailable: false };
    else paidModelIds.push(modelId);
  });

  if (paidModelIds.length > 0) {
    const context = createOwnerBillingContext(params);
    await Promise.all(
      paidModelIds.map(async modelId => {
        results[modelId] = await computePaidEligibility(context, modelId);
      })
    );
  }

  return params.modelIds.map(modelId => results[modelId]);
}

async function computePaidEligibility(
  context: OwnerBillingContext,
  modelId: string
): Promise<BalanceCheckModelEligibility> {
  const enabledProviderIds = await context.loadProviderIds();
  if (enabledProviderIds.length === 0) {
    const hasChatGptAvailable = await context.hasChatGptAvailableForModel(modelId);
    const claudeBilling = await context.resolveClaudeBillingForModel(modelId);
    return withClaudeBilling(
      {
        isFree: false,
        hasUserByokAvailable: hasChatGptAvailable || claudeBilling === 'byok',
      },
      claudeBilling
    );
  }

  const enabled = new Set(enabledProviderIds);
  const modelProviders = await getModelUserByokProviders(modelId, enabled);
  const policy = context.organizationId
    ? await context.loadMemberPolicy(context.organizationId)
    : undefined;
  const decision = policy ? await getEffectiveModelDecision(policy, modelId) : undefined;
  // Like routing, a denial leaves no allowed provider for the model.
  const allowedProviders = decision
    ? decision.allowed
      ? decision.eligibleProviderRoutes
      : new Set<string>()
    : undefined;
  const hasUserByokAvailable = await hasEnabledUserByokForModel({
    modelId,
    modelProviders,
    enabledProviderIds: enabled,
    allowedProviders,
  });
  const hasByokAvailable =
    hasUserByokAvailable ||
    (await hasDirectByokForModel({
      context,
      enabledProviderIds: enabled,
      modelId,
    }));
  const hasChatGptAvailable = await context.hasChatGptAvailableForModel(modelId);
  const claudeBilling = await context.resolveClaudeBillingForModel(modelId);
  return withClaudeBilling(
    {
      isFree: false,
      hasUserByokAvailable: hasByokAvailable || hasChatGptAvailable || claudeBilling === 'byok',
    },
    claudeBilling
  );
}

/**
 * Add the reconnect requirement of an organization's Claude connection. A gone
 * connector does not change `hasUserByokAvailable`: another credential may still
 * exist, and routing decides the billing path.
 */
function withClaudeBilling(
  eligibility: { isFree: boolean; hasUserByokAvailable: boolean },
  claudeBilling: ClaudeBillingModelEligibility
): BalanceCheckModelEligibility {
  return claudeBilling === 'reconnect'
    ? { ...eligibility, reconnectRequired: 'claude_billing' }
    : eligibility;
}

/**
 * Whether a direct BYOK key or organization private provider serves `modelId`, as
 * `getProvider` routes it: a bespoke `<provider>/<model>` id to that provider's
 * enabled key unless the key is in catalog mode, or a catalog id to a
 * catalog-mode key. Organization catalog ids also pass the organization policy.
 */
async function hasDirectByokForModel(params: {
  context: OwnerBillingContext;
  enabledProviderIds: ReadonlySet<string>;
  modelId: string;
}): Promise<boolean> {
  const modelId = params.modelId.toLowerCase();
  // Routing serves a custom LLM before any direct BYOK route, so no key serves
  // an id a custom LLM owns.
  if (await isCustomLlm(modelId)) return false;
  const { context } = params;
  // Only the owner's keys know its private providers, whose model ids nobody else can use.
  const directByok = await getDirectByokModel(
    modelId,
    isByokPrivateModelId(modelId)
      ? getByokPrivateProviders(await context.loadEnabledKeys())
      : undefined
  );
  if (directByok) {
    const key = (await context.loadEnabledKeys()).find(
      enabled => enabled.providerId === directByok.provider.id
    );
    return (
      key !== undefined && !servesModelInCatalogMode(key, directByok.provider, directByok.model)
    );
  }

  const catalogModeCapable = [...params.enabledProviderIds].some(providerId => {
    if (isByokPrivateProviderId(providerId)) return true;
    const provider = findDirectByokProvider(providerId);
    return provider !== undefined && supportsCatalogMode(provider);
  });
  if (!catalogModeCapable) {
    return false;
  }
  const catalogModelIds = await context.loadDirectByokCatalogModelIds();
  return catalogModelIds.has(modelId);
}

type ClaudeBillingModelEligibility =
  /** A connected Claude billing link serves the model. */
  | 'byok'
  /**
   * An organization link serves the model and the account that linked it is
   * gone, so routing refuses the model with a reconnect requirement.
   */
  | 'reconnect'
  /** No Claude billing link serves the model. */
  | 'none';
