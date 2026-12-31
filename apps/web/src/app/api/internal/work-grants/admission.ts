import {
  isFreeOrUserByokModel,
  meetsCloudAgentMinimumBalance,
} from '@kilocode/app-shared/cloud-agent';
import {
  computeCloudAgentNextBalanceCheckEligibility,
  type BalanceCheckModelEligibility,
  type BalanceCheckSharedReads,
} from '@/lib/cloud-agent-next/balance-check-eligibility';
import { isGatewayModelAvailable } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  getEnabledByokProviders,
  type ByokOwner,
  type DirectByokCatalogServing,
  type EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { getAllowedDirectByokCatalogServing } from '@kilocode/web-shared/lib/ai-gateway/byok/organization-inference-provider-user-byok';
import {
  getDirectByokCatalogServingForKeys,
  getDirectByokModels,
  type DirectByokModelListing,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import {
  getGrantedClaudeBillingConnection,
  type ClaudeBillingGrantedConnection,
  type ClaudeBillingOwner,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  openAiChatGptOwnerKey,
  readOpenAiChatGptStoredConnection,
  type OpenAiChatGptOwner,
  type OpenAiChatGptStoredConnectionRead,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import {
  getOrganizationGroupPolicyContext,
  type OrganizationGroupPolicyContext,
} from '@kilocode/web-shared/lib/organizations/organization-group-policy-context.server';
import type { OrganizationCatalogSharedReads } from '@kilocode/web-shared/lib/organizations/organization-models';
import type { PersonalCatalogSharedReads } from '@kilocode/web-shared/lib/ai-gateway/handlers/personal-catalog';
import type { EffectiveOrganizationModelPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type { User } from '@kilocode/db/schema';

export type AdmissionSharedReads = OrganizationCatalogSharedReads &
  PersonalCatalogSharedReads &
  BalanceCheckSharedReads;

/**
 * Produces a content key for catalog-serving cache arguments so structurally
 * equal policies built by concurrent admission checks share one read.
 */
function stableCacheKey(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (value instanceof Set) {
    return `Set[${[...value].map(stableCacheKey).sort().join(',')}]`;
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableCacheKey).join(',')}]`;
  }
  const entries = Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableCacheKey(entry)}`)
    .join(',')}}`;
}

class AdmissionSharedReadsState implements AdmissionSharedReads {
  private policyContext?: Promise<OrganizationGroupPolicyContext>;
  private enabledOwner?: ByokOwner;
  private enabledProviders?: Promise<EnabledByokProvider[]>;
  private directByokKeys?: readonly EnabledByokProvider[];
  private directByokModels?: Promise<DirectByokModelListing[]>;
  private catalogServing?: Promise<DirectByokCatalogServing>;
  private catalogServingKey?: string;
  private catalogServingKeys?: readonly EnabledByokProvider[];
  private catalogServingPolicy?: EffectiveOrganizationModelPolicy;
  private grantedOwner?: ClaudeBillingOwner;
  private grantedConnection?: Promise<ClaudeBillingGrantedConnection | null>;
  private storedOwnerKey?: string;
  private storedConnection?: Promise<OpenAiChatGptStoredConnectionRead>;
  private storedByOwner?: Map<string, Promise<OpenAiChatGptStoredConnectionRead>>;

  constructor(
    private readonly organizationId: string | null,
    private readonly kiloUserId: string
  ) {}

  loadPolicyContext() {
    if (!this.organizationId) {
      throw new Error('Organization policy context requested for a personal admission');
    }
    return (this.policyContext ??= getOrganizationGroupPolicyContext({
      organizationId: this.organizationId,
      subject: { type: 'member', kiloUserId: this.kiloUserId, allowNonMember: false },
      fromDb: db,
    }));
  }

  loadEnabledByokProviders(owner: ByokOwner) {
    if (
      this.enabledProviders &&
      this.enabledOwner?.type === owner.type &&
      this.enabledOwner.id === owner.id
    ) {
      return this.enabledProviders;
    }
    const pending = getEnabledByokProviders(db, owner);
    if (!this.enabledProviders) {
      this.enabledOwner = owner;
      this.enabledProviders = pending;
    }
    return pending;
  }

  loadDirectByokModels(keys: readonly EnabledByokProvider[]) {
    if (this.directByokModels && this.directByokKeys === keys) return this.directByokModels;
    const pending = getDirectByokModels(keys);
    if (!this.directByokModels) {
      this.directByokKeys = keys;
      this.directByokModels = pending;
    }
    return pending;
  }

  loadDirectByokCatalogServing(
    keys: readonly EnabledByokProvider[],
    policy?: EffectiveOrganizationModelPolicy
  ) {
    if (
      this.catalogServing &&
      this.catalogServingKeys === keys &&
      this.catalogServingPolicy === policy
    ) {
      return this.catalogServing;
    }
    const cacheKey = stableCacheKey([keys, policy]);
    if (this.catalogServing && this.catalogServingKey === cacheKey) {
      this.catalogServingKeys = keys;
      this.catalogServingPolicy = policy;
      return this.catalogServing;
    }
    const organizationId = this.organizationId;
    let pending: Promise<DirectByokCatalogServing>;
    if (organizationId) {
      if (!policy) {
        throw new Error('Organization policy is required for organization catalog serving');
      }
      pending = getAllowedDirectByokCatalogServing(organizationId, policy, keys);
    } else {
      pending = getDirectByokCatalogServingForKeys(keys);
    }
    this.catalogServingKey = cacheKey;
    this.catalogServingKeys = keys;
    this.catalogServingPolicy = policy;
    this.catalogServing = pending;
    return pending;
  }

  loadGrantedClaudeBillingConnection(owner: ClaudeBillingOwner) {
    const grantedOwner = this.grantedOwner;
    const sameOwner =
      owner.kind === 'organization'
        ? grantedOwner?.kind === 'organization' &&
          grantedOwner.organizationId === owner.organizationId
        : grantedOwner?.kind === 'personal' && grantedOwner.kiloUserId === owner.kiloUserId;
    if (this.grantedConnection && sameOwner) return this.grantedConnection;
    const pending = getGrantedClaudeBillingConnection(owner, db);
    if (!this.grantedConnection) {
      this.grantedOwner = owner;
      this.grantedConnection = pending;
    }
    return pending;
  }

  loadOpenAiChatGptStoredConnection(owner: OpenAiChatGptOwner) {
    const key = openAiChatGptOwnerKey(owner);
    if (this.storedConnection && this.storedOwnerKey === key) return this.storedConnection;
    const storedConnection = this.storedConnection;
    const storedOwnerKey = this.storedOwnerKey;
    if (!storedConnection || !storedOwnerKey) {
      this.storedOwnerKey = key;
      this.storedConnection = readOpenAiChatGptStoredConnection(owner);
      return this.storedConnection;
    }
    this.storedByOwner ??= new Map([[storedOwnerKey, storedConnection]]);
    let pending = this.storedByOwner.get(key);
    if (!pending) {
      pending = readOpenAiChatGptStoredConnection(owner);
      this.storedByOwner.set(key, pending);
    }
    return pending;
  }
}

/**
 * Builds lazy, memoized loaders shared by the model and eligibility admission
 * checks of one authorization. No query starts until a loader is invoked.
 */
export function createAdmissionSharedReads(params: {
  organizationId: string | null;
  kiloUserId: string;
}): AdmissionSharedReads {
  return new AdmissionSharedReadsState(params.organizationId, params.kiloUserId);
}

export function admissionOutcome(status: 204 | 402 | 403 | 503): Response {
  return new Response(null, { status, headers: { 'cache-control': 'no-store' } });
}

export function unwrapSettled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

export function startModelAndEligibilityChecks(params: {
  modelId: string;
  organizationId: string | null;
  modelPayer: { kiloUserId: string; organizationId: string | null };
  eligibilityUser: Pick<User, 'id'>;
  requireCustomRouterLookup?: boolean;
  includeSharedServicesConnection?: boolean;
}) {
  const sharedReads =
    params.modelPayer.kiloUserId === params.eligibilityUser.id &&
    params.modelPayer.organizationId === params.organizationId
      ? createAdmissionSharedReads({
          organizationId: params.organizationId,
          kiloUserId: params.modelPayer.kiloUserId,
        })
      : undefined;
  return [
    isGatewayModelAvailable({
      fromDb: db,
      modelId: params.modelId,
      countryCode: null,
      payer: params.modelPayer,
      ...(params.requireCustomRouterLookup === undefined
        ? {}
        : { requireCustomRouterLookup: params.requireCustomRouterLookup }),
      ...(sharedReads && { sharedReads }),
    }),
    computeCloudAgentNextBalanceCheckEligibility({
      fromDb: db,
      user: params.eligibilityUser,
      modelId: params.modelId,
      organizationId: params.organizationId ?? undefined,
      ...(params.includeSharedServicesConnection === undefined
        ? {}
        : { includeSharedServicesConnection: params.includeSharedServicesConnection }),
      ...(sharedReads && { sharedReads }),
    }),
  ] as const;
}

export async function resolveModelAndBalanceAdmission(params: {
  modelResult?: PromiseSettledResult<boolean>;
  eligibilityResult?: PromiseSettledResult<BalanceCheckModelEligibility | null>;
  organizationId: string | null;
  balance: number;
}): Promise<Response>;
export async function resolveModelAndBalanceAdmission(params: {
  modelResult?: PromiseSettledResult<boolean>;
  eligibilityResult?: PromiseSettledResult<BalanceCheckModelEligibility | null>;
  organizationId: string | null;
  payer: User;
  balance?: number;
}): Promise<Response>;
export async function resolveModelAndBalanceAdmission(params: {
  modelResult?: PromiseSettledResult<boolean>;
  eligibilityResult?: PromiseSettledResult<BalanceCheckModelEligibility | null>;
  organizationId: string | null;
  payer?: User;
  balance?: number;
}): Promise<Response> {
  if (params.modelResult && !unwrapSettled(params.modelResult)) return admissionOutcome(403);
  if (params.eligibilityResult) {
    const eligibility = unwrapSettled(params.eligibilityResult);
    if (eligibility) {
      if (eligibility.reconnectRequired) return admissionOutcome(403);
      if (isFreeOrUserByokModel(eligibility)) return admissionOutcome(204);
    }
  }
  if (params.balance !== undefined) {
    return admissionOutcome(meetsCloudAgentMinimumBalance(params.balance) ? 204 : 402);
  }
  if (!params.payer) {
    throw new Error('resolveModelAndBalanceAdmission requires a payer when balance is absent');
  }
  const { balance } = await getBalanceAndOrgSettings(
    params.organizationId ?? undefined,
    params.payer
  );
  return admissionOutcome(meetsCloudAgentMinimumBalance(balance) ? 204 : 402);
}
