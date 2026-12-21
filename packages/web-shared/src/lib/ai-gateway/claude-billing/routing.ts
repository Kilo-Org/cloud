import 'server-only';
import { isClaudeModel } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/claude-model';
import { appendAnthropicBetaHeader } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/beta-header';
import { dropThinkingBlocksOnPrefixMismatch } from '@kilocode/web-shared/lib/ai-gateway/providers/anthropic/thinking-block-binding';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type {
  GatewayChatApiKind,
  Provider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import {
  CLAUDE_API_BASE_URL,
  CLAUDE_BILLING_BETA,
} from '@kilocode/web-shared/lib/auth/claude/config';
import { ClaudeBillingConnectionStatus } from '@kilocode/db/schema-types';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  claudeBillingEffectiveConnection,
  getGrantedClaudeBillingConnection,
  type ClaudeBillingOwner,
} from './store';
import { resolveConnectionConnector } from '../connector';
import { getClaudeBillingPayerState, type ClaudeBillingPayerState } from './payer-state';
import { getClaudeOperatorToken, isClaudeOperatorConfigured } from './operator';
import { CLAUDE_BILLING_PROVIDER_ID } from './provider-id';
import { claudeBillingOwnerKey } from './owner';
import {
  claudeBillingByokEligibilityCacheGeneration,
  readClaudeBillingByokEligibilityCache,
  writeClaudeBillingByokEligibilityCache,
} from './byok-eligibility-cache';

export { CLAUDE_BILLING_PROVIDER_ID } from './provider-id';

/**
 * The pointer to the page that manages a Claude billing connection, appended to
 * each message whose fix starts there. One declaration keeps every such message
 * naming the same place.
 */
const MANAGE_CONNECTION_POINTER = `Manage the connection at ${APP_URL}/byok.`;

/**
 * The customer-facing message for a connection that exists but cannot bill. It
 * owns its complete text, including the manage-connection pointer.
 */
export const CLAUDE_BILLING_REQUIRED_MESSAGE = `Your Claude organization link cannot bill right now. An owner or admin can link it again, or check it at https://platform.claude.com/linked-platforms. ${MANAGE_CONNECTION_POINTER}`;

/**
 * Kilo's own missing server-side operator credential. It names no customer
 * action, because no customer action fixes it.
 */
export const CLAUDE_BILLING_OPERATOR_UNAVAILABLE_MESSAGE =
  "Claude billing is temporarily unavailable on Kilo's side, so this request could not be sent. Try again later.";

/**
 * Shown when the account that linked an organization's connection is gone: the
 * account row is missing, the account is soft-deleted or being deleted, or it
 * holds no usable email. The copy names that condition instead of an
 * organization membership, which routing never checks. The connection belongs
 * to the organization, so an owner reconnects it instead of losing it.
 */
export const CLAUDE_BILLING_RECONNECT_MESSAGE =
  'The account that linked Claude billing for this organization is no longer available, so requests in this organization cannot bill through it.';

const ANTHROPIC_VERSION = '2023-06-01';
/** Marks a request as authenticated by an OAuth token rather than an API key. */
const OAUTH_API_BETA = 'oauth-2025-04-20';
const ANTHROPIC_MODEL_PREFIX = /^anthropic\//i;

/** Billing connections serve only the Messages API. Anthropic's OpenAI-compatible endpoint ignores prompt caching and drops reasoning output. */
const CLAUDE_BILLING_SUPPORTED_CHAT_APIS = [
  'messages',
] as const satisfies readonly GatewayChatApiKind[];

type ClaudeBillingChatApiKind = (typeof CLAUDE_BILLING_SUPPORTED_CHAT_APIS)[number];

export type ClaudeBillingRoutingInput = {
  request: GatewayRequest;
  requestedModel: string;
  userId: string | null;
  organizationId: string | undefined;
};

export type ClaudeBillingRoutingResult =
  | { kind: 'provider'; provider: Provider; userByok: null; skipBalanceCheck: true }
  /** The owner has a connection that cannot bill. Never serve it another way. */
  | { kind: 'unavailable'; message: string; retryable?: boolean }
  /**
   * The organization's connection was linked by a person who is gone, so it
   * cannot bill. Never serve it another way, and never retry: only an
   * organization owner reconnecting it changes the outcome.
   */
  | { kind: 'reconnect'; message: string };

/**
 * The connection a request may use. A request in an organization, whether a
 * member's own request or a bot's service run, uses that organization's
 * connection and never the requester's personal one. A personal request uses
 * only the personal connection.
 */
function ownerCandidates(
  input: Pick<ClaudeBillingRoutingInput, 'userId' | 'organizationId'>
): ClaudeBillingOwner | null {
  if (!input.userId) return null;
  return input.organizationId
    ? { kind: 'organization', organizationId: input.organizationId }
    : { kind: 'personal', kiloUserId: input.userId };
}

/**
 * True when an organization connection's connector is gone: the account that
 * linked it is missing, soft-deleted, being deleted, or has no usable email.
 * A personal connection has no connector to lose, and an organization
 * connection with no recorded connector keeps serving.
 */
async function connectorGone(
  owner: ClaudeBillingOwner,
  connection: ClaudeBillingPayerState
): Promise<boolean> {
  if (owner.kind !== 'organization' || !connection.created_by) return false;
  if (connection.connector !== undefined) return connection.connector.kind === 'gone';
  const connector = await resolveConnectionConnector(connection.created_by, readDb);
  return connector.kind === 'gone';
}

export function claudeBillingSupportsApiKind(kind: GatewayChatApiKind): boolean {
  return CLAUDE_BILLING_SUPPORTED_CHAT_APIS.some(served => served === kind);
}

/** Whether a resolved gateway model id is an Anthropic Claude billing model. */
export function isClaudeBillingModel(model: string): boolean {
  const trimmed = model.trim();
  return ANTHROPIC_MODEL_PREFIX.test(trimmed) && isClaudeModel(trimmed);
}

/**
 * Whether a request takes this route: its API kind must be one the provider serves, and the guard
 * narrows to that kind so the request transform cannot touch a request the route rejected.
 */
function servesApiKind(
  request: GatewayRequest
): request is Extract<GatewayRequest, { kind: ClaudeBillingChatApiKind }> {
  return claudeBillingSupportsApiKind(request.kind);
}

/**
 * The upstream model ID for a gateway model ID, or null when the model cannot
 * take this route. The gateway addresses Anthropic models as
 * `anthropic/claude-sonnet-4.6`; Anthropic uses `claude-sonnet-4-6`.
 */
export async function resolveClaudeBillingModel(requestedModel: string): Promise<string | null> {
  const model = (await resolveOpenRouterModelAlias(requestedModel.trim())).trim();
  if (!isClaudeBillingModel(model)) return null;
  return model.replace(ANTHROPIC_MODEL_PREFIX, '').replace(/(\d)\.(\d)/g, '$1-$2');
}

/**
 * Whether the owner's Claude link takes requests for Claude models, read from the replica: a
 * connected link serves them and a link that cannot bill fails them, so neither lets another payer
 * serve them. Routing reads the full payer state; this suits checks made before routing.
 */
export async function claudeBillingLinkTakesRequests(
  input: Pick<ClaudeBillingRoutingInput, 'userId' | 'organizationId'>
): Promise<boolean> {
  const owner = ownerCandidates(input);
  if (!owner) return false;
  const ownerKey = claudeBillingOwnerKey(owner);
  const cached = readClaudeBillingByokEligibilityCache(ownerKey);
  let status: ClaudeBillingConnectionStatus | null;
  if (cached) {
    status = cached.connectionStatus;
  } else {
    const generation = claudeBillingByokEligibilityCacheGeneration();
    const granted = await getGrantedClaudeBillingConnection(owner, readDb);
    status = granted ? claudeBillingEffectiveConnection(granted).status : null;
    writeClaudeBillingByokEligibilityCache(ownerKey, status, generation);
  }
  return (
    status === ClaudeBillingConnectionStatus.Connected ||
    status === ClaudeBillingConnectionStatus.BillingUnavailable
  );
}

/**
 * Adds the fields this route sends. The gateway body type does not declare
 * `billing_policy`, so it is assigned rather than spread into the literal.
 */
function markBilled(body: { model: string }, upstreamModel: string): void {
  body.model = upstreamModel;
  // The customer pays because they directed this request: Kilo never bills a
  // customer for its own work.
  Object.assign(body, { billing_policy: { type: 'billing_policy', bill_to: 'user_profile' } });
  // A gateway-only routing object is not part of the Anthropic API.
  Reflect.deleteProperty(body, 'provider');
}

export function buildClaudeBillingProvider(
  accessToken: string,
  upstreamModel: string,
  owner: ClaudeBillingOwner,
  userProfileId: string
): Provider {
  return {
    type: CLAUDE_BILLING_PROVIDER_ID,
    inferenceProviderId: 'anthropic',
    claudeBillingOwner: owner,
    claudeBillingUserProfileId: userProfileId,
    apiUrl: `${CLAUDE_API_BASE_URL}/v1`,
    apiUrlOverrides: {},
    disableUrlSuffix: false,
    apiKey: accessToken,
    apiKeyHeader: null,
    supportedChatApis: CLAUDE_BILLING_SUPPORTED_CHAT_APIS,
    responseTransforms: null,
    async transformRequest(context) {
      // Only the Messages API reaches this provider.
      if (!servesApiKind(context.request)) return;
      context.extraHeaders['anthropic-version'] ??= ANTHROPIC_VERSION;
      appendAnthropicBetaHeader(context.extraHeaders, OAUTH_API_BETA);
      appendAnthropicBetaHeader(context.extraHeaders, CLAUDE_BILLING_BETA);
      dropThinkingBlocksOnPrefixMismatch(context);
      context.extraHeaders['anthropic-user-profile-id'] = userProfileId;
      markBilled(context.request.body, upstreamModel);
    },
  };
}

/**
 * Resolves a Claude billing connection as a provider, an unavailable result, or
 * null when the request cannot be served by one. A connection is read before
 * anything about Kilo's configuration: once an owner has a connection, a missing
 * or broken operator credential fails the request instead of quietly serving it
 * on Kilo's credits. A connection that cannot bill fails the request instead of
 * trying another payer.
 */
export async function checkClaudeBilling(
  input: ClaudeBillingRoutingInput
): Promise<ClaudeBillingRoutingResult | null> {
  const owner = ownerCandidates(input);
  // An organization request is always scoped by its signed-in person.
  if (!owner) {
    return input.organizationId
      ? {
          kind: 'unavailable',
          message: `Linked billing with Claude Platform is not enabled. Remove the link to use another payment method. ${MANAGE_CONNECTION_POINTER}`,
        }
      : null;
  }

  const upstreamModel = await resolveClaudeBillingModel(input.requestedModel);
  if (!upstreamModel) return null;

  let connection: ClaudeBillingPayerState | null;
  try {
    connection = await getClaudeBillingPayerState(owner);
  } catch {
    // A failed read is never "no link": that would switch payer.
    return {
      kind: 'unavailable',
      message: `We could not check your Claude link. Try again. ${MANAGE_CONNECTION_POINTER}`,
      retryable: true,
    };
  }
  if (!connection || connection.status === ClaudeBillingConnectionStatus.Removed) return null;
  if (connection.status === ClaudeBillingConnectionStatus.BillingUnavailable) {
    return { kind: 'unavailable', message: CLAUDE_BILLING_REQUIRED_MESSAGE };
  }
  if (connection.status !== ClaudeBillingConnectionStatus.Connected) return null;
  if (await connectorGone(owner, connection)) {
    return { kind: 'reconnect', message: CLAUDE_BILLING_RECONNECT_MESSAGE };
  }
  if (!servesApiKind(input.request)) {
    return {
      kind: 'unavailable',
      message: `Use the Messages API with your Claude link. ${MANAGE_CONNECTION_POINTER}`,
    };
  }
  if (!isClaudeOperatorConfigured()) {
    return {
      kind: 'unavailable',
      message: CLAUDE_BILLING_OPERATOR_UNAVAILABLE_MESSAGE,
      retryable: true,
    };
  }

  let accessToken: string;
  try {
    accessToken = await getClaudeOperatorToken();
  } catch (error) {
    // The token exchange is Kilo's own and may fail transiently, such as on a federation timeout.
    console.error('[claude-billing] operator token unavailable', {
      errorType: error instanceof Error ? error.name : 'unknown',
    });
    return {
      kind: 'unavailable',
      message: CLAUDE_BILLING_OPERATOR_UNAVAILABLE_MESSAGE,
      retryable: true,
    };
  }
  return {
    kind: 'provider',
    provider: {
      ...buildClaudeBillingProvider(accessToken, upstreamModel, owner, connection.user_profile_id),
      claudeBillingConnectedAt: connection.connected_at ?? undefined,
      claudeBillingHasRefusal: connection.has_refusal,
    },
    userByok: null,
    skipBalanceCheck: true,
  };
}
