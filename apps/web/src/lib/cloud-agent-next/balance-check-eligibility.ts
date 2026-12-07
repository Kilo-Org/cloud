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
  resolveOrganizationMemberModelDecision,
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
 * - the model is Kilo-funded (free for the user), or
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
  // Naming a custom LLM the user cannot call skips this check too, but the
  // gateway refuses every request for it, so the session cannot run inference.
  if (await isFreeModel(params.modelId)) {
    return { isFree: true, hasUserByokAvailable: false };
  }

  const enabledProviderIds = params.organizationId
    ? await getOrganizationByokProviderIds(params.fromDb, params.organizationId)
    : await getUserByokProviderIds(params.fromDb, params.user.id);
  if (enabledProviderIds.length === 0) {
    const hasChatGptAvailable = await hasOpenAiChatGptByokForModel(params);
    const claudeBilling = await resolveClaudeBillingForModel(params);
    return withClaudeBilling(
      {
        isFree: false,
        hasUserByokAvailable: hasChatGptAvailable || claudeBilling === 'byok',
      },
      claudeBilling
    );
  }

  const enabled = new Set(enabledProviderIds);
  const modelProviders = await getModelUserByokProviders(params.modelId, enabled);
  // Callers authorize organization access first, which also admits Kilo admins
  // and parent-organization owners who hold no membership row.
  const memberDecision = params.organizationId
    ? await resolveOrganizationMemberModelDecision({
        organizationId: params.organizationId,
        kiloUserId: params.user.id,
        allowNonMember: true,
        modelId: params.modelId,
      })
    : undefined;
  const decision = memberDecision?.decision;
  // Like routing, a denial leaves no allowed provider for the model.
  const allowedProviders = decision
    ? decision.allowed
      ? decision.eligibleProviderRoutes
      : new Set<string>()
    : undefined;
  const hasUserByokAvailable = await hasEnabledUserByokForModel({
    modelId: params.modelId,
    modelProviders,
    enabledProviderIds: enabled,
    allowedProviders,
  });
  const hasByokAvailable =
    hasUserByokAvailable ||
    (await hasDirectByokForModel({
      fromDb: params.fromDb,
      owner: params.organizationId
        ? { type: 'organization', id: params.organizationId }
        : { type: 'user', id: params.user.id },
      enabledProviderIds: enabled,
      modelId: params.modelId,
      policy: memberDecision?.policy,
    }));
  const hasChatGptAvailable = await hasOpenAiChatGptByokForModel(params);
  const claudeBilling = await resolveClaudeBillingForModel(params);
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
  fromDb: typeof db;
  owner: ByokOwner;
  enabledProviderIds: ReadonlySet<string>;
  modelId: string;
  policy?: EffectiveOrganizationModelPolicy;
}): Promise<boolean> {
  const modelId = params.modelId.toLowerCase();
  // Routing serves a custom LLM before any direct BYOK route, so no key serves
  // an id a custom LLM owns.
  if (await isCustomLlm(modelId)) return false;
  let enabledKeys: Promise<EnabledByokProvider[]> | undefined;
  const loadEnabledKeys = () =>
    (enabledKeys ??= getEnabledByokProviders(params.fromDb, params.owner));
  // Only the owner's keys know its private providers, whose model ids nobody else can use.
  const directByok = await getDirectByokModel(
    modelId,
    isByokPrivateModelId(modelId) ? getByokPrivateProviders(await loadEnabledKeys()) : undefined
  );
  if (directByok) {
    const key = (await loadEnabledKeys()).find(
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
  const catalogModelIds =
    params.owner.type === 'organization' && params.policy
      ? await getAllowedDirectByokCatalogModelIds(params.owner.id, params.policy)
      : await getDirectByokCatalogModelIds(params.owner);
  return catalogModelIds.has(modelId);
}

/**
 * Whether a "Sign in with ChatGPT" connection serves the model, so the ChatGPT
 * plan pays instead of the Kilo balance. Service runs also consider the
 * organization's shared-services connection, which routing tries first, but only
 * while the person recorded as its connector is still usable: a gone connector
 * makes the row unusable, so it does not count and the caller's own connection
 * serves the request instead.
 */
async function hasOpenAiChatGptByokForModel(params: {
  fromDb: typeof db;
  user: Pick<User, 'id'>;
  modelId: string;
  organizationId?: string;
  includeSharedServicesConnection?: boolean;
}): Promise<boolean> {
  if (!(await getOpenAiChatGptCandidateModel('responses', params.modelId))) return false;

  const owners: OpenAiChatGptOwner[] = [];
  if (params.includeSharedServicesConnection && params.organizationId) {
    owners.push(openAiChatGptSharedServicesOwner(params.organizationId));
  }
  owners.push({ kiloUserId: params.user.id, organizationId: params.organizationId ?? null });

  for (const owner of owners) {
    // A payload the KMS service cannot open counts as no usable connection, so the
    // ordinary balance check applies. A database failure still propagates.
    const stored = await getOpenAiChatGptStoredConnection(owner).catch((error: unknown) => {
      if (!(error instanceof CredentialKmsError)) throw error;
      console.warn(
        '[openai-chatgpt] balance check skips an unreadable stored connection: %s (%s)',
        error.causeName,
        openAiChatGptOwnerKey(owner)
      );
      return null;
    });
    if (!stored?.isEnabled || stored.connection.status !== 'connected') continue;
    // The shared row bills the organization only while the person who connected
    // it is usable. A row that records no connector still counts.
    if (
      owner.scope === 'shared_services' &&
      (await openAiChatGptConnectorGone(stored, params.fromDb))
    ) {
      continue;
    }
    return true;
  }
  return false;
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

/**
 * How a Claude billing link serves the model, so the customer's Claude
 * organization pays instead of the Kilo balance. The owner matches
 * `checkClaudeBilling`: an organization request uses the organization link,
 * whether a member or a bot makes it, and a personal request uses only the
 * person's own link. An organization link whose recorded connector is gone
 * cannot bill either, because routing answers it with a reconnect requirement
 * instead of another payer.
 */
async function resolveClaudeBillingForModel(params: {
  fromDb: typeof db;
  user: Pick<User, 'id'>;
  modelId: string;
  organizationId?: string;
}): Promise<ClaudeBillingModelEligibility> {
  if (!(await resolveClaudeBillingModel(params.modelId))) return 'none';

  const owner: ClaudeBillingOwner = params.organizationId
    ? { kind: 'organization', organizationId: params.organizationId }
    : { kind: 'personal', kiloUserId: params.user.id };

  const granted = await getGrantedClaudeBillingConnection(owner, params.fromDb);
  const row = granted ? claudeBillingEffectiveConnection(granted) : null;
  if (row?.status === ClaudeBillingConnectionStatus.BillingUnavailable) return 'none';
  if (row?.status !== ClaudeBillingConnectionStatus.Connected) return 'none';
  if (owner.kind === 'organization') {
    const connector = await resolveConnectionConnector(row.created_by, params.fromDb);
    if (connector.kind === 'gone') return 'reconnect';
  }
  return 'byok';
}
