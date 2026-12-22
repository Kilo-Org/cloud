import { isOrganizationBot } from '@kilocode/web-shared/lib/ai-gateway/organization-bot';
import { z } from 'zod';
import { ReasoningEffortSchema, type ReasoningEffort } from '@kilocode/db/schema-types';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { markByokAvailable } from '@kilocode/web-shared/lib/ai-gateway/byok/available-model';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { isGptOssModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openai';
import { KILO_GATEWAY_CHAT_APIS } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/gateway-provider';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isLatestAliasId } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type {
  GatewayRequest,
  GatewayResponsesRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { resolveOpenAiChatGptAccessToken } from './refresh';
import { openAiChatGptConnectorGone } from './connector';
import {
  openAiChatGptAccessTokenCacheGeneration,
  readOpenAiChatGptAccessTokenCache,
} from './access-token-cache';
import {
  openAiChatGptOwnerKey,
  openAiChatGptSharedServicesOwner,
  readOpenAiChatGptConnectionState,
  readOpenAiChatGptStoredConnection,
  type OpenAiChatGptOwner,
  type OpenAiChatGptStoredConnection,
  type OpenAiChatGptStoredConnectionDisabled,
  type OpenAiChatGptStoredConnectionUnreadable,
} from './store';
import { isOpenAiModelServed, lookupOpenAiModelSupport } from './served-models';
import { OPENAI_CHATGPT_PROVIDER_ID } from './provider-id';
import { OPENAI_CHATGPT_API_URL, readOpenAiChatGptPartnerKey } from './upstream';
import {
  openAiChatGptByokEligibilityCacheGeneration,
  readOpenAiChatGptByokEligibilityCache,
  writeOpenAiChatGptByokEligibilityCache,
} from './byok-eligibility-cache';

/**
 * Routing for the delegated "Sign in with ChatGPT" connection. When a person
 * has an enabled connection, an eligible OpenAI model is served by api.openai.com
 * on the delegated token instead of a managed gateway.
 */

/**
 * Shown on the organization's shared connection card when the person recorded
 * as its connector is gone: the account row is missing, the account is
 * soft-deleted or being deleted, or it holds no usable email. The row belongs
 * to the organization, so an organization owner or admin reconnects it instead
 * of losing it. Routing skips the shared row and falls back to the caller's own
 * connection; only when that does not serve either does the organization's
 * Kilo-credits fallback setting decide between Kilo's route and a refusal.
 */
export const OPENAI_CHATGPT_SHARED_RECONNECT_MESSAGE =
  'The account that connected the shared-services ChatGPT connection for this organization is no longer available. An organization owner or admin can reconnect it.';

/**
 * The delegated access token travels in its own upstream header. `extraHeaders`
 * is merged into the upstream request by `upstream-request.ts`; the partner key
 * stays the bearer credential on `Authorization`.
 */
export const OPENAI_ON_BEHALF_OF_TOKEN_HEADER = 'OpenAI-On-Behalf-Of-Token';

/** The gateway addresses this model as `openai/...`; api.openai.com does not. */
const OPENAI_MODEL_PREFIX = /^openai\//i;

/**
 * OpenAI's traceability metadata for subscription sharing. The activity type is
 * stable for the integration; the purpose is a short, human-readable reason and
 * must never contain prompt, document, or credential content.
 */
const OPENAI_CHATGPT_ACTIVITY = 'coding_agent';
const OPENAI_CHATGPT_PURPOSE = "Run the user's coding task in Kilo Code.";

/** OpenAI's metadata limits: 16 entries and 512 characters per value. */
const METADATA_ENTRY_LIMIT = 16;
const METADATA_VALUE_LIMIT = 512;

/** OpenAI rejects a smaller `max_output_tokens` with `integer_below_min_value`. */
const MIN_MAX_OUTPUT_TOKENS = 16;

/**
 * api.openai.com rejects these with `unknown_parameter`. `enabled`, `exclude`
 * and `max_tokens` are OpenRouter's reasoning extensions; `generate_summary` is
 * OpenAI's deprecated name for `summary`, which the gateway always sets.
 */
const UNSUPPORTED_REASONING_FIELDS = ['enabled', 'exclude', 'max_tokens', 'generate_summary'];

const reasoningEffortUpdateSchema = z.strictObject({
  type: z.literal('configuration_update'),
  id: z.string().optional(),
  reasoning: z.strictObject({ effort: ReasoningEffortSchema.or(z.literal('ultra')) }),
});

/**
 * Adds the required traceability keys to the request metadata, keeping any
 * caller-supplied entries. `session_id` is the gateway's identifier for one
 * run, which is what `subscription_sharing_activity_id` expects; it is optional
 * and is omitted when absent. When the merge would exceed the entry limit the
 * caller's oldest entries are dropped before the required ones.
 */
export function withTraceabilityMetadata(
  metadata: Record<string, string> | null | undefined,
  sessionId: string | null
): Record<string, string> {
  const traceability: Record<string, string> = {
    subscription_sharing_activity: OPENAI_CHATGPT_ACTIVITY,
    subscription_sharing_purpose: OPENAI_CHATGPT_PURPOSE,
  };
  const activityId = sessionId?.trim() ?? '';
  if (activityId !== '' && activityId.length <= METADATA_VALUE_LIMIT) {
    traceability.subscription_sharing_activity_id = activityId;
  }

  const merged: Record<string, string> = { ...(metadata ?? {}), ...traceability };
  const removable = Object.keys(merged).filter(key => !(key in traceability));
  const excess = Object.keys(merged).length - METADATA_ENTRY_LIMIT;
  if (excess > 0) {
    for (const key of removable.slice(0, excess)) {
      delete merged[key];
    }
  }
  return merged;
}

export type OpenAiChatGptRoutingInput = {
  request: GatewayRequest;
  requestedModel: string;
  /** Null for anonymous callers, who can never own a connection. */
  userId: string | null;
  /**
   * The organization the request runs for. Set means the request must use that
   * organization's connection and never the caller's personal one.
   */
  organizationId: string | undefined;
  /**
   * The platform caller that made the request, when the request is a service
   * run rather than a person's own. Set with an organization, it makes the
   * organization's shared-services connection the first candidate.
   */
  botId?: string | undefined;
};

export type OpenAiChatGptRoutingResult =
  | {
      kind: 'provider';
      provider: Provider;
      userByok: null;
      bypassAccessCheck: false;
      skipBalanceCheck: true;
    }
  | {
      /**
       * The person has an enabled connection for an eligible request, but the KMS service did
       * not open it, such as during an outage. The request must fail: serving it through
       * another billing path would spend Kilo credits instead of the ChatGPT plan.
       */
      kind: 'unreadable';
    }
  | {
      /**
       * An owner has a connection for an eligible request, but it cannot serve it and no later
       * candidate served it; see `reportedReason`. Whether the request then takes Kilo's route
       * is the owner's Kilo-credits fallback setting, which `getProvider` applies, except that a
       * connection the owner turned off never blocks it.
       */
      kind: 'unservable';
      reason: OpenAiChatGptUnservableReason | 'unsupported-api-kind' | 'model-list-unavailable';
    };

/**
 * Why a connection that exists for an eligible request cannot serve it:
 * - `disabled`: the owner turned it off;
 * - `reconnect`: OpenAI rejected its tokens or its account, so the owner must reconnect it;
 * - `not-connected`: the stored connection is not usable for another reason, or it vanished or
 *   turned unparseable between the eligibility read and the token refresh;
 * - `refresh-failed`: the token refresh failed transiently;
 * - `connector-gone`: the account that connected the organization's shared connection is gone.
 */
export type OpenAiChatGptUnservableReason =
  | 'disabled'
  | 'reconnect'
  | 'not-connected'
  | 'refresh-failed'
  | 'connector-gone';

/**
 * Which candidate's reason the result reports: a transient failure first, since a retry may then
 * succeed, and a connection the owner turned off last, since it does not count as configured.
 */
const UNSERVABLE_REASON_RANK: Record<OpenAiChatGptUnservableReason, number> = {
  'refresh-failed': 3,
  reconnect: 2,
  'not-connected': 2,
  'connector-gone': 2,
  disabled: 1,
};

function reportedReason(
  current: OpenAiChatGptUnservableReason | undefined,
  next: OpenAiChatGptUnservableReason
): OpenAiChatGptUnservableReason {
  return current && UNSERVABLE_REASON_RANK[current] >= UNSERVABLE_REASON_RANK[next]
    ? current
    : next;
}

export function isOpenAiChatGptModel(requestedModel: string): boolean {
  const model = requestedModel.trim().toLowerCase();
  return OPENAI_MODEL_PREFIX.test(model) && !isGptOssModel(model);
}

function hasOpenAiChatGptCandidate(candidateModelIds: readonly string[]): boolean {
  return candidateModelIds.some(modelId => {
    const model = modelId.trim();
    return isLatestAliasId(model) || isOpenAiChatGptModel(model);
  });
}

/**
 * The api.openai.com model id for a gateway model id, or null when the model
 * cannot take the delegated route. A `~` alias such as `~openai/gpt-luna-latest`
 * routes like its catalog target.
 */
async function resolveOpenAiChatGptUpstreamModel(modelId: string): Promise<string | null> {
  const model = (await resolveOpenRouterModelAlias(modelId.trim())).trim();
  if (!isOpenAiChatGptModel(model)) return null;
  return model.replace(OPENAI_MODEL_PREFIX, '');
}

/**
 * A candidate for ChatGPT billing, before the connection and served-model checks. Only Responses
 * can use the connection, but all APIs that can spend Kilo credits must respect the fallback setting.
 */
export async function getOpenAiChatGptCandidateModel(
  apiKind: GatewayRequest['kind'],
  requestedModel: string
): Promise<string | null> {
  if (!KILO_GATEWAY_CHAT_APIS.includes(apiKind)) return null;
  return resolveOpenAiChatGptUpstreamModel(requestedModel);
}

/**
 * The connection owners a request may use, in order. A member connection is
 * always the caller's own: an organization request uses their connection for
 * that organization and never their personal one, so an organization without
 * the caller's connection falls through to the API path. Anonymous callers have
 * no owner.
 *
 * A service request is one the platform's own callers make for an organization,
 * and it carries a bot id. It uses the organization's shared-services
 * connection first, because that connection exists so a service run does not
 * spend a member's own ChatGPT plan. An organization without a usable shared
 * connection falls back to the caller's own connection, which is the behavior
 * every existing caller has today.
 */
export function openAiChatGptOwnerCandidates(
  input: Pick<OpenAiChatGptRoutingInput, 'userId' | 'organizationId' | 'botId'>
): OpenAiChatGptOwner[] {
  const owners: OpenAiChatGptOwner[] = [];
  if (input.botId && input.organizationId) {
    owners.push(openAiChatGptSharedServicesOwner(input.organizationId));
  }
  // An organization bot key is not a person: it never spends a member's own ChatGPT plan.
  if (input.userId && !isOrganizationBot(input.botId)) {
    owners.push({ kiloUserId: input.userId, organizationId: input.organizationId ?? null });
  }
  return owners;
}

/**
 * Whether a stored row may serve traffic. The payload's `status` mirrors a save
 * or a terminal failure, but a person can also disable the row through the
 * connection card's switch, which leaves the payload saying `connected`. Both the
 * enable flag and a connected status must hold for the route to be eligible and
 * for the models list to carry the BYOK tag.
 */
function isUsableStoredConnection(
  stored: OpenAiChatGptStoredConnection | null
): stored is OpenAiChatGptStoredConnection {
  return stored?.isEnabled === true && stored.connection.status === 'connected';
}

/**
 * A shared connector that cannot serve stays in that state until an owner or
 * admin reconnects it, so the report describes one standing fact rather than an
 * event. The shared report window keeps that fact visible without repeating it
 * on every request, and bounds the keys it remembers.
 */
function logSharedConnectorGone(organizationId: string, connectorId: string): void {
  const key = `openai-chatgpt-shared-connector-gone:${organizationId}:${connectorId}`;
  if (!claimReportWindow(key, Date.now())) return;
  logExceptInTest(
    JSON.stringify({
      type: 'openai_chatgpt_shared_connector_gone',
      organizationId,
      connectorId,
    })
  );
}

/**
 * The owner's stored connection when it may serve traffic, `unreadable` when the KMS service did
 * not open it, `disabled` when the row is disabled, `reconnect` when the enabled row's credential
 * was terminally rejected, or null. The shared-services connector rule
 * applies here so routing and the models-list tag cannot disagree; only a caller that reports the
 * condition passes `onSharedConnectorGone`.
 */
async function readServableStoredConnection(
  owner: OpenAiChatGptOwner,
  onSharedConnectorGone?: (organizationId: string, connectorId: string) => void
): Promise<
  | OpenAiChatGptStoredConnection
  | OpenAiChatGptStoredConnectionUnreadable
  | OpenAiChatGptStoredConnectionDisabled
  | { kind: 'reconnect' }
  | { kind: 'not-connected' }
  | { kind: 'connector-gone' }
  | null
> {
  const stored = await readOpenAiChatGptStoredConnection(owner);
  if (!stored) return null;
  // A disabled row has no payload, so neither the status nor the shared connector applies.
  if ('kind' in stored && stored.kind === 'disabled') return stored;
  // A row without a usable payload is a connection that is not connected.
  if ('kind' in stored && stored.kind === 'invalid') return { kind: 'not-connected' };
  if ('kind' in stored && stored.kind === 'unreadable') {
    // The payload's status is unknown, so the enabled row counts as a connection that serves.
    console.error(
      '[openai-chatgpt] stored connection unreadable: %s (%s)',
      stored.causeName,
      openAiChatGptOwnerKey(owner)
    );
  } else if (!('kind' in stored)) {
    // An enabled row in the error state lost its credential to OpenAI's refusal. The owner still
    // chose this connection, so every request it would serve is told to reconnect it.
    if (stored.isEnabled && stored.connection.status === 'error') return { kind: 'reconnect' };
    if (!isUsableStoredConnection(stored)) return { kind: 'not-connected' };
  }

  if (owner.scope === 'shared_services' && (await openAiChatGptConnectorGone(stored))) {
    onSharedConnectorGone?.(owner.organizationId, stored.createdBy);
    return { kind: 'connector-gone' };
  }

  return stored;
}

/**
 * The upstream model one specific owner's connection would serve the request
 * with, `unreadable` when the KMS service did not open that connection,
 * `disabled` when the connection is disabled, or null when that connection is
 * not eligible. `disabled` is only reported for a request the connection would
 * otherwise have been eligible for.
 */
async function eligibleUpstreamModelForOwner(
  input: OpenAiChatGptRoutingInput,
  owner: OpenAiChatGptOwner
): Promise<
  | {
      kind: 'eligible';
      upstreamModel: string;
      stored?: OpenAiChatGptStoredConnection;
      prefetchedGeneration?: number;
    }
  | { kind: 'unreadable' }
  | { kind: 'unservable'; reason: Exclude<OpenAiChatGptUnservableReason, 'refresh-failed'> }
  | null
> {
  const upstreamModel = await getOpenAiChatGptCandidateModel(
    input.request.kind,
    input.requestedModel
  );
  if (!upstreamModel) return null;

  if (!(await isOpenAiModelServed(upstreamModel))) {
    return null;
  }

  // A valid cached access token means this owner's connection already served
  // recently, so reuse it without another stored-connection read and KMS
  // decryption. Shared-services connections still revalidate their connector.
  const cachedToken = readOpenAiChatGptAccessTokenCache(openAiChatGptOwnerKey(owner));
  if (cachedToken) {
    if (owner.scope !== 'shared_services') return { kind: 'eligible', upstreamModel };
    if (cachedToken.createdBy) {
      if (await openAiChatGptConnectorGone({ createdBy: cachedToken.createdBy })) {
        logSharedConnectorGone(owner.organizationId, cachedToken.createdBy);
        return { kind: 'unservable', reason: 'connector-gone' };
      }
      return { kind: 'eligible', upstreamModel };
    }
  }

  // The resolver guards its cache write with this generation. Capture it before
  // the read so a mutation between the prefetch and resolution invalidates it.
  const prefetchedGeneration = openAiChatGptAccessTokenCacheGeneration();
  const stored = await readServableStoredConnection(owner, logSharedConnectorGone);
  if (!stored) return null;
  if ('kind' in stored) {
    return stored.kind === 'unreadable'
      ? { kind: 'unreadable' }
      : { kind: 'unservable', reason: stored.kind };
  }

  return { kind: 'eligible', upstreamModel, stored, prefetchedGeneration };
}

/** A catalog entry whose BYOK tag one of the eligibility helpers may rewrite. */
type ByokTagModel = { id: string; hasUserByokAvailable?: boolean; isFree?: boolean };

/**
 * The request-scoped ChatGPT BYOK eligibility of one owner. Preparation reads
 * the connection once so a caller can start it while other catalog work runs,
 * then tag the settled model list without reading the connection again. No
 * stored credential leaves this module.
 */
export type OpenAiChatGptByokEligibility =
  | { kind: 'inactive' }
  | {
      kind: 'active';
      servedModelIds(candidateModelIds: readonly string[]): Promise<Set<string>>;
      tagModels<T extends ByokTagModel>(models: T[]): Promise<T[]>;
    };

function servedModelIdsForCandidates(candidateModelIds: readonly string[]): Promise<Set<string>> {
  return Promise.all(
    candidateModelIds.map(async modelId => {
      const upstreamModel = await resolveOpenAiChatGptUpstreamModel(modelId);
      if (!upstreamModel) return null;
      return (await isOpenAiModelServed(upstreamModel)) ? modelId : null;
    })
  ).then(tagged => new Set(tagged.filter((id): id is string => id !== null)));
}

function tagModelsWithServedModelIds<T extends ByokTagModel>(
  models: T[],
  byokModelIds: ReadonlySet<string>
): T[] {
  return models.map(model =>
    model.hasUserByokAvailable === true || byokModelIds.has(model.id)
      ? markByokAvailable(model)
      : model
  );
}

/**
 * Resolves whether an owner's ChatGPT connection can tag any catalog models.
 * Returns `inactive` when the deployment has no partner key or the owner has
 * no usable connection; an unreadable connection fails every request it takes,
 * so it tags nothing: automatic routing reads these ids as servable and must
 * not pick a model only that connection serves.
 */
function activeOpenAiChatGptByokEligibility(): Extract<
  OpenAiChatGptByokEligibility,
  { kind: 'active' }
> {
  return {
    kind: 'active',
    servedModelIds: servedModelIdsForCandidates,
    async tagModels(models) {
      const byokModelIds = await servedModelIdsForCandidates(models.map(model => model.id));
      return tagModelsWithServedModelIds(models, byokModelIds);
    },
  };
}

export async function prepareOpenAiChatGptByokEligibility(
  owner: OpenAiChatGptOwner
): Promise<OpenAiChatGptByokEligibility> {
  // Same order as routing: an unconfigured deployment cannot tag anything, so it
  // must not read and decrypt the stored row to find that out.
  if ((await readOpenAiChatGptPartnerKey()) === null) return { kind: 'inactive' };

  const ownerKey = openAiChatGptOwnerKey(owner);
  const cached = readOpenAiChatGptByokEligibilityCache(ownerKey);
  if (cached !== null) {
    return cached ? activeOpenAiChatGptByokEligibility() : { kind: 'inactive' };
  }

  const generation = openAiChatGptByokEligibilityCacheGeneration();
  const stored = await readServableStoredConnection(owner);
  // A transient KMS failure is not cached so catalog tagging recovers as soon
  // as the KMS service does; every other unservable connection is a stable
  // inactive answer for the TTL.
  if (stored && 'kind' in stored && stored.kind === 'unreadable') return { kind: 'inactive' };
  const active = stored !== null && !('kind' in stored);
  writeOpenAiChatGptByokEligibilityCache(ownerKey, active, generation);
  // A connection that cannot serve tags nothing, like a missing one.
  return active ? activeOpenAiChatGptByokEligibility() : { kind: 'inactive' };
}

/**
 * The catalog model ids an enabled ChatGPT connection can serve, for the models
 * list's BYOK tag. Returns null when the usable connection is not there, so the
 * caller leaves the list untouched: a person with no usable connection, or an
 * organization's shared connection whose recorded connector is gone. The
 * served-model gate is the same one routing uses, so a model is tagged only when
 * the delegated route can carry it.
 */
export async function getOpenAiChatGptByokModelIds(
  owner: OpenAiChatGptOwner,
  candidateModelIds: readonly string[]
): Promise<Set<string> | null> {
  if (!hasOpenAiChatGptCandidate(candidateModelIds)) return new Set();
  const eligibility = await prepareOpenAiChatGptByokEligibility(owner);
  return eligibility.kind === 'active' ? eligibility.servedModelIds(candidateModelIds) : null;
}

/**
 * Returns `models` with the ChatGPT-served ones marked BYOK-available, so the
 * model picker and the extension show the BYOK badge like pasted BYOK keys. A
 * marked model comes back with `hasUserByokAvailable: true` and `isFree: false`,
 * including one that already carried the badge; the constraint names `isFree`
 * because this helper is one of the places that rewrites it. The list is
 * returned unchanged when the person has no usable connection. The caller runs
 * it after `addUserByokAvailability`.
 */
export async function tagOpenAiChatGptByokModels<
  T extends { id: string; hasUserByokAvailable?: boolean; isFree?: boolean },
>(owner: OpenAiChatGptOwner, models: T[]): Promise<T[]> {
  const eligibility = await prepareOpenAiChatGptByokEligibility(owner);
  return eligibility.kind === 'active' ? eligibility.tagModels(models) : models;
}

function normalizeReasoningEffort(
  effort: unknown,
  model: string,
  normalizations: Set<string>
): ReasoningEffort | undefined {
  // https://developers.openai.com/api/docs/models/gpt-6.1-sol
  if (effort === 'ultra' && model === 'gpt-6.1-sol') {
    normalizations.add('reasoning_effort_ultra_to_max');
    return 'max';
  }
  const parsed = ReasoningEffortSchema.safeParse(effort);
  if (parsed.success) return parsed.data;
  normalizations.add('reasoning_effort_removed');
  return undefined;
}

type ToolNamespaceLookup = {
  topLevelNames: Set<string>;
  namespaceByCallType: Record<'function' | 'custom', Map<string, string | null>>;
};

function indexToolNamespaces(tools: unknown[]): ToolNamespaceLookup {
  const topLevelNames = new Set<string>();
  const namespaceByCallType: ToolNamespaceLookup['namespaceByCallType'] = {
    function: new Map(),
    custom: new Map(),
  };

  for (const tool of tools) {
    if (!isRecord(tool)) continue;
    if (tool.type !== 'namespace') {
      if (typeof tool.name === 'string') topLevelNames.add(tool.name);
      continue;
    }
    if (typeof tool.name !== 'string' || !Array.isArray(tool.tools)) continue;

    const functionNames = new Set<string>();
    const customNames = new Set<string>();
    for (const nestedTool of tool.tools) {
      if (!isRecord(nestedTool) || typeof nestedTool.name !== 'string') continue;
      if (nestedTool.type === 'function') functionNames.add(nestedTool.name);
      else if (nestedTool.type === 'custom') customNames.add(nestedTool.name);
    }

    for (const [callType, names] of [
      ['function', functionNames],
      ['custom', customNames],
    ] as const) {
      const lookup = namespaceByCallType[callType];
      for (const name of names) {
        lookup.set(name, lookup.has(name) ? null : tool.name);
      }
    }
  }

  return { topLevelNames, namespaceByCallType };
}

function normalizeInputItems(
  body: GatewayResponsesRequest,
  upstreamModel: string,
  normalizations: Set<string>
): void {
  const rawInput: unknown = body.input;
  if (!Array.isArray(rawInput)) return;
  const input = rawInput as unknown[];

  // Subscription sharing rejects inline updates; promoting effort can break prompt-cache reuse.
  // Copy the input lazily: an array with no promoted update keeps its reference.
  let normalizedInput: unknown[] | undefined;
  let itemNormalizations: string[] | undefined;
  const queueItemNormalization = (name: string): void => {
    if (normalizations.has(name) || itemNormalizations?.includes(name)) return;
    (itemNormalizations ??= []).push(name);
  };
  let toolNamespaces: ToolNamespaceLookup | undefined;

  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    if (isRecord(item) && item.type === 'configuration_update') {
      const update = reasoningEffortUpdateSchema.safeParse(item);
      if (update.success) {
        body.reasoning = {
          ...body.reasoning,
          effort: normalizeReasoningEffort(
            update.data.reasoning.effort,
            upstreamModel,
            normalizations
          ),
        };
        normalizations.add('reasoning_effort_update_promoted');
        normalizedInput ??= input.slice(0, index);
        continue;
      }
    }

    normalizedInput?.push(item);
    if (!isRecord(item)) continue;

    if (item.type === 'reasoning' && 'encrypted_content' in item && !('summary' in item)) {
      item.summary = [];
      queueItemNormalization('reasoning_summary_added');
    }

    if (
      (item.type === 'function_call' || item.type === 'custom_tool_call') &&
      item.namespace == null &&
      typeof item.name === 'string' &&
      Array.isArray(body.tools)
    ) {
      toolNamespaces ??= indexToolNamespaces(body.tools);
      const toolType = item.type === 'function_call' ? 'function' : 'custom';
      if (toolNamespaces.topLevelNames.has(item.name)) continue;
      const namespace = toolNamespaces.namespaceByCallType[toolType].get(item.name);
      if (namespace !== undefined && namespace !== null) {
        item.namespace = namespace;
        queueItemNormalization('tool_namespace_added');
      }
    }
  }

  if (normalizedInput) body.input = normalizedInput as GatewayResponsesRequest['input'];
  for (const name of itemNormalizations ?? []) normalizations.add(name);
}

/**
 * Builds the provider that serves the delegated request. Returns null when the
 * partner key is missing: the deployment is misconfigured for token sharing, so
 * the request falls back to the existing route and the person's session never
 * breaks. The gateway's BYOK failover policy determines whether an upstream
 * rejection can use a different billing path.
 */
export function buildOpenAiChatGptProvider(
  apiKey: string,
  accessToken: string,
  upstreamModel: string,
  owner?: OpenAiChatGptOwner,
  credentialKeyId?: string
): Provider | null {
  if (apiKey.trim().length === 0) return null;

  return {
    type: OPENAI_CHATGPT_PROVIDER_ID,
    inferenceProviderId: OPENAI_CHATGPT_PROVIDER_ID,
    ...(owner ? { chatGptOwner: owner } : {}),
    ...(credentialKeyId ? { chatGptCredentialKeyId: credentialKeyId } : {}),
    apiUrl: OPENAI_CHATGPT_API_URL,
    apiUrlOverrides: {},
    disableUrlSuffix: false,
    apiKey,
    apiKeyHeader: null,
    supportedChatApis: ['responses'],
    responseTransforms: null,
    async transformRequest(context) {
      if (context.request.kind !== 'responses') return;

      // The delegated token is resolved before the provider is built, so a
      // terminal refresh failure is reported to the person instead of silently
      // running this request on another billing path. Resolution and the
      // upstream send happen back-to-back in the same gateway request, so the
      // captured token is still the fresh one.
      context.extraHeaders[OPENAI_ON_BEHALF_OF_TOKEN_HEADER] = accessToken;

      const body = context.request.body;
      const normalizations = new Set<string>();
      if (body.model !== upstreamModel) normalizations.add('model_prefix_removed');
      body.model = upstreamModel;
      // Stored conversations, background mode and hosted tools are not
      // supported by the delegated flow, so the request is forced stateless.
      if (body.store !== false) normalizations.add('store_disabled');
      body.store = false;
      // Subscription sharing rejects gateway routing, non-default tiers, and sampling parameters.
      for (const field of [
        'conversation',
        'background',
        'provider',
        'service_tier',
        'temperature',
        'top_p',
      ]) {
        if (Object.hasOwn(body, field)) {
          Reflect.deleteProperty(body, field);
          normalizations.add(`${field}_removed`);
        }
      }
      if (
        typeof body.max_output_tokens === 'number' &&
        body.max_output_tokens < MIN_MAX_OUTPUT_TOKENS
      ) {
        body.max_output_tokens = MIN_MAX_OUTPUT_TOKENS;
        normalizations.add('max_output_tokens_clamped');
      }

      const streamOptions: unknown = body.stream_options;
      if (isRecord(streamOptions) && 'include_usage' in streamOptions) {
        delete streamOptions.include_usage;
        normalizations.add('stream_options_include_usage_removed');
        if (Object.keys(streamOptions).length === 0) delete body.stream_options;
      }

      normalizeInputItems(body, upstreamModel, normalizations);
      const reasoning: unknown = body.reasoning;
      if (isRecord(reasoning)) {
        for (const field of UNSUPPORTED_REASONING_FIELDS) {
          if (Object.hasOwn(reasoning, field)) {
            delete reasoning[field];
            normalizations.add(`reasoning_${field}_removed`);
          }
        }
        if ('effort' in reasoning) {
          const effort = normalizeReasoningEffort(reasoning.effort, upstreamModel, normalizations);
          if (effort === undefined) delete reasoning.effort;
          else reasoning.effort = effort;
        }
      }
      // OpenAI requires this traceability metadata on every delegated Responses
      // request, including later turns. Without it the request is rejected once
      // the integration is enabled for it.
      const metadata = withTraceabilityMetadata(body.metadata, context.session_id);
      if (
        Object.keys(metadata).length !== Object.keys(body.metadata ?? {}).length ||
        Object.entries(metadata).some(([key, value]) => body.metadata?.[key] !== value)
      ) {
        normalizations.add('traceability_metadata_added');
      }
      body.metadata = metadata;
      if (normalizations.size > 0) {
        logExceptInTest(
          JSON.stringify({
            type: 'openai_chatgpt_request_normalized',
            model: upstreamModel,
            normalizations: [...normalizations],
          })
        );
      }
    },
  };
}

/**
 * Resolves the ChatGPT connection as a provider, or null when the request is not eligible or
 * cannot be served. An `unreadable` result is returned when the KMS service cannot open the
 * connection or seal its refreshed tokens, such as during an outage: the request must fail
 * readably instead of silently running on another billing path. An `unservable` result is
 * returned when an owner has a connection for an eligible request that cannot serve it, such as
 * a terminally dead credential (`reconnect`), and no later candidate served it; `getProvider` then refuses the request or takes Kilo's route, as the
 * owner's Kilo-credits fallback setting says. Null means no owner has a connection for the
 * request, which is then not a ChatGPT request at all. Without the partner key the deployment
 * is not configured for token sharing, so it returns null without consulting any stored
 * credential.
 * Callers keep the standard abuse and organization policy checks
 * (`bypassAccessCheck: false`), but skip the zero-balance paid-model block:
 * the ChatGPT plan pays for the request, not Kilo credits.
 */
export async function checkOpenAiChatGptByok(
  input: OpenAiChatGptRoutingInput
): Promise<OpenAiChatGptRoutingResult | null> {
  const apiKey = await readOpenAiChatGptPartnerKey();
  // Without the partner key the deployment cannot serve a delegated request at
  // all, so the request takes the ordinary gateway route without reading or
  // refreshing the stored connection.
  if (apiKey === null) return null;

  const candidates = openAiChatGptOwnerCandidates(input);
  if (input.request.kind !== 'responses') {
    const model = await getOpenAiChatGptCandidateModel(input.request.kind, input.requestedModel);
    if (!model) return null;
    const state = await readOpenAiChatGptConnectionState(candidates);
    if (!state) return null;
    if (state === 'disabled') return { kind: 'unservable', reason: 'disabled' };

    // Only a confirmed miss permits ordinary billing. An outage must not bypass fallback-off.
    const served = await lookupOpenAiModelSupport(model);
    if (served === false) return null;
    return {
      kind: 'unservable',
      reason: served ? 'unsupported-api-kind' : 'model-list-unavailable',
    };
  }
  let unservable: OpenAiChatGptUnservableReason | undefined;

  for (const owner of candidates) {
    const eligibility = await eligibleUpstreamModelForOwner(input, owner);
    if (!eligibility) continue;
    // A connection that cannot serve lets a later candidate (the caller's own connection after the
    // organization's shared one) take the request: that is one BYOK route failing over to another.
    if (eligibility.kind === 'unservable') {
      unservable = reportedReason(unservable, eligibility.reason);
      continue;
    }
    // The connection would take the request, so a later candidate must not take it instead.
    if (eligibility.kind === 'unreadable') return { kind: 'unreadable' };
    const { upstreamModel, stored, prefetchedGeneration } = eligibility;

    const outcome = stored
      ? await resolveOpenAiChatGptAccessToken(owner, stored, prefetchedGeneration)
      : await resolveOpenAiChatGptAccessToken(owner);

    // This request just proved the credential dead, which later requests read from the stored
    // error state. Both report `reconnect` and let a later candidate or key serve first.
    if (outcome.kind === 'terminal') {
      unservable = reportedReason(unservable, 'reconnect');
      continue;
    }
    if (outcome.kind === 'kms_unavailable') return { kind: 'unreadable' };
    // The row read as connected a moment ago, so `no_connection` means it changed or its payload
    // is unparseable. Both, and a transient `failed` refresh, let a later candidate be tried.
    if (outcome.kind === 'no_connection') {
      unservable = reportedReason(unservable, 'not-connected');
      continue;
    }
    if (outcome.kind === 'failed') {
      unservable = reportedReason(unservable, 'refresh-failed');
      continue;
    }

    // The key is present, so this never returns null; the guard stays because the
    // builder's type admits it, and it keeps the ordinary route if that changes.
    const provider = buildOpenAiChatGptProvider(
      apiKey,
      outcome.accessToken,
      upstreamModel,
      owner,
      outcome.credentialKeyId
    );
    if (!provider) return null;

    return {
      kind: 'provider',
      provider,
      userByok: null,
      bypassAccessCheck: false,
      skipBalanceCheck: true,
    };
  }

  return unservable ? { kind: 'unservable', reason: unservable } : null;
}
