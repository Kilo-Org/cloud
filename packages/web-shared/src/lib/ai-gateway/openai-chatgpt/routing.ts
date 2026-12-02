import { z } from 'zod';
import { ReasoningEffortSchema, type ReasoningEffort } from '@kilocode/db/schema-types';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { claimReportWindow } from '@kilocode/web-shared/lib/ai-gateway/report-window';
import { markByokAvailable } from '@kilocode/web-shared/lib/ai-gateway/byok/available-model';
import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import { isGptOssModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openai';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type {
  GatewayRequest,
  GatewayResponsesRequest,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import type {
  GatewayChatApiKind,
  Provider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  delegatedBillingUnsupportedApiMessage,
  type DelegatedBillingUnsupportedApi,
} from '@kilocode/web-shared/lib/ai-gateway/delegated-billing-unsupported-api';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  byokKmsFailureName,
  type ByokKmsFailure,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kms-failure';
import { OPENAI_CHATGPT_RECONNECT_MESSAGE, resolveOpenAiChatGptAccessToken } from './refresh';
import { openAiChatGptConnectorGone } from './connector';
import {
  openAiChatGptOwnerKey,
  openAiChatGptSharedServicesOwner,
  readOpenAiChatGptStoredConnection,
  type OpenAiChatGptOwner,
  type OpenAiChatGptStoredConnection,
} from './store';
import { isOpenAiModelServed } from './served-models';
import { OPENAI_CHATGPT_PROVIDER_ID } from './provider-id';
import { OPENAI_CHATGPT_API_URL, readOpenAiChatGptPartnerKey } from './upstream';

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
 * of losing it. Routing never refuses on this: it skips the shared row and
 * falls back to the caller's own connection.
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
       * The person has an enabled connection for an eligible request, but the
       * stored credential is terminally dead. The request must fail with the
       * reconnect message: serving it through another billing path would spend
       * a different allowance without telling the person.
       */
      kind: 'reconnect';
      message: string;
    }
  | OpenAiChatGptCredentialUnavailable;

/**
 * The person has an enabled connection for an eligible request, but the KMS service did not open
 * it, so whether and how it could serve is unknown. The request must fail instead of running on
 * another billing path; a retryable failure clears once the service answers again.
 */
export type OpenAiChatGptCredentialUnavailable = {
  kind: 'credential-unavailable';
  failure: ByokKmsFailure;
};

function isOpenAiChatGptModel(requestedModel: string): boolean {
  const model = requestedModel.trim().toLowerCase();
  return OPENAI_MODEL_PREFIX.test(model) && !isGptOssModel(model);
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

/** The delegated flow serves only the Responses API. */
const OPENAI_CHATGPT_SUPPORTED_CHAT_APIS = [
  'responses',
] as const satisfies readonly GatewayChatApiKind[];

function servesApiKind(apiKind: GatewayChatApiKind): boolean {
  return OPENAI_CHATGPT_SUPPORTED_CHAT_APIS.some(served => served === apiKind);
}

/**
 * The api.openai.com model a ChatGPT connection could serve the request with, before the
 * connection and served-model checks; null when the request can never take the delegated route.
 */
export async function getOpenAiChatGptCandidateModel(
  apiKind: GatewayRequest['kind'],
  requestedModel: string
): Promise<string | null> {
  if (!servesApiKind(apiKind)) return null;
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
  if (input.userId) {
    owners.push({ kiloUserId: input.userId, organizationId: input.organizationId ?? null });
  }
  return owners;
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
 * Whether the owner's stored connection may serve traffic. `unreadable` is an enabled
 * connection the KMS service did not open: it may well serve once the service answers, so
 * routing must fail the request rather than move it to another billing path.
 */
type ServableConnection =
  | { kind: 'servable'; stored: OpenAiChatGptStoredConnection }
  | { kind: 'unusable' }
  | { kind: 'unreadable'; failure: ByokKmsFailure };

const UNUSABLE_CONNECTION: ServableConnection = { kind: 'unusable' };

/**
 * Reads whether the owner's stored connection may serve traffic. The payload's `status`
 * mirrors a save or a terminal failure, but a person can also disable the row through the
 * ordinary BYOK toggle, which leaves the payload saying `connected`, so both the enable flag
 * and a connected status must hold. The enable flag and the connector are plain columns, so a
 * disabled row, or a shared row whose connector is gone, stays unusable even when its payload
 * cannot be opened. The shared-services connector rule applies here so routing and the
 * models-list tag cannot disagree; only a caller that reports the condition passes
 * `onSharedConnectorGone`. A database failure still fails the request rather than quietly
 * changing who pays.
 */
async function readServableStoredConnection(
  owner: OpenAiChatGptOwner,
  onSharedConnectorGone?: (organizationId: string, connectorId: string) => void
): Promise<ServableConnection> {
  const read = await readOpenAiChatGptStoredConnection(owner);
  if (read.kind === 'none') return UNUSABLE_CONNECTION;
  const { isEnabled, createdBy } = read.kind === 'stored' ? read.stored : read;
  if (!isEnabled) return UNUSABLE_CONNECTION;
  if (read.kind === 'stored' && read.stored.connection.status !== 'connected') {
    return UNUSABLE_CONNECTION;
  }

  if (owner.scope === 'shared_services' && (await openAiChatGptConnectorGone({ createdBy }))) {
    onSharedConnectorGone?.(owner.organizationId, createdBy);
    return UNUSABLE_CONNECTION;
  }

  if (read.kind === 'unreadable') {
    console.error(
      '[openai-chatgpt] stored connection unreadable: %s (%s)',
      byokKmsFailureName(read.failure),
      openAiChatGptOwnerKey(owner)
    );
    return { kind: 'unreadable', failure: read.failure };
  }
  return { kind: 'servable', stored: read.stored };
}

type OwnerEligibility =
  | { kind: 'eligible'; upstreamModel: string }
  | { kind: 'ineligible' }
  | { kind: 'unreadable'; failure: ByokKmsFailure };

/** Whether one specific owner's connection would serve the request, and with which upstream model. */
async function eligibilityForOwner(
  input: OpenAiChatGptRoutingInput,
  owner: OpenAiChatGptOwner
): Promise<OwnerEligibility> {
  const upstreamModel = await getOpenAiChatGptCandidateModel(
    input.request.kind,
    input.requestedModel
  );
  if (!upstreamModel || !(await isOpenAiModelServed(upstreamModel))) return { kind: 'ineligible' };

  const connection = await readServableStoredConnection(owner, logSharedConnectorGone);
  if (connection.kind === 'unusable') return { kind: 'ineligible' };
  if (connection.kind === 'unreadable') return connection;
  return { kind: 'eligible', upstreamModel };
}

/**
 * The catalog model ids an enabled ChatGPT connection can serve, for the models
 * list's BYOK tag. Returns null when the usable connection is not there, so the
 * caller leaves the list untouched: a person with no usable connection, or an
 * organization's shared connection whose recorded connector is gone. The
 * served-model gate is the same one routing uses, so a model is tagged only when
 * the delegated route can carry it.
 *
 * `takesUnreadable` counts an enabled connection the KMS service did not open as
 * serving. Candidate filtering sets it: routing fails such a request rather than
 * letting another payer serve it, so the candidate must stay for routing to refuse
 * instead of being swapped for a model Kilo pays for. The models-list tag leaves it
 * unset, since a badge for a connection that cannot be read would mislead.
 */
export async function getOpenAiChatGptByokModelIds(
  owner: OpenAiChatGptOwner,
  candidateModelIds: readonly string[],
  { takesUnreadable = false }: { takesUnreadable?: boolean } = {}
): Promise<Set<string> | null> {
  // Same order as routing: an unconfigured deployment cannot tag anything, so it
  // must not read and decrypt the stored row to find that out.
  if ((await readOpenAiChatGptPartnerKey()) === null) return null;

  const connection = await readServableStoredConnection(owner);
  if (connection.kind === 'unusable') return null;
  if (connection.kind === 'unreadable' && !takesUnreadable) return null;

  const tagged = await Promise.all(
    candidateModelIds.map(async modelId => {
      const upstreamModel = await resolveOpenAiChatGptUpstreamModel(modelId);
      if (!upstreamModel) return null;
      return (await isOpenAiModelServed(upstreamModel)) ? modelId : null;
    })
  );
  return new Set(tagged.filter((id): id is string => id !== null));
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
  const byokModelIds = await getOpenAiChatGptByokModelIds(
    owner,
    models.map(model => model.id)
  );
  if (!byokModelIds) return models;
  return models.map(model =>
    model.hasUserByokAvailable === true || byokModelIds.has(model.id)
      ? markByokAvailable(model)
      : model
  );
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
  const input: unknown = body.input;
  if (!Array.isArray(input)) return;

  // Subscription sharing rejects inline updates; promoting effort can break prompt-cache reuse.
  const normalizedInput = input.filter(item => {
    const update = reasoningEffortUpdateSchema.safeParse(item);
    if (!update.success) return true;
    body.reasoning = {
      ...body.reasoning,
      effort: normalizeReasoningEffort(update.data.reasoning.effort, upstreamModel, normalizations),
    };
    normalizations.add('reasoning_effort_update_promoted');
    return false;
  });
  body.input = normalizedInput;

  let toolNamespaces: ToolNamespaceLookup | undefined;

  for (const item of normalizedInput) {
    if (!isRecord(item)) continue;

    if (item.type === 'reasoning' && 'encrypted_content' in item && !('summary' in item)) {
      item.summary = [];
      normalizations.add('reasoning_summary_added');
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
        normalizations.add('tool_namespace_added');
      }
    }
  }
}

function defaultFunctionToolStrict(tools: GatewayResponsesRequest['tools']): boolean {
  if (!Array.isArray(tools)) return false;

  // Avoid Responses auto-strict reinterpretation of caller-supplied function schemas.
  let changed = false;
  for (const tool of tools) {
    if (tool?.type === 'function' && tool.strict === undefined) {
      tool.strict = false;
      changed = true;
    }
  }
  return changed;
}

/**
 * Builds the provider that serves the delegated request. Returns null when the
 * partner key is missing: the deployment is misconfigured for token sharing, so
 * the request falls back to the existing route and the person's session never
 * breaks. A terminal connection failure is reported by `checkOpenAiChatGptByok`
 * before this point, so it never reaches another billing path. An upstream
 * failure *after* a token was obtained is returned to the client as-is by the
 * gateway and is never silently replayed through another billing path.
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
    supportedChatApis: OPENAI_CHATGPT_SUPPORTED_CHAT_APIS,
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
      if (defaultFunctionToolStrict(body.tools))
        normalizations.add('function_tool_strict_defaulted');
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
 * Resolves the ChatGPT connection as a provider, a reconnect requirement, an
 * unreadable credential, or null when the request is not eligible or cannot be
 * served. A `reconnect` result is returned when the person's enabled credential
 * is terminally dead and the deployment can serve the route at all, and a
 * `credential-unavailable` result when the KMS service does not open or reseal
 * it: either way the request must fail readably instead of silently running on
 * another billing path. Without the partner key
 * the deployment is not configured for token sharing, so every request takes
 * the ordinary gateway route instead and no stored credential is consulted.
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

  for (const owner of candidates) {
    const eligibility = await eligibilityForOwner(input, owner);
    if (eligibility.kind === 'ineligible') continue;
    // An unreadable shared-services connection is not skipped for the caller's own one: that is
    // a different payer, and the shared connection may well serve once the service answers.
    if (eligibility.kind === 'unreadable') {
      return { kind: 'credential-unavailable', failure: eligibility.failure };
    }
    const { upstreamModel } = eligibility;

    const outcome = await resolveOpenAiChatGptAccessToken(owner);

    if (outcome.kind === 'terminal') {
      return { kind: 'reconnect', message: OPENAI_CHATGPT_RECONNECT_MESSAGE };
    }
    if (outcome.kind === 'credential_unavailable') {
      return { kind: 'credential-unavailable', failure: outcome.failure };
    }
    // `no_connection` and a transient `failed` refresh keep the existing route,
    // and let a later candidate (the caller's own connection) be tried.
    if (outcome.kind !== 'access_token') continue;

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

  return null;
}

/**
 * A refusal when a ChatGPT connection the caller may use would serve this model had the request
 * used the Responses API, or null. Routing asks only when no other route the caller pays for
 * takes the request, so the request fails instead of quietly running on Kilo credits. It reads the
 * stored connection state only: it never refreshes the credential or calls the upstream, so a
 * connection whose credential has died still refuses rather than prompting a reconnect for a
 * request the route cannot carry. The ownership, served-model and partner-key gates match
 * `checkOpenAiChatGptByok`, so requests the connection could never serve keep their route. An
 * enabled connection the KMS service does not open fails the request the same way it fails a
 * Responses request, rather than leaving it to Kilo credits.
 */
export async function checkOpenAiChatGptUnsupportedApi(
  input: OpenAiChatGptRoutingInput
): Promise<DelegatedBillingUnsupportedApi | OpenAiChatGptCredentialUnavailable | null> {
  const apiKind = input.request.kind;
  if (servesApiKind(apiKind)) return null;
  const owners = openAiChatGptOwnerCandidates(input);
  if (owners.length === 0) return null;
  // Every Kilo-paid request reaches this check, so the model is filtered before the partner key
  // is read: a failed secret read must not fail a request no connection could ever serve.
  const upstreamModel = await resolveOpenAiChatGptUpstreamModel(input.requestedModel);
  if (!upstreamModel) return null;
  if ((await readOpenAiChatGptPartnerKey()) === null) return null;
  if (!(await isOpenAiModelServed(upstreamModel))) return null;

  for (const owner of owners) {
    const connection = await readServableStoredConnection(owner, logSharedConnectorGone);
    if (connection.kind === 'unusable') continue;
    if (connection.kind === 'unreadable') {
      return { kind: 'credential-unavailable', failure: connection.failure };
    }
    return {
      kind: 'unsupported-api-kind',
      supportedApiKinds: OPENAI_CHATGPT_SUPPORTED_CHAT_APIS,
      message: delegatedBillingUnsupportedApiMessage({
        payer: 'A connected ChatGPT subscription',
        model: input.requestedModel,
        apiKind,
        supportedApiKinds: OPENAI_CHATGPT_SUPPORTED_CHAT_APIS,
        manage: `Manage the ChatGPT connection at ${APP_URL}/byok.`,
      }),
    };
  }
  return null;
}
