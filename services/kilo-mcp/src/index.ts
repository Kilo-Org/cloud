import {
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MCP_PUBLIC_ORIGIN,
  isGuardedMcpTarget,
  mcpInvokeRequiredOrganizationMatches,
  mcpInvokeTenantForCatalogTarget,
  mcpInvokeTenantForTarget,
  mcpInvokeTenantMatches,
  MCP_DELEGATED_READ_PATHS,
  MCP_ORG_PENDING_INTERACTIONS_PATH,
} from '@kilocode/uts-contracts';
import {
  ENVIRONMENT_SETUP_INSTRUCTIONS,
  ENVIRONMENT_SETUP_TOOL_NAMES,
  environmentSetupTools,
  runEnvironmentSetupTool,
} from './environment-setup-tools';
import catalogJson from '../catalog.json';
import {
  CHILD_SESSION_INSTRUCTIONS,
  CHILD_SESSION_TOOL_NAMES,
  childSessionToolsForList,
  runChildSessionTool,
  workspaceFolderToolsVisible,
} from './child-session-tools';
import {
  classifyToolError,
  createMcpAnalytics,
  extractSchemaLocationsFromError,
  hashSessionIdSync,
  queryShape,
  type AnalyticsIdentity,
  type CallRejectedReason,
  type McpAnalytics,
} from './analytics';
import {
  forwardedAuthFromProps,
  hasCloudAgentAuthorityClaim,
  ORGANIZATION_ID_HEADER,
  verifyKiloSessionToken,
} from './auth';
import { AUTH_PATHS, MCP_SCOPE } from './auth/http';
import {
  callCatalogEndpoint,
  decodeStringifiedInput,
  executeProtectedCall,
  MAX_RESULT_BYTES,
  requestProtectedCall,
} from './call';
import { resourceMetadataUrlOf } from './uts/reader';
import {
  extractTraceContext,
  logTracedMcpOperation,
  resolveMcpTraceContext,
  type TraceContext,
} from './trace';
import { discoveryRoute } from './discovery';
import {
  getSkill,
  KILO_MCP_SKILL_URI,
  listResources,
  listSkills,
  PUBLIC_SKILL_TTL_MS,
  readResource,
  readResourceDirectory,
  resourceDirectoryReadParamsSchema,
  resourceReadParamsSchema,
  skillGetParamsSchema,
  SKILLS_EXTENSION_ID,
  skillsListParamsSchema,
} from './skills';
import {
  CALL_RESULT_VIEWER_URI,
  CATALOG_EXPLORER_URI,
  listAppResources,
  MCP_APP_MIME_TYPE,
  MCP_APPS_EXTENSION_ID,
  readAppResource,
} from './mcp-apps';
import {
  buildCreateTaskResultFromSpawnText,
  cancelMcpTask,
  cancelMcpTaskModern,
  clientSupportsTasksExtension,
  getMcpTask,
  getMcpTaskModern,
  getMcpTaskResult,
  listMcpTasks,
  taskIdParamsSchema,
  TASKS_EXTENSION_ID,
  tasksListParamsSchema,
  taskUpdateParamsSchema,
  updateMcpTaskModern,
} from './tasks';
import {
  extractModernMeta,
  HEADER_MISMATCH_ERROR_CODE,
  META_SERVER_INFO,
  MODERN_PROTOCOL_VERSION,
  PRIVATE_DISCOVERY_TTL_MS,
  UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE,
  validateModernHeaders,
  validateOriginAndHost,
  validatePresentMcpHeaders,
  wrapResultForVersion,
} from './protocol-2026';
import {
  buildOtpElicitationResult,
  clientSupportsFormElicitation,
  extractOtpElicitationResponse,
  hashCanonicalInput,
  signOtpRequestState,
  verifyOtpRequestState,
  type InputRequiredResult,
} from './mrtr';
import { AUTHENTICATOR_DIGITS, MAX_TOTP_INPUT_LENGTH, parseTotpCode } from './otp/totp';
import {
  completeCatalogResourceArgument,
  completionCompleteParamsSchema,
  listCatalogResourceTemplates,
  readCatalogResource,
} from './catalog-resources';
import {
  completePromptArgument,
  getPrompt,
  listPrompts,
  promptsGetParamsSchema,
  promptsListParamsSchema,
} from './prompts';
import { isUtsBearer } from './uts/bearer';
import { isGuardedRow } from './search';
import { fetchUserIsAdmin } from './oauth/kilo-pairing';
import { onError, tokenExchangeCallback } from './oauth/provider-hooks';
import {
  bodyTooLargeResponse,
  createRefreshReuseHandler,
  forwardable,
  isTokenRequest,
  readTokenBody,
  TOKEN_ENDPOINT_PATH,
  type TokenRequestContext,
} from './oauth/refresh-reuse';
import {
  CLIENT_REGISTRATION_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
} from './oauth/session-lifetime';
import {
  callArgsSchema,
  FEEDBACK_CATEGORIES,
  initializeParamsSchema,
  jsonRpcEnvelopeSchema,
  MAX_FEEDBACK_PATH_LENGTH,
  MAX_FEEDBACK_TEXT_LENGTH,
  MAX_FEEDBACK_TOOL_LENGTH,
  searchArgsSchema,
  sendFeedbackArgsSchema,
  submitOtpArgsSchema,
  toolsCallParamsSchema,
  type JsonRpcEnvelope,
} from './schemas';
import {
  DEFAULT_SEARCH_LIMIT,
  MAX_SEARCH_LIMIT,
  MAX_SEARCH_QUERY_LENGTH,
  noSemanticCandidates,
  searchCatalogDetailed,
} from './search';
import { createSemanticCandidates } from './search-knn';
import { getKiloMcpOAuthStoreStub, KiloMcpOAuthStore as OAuthStore } from './store/oauth-store';
import {
  mcpAuthorizationRoute,
  readUtsRequest,
  delegationRefusalResponse,
  utsConfigured,
  utsChallenge,
  type McpUtsEnv,
} from './uts/runtime';
import { DelegationRefused } from './uts/delegation';
import {
  InsufficientScopeError,
  JSON_RPC_ERROR_CODES,
  JsonRpcFailure,
  ProtocolAuthorityFailure,
  UnknownToolFailure,
  type Catalog,
  type ForwardedAuth,
  type GrantProps,
  type OtpSubmitOutcome,
  type ProtectedRequestsApi,
  type SearchAllowance,
  type SearchResult,
  type SemanticCandidates,
} from './types';
import { exceedsDeclaredContentLength, readBoundedReaderBytes } from './bounded-body';
import OAuthProvider, {
  getOAuthApi,
  type OAuthProviderOptions,
  type ResolveExternalTokenInput,
  type ResolveExternalTokenResult,
} from '@cloudflare/workers-oauth-provider';
import type { ZodError } from 'zod';

declare global {
  interface Env {
    STS_BROKER_CALLER_HMAC_KEY?: string;
  }
}

/** The bundled catalog dumped by apps/web/src/scripts/mcp-catalog (s1). */
const catalog = catalogJson as unknown as Catalog;
/** Delegated callers see only the procedures covered by their consent. */
const utsReadCatalog: Catalog = {};
const utsInvokeCatalog: Catalog = {};
const utsOrgPendingInteractionsCatalog: Catalog = {};
for (const [path, row] of Object.entries(catalog)) {
  if (isGuardedRow(row)) continue;
  if (!isGuardedMcpTarget(path)) utsInvokeCatalog[path] = row;
  if (Object.hasOwn(MCP_DELEGATED_READ_PATHS, path) && row.kind === 'query')
    utsReadCatalog[path] = row;
  if (path === MCP_ORG_PENDING_INTERACTIONS_PATH && row.kind === 'query') {
    utsOrgPendingInteractionsCatalog[path] = row;
  }
}

/** JSON-RPC 2.0 error codes (https://www.jsonrpc.org/specification). */
const PARSE_ERROR = JSON_RPC_ERROR_CODES.PARSE_ERROR;
const INVALID_REQUEST = JSON_RPC_ERROR_CODES.INVALID_REQUEST;
const METHOD_NOT_FOUND = JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND;
const INVALID_PARAMS = JSON_RPC_ERROR_CODES.INVALID_PARAMS;
const INTERNAL_ERROR = JSON_RPC_ERROR_CODES.INTERNAL_ERROR;
const UNAUTHORIZED = JSON_RPC_ERROR_CODES.UNAUTHORIZED;
const LEGACY_RESOURCE_NOT_FOUND = JSON_RPC_ERROR_CODES.LEGACY_RESOURCE_NOT_FOUND;

const LEGACY_PROTOCOL_VERSIONS_ORDERED = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
const LEGACY_PROTOCOL_VERSION = LEGACY_PROTOCOL_VERSIONS_ORDERED[0];
const OLDEST_LEGACY_PROTOCOL_VERSION =
  LEGACY_PROTOCOL_VERSIONS_ORDERED[LEGACY_PROTOCOL_VERSIONS_ORDERED.length - 1];
export const SUPPORTED_PROTOCOL_VERSIONS_ORDERED = [
  MODERN_PROTOCOL_VERSION,
  ...LEGACY_PROTOCOL_VERSIONS_ORDERED,
] as const;
const SUPPORTED_PROTOCOL_VERSIONS: Readonly<Record<string, true>> = Object.fromEntries(
  SUPPORTED_PROTOCOL_VERSIONS_ORDERED.map(version => [version, true as const])
);
const LEGACY_PROTOCOL_VERSIONS: Readonly<Record<string, true>> = Object.fromEntries(
  LEGACY_PROTOCOL_VERSIONS_ORDERED.map(version => [version, true as const])
);
export const SERVER_INFO = {
  name: 'kilo-mcp',
  title: 'Kilo MCP',
  version: '1.0.0',
  description: 'Kilo Code cloud platform API and Cloud Agent orchestration server.',
  websiteUrl: 'https://kilo.ai',
  icons: [
    {
      src: 'https://app.kilo.ai/favicon/android-chrome-192x192.png',
      mimeType: 'image/png',
      sizes: ['192x192'],
    },
    {
      src: 'https://app.kilo.ai/favicon/favicon.svg',
      mimeType: 'image/svg+xml',
    },
  ],
} as const;

/**
 * The published tool names. `tools/call` accepts any string as `name`, so the
 * value is caller-controlled; analytics records a name only when it is one of
 * these and reports everything else as `unknown`, so arbitrary caller text can
 * never reach PostHog.
 */
const PUBLISHED_TOOL_NAMES = new Set([
  'search',
  'call',
  'send_feedback',
  'call_protected',
  'submit_otp',
  ...CHILD_SESSION_TOOL_NAMES,
  ...ENVIRONMENT_SETUP_TOOL_NAMES,
]);

/** Closed vocabulary of handled MCP RPC methods for OTel structured trace logs. */
const PUBLISHED_RPC_METHODS = new Set([
  'server/discover',
  'initialize',
  'ping',
  'skills/list',
  'skills/get',
  'resources/list',
  'resources/templates/list',
  'resources/directory/read',
  'resources/read',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'tasks/list',
  'tasks/get',
  'tasks/update',
  'tasks/cancel',
  'tasks/result',
  'tools/list',
  'tools/call',
]);

const FEEDBACK_CATALOG_PATH = 'feedback.submit';
const MAX_TOP_SEARCH_PATHS = 3;
/** Maximum JSON-RPC request body size accepted by POST /mcp before rejecting with 413. */
export const MAX_MCP_REQUEST_BODY_BYTES = 1024 * 1024;
const REQUEST_UTF8_ENCODER = new TextEncoder();
const REQUEST_UTF8_DECODER = new TextDecoder();

type BoundedJsonRequestRead =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'too_large' | 'invalid_json' };

async function readBoundedJsonRequest(
  request: Request,
  maxBytes = MAX_MCP_REQUEST_BODY_BYTES
): Promise<BoundedJsonRequestRead> {
  if (exceedsDeclaredContentLength(request.headers, maxBytes)) {
    await request.body?.cancel().catch(() => {});
    return { ok: false, reason: 'too_large' };
  }
  const reader = request.body?.getReader() as ReadableStreamDefaultReader<Uint8Array> | undefined;
  let text: string;
  if (!reader) {
    try {
      text = await request.text();
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
    if (REQUEST_UTF8_ENCODER.encode(text).byteLength > maxBytes) {
      return { ok: false, reason: 'too_large' };
    }
  } else {
    const read = await readBoundedReaderBytes(reader, maxBytes);
    if (!read.ok) {
      return {
        ok: false,
        reason: read.reason === 'too_large' ? 'too_large' : 'invalid_json',
      };
    }
    text = REQUEST_UTF8_DECODER.decode(read.bytes);
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
}

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Param-Path, x-kilocode-organizationid, traceparent, tracestate, baggage',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate, Retry-After',
};

function withCorsHeaders(response: Response): Response {
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    response.headers.set(key, value);
  }
  return response;
}

function jsonResponse(body: unknown, status = 200): Response {
  return withCorsHeaders(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    })
  );
}

function jsonRpcResult(id: string | number, result: unknown): Response {
  return jsonResponse({ jsonrpc: '2.0', id, result });
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: Record<string, unknown>,
  status = 200
): Response {
  return jsonResponse(
    { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } },
    status
  );
}

/** Render zod issues without echoing any caller value (paths and messages only). */
function describeZodIssues(error: ZodError): string {
  return error.issues
    .map(
      issue =>
        `${issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)'}: ${issue.message}`
    )
    .join('; ');
}

const TOOLS = [
  {
    name: 'search',
    title: 'Search Kilo API Catalog',
    description:
      'Search the Kilo API catalog for endpoints that match a task. ALWAYS run search first: the call tool only accepts paths this catalog publishes, and search returns the path, summary, and input schema you need for the call. Every result carries a kind: "query" reads data, "mutation" changes it.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: MAX_SEARCH_QUERY_LENGTH,
          description: 'What you want to do, in the words an agent would type.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
          description: `Maximum number of results (default ${DEFAULT_SEARCH_LIMIT}).`,
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        results: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              kind: { type: 'string', enum: ['query', 'mutation'] },
              summary: { type: 'string' },
              inputSchema: { type: 'object' },
              tags: { type: 'array', items: { type: 'string' } },
              requiresApproval: { type: 'boolean' },
            },
            required: ['path', 'kind', 'summary', 'inputSchema', 'tags'],
          },
        },
        truncated: { type: 'boolean' },
        message: { type: 'string' },
      },
      required: ['results'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: CATALOG_EXPLORER_URI,
        visibility: ['model', 'app'],
      },
    },
  },
  {
    name: 'call',
    title: 'Call Kilo API Endpoint',
    description:
      'Call a Kilo API endpoint by its catalog path. Run search first to find a valid path and its input schema — paths outside the catalog and inputs that violate the published schema are rejected before any request is made. A call to a "mutation" path changes data, so call one only when the user asked for that change; if such a call fails with an ambiguous transport error, check the current state before retrying.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'A catalog endpoint path returned by search, e.g. "organizations.list".',
          'x-mcp-header': 'Path',
        },
        input: {
          description:
            'Arguments matching the endpoint input schema from search. Usually an object, but some endpoints take a scalar or array — pass exactly the value the schema describes. A JSON-encoded object or array is decoded and validated against the same schema. Valid string inputs are kept unchanged. Omit for endpoints that take no input.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    _meta: {
      ui: {
        resourceUri: CALL_RESULT_VIEWER_URI,
        visibility: ['model', 'app'],
      },
    },
  },
] as const;

/**
 * First-class feedback tool published only when the connection's catalog
 * includes `feedback.submit` (general OAuth and UTS invoke connections; never
 * read-only UTS or Cloud Agent authority connections).
 */
const SEND_FEEDBACK_TOOL = {
  name: 'send_feedback',
  title: 'Send Kilo Platform Feedback',
  description:
    'Report a bug, missing endpoint, schema mismatch, confusing error, or feature request about Kilo MCP or the Kilo platform. Batch everything you want to report into one call: the endpoint accepts at most one submission per account per minute.',
  inputSchema: {
    type: 'object',
    properties: {
      feedback_text: {
        type: 'string',
        maxLength: MAX_FEEDBACK_TEXT_LENGTH,
        description:
          'Concise description of what went wrong or what is missing, batched into one report.',
      },
      category: {
        type: 'string',
        enum: [...FEEDBACK_CATEGORIES],
        description: 'Optional classification of the report.',
      },
      tool: {
        type: 'string',
        maxLength: MAX_FEEDBACK_TOOL_LENGTH,
        description: 'Optional MCP tool name involved (for example "search" or "call").',
      },
      path: {
        type: 'string',
        maxLength: MAX_FEEDBACK_PATH_LENGTH,
        description: 'Optional catalog endpoint path involved (for example "organizations.list").',
      },
    },
    required: ['feedback_text'],
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
} as const;

/**
 * The two tools published only to an opted-in admin connection. `call_protected`
 * records a reviewed admin or debug call; `submit_otp` runs it once the user's
 * authenticator code is accepted. The payload is fixed by `call_protected`, so
 * `submit_otp` carries no path and no input.
 */
const PROTECTED_TOOLS = [
  {
    name: 'call_protected',
    title: 'Request Protected Admin/Debug Call',
    description:
      'Call an admin or debug Kilo API endpoint with OTP approval. This does NOT run the endpoint: it validates the input, records the call exactly as submitted, and returns a request_id and an expiry. Ask the user to read the current code from their authenticator app, then call submit_otp with that request_id and that code. The endpoint and payload are fixed once this returns, and the call runs at most once, when the code is accepted.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'An admin or debug catalog endpoint path returned by search, e.g. "organizations.admin.getMetrics". The call tool refuses these paths.',
          'x-mcp-header': 'Path',
        },
        input: {
          description:
            'Arguments matching the endpoint input schema from search. Usually an object, but some endpoints take a scalar or array — pass exactly the value the schema describes. A JSON-encoded object or array is decoded and validated against the same schema. Valid string inputs are kept unchanged. Omit for endpoints that take no input.',
        },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
  {
    name: 'submit_otp',
    title: 'Approve Protected Call with OTP',
    description:
      "Approve and run the admin or debug call that call_protected recorded. The code comes from the user's authenticator app, never from the model or the transcript. This tool takes only the request_id from call_protected and the current otp: the endpoint and payload were fixed when call_protected returned and cannot change here.",
    inputSchema: {
      type: 'object',
      properties: {
        request_id: {
          type: 'string',
          description: 'The request_id that call_protected returned.',
        },
        otp: {
          type: 'string',
          minLength: AUTHENTICATOR_DIGITS,
          maxLength: MAX_TOTP_INPUT_LENGTH,
          description:
            'The current one-time code the user reads from their authenticator app for this Kilo account.',
        },
      },
      required: ['request_id', 'otp'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
] as const;

/** Tool names whose published input schema declares `x-mcp-header: 'Path'`. */
export function deriveToolsWithPathHeader(
  tools: ReadonlyArray<{
    name: string;
    inputSchema: { properties: Record<string, unknown> };
  }>
): Readonly<Record<string, true>> {
  const result: Record<string, true> = {};
  for (const tool of tools) {
    const declaresPathHeader = Object.values(tool.inputSchema.properties).some(
      property =>
        typeof property === 'object' &&
        property !== null &&
        (property as Record<string, unknown>)['x-mcp-header'] === 'Path'
    );
    if (declaresPathHeader) {
      result[tool.name] = true;
    }
  }
  return result;
}

const TOOLS_WITH_PATH_HEADER = deriveToolsWithPathHeader([
  ...TOOLS,
  SEND_FEEDBACK_TOOL,
  ...PROTECTED_TOOLS,
]);

/**
 * Whether this grant may use the OTP-protected admin and debug tools. Fail-closed
 * on every leg: the admin opt-in, the live admin eligibility recorded on the
 * grant, and a non-empty per-connection id the pending request binds to. A
 * pre-amendment grant (no `sessionId`) is never eligible.
 */
export function canUseProtectedActions(auth: ForwardedAuth): boolean {
  return (
    auth.cloudAgentAuthority === undefined &&
    auth.adminEnabled === true &&
    auth.adminEligible === true &&
    typeof auth.sessionId === 'string' &&
    auth.sessionId.length > 0
  );
}

/**
 * Whether this connection can see and call the top-level `send_feedback` tool.
 * Fail-closed on the connection's catalog: read-only UTS connections
 * (`utsReadCatalog`), org-pending-interactions connections, and Cloud Agent
 * authority connections never expose a mutation tool.
 */
export function canUseSendFeedback(auth: ForwardedAuth, activeCatalog: Catalog): boolean {
  if (auth.cloudAgentAuthority !== undefined) return false;
  if (!Object.prototype.hasOwnProperty.call(activeCatalog, FEEDBACK_CATALOG_PATH)) return false;
  const feedbackRow = activeCatalog[FEEDBACK_CATALOG_PATH];
  if (!feedbackRow) return false;
  if (auth.credential === 'uts') {
    const tenant = mcpInvokeTenantForTarget(feedbackRow.path, [feedbackRow.inputSchema]);
    return mcpInvokeTenantMatches(auth.organizationId ?? null, {}, tenant);
  }
  return true;
}

/** The ordinary unknown-tool refusal; an unpublished name is never disclosed. */
function unknownTool(name: string, includeSendFeedback = false): UnknownToolFailure {
  const available = includeSendFeedback ? 'search, call, send_feedback' : 'search, call';
  return new UnknownToolFailure(`Unknown tool "${name}". Available tools: ${available}.`);
}

type McpHandlerDeps = {
  catalog: Catalog;
  webBaseUrl: string;
  /**
   * Canonical deployment hostname (e.g. `'mcp.kiloapps.io'` or `'localhost'`)
   * used for DNS-rebinding `Host`/`Origin` validation independent of `request.url`.
   */
  expectedHostname?: string;
  requireOrgPendingInteractionsConsent?: boolean;
  /**
   * Optional scope step-up resolver for narrow UTS callers (`kilo-mcp:catalog.read`).
   * Returns the required scope when the path is a valid unguarded procedure reachable
   * under a broader scope for this caller's org, or `null` otherwise.
   */
  resolveStepUpScope?: (path: string, input: unknown, auth: ForwardedAuth) => string | null;
  fetchImpl?: typeof fetch;
  /**
   * The pending protected-request store (o2). A guarded call without it is
   * refused before anything runs: never fail open.
   */
  protectedRequests?: ProtectedRequestsApi;
  /** Vectorize kNN hook; token-only search when omitted. */
  semanticCandidates?: SemanticCandidates;
  /**
   * Per-account search allowance (the Workers rate-limit binding). Omitted only
   * by a caller that builds the handler directly (tests), which leaves the
   * semantic stage ungated.
   */
  searchAllowance?: SearchAllowance;
  /**
   * PostHog emitter for this request (s2). Omitted in tests that do not care
   * about analytics; the handler then uses a no-op emitter so behaviour is
   * unchanged. The emitter is best-effort and can never throw.
   */
  analytics?: McpAnalytics;
};

/**
 * Used when a handler is built without an analytics emitter (existing tests,
 * and any caller that does not opt in). Every method is a no-op.
 */
const noopAnalytics: McpAnalytics = {
  sessionStarted: () => {},
  toolCalled: () => {},
  searchPerformed: () => {},
  callRejected: () => {},
  oauthSignIn: () => {},
};

/**
 * The identity an event is bound to. The provider verified the bearer before
 * the API handler runs, so the grant props are the identity; a caller-supplied
 * header never contributes.
 */
function identity(auth: ForwardedAuth): AnalyticsIdentity {
  return { kiloUserId: auth.kiloUserId, organizationId: auth.organizationId ?? null };
}

/**
 * The raw Kilo token inside the grant's `Authorization` header value. The
 * admin re-check calls `fetchUserIsAdmin`, which forms its own `Bearer …`
 * header, so the grant's already-prefixed value is unwrapped here. Never log or
 * echo the result.
 */
function grantKiloToken(authorization: string): string {
  return authorization.replace(/^Bearer\s+/i, '');
}

/**
 * The pointer given to connections that expose `send_feedback`: named in both
 * `initialize.instructions` and `server/discover` instructions, and attached to
 * failed `tools/call` responses (except when `send_feedback` itself failed).
 * Tool-level failures returned via `toolErrorResult` append it to the content
 * text and set `_meta["ai.kilo/error"].feedback`; thrown protocol-level failures
 * (`UnknownToolFailure`, `ProtocolAuthorityFailure`, `UNAUTHORIZED`) carry it in
 * `error.data.feedback` instead. Connections without `send_feedback` receive no
 * pointer instead of an unreachable URL.
 */
const FEEDBACK_TOOL_POINTER =
  'For bugs, missing endpoints, schema issues, or confusing errors in Kilo MCP, call the send_feedback tool and batch everything into one submission: it accepts at most one submission per minute.';

/** An MCP tools/call result payload conforming to CallToolResult. */
type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: true;
  _meta?: Record<string, unknown>;
};

/**
 * Wrap a capped serialized payload as a tool result, marking truncation under
 * `_meta["ai.kilo/truncated"]` so the payload conforms strictly to MCP
 * `CallToolResult`.
 */
function toolResult(
  outcome: { text: string; truncated: boolean },
  structuredContent?: Record<string, unknown>
): ToolResult {
  return {
    content: [{ type: 'text', text: outcome.text }],
    ...(structuredContent !== undefined ? { structuredContent } : {}),
    ...(outcome.truncated ? { _meta: { 'ai.kilo/truncated': true } } : {}),
  };
}

/**
 * Convert a tool-level validation or execution failure into an MCP
 * `CallToolResult` with `isError: true` (SEP-1303) so models receive the error
 * in context and can self-correct.
 */
function toolErrorResult(error: JsonRpcFailure, includeFeedback: boolean): ToolResult {
  const text = includeFeedback ? `${error.message}\n\n${FEEDBACK_TOOL_POINTER}` : error.message;
  return {
    isError: true,
    content: [{ type: 'text', text }],
    _meta: {
      'ai.kilo/error': {
        code: error.code,
        ...(error.data ?? {}),
        ...(includeFeedback ? { feedback: FEEDBACK_TOOL_POINTER } : {}),
      },
    },
  };
}

/** UTF-8 byte length, the unit `MAX_RESULT_BYTES` measures. */
function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Serialize search hits so an over-cap payload is still valid JSON.
 *
 * Every hit carries its published input schema, so a 50-row result can pass the
 * tool-result cap. Cutting the serialized text at a byte boundary (what
 * `serializeWithCap` does for the call tool's opaque upstream data) leaves the
 * agent with unparseable JSON and no count of what was dropped. Drop hits from
 * the end instead — the ranking already puts the best matches first — and say
 * in the payload how many were dropped, so nothing is lost silently.
 */
function cappedSearchResults(results: SearchResult[]): {
  text: string;
  truncated: boolean;
  payload: Record<string, unknown>;
} {
  const fullPayload = { results };
  const full = JSON.stringify(fullPayload);
  if (utf8ByteLength(full) <= MAX_RESULT_BYTES) {
    return { text: full, truncated: false, payload: fullPayload };
  }
  for (let kept = results.length - 1; kept >= 0; kept -= 1) {
    const dropped = results.length - kept;
    const payload = {
      results: results.slice(0, kept),
      truncated: true,
      message: `Dropped ${dropped} of ${results.length} results to stay within the ${MAX_RESULT_BYTES}-byte tool-result cap. Use a narrower query or a lower "limit" to see them.`,
    };
    const text = JSON.stringify(payload);
    if (utf8ByteLength(text) <= MAX_RESULT_BYTES) return { text, truncated: true, payload };
  }
  // Unreachable in practice: an empty result list with the drop notice is far
  // under the cap.
  const emptyPayload = { results: [], truncated: true };
  return { text: JSON.stringify(emptyPayload), truncated: true, payload: emptyPayload };
}

/** JSON object guard used only to recover the JSON-RPC `id` from a malformed envelope. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The refusal a `submit_otp` caller sees for a request it can no longer submit.
 * `gone` is the single uniform answer for an unknown id, another session's id
 * and a used request — it names no path, kind, client or owner, so enumerating
 * ids learns nothing. The owning connection, which already holds the id, gets
 * the specific `expired` or `invalidated` reason instead.
 */
function staleProtectedRequest(status: 'gone' | 'expired' | 'invalidated'): JsonRpcFailure {
  switch (status) {
    case 'expired':
      return new JsonRpcFailure(
        INVALID_PARAMS,
        'This request expired. Start a new admin or debug call with call_protected.'
      );
    case 'invalidated':
      return new JsonRpcFailure(
        INVALID_PARAMS,
        'This request was cancelled after too many incorrect codes. Start a new admin or debug call with call_protected.'
      );
    case 'gone':
      return new JsonRpcFailure(
        INVALID_PARAMS,
        'This request is no longer pending. Start a new admin or debug call with call_protected.'
      );
  }
}

/**
 * The wait an account-wide wrong-code lockout names, rounded up to whole
 * minutes so the refusal always reads as a duration. Safe to surface: it
 * describes the caller's own account, not a secret.
 */
function formatLockoutWait(retryAfterSeconds: number): string {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

/**
 * The account-wide wrong-code lockout refusal. The gate is scoped to the
 * authenticator, so minting a fresh `call_protected` request cannot reset it;
 * the same copy serves the peek pre-check and the claim outcome.
 */
function lockedRefusal(retryAfterSeconds: number): JsonRpcFailure {
  return new JsonRpcFailure(
    INVALID_PARAMS,
    `Too many incorrect codes were submitted for this Kilo account. Try again in ${formatLockoutWait(
      retryAfterSeconds
    )}, then start a new admin or debug call with call_protected.`
  );
}

const SEARCH_ALLOWANCE_EXHAUSTED_EVENT = 'kilo_mcp_search_allowance_exhausted';
const SEARCH_ALLOWANCE_FAILED_EVENT = 'kilo_mcp_search_allowance_failed';

type SearchAllowanceErrorClass =
  | 'aborted'
  | 'timeout'
  | 'type_error'
  | 'error'
  | 'unknown'
  | 'non_error';

/**
 * The class of a failed allowance binding. Only this closed vocabulary is
 * logged; raw error messages and arbitrary error names are never emitted.
 */
function searchAllowanceErrorClass(error: unknown): SearchAllowanceErrorClass {
  const name =
    error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)
      ? error.name
      : undefined;
  switch (name) {
    case 'AbortError':
      return 'aborted';
    case 'TimeoutError':
      return 'timeout';
    case 'TypeError':
      return 'type_error';
    case 'Error':
      return 'error';
    case undefined:
      return 'non_error';
    default:
      return 'unknown';
  }
}

/**
 * Whether one search request may run the semantic stage, which embeds the query
 * with Workers AI and queries Vectorize on every call. The request spends one
 * unit of its account's allowance first; when the allowance is spent, the search
 * answers from the bundled catalog and runs no Workers AI or Vectorize call. A
 * failing allowance binding is treated the same way, so search keeps answering
 * during a platform incident. The key is the grant's Kilo user, never a
 * caller-supplied value, and no identity is logged.
 */
async function semanticStageAllowed(
  allowance: SearchAllowance | undefined,
  kiloUserId: string
): Promise<boolean> {
  if (!allowance) return true;
  try {
    const { success } = await allowance.limit({ key: kiloUserId });
    if (!success) {
      console.warn(
        JSON.stringify({
          event: SEARCH_ALLOWANCE_EXHAUSTED_EVENT,
          reason: 'allowance_spent',
        })
      );
    }
    return success;
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: SEARCH_ALLOWANCE_FAILED_EVENT,
        errorClass: searchAllowanceErrorClass(error),
      })
    );
    return false;
  }
}

async function claimAndExecuteProtectedRequest(options: {
  requestId: string;
  otp: string;
  auth: ForwardedAuth;
  deps: McpHandlerDeps;
  trace: TraceContext | undefined;
}): Promise<{ kind: 'ok'; result: ToolResult } | { kind: 'bad_code'; attemptsRemaining: number }> {
  const { requestId, otp, auth, deps, trace } = options;
  const requests = deps.protectedRequests;
  const sessionId = auth.sessionId;
  if (
    auth.credential === 'uts' ||
    !requests ||
    typeof sessionId !== 'string' ||
    sessionId.length === 0
  ) {
    throw new JsonRpcFailure(
      INTERNAL_ERROR,
      `Could not check this admin or debug request for "${requestId}". Retry; if it keeps failing, reconnect the Kilo MCP server.`,
      { retryable: true }
    );
  }

  const nowIso = new Date().toISOString();
  let outcome: OtpSubmitOutcome;
  try {
    const peek = await requests.peekProtectedRequest(requestId, sessionId, nowIso);
    if (peek.status === 'locked') {
      throw lockedRefusal(peek.retryAfterSeconds);
    }
    if (peek.status !== 'pending') {
      throw staleProtectedRequest(peek.status);
    }
    let isAdmin: boolean;
    try {
      isAdmin = await fetchUserIsAdmin(
        {
          webBaseUrl: deps.webBaseUrl,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(trace ? { trace } : {}),
        },
        grantKiloToken(auth.authorization)
      );
    } catch {
      throw new JsonRpcFailure(
        INTERNAL_ERROR,
        'Could not check admin access for this admin or debug call. Retry; if it keeps failing, reconnect the Kilo MCP server.',
        { retryable: true }
      );
    }
    if (!isAdmin) {
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        'Your Kilo account does not have admin access, so this admin or debug call cannot run. Reconnect the Kilo MCP server if that is unexpected.'
      );
    }
    outcome = await requests.verifyOtpAndClaim({
      id: requestId,
      sessionId,
      kiloUserId: auth.kiloUserId,
      code: otp,
      nowIso,
    });
  } catch (error) {
    if (error instanceof JsonRpcFailure) throw error;
    throw new JsonRpcFailure(
      INTERNAL_ERROR,
      'Could not use this admin or debug request. Retry; if it keeps failing, reconnect the Kilo MCP server.',
      { retryable: true }
    );
  }

  switch (outcome.status) {
    case 'not_pending':
      throw staleProtectedRequest('gone');
    case 'expired':
      throw staleProtectedRequest('expired');
    case 'invalidated':
      throw staleProtectedRequest('invalidated');
    case 'bad_code':
      return { kind: 'bad_code', attemptsRemaining: outcome.attemptsRemaining };
    case 'reused_code':
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        'That code was already used. Ask the user for the next code from their authenticator app, then submit it again.'
      );
    case 'no_authenticator':
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        'No authenticator is registered for this Kilo account. Reconnect the Kilo MCP server and add your authenticator at sign-in.'
      );
    case 'locked':
      throw lockedRefusal(outcome.retryAfterSeconds);
    case 'ok': {
      const result = await executeProtectedCall({
        catalog: deps.catalog,
        path: outcome.path,
        inputJson: outcome.inputJson,
        auth,
        webBaseUrl: deps.webBaseUrl,
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        ...(trace ? { trace } : {}),
      });
      return { kind: 'ok', result: toolResult(result) };
    }
  }
}

type RunToolOutcome =
  | { kind: 'tool_result'; result: ToolResult }
  | { kind: 'input_required'; result: InputRequiredResult };

async function runTool(
  name: string,
  args: Record<string, unknown>,
  auth: ForwardedAuth,
  deps: McpHandlerDeps,
  analytics: McpAnalytics,
  callerIdentity: AnalyticsIdentity,
  getSessionHash: () => string | undefined,
  trace: TraceContext | undefined,
  mrtrContext?: {
    isModern: boolean;
    clientCapabilities?: Record<string, unknown>;
    requestState?: string;
    inputResponses?: Record<string, unknown>;
  }
): Promise<RunToolOutcome> {
  const feedbackAvailable = canUseSendFeedback(auth, deps.catalog);
  if (
    auth.cloudAgentAuthority &&
    auth.cloudAgentAuthority.expiresAt <= Math.floor(Date.now() / 1000)
  ) {
    throw new JsonRpcFailure(UNAUTHORIZED, 'Cloud Agent authority has expired');
  }
  if (auth.cloudAgentAuthority?.environmentSetup && (name === 'call' || name === 'search')) {
    throw new UnknownToolFailure('Environment setup requires its dedicated tools');
  }
  if (auth.cloudAgentAuthority && ENVIRONMENT_SETUP_TOOL_NAMES.has(name)) {
    return {
      kind: 'tool_result',
      result: toolResult(
        await runEnvironmentSetupTool({
          name,
          args,
          auth,
          ...deps,
          ...(trace ? { trace } : {}),
        })
      ),
    };
  }
  if (auth.cloudAgentAuthority) {
    const childOutcome = await runChildSessionTool({
      name,
      args,
      auth,
      ...deps,
      ...(trace ? { trace } : {}),
    });
    return {
      kind: 'tool_result',
      result: toolResult(childOutcome, childOutcome.structuredContent),
    };
  }
  if (name === 'search') {
    const parsed = searchArgsSchema.safeParse(args);
    if (!parsed.success) {
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        `Invalid search arguments: ${describeZodIssues(parsed.error)}`
      );
    }
    const { query, limit } = parsed.data;
    // One unit of this account's search allowance covers the semantic stage of
    // this request; the answer below is built from the catalog either way.
    const semanticCandidates = (await semanticStageAllowed(deps.searchAllowance, auth.kiloUserId))
      ? (deps.semanticCandidates ?? noSemanticCandidates)
      : noSemanticCandidates;
    // One pass yields the rows and whether the guarded gate withheld a match, so
    // the empty-state answer below needs no second search: an opted-in grant
    // withholds nothing, and a query with no match anywhere reports `false`.
    const { results, hiddenGuardedMatches, usedSemantic } = await searchCatalogDetailed(query, {
      catalog: deps.catalog,
      limit,
      semanticCandidates,
      // Fail-closed: only a grant that ticked the admin opt-in sees admin or
      // debug rows.
      includeGuarded: auth.adminEnabled === true,
    });
    // The query's shape and allowlisted catalog paths only — never the raw text.
    const sessionHash = getSessionHash();
    analytics.searchPerformed({
      identity: callerIdentity,
      hitCount: results.length,
      empty: results.length === 0,
      ...queryShape(query),
      limit: Math.max(1, Math.floor(limit ?? DEFAULT_SEARCH_LIMIT)),
      topPaths: results.slice(0, MAX_TOP_SEARCH_PATHS).map(hit => hit.path),
      usedSemantic,
      ...(sessionHash !== undefined ? { sessionHash } : {}),
    });
    if (results.length === 0) {
      // Empty state, not an error: tell the agent how to recover. A query whose
      // only matches are guarded rows is NOT a bad query: the catalog matches,
      // the guarded gate hid the rows for this connection. That signal came from
      // the single search pass above, so no second embedding or vector lookup
      // runs while the user is already waiting on an empty answer. Only an admin
      // is told the endpoints exist — a non-admin gets no admin/debug trace.
      // `searchArgsSchema` bounds the query length, so echoing it here cannot
      // push the structured payload into the byte cap, which would cut it into
      // invalid JSON.
      const message = `No endpoints matched "${query.trim()}". Refine your query: use fewer or different keywords, or describe the task in plain language.${
        hiddenGuardedMatches && auth.adminEligible === true
          ? ' Some endpoints matching this query are admin or debug endpoints and are hidden for this connection. If you are a Kilo admin, reconnect the Kilo MCP server and tick "Enable admin and debug actions" at sign-in to allow them; admin and debug calls then need a code from your authenticator app.'
          : ''
      }`;
      const emptyPayload = { results: [], message };
      return {
        kind: 'tool_result',
        result: toolResult({ text: JSON.stringify(emptyPayload), truncated: false }, emptyPayload),
      };
    }
    // Every hit carries its published input schema, and a 50-row result can
    // exceed the tool-result cap: drop the lowest-ranked hits so the payload
    // stays parseable JSON and names how many were dropped.
    const capped = cappedSearchResults(results);
    return { kind: 'tool_result', result: toolResult(capped, capped.payload) };
  }
  if (name === 'call') {
    const parsed = callArgsSchema.safeParse(args);
    if (!parsed.success) {
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        `Invalid call arguments: ${describeZodIssues(parsed.error)}`
      );
    }
    const { path, input } = parsed.data;
    if (
      deps.requireOrgPendingInteractionsConsent === true &&
      auth.credential !== 'uts' &&
      path === MCP_ORG_PENDING_INTERACTIONS_PATH
    ) {
      throw new JsonRpcFailure(
        UNAUTHORIZED,
        'Reconnect with organization consent for this procedure.'
      );
    }
    if (
      auth.credential === 'uts' &&
      !Object.prototype.hasOwnProperty.call(deps.catalog, path) &&
      deps.resolveStepUpScope
    ) {
      const requiredScope = deps.resolveStepUpScope(path, input, auth);
      if (requiredScope !== null) {
        throw new InsufficientScopeError(requiredScope);
      }
    }
    const outcome = await callCatalogEndpoint({
      catalog: deps.catalog,
      path,
      input,
      auth,
      webBaseUrl: deps.webBaseUrl,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(trace ? { trace } : {}),
    });
    return { kind: 'tool_result', result: toolResult(outcome) };
  }
  if (name === 'send_feedback') {
    if (!feedbackAvailable) {
      throw unknownTool(name, false);
    }
    const parsed = sendFeedbackArgsSchema.safeParse(args);
    if (!parsed.success) {
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        `Invalid send_feedback arguments: ${describeZodIssues(parsed.error)}`
      );
    }
    const { feedback_text, category, tool, path: reportedPath } = parsed.data;
    const contextJson: Record<string, unknown> = {
      serverVersion: SERVER_INFO.version,
      ...(category !== undefined ? { category } : {}),
      ...(tool !== undefined ? { tool } : {}),
      ...(reportedPath !== undefined ? { path: reportedPath } : {}),
    };
    const outcome = await callCatalogEndpoint({
      catalog: deps.catalog,
      path: FEEDBACK_CATALOG_PATH,
      input: {
        feedback_text,
        feedback_for: 'mcp',
        source: 'mcp',
        context_json: contextJson,
      },
      auth,
      webBaseUrl: deps.webBaseUrl,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(trace ? { trace } : {}),
    });
    return { kind: 'tool_result', result: toolResult(outcome) };
  }
  if (name === 'call_protected') {
    if (auth.credential === 'uts' || !canUseProtectedActions(auth)) {
      throw unknownTool(name, feedbackAvailable);
    }
    const parsed = callArgsSchema.safeParse(args);
    if (!parsed.success) {
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        `Invalid call_protected arguments: ${describeZodIssues(parsed.error)}`
      );
    }
    const { path, input } = parsed.data;
    const canElicitOtp =
      mrtrContext?.isModern === true &&
      clientSupportsFormElicitation(mrtrContext.clientCapabilities);

    // SEP-2322 MRTR Round 2: verify signed requestState and redeem elicited OTP.
    if (mrtrContext?.requestState !== undefined) {
      if (!canElicitOtp || typeof auth.sessionId !== 'string' || auth.sessionId.length === 0) {
        throw new ProtocolAuthorityFailure('Invalid MRTR requestState.');
      }
      const row = Object.prototype.hasOwnProperty.call(deps.catalog, path)
        ? deps.catalog[path]
        : undefined;
      const decodedInput = row ? decodeStringifiedInput(row.inputSchema, input) : input;
      const inputHash = await hashCanonicalInput(decodedInput);
      const verifiedState = await verifyOtpRequestState({
        token: mrtrContext.requestState,
        secret: grantKiloToken(auth.authorization),
        expectedUid: auth.kiloUserId,
        expectedSid: auth.sessionId,
        expectedPath: path,
        expectedInputHash: inputHash,
      });
      if (!verifiedState) {
        throw new ProtocolAuthorityFailure(
          'Invalid, mismatched, or expired requestState. Start a new call_protected request.'
        );
      }
      const elicitation = extractOtpElicitationResponse(mrtrContext.inputResponses);
      if (!elicitation) {
        return {
          kind: 'input_required',
          result: buildOtpElicitationResult({
            path,
            requestState: mrtrContext.requestState,
          }),
        };
      }
      if (elicitation.action === 'decline' || elicitation.action === 'cancel') {
        await deps.protectedRequests?.cancelProtectedRequest?.(verifiedState.rid, auth.sessionId);
        return {
          kind: 'tool_result',
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Admin or debug call was cancelled by the user.' }],
          },
        };
      }
      const otp = parseTotpCode(elicitation.content?.['otp']);
      if (otp === null) {
        return {
          kind: 'input_required',
          result: buildOtpElicitationResult({
            path,
            requestState: mrtrContext.requestState,
            retryMessage: `Enter a valid ${AUTHENTICATOR_DIGITS}-digit authenticator code to approve "${path}".`,
          }),
        };
      }
      const claimed = await claimAndExecuteProtectedRequest({
        requestId: verifiedState.rid,
        otp,
        auth,
        deps,
        trace,
      });
      if (claimed.kind === 'bad_code') {
        // When attemptsRemaining reaches 0, verifyOtpAndClaim has already marked
        // the pending request `invalidated`, so re-eliciting would guarantee a
        // doomed next round. Return the terminal refusal instead.
        if (claimed.attemptsRemaining <= 0) {
          throw staleProtectedRequest('invalidated');
        }
        return {
          kind: 'input_required',
          result: buildOtpElicitationResult({
            path,
            requestState: mrtrContext.requestState,
            retryMessage: `That code is not valid (${claimed.attemptsRemaining} attempts remaining). Enter the current code from your authenticator app to approve "${path}".`,
          }),
        };
      }
      return { kind: 'tool_result', result: claimed.result };
    }

    const outcome = await requestProtectedCall({
      catalog: deps.catalog,
      path,
      input,
      auth,
      ...(deps.protectedRequests ? { requests: deps.protectedRequests } : {}),
      webBaseUrl: deps.webBaseUrl,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    });

    // SEP-2322 MRTR Round 1: when a 2026-07-28 client declares form elicitation,
    // ask the host directly for the TOTP code so it never enters the LLM transcript.
    if (canElicitOtp && typeof auth.sessionId === 'string' && auth.sessionId.length > 0) {
      const row = deps.catalog[path];
      const decodedInput = row ? decodeStringifiedInput(row.inputSchema, input) : input;
      const inputHash = await hashCanonicalInput(decodedInput);
      const expMs = Date.parse(outcome.structuredContent.expires_at);
      const expSec = Number.isFinite(expMs)
        ? Math.floor(expMs / 1000)
        : Math.floor(Date.now() / 1000) + 300;
      const requestState = await signOtpRequestState(
        {
          v: 1,
          rid: outcome.structuredContent.request_id,
          uid: auth.kiloUserId,
          sid: auth.sessionId,
          path,
          inputHash,
          exp: expSec,
        },
        grantKiloToken(auth.authorization)
      );
      return {
        kind: 'input_required',
        result: buildOtpElicitationResult({ path, requestState }),
      };
    }

    return {
      kind: 'tool_result',
      result: toolResult(outcome, outcome.structuredContent),
    };
  }
  if (name === 'submit_otp') {
    if (auth.credential === 'uts' || !canUseProtectedActions(auth)) {
      throw unknownTool(name, feedbackAvailable);
    }
    const parsed = submitOtpArgsSchema.safeParse(args);
    if (!parsed.success) {
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        `Invalid submit_otp arguments: ${describeZodIssues(parsed.error)}`
      );
    }
    const claimed = await claimAndExecuteProtectedRequest({
      requestId: parsed.data.request_id,
      otp: parsed.data.otp,
      auth,
      deps,
      trace,
    });
    if (claimed.kind === 'bad_code') {
      throw new JsonRpcFailure(
        INVALID_PARAMS,
        `That code is not valid. Check your authenticator app and try again. ${claimed.attemptsRemaining} attempts remaining.`
      );
    }
    return { kind: 'tool_result', result: claimed.result };
  }
  throw unknownTool(name, feedbackAvailable);
}

function instructionsFor(auth: ForwardedAuth, feedbackSuffix: string): string {
  const baseInstructions = auth.cloudAgentAuthority
    ? `${CHILD_SESSION_INSTRUCTIONS}${auth.cloudAgentAuthority.environmentSetup ? ` ${ENVIRONMENT_SETUP_INSTRUCTIONS}` : ''}`
    : canUseProtectedActions(auth)
      ? 'This server exposes the Kilo API through two tools: search (find catalog endpoints) and call (invoke one by path). Search before every call. Each result carries a kind: "query" reads data, "mutation" changes it. Call a mutation path only when the user asked for that change, and if it fails with an ambiguous transport error, check the current state before retrying. This connection may also run admin and debug endpoints: use call_protected to submit one, then submit_otp with the code the user reads from their authenticator app to approve it. The endpoint and payload are fixed once call_protected returns.'
      : 'This server exposes the Kilo API through two tools: search (find catalog endpoints) and call (invoke one by path). Search before every call. Each result carries a kind: "query" reads data, "mutation" changes it. Call a mutation path only when the user asked for that change, and if it fails with an ambiguous transport error, check the current state before retrying.';
  const skillPointer = ` For full workflow instructions, read the skill at ${KILO_MCP_SKILL_URI}.`;
  return `${baseInstructions}${skillPointer}${feedbackSuffix}`;
}

async function handleRpcMessage(
  request: Request,
  message: JsonRpcEnvelope,
  auth: ForwardedAuth,
  deps: McpHandlerDeps,
  analytics: McpAnalytics,
  getSessionHash: () => string | undefined,
  headerProtocolVersion: string | undefined,
  isModern: boolean,
  modernClientName: string | undefined,
  modernClientCapabilities: Record<string, unknown> | undefined
): Promise<Response> {
  const id = message.id;
  const method = message.method;
  const callerIdentity = identity(auth);
  const { trace, propagationTrace } = resolveMcpTraceContext(message.params, request);
  const effectiveProtocolVersion = isModern
    ? MODERN_PROTOCOL_VERSION
    : (headerProtocolVersion ?? OLDEST_LEGACY_PROTOCOL_VERSION);

  // Notifications carry no id and get no JSON-RPC response body.
  if (id === undefined && method.startsWith('notifications/')) {
    return withCorsHeaders(new Response(null, { status: 202 }));
  }
  if (id === undefined) {
    return jsonRpcError(
      null,
      INVALID_REQUEST,
      'Requests must include a string or integer "id".',
      undefined,
      isModern ? 400 : 200
    );
  }

  const feedbackAvailable = canUseSendFeedback(auth, deps.catalog);
  const feedbackSuffix = feedbackAvailable ? ` ${FEEDBACK_TOOL_POINTER}` : '';
  const rpcStartedAt = performance.now();
  const analyticsMethod = PUBLISHED_RPC_METHODS.has(method) ? method : 'unknown';
  const logNonToolTrace = (success: boolean, errorType?: string, errorCode?: number) => {
    if (method !== 'tools/call') {
      logTracedMcpOperation({
        trace,
        method: analyticsMethod,
        protocolVersion: effectiveProtocolVersion,
        success,
        durationMs: performance.now() - rpcStartedAt,
        ...(errorType !== undefined ? { errorType } : {}),
        ...(errorCode !== undefined ? { errorCode } : {}),
      });
    }
  };

  try {
    let response: Response;
    switch (method) {
      case 'server/discover': {
        if (!isModern) {
          response = jsonRpcError(
            id,
            METHOD_NOT_FOUND,
            'Unknown method "server/discover" in legacy protocol version.'
          );
          logNonToolTrace(false, 'method_not_found', METHOD_NOT_FOUND);
          return response;
        }
        const sessionHash = getSessionHash();
        analytics.sessionStarted({
          identity: callerIdentity,
          protocolVersion: MODERN_PROTOCOL_VERSION,
          ...(modernClientName !== undefined ? { clientName: modernClientName } : {}),
          ...(sessionHash !== undefined ? { sessionHash } : {}),
        });
        response = jsonRpcResult(
          id,
          wrapResultForVersion(
            {
              supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS_ORDERED],
              capabilities: {
                tools: {},
                resources: {},
                prompts: {},
                completions: {},
                extensions: {
                  [SKILLS_EXTENSION_ID]: { directoryRead: true },
                  [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
                  ...(auth.cloudAgentAuthority ? { [TASKS_EXTENSION_ID]: {} } : {}),
                },
              },
              instructions: instructionsFor(auth, feedbackSuffix),
              ttlMs: PRIVATE_DISCOVERY_TTL_MS,
              cacheScope: 'private',
            },
            true,
            SERVER_INFO
          )
        );
        logNonToolTrace(true);
        return response;
      }
      case 'initialize': {
        if (isModern) {
          response = jsonRpcError(
            id,
            METHOD_NOT_FOUND,
            'Unknown method "initialize" in protocol 2026-07-28; use "server/discover".',
            undefined,
            404
          );
          logNonToolTrace(false, 'method_not_found', METHOD_NOT_FOUND);
          return response;
        }
        const parsed = initializeParamsSchema.safeParse(message.params ?? {});
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid initialize params: ${describeZodIssues(parsed.error)}`
          );
        }
        const params = parsed.data;
        const protocolVersion =
          params.protocolVersion !== undefined &&
          Object.prototype.hasOwnProperty.call(LEGACY_PROTOCOL_VERSIONS, params.protocolVersion)
            ? params.protocolVersion
            : LEGACY_PROTOCOL_VERSION;
        const clientName = params.clientInfo?.name;
        const sessionHash = getSessionHash();
        analytics.sessionStarted({
          identity: callerIdentity,
          protocolVersion,
          ...(clientName !== undefined ? { clientName } : {}),
          ...(sessionHash !== undefined ? { sessionHash } : {}),
        });
        response = jsonRpcResult(id, {
          protocolVersion,
          capabilities: {
            tools: {},
            resources: {},
            prompts: {},
            completions: {},
            ...(auth.cloudAgentAuthority ? { tasks: { list: {}, cancel: {} } } : {}),
            extensions: {
              [SKILLS_EXTENSION_ID]: { directoryRead: true },
              [MCP_APPS_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
              ...(auth.cloudAgentAuthority
                ? { [TASKS_EXTENSION_ID]: { list: {}, cancel: {} } }
                : {}),
            },
          },
          serverInfo: SERVER_INFO,
          instructions: instructionsFor(auth, feedbackSuffix),
        });
        logNonToolTrace(true);
        return response;
      }
      case 'ping':
        if (isModern) {
          response = jsonRpcError(
            id,
            METHOD_NOT_FOUND,
            'Unknown method "ping" in protocol 2026-07-28.',
            undefined,
            404
          );
          logNonToolTrace(false, 'method_not_found', METHOD_NOT_FOUND);
          return response;
        }
        response = jsonRpcResult(id, {});
        logNonToolTrace(true);
        return response;
      case 'skills/list': {
        const parsed = skillsListParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid skills/list params: ${describeZodIssues(parsed.error)}`
          );
        }
        if (parsed.data?.cursor !== undefined && parsed.data.cursor.length > 0) {
          throw new JsonRpcFailure(INVALID_PARAMS, `Invalid cursor: "${parsed.data.cursor}".`);
        }
        response = jsonRpcResult(
          id,
          wrapResultForVersion(
            {
              skills: await listSkills(),
              ...(isModern ? { ttlMs: PUBLIC_SKILL_TTL_MS, cacheScope: 'public' } : {}),
            },
            isModern,
            SERVER_INFO
          )
        );
        logNonToolTrace(true);
        return response;
      }
      case 'skills/get': {
        const parsed = skillGetParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid skills/get params: ${describeZodIssues(parsed.error)}`
          );
        }
        const skill = await getSkill(parsed.data.uri);
        if (!skill) {
          throw new JsonRpcFailure(INVALID_PARAMS, `Skill not found: "${parsed.data.uri}".`);
        }
        response = jsonRpcResult(
          id,
          wrapResultForVersion(
            {
              skill,
              ...(isModern ? { ttlMs: PUBLIC_SKILL_TTL_MS, cacheScope: 'public' } : {}),
            },
            isModern,
            SERVER_INFO
          )
        );
        logNonToolTrace(true);
        return response;
      }
      case 'resources/list': {
        response = jsonRpcResult(
          id,
          wrapResultForVersion(
            {
              resources: [...listResources(), ...listAppResources()],
              ...(isModern ? { ttlMs: PUBLIC_SKILL_TTL_MS, cacheScope: 'public' } : {}),
            },
            isModern,
            SERVER_INFO
          )
        );
        logNonToolTrace(true);
        return response;
      }
      case 'resources/templates/list': {
        const resourceTemplates = auth.cloudAgentAuthority ? [] : listCatalogResourceTemplates();
        response = jsonRpcResult(
          id,
          wrapResultForVersion(
            {
              resourceTemplates,
              ...(isModern
                ? {
                    ttlMs: PRIVATE_DISCOVERY_TTL_MS,
                    cacheScope: 'private',
                  }
                : {}),
            },
            isModern,
            SERVER_INFO
          )
        );
        logNonToolTrace(true);
        return response;
      }
      case 'resources/directory/read': {
        const parsed = resourceDirectoryReadParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid resources/directory/read params: ${describeZodIssues(parsed.error)}`
          );
        }
        if (parsed.data.cursor !== undefined && parsed.data.cursor.length > 0) {
          throw new JsonRpcFailure(INVALID_PARAMS, `Invalid cursor: "${parsed.data.cursor}".`);
        }
        const entries = readResourceDirectory(parsed.data.uri);
        if (!entries) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Directory resource not found: "${parsed.data.uri}".`,
            { uri: parsed.data.uri }
          );
        }
        response = jsonRpcResult(
          id,
          wrapResultForVersion(
            {
              resources: entries,
              ...(isModern ? { ttlMs: PUBLIC_SKILL_TTL_MS, cacheScope: 'public' } : {}),
            },
            isModern,
            SERVER_INFO
          )
        );
        logNonToolTrace(true);
        return response;
      }
      case 'resources/read': {
        const parsed = resourceReadParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid resources/read params: ${describeZodIssues(parsed.error)}`
          );
        }
        const staticContent = readResource(parsed.data.uri) ?? readAppResource(parsed.data.uri);
        const catalogContent =
          staticContent === null && !auth.cloudAgentAuthority
            ? readCatalogResource(parsed.data.uri, deps.catalog, auth.adminEnabled === true)
            : null;
        const content = staticContent ?? catalogContent;
        if (!content) {
          throw new JsonRpcFailure(
            isModern ? INVALID_PARAMS : LEGACY_RESOURCE_NOT_FOUND,
            `Resource not found: "${parsed.data.uri}".`,
            { uri: parsed.data.uri }
          );
        }
        const isPrivate = catalogContent !== null;
        response = jsonRpcResult(
          id,
          wrapResultForVersion(
            {
              contents: [content],
              ...(isModern
                ? {
                    ttlMs: isPrivate ? PRIVATE_DISCOVERY_TTL_MS : PUBLIC_SKILL_TTL_MS,
                    cacheScope: isPrivate ? 'private' : 'public',
                  }
                : {}),
            },
            isModern,
            SERVER_INFO
          )
        );
        logNonToolTrace(true);
        return response;
      }
      case 'prompts/list': {
        const parsed = promptsListParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid prompts/list params: ${describeZodIssues(parsed.error)}`
          );
        }
        if (parsed.data?.cursor !== undefined && parsed.data.cursor.length > 0) {
          throw new JsonRpcFailure(INVALID_PARAMS, `Invalid cursor: "${parsed.data.cursor}".`);
        }
        response = jsonRpcResult(
          id,
          wrapResultForVersion(
            {
              prompts: listPrompts(auth),
              ...(isModern ? { ttlMs: PRIVATE_DISCOVERY_TTL_MS, cacheScope: 'private' } : {}),
            },
            isModern,
            SERVER_INFO
          )
        );
        logNonToolTrace(true);
        return response;
      }
      case 'prompts/get': {
        const parsed = promptsGetParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid prompts/get params: ${describeZodIssues(parsed.error)}`
          );
        }
        const promptOutcome = getPrompt(auth, parsed.data.name, parsed.data.arguments);
        if (!promptOutcome.ok) {
          throw new JsonRpcFailure(INVALID_PARAMS, promptOutcome.message);
        }
        response = jsonRpcResult(
          id,
          wrapResultForVersion(promptOutcome.result, isModern, SERVER_INFO)
        );
        logNonToolTrace(true);
        return response;
      }
      case 'completion/complete': {
        const parsed = completionCompleteParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid completion/complete params: ${describeZodIssues(parsed.error)}`
          );
        }
        const { ref, argument } = parsed.data;
        const completed =
          ref.type === 'ref/resource'
            ? auth.cloudAgentAuthority
              ? null
              : completeCatalogResourceArgument({
                  uriTemplate: ref.uri,
                  argumentName: argument.name,
                  value: argument.value,
                  catalog: deps.catalog,
                  includeGuarded: auth.adminEnabled === true,
                })
            : completePromptArgument({
                auth,
                promptName: ref.name,
                argumentName: argument.name,
                value: argument.value,
                catalog: deps.catalog,
              });
        if (!completed) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            ref.type === 'ref/resource'
              ? `Unknown resource template "${ref.uri}" or argument "${argument.name}".`
              : `Unknown prompt "${ref.name}".`
          );
        }
        response = jsonRpcResult(id, wrapResultForVersion(completed, isModern, SERVER_INFO));
        logNonToolTrace(true);
        return response;
      }
      case 'tasks/list': {
        if (!auth.cloudAgentAuthority || isModern) {
          response = jsonRpcError(
            id,
            METHOD_NOT_FOUND,
            isModern
              ? 'Unknown method "tasks/list" in protocol 2026-07-28 (SEP-2663).'
              : 'Unknown method "tasks/list".',
            undefined,
            isModern ? 404 : 200
          );
          logNonToolTrace(false, 'method_not_found', METHOD_NOT_FOUND);
          return response;
        }
        const parsed = tasksListParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid tasks/list params: ${describeZodIssues(parsed.error)}`
          );
        }
        const listed = await listMcpTasks(
          {
            auth,
            catalog: deps.catalog,
            webBaseUrl: deps.webBaseUrl,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            ...(propagationTrace ? { trace: propagationTrace } : {}),
          },
          parsed.data?.cursor
        );
        response = jsonRpcResult(id, listed);
        logNonToolTrace(true);
        return response;
      }
      case 'tasks/get': {
        if (!auth.cloudAgentAuthority) {
          response = jsonRpcError(
            id,
            METHOD_NOT_FOUND,
            'Unknown method "tasks/get".',
            undefined,
            isModern ? 404 : 200
          );
          logNonToolTrace(false, 'method_not_found', METHOD_NOT_FOUND);
          return response;
        }
        const parsed = taskIdParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid tasks/get params: ${describeZodIssues(parsed.error)}`
          );
        }
        const taskExec = {
          auth,
          catalog: deps.catalog,
          webBaseUrl: deps.webBaseUrl,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(propagationTrace ? { trace: propagationTrace } : {}),
        };
        const task = isModern
          ? await getMcpTaskModern(taskExec, parsed.data.taskId)
          : await getMcpTask(taskExec, parsed.data.taskId);
        response = jsonRpcResult(id, wrapResultForVersion(task, isModern, SERVER_INFO));
        logNonToolTrace(true);
        return response;
      }
      case 'tasks/update': {
        if (!auth.cloudAgentAuthority || !isModern) {
          response = jsonRpcError(
            id,
            METHOD_NOT_FOUND,
            'Unknown method "tasks/update".',
            undefined,
            isModern ? 404 : 200
          );
          logNonToolTrace(false, 'method_not_found', METHOD_NOT_FOUND);
          return response;
        }
        const parsed = taskUpdateParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid tasks/update params: ${describeZodIssues(parsed.error)}`
          );
        }
        const updated = await updateMcpTaskModern(
          {
            auth,
            catalog: deps.catalog,
            webBaseUrl: deps.webBaseUrl,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            ...(propagationTrace ? { trace: propagationTrace } : {}),
          },
          parsed.data.taskId,
          parsed.data.inputResponses
        );
        response = jsonRpcResult(id, wrapResultForVersion(updated, true, SERVER_INFO));
        logNonToolTrace(true);
        return response;
      }
      case 'tasks/cancel': {
        if (!auth.cloudAgentAuthority) {
          response = jsonRpcError(
            id,
            METHOD_NOT_FOUND,
            'Unknown method "tasks/cancel".',
            undefined,
            isModern ? 404 : 200
          );
          logNonToolTrace(false, 'method_not_found', METHOD_NOT_FOUND);
          return response;
        }
        const parsed = taskIdParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid tasks/cancel params: ${describeZodIssues(parsed.error)}`
          );
        }
        const taskExec = {
          auth,
          catalog: deps.catalog,
          webBaseUrl: deps.webBaseUrl,
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
          ...(propagationTrace ? { trace: propagationTrace } : {}),
        };
        const cancelled = isModern
          ? await cancelMcpTaskModern(taskExec, parsed.data.taskId)
          : await cancelMcpTask(taskExec, parsed.data.taskId);
        response = jsonRpcResult(id, wrapResultForVersion(cancelled, isModern, SERVER_INFO));
        logNonToolTrace(true);
        return response;
      }
      case 'tasks/result': {
        if (!auth.cloudAgentAuthority || isModern) {
          response = jsonRpcError(
            id,
            METHOD_NOT_FOUND,
            isModern
              ? 'Unknown method "tasks/result" in protocol 2026-07-28; poll "tasks/get" (SEP-2663).'
              : 'Unknown method "tasks/result".',
            undefined,
            isModern ? 404 : 200
          );
          logNonToolTrace(false, 'method_not_found', METHOD_NOT_FOUND);
          return response;
        }
        const parsed = taskIdParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid tasks/result params: ${describeZodIssues(parsed.error)}`
          );
        }
        const taskResult = await getMcpTaskResult(
          {
            auth,
            catalog: deps.catalog,
            webBaseUrl: deps.webBaseUrl,
            ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
            ...(propagationTrace ? { trace: propagationTrace } : {}),
          },
          parsed.data.taskId
        );
        response = jsonRpcResult(id, taskResult);
        logNonToolTrace(true);
        return response;
      }
      case 'tools/list': {
        const generalTools = feedbackAvailable ? [...TOOLS, SEND_FEEDBACK_TOOL] : [...TOOLS];
        const tools = auth.cloudAgentAuthority
          ? [
              ...childSessionToolsForList(
                auth.cloudAgentAuthority,
                await workspaceFolderToolsVisible({
                  auth,
                  catalog: deps.catalog,
                  webBaseUrl: deps.webBaseUrl,
                  ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
                  ...(propagationTrace ? { trace: propagationTrace } : {}),
                })
              ),
              ...environmentSetupTools(auth.cloudAgentAuthority),
            ]
          : canUseProtectedActions(auth)
            ? [...generalTools, ...PROTECTED_TOOLS]
            : generalTools;
        response = jsonRpcResult(
          id,
          wrapResultForVersion(
            {
              tools,
              ...(isModern ? { ttlMs: PRIVATE_DISCOVERY_TTL_MS, cacheScope: 'private' } : {}),
            },
            isModern,
            SERVER_INFO
          )
        );
        logNonToolTrace(true);
        return response;
      }
      case 'tools/call': {
        const parsed = toolsCallParamsSchema.safeParse(message.params);
        if (!parsed.success) {
          logTracedMcpOperation({
            trace,
            method,
            protocolVersion: effectiveProtocolVersion,
            success: false,
            durationMs: performance.now() - rpcStartedAt,
            errorType: 'invalid_params',
            errorCode: INVALID_PARAMS,
          });
          throw new JsonRpcFailure(
            INVALID_PARAMS,
            `Invalid tools/call params: ${describeZodIssues(parsed.error)}`
          );
        }
        const toolName = parsed.data.name;
        const args = parsed.data.arguments ?? {};
        const analyticsTool = PUBLISHED_TOOL_NAMES.has(toolName) ? toolName : 'unknown';
        const path =
          typeof args['path'] === 'string' &&
          Object.prototype.hasOwnProperty.call(deps.catalog, args['path'])
            ? args['path']
            : undefined;
        const startedAt = performance.now();
        try {
          const outcome = await runTool(
            toolName,
            args,
            auth,
            deps,
            analytics,
            callerIdentity,
            getSessionHash,
            propagationTrace,
            {
              isModern,
              ...(modernClientCapabilities !== undefined
                ? { clientCapabilities: modernClientCapabilities }
                : {}),
              ...(parsed.data.requestState !== undefined
                ? { requestState: parsed.data.requestState }
                : {}),
              ...(parsed.data.inputResponses !== undefined
                ? { inputResponses: parsed.data.inputResponses }
                : {}),
            }
          );
          const durationMs = performance.now() - startedAt;
          logTracedMcpOperation({
            trace,
            method,
            protocolVersion: effectiveProtocolVersion,
            toolName: analyticsTool,
            success: true,
            durationMs,
          });
          if (outcome.kind === 'input_required') {
            const sessionHash = getSessionHash();
            analytics.toolCalled({
              identity: callerIdentity,
              tool: analyticsTool,
              ...(path !== undefined ? { path } : {}),
              success: true,
              errorClass: 'none',
              latencyMs: durationMs,
              ...(sessionHash !== undefined ? { sessionHash } : {}),
            });
            return jsonRpcResult(id, {
              ...outcome.result,
              _meta: { [META_SERVER_INFO]: SERVER_INFO },
            });
          }
          const result = outcome.result;
          const sessionHash = getSessionHash();
          analytics.toolCalled({
            identity: callerIdentity,
            tool: analyticsTool,
            ...(path !== undefined ? { path } : {}),
            success: true,
            errorClass: 'none',
            latencyMs: durationMs,
            ...(result._meta?.['ai.kilo/truncated'] === true ? { truncated: true } : {}),
            ...(sessionHash !== undefined ? { sessionHash } : {}),
          });
          // SEP-2663: when a 2026-07-28 client declares io.modelcontextprotocol/tasks,
          // return CreateTaskResult (`resultType: "task"`) for `spawn_session`.
          if (
            isModern &&
            auth.cloudAgentAuthority !== undefined &&
            toolName === 'spawn_session' &&
            clientSupportsTasksExtension(modernClientCapabilities)
          ) {
            const firstText = result.content[0]?.text;
            const createTask =
              typeof firstText === 'string' ? buildCreateTaskResultFromSpawnText(firstText) : null;
            if (createTask !== null) {
              return jsonRpcResult(id, {
                ...createTask,
                _meta: { [META_SERVER_INFO]: SERVER_INFO },
              });
            }
          }
          return jsonRpcResult(id, wrapResultForVersion(result, isModern, SERVER_INFO));
        } catch (error) {
          const durationMs = performance.now() - startedAt;
          const errorClass = classifyToolError(error);
          logTracedMcpOperation({
            trace,
            method,
            protocolVersion: effectiveProtocolVersion,
            toolName: analyticsTool,
            success: false,
            durationMs,
            errorType: errorClass,
            ...(error instanceof JsonRpcFailure ? { errorCode: error.code } : {}),
          });
          const schemaLocations = extractSchemaLocationsFromError(error);
          const sessionHash = getSessionHash();
          analytics.toolCalled({
            identity: callerIdentity,
            tool: analyticsTool,
            ...(path !== undefined ? { path } : {}),
            success: false,
            errorClass,
            latencyMs: durationMs,
            ...(schemaLocations !== undefined ? { schemaLocations } : {}),
            ...(sessionHash !== undefined ? { sessionHash } : {}),
          });
          const rejectedReason: CallRejectedReason | null =
            errorClass === 'unknown_path' ||
            errorClass === 'schema_invalid' ||
            errorClass === 'invalid_params'
              ? errorClass
              : null;
          if (toolName === 'call' && rejectedReason) {
            analytics.callRejected({
              identity: callerIdentity,
              reason: rejectedReason,
              ...(path !== undefined ? { path } : {}),
              ...(schemaLocations !== undefined ? { schemaLocations } : {}),
              ...(sessionHash !== undefined ? { sessionHash } : {}),
            });
          }
          const includeFeedback = feedbackAvailable && toolName !== 'send_feedback';
          if (
            error instanceof JsonRpcFailure &&
            !(error instanceof UnknownToolFailure) &&
            !(error instanceof ProtocolAuthorityFailure) &&
            error.code !== UNAUTHORIZED
          ) {
            return jsonRpcResult(
              id,
              wrapResultForVersion(toolErrorResult(error, includeFeedback), isModern, SERVER_INFO)
            );
          }
          if (error instanceof JsonRpcFailure && includeFeedback) {
            throw new JsonRpcFailure(error.code, error.message, {
              ...error.data,
              feedback: FEEDBACK_TOOL_POINTER,
            });
          }
          throw error;
        }
      }
      default:
        response = jsonRpcError(
          id,
          METHOD_NOT_FOUND,
          `Unknown method "${method}".`,
          undefined,
          isModern ? 404 : 200
        );
        logNonToolTrace(false, 'method_not_found', METHOD_NOT_FOUND);
        return response;
    }
  } catch (error) {
    logNonToolTrace(
      false,
      classifyToolError(error),
      error instanceof JsonRpcFailure ? error.code : undefined
    );
    if (error instanceof JsonRpcFailure) {
      return jsonRpcError(id, error.code, error.message, error.data);
    }
    throw error;
  }
}

/** True when `Content-Type` carries media type `application/json` (parameters allowed). */
function isJsonMediaType(header: string | null): boolean {
  if (header === null) return false;
  return header.split(';')[0]?.trim().toLowerCase() === 'application/json';
}

/**
 * Determine whether a `kilo-mcp:catalog.read` UTS caller targeting `path` can
 * step up to a broader consent scope for this org (SEP-835 / RFC 6750).
 * Guarded, unknown, and org-mismatched paths return `null`.
 */
export function resolveUtsStepUpScope(
  path: string,
  input: unknown,
  auth: ForwardedAuth
): string | null {
  if (auth.credential !== 'uts' || auth.catalogScope !== KILO_MCP_CATALOG_READ_SCOPE) {
    return null;
  }
  // Check the narrow org pending-interactions scope first so a caller needing only that read
  // procedure is never steered into broad catalog.invoke.
  if (path === MCP_ORG_PENDING_INTERACTIONS_PATH) {
    const pendingRow = utsOrgPendingInteractionsCatalog[path];
    if (!pendingRow) return null;
    const decoded = decodeStringifiedInput(pendingRow.inputSchema, input);
    return mcpInvokeRequiredOrganizationMatches(auth.organizationId ?? null, decoded)
      ? KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE
      : null;
  }
  const invokeRow = Object.prototype.hasOwnProperty.call(utsInvokeCatalog, path)
    ? utsInvokeCatalog[path]
    : undefined;
  if (invokeRow !== undefined) {
    const decoded = decodeStringifiedInput(invokeRow.inputSchema, input);
    const tenant = mcpInvokeTenantForCatalogTarget(invokeRow.path, invokeRow.inputSchema);
    if (mcpInvokeTenantMatches(auth.organizationId ?? null, decoded, tenant)) {
      return KILO_MCP_CATALOG_INVOKE_SCOPE;
    }
  }
  return null;
}
function originForbiddenResponse(message: string): Response {
  return jsonRpcError(null, INVALID_REQUEST, message, undefined, 403);
}

export function expectedHostnameFromEnv(
  env: Pick<Env, 'WEB_BASE_URL' | 'WORKER_ENV'>
): string | undefined {
  if (env.WORKER_ENV === 'production') return new URL(KILO_MCP_PUBLIC_ORIGIN).hostname;
  try {
    const host = new URL(env.WEB_BASE_URL).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1') {
      return 'localhost';
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * The MCP Streamable HTTP endpoint: stateless JSON POST responses for
 * `notifications/*`, `server/discover`, `initialize`, `ping`, `skills/list`,
 * `skills/get`, `resources/list`, `resources/templates/list`,
 * `resources/directory/read`, `resources/read`, `prompts/list`, `prompts/get`,
 * `completion/complete`, `tasks/list`, `tasks/get`, `tasks/update`,
 * `tasks/cancel`, `tasks/result`, `tools/list`, and `tools/call`.
 * The caller passes the grant-derived `auth` the OAuth provider authenticated
 * (see `apiHandler`); this handler never reads the request's bearer itself.
 */
export function createMcpHandler(deps: McpHandlerDeps) {
  return async function handleMcp(request: Request, auth: ForwardedAuth): Promise<Response> {
    const originHostError = validateOriginAndHost(request, deps.expectedHostname);
    if (originHostError !== null) return originForbiddenResponse(originHostError);
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== 'POST') {
      return withCorsHeaders(
        new Response('Method not allowed', {
          status: 405,
          headers: { Allow: 'POST, OPTIONS' },
        })
      );
    }
    if (!isJsonMediaType(request.headers.get('Content-Type'))) {
      return jsonResponse(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: INVALID_REQUEST, message: 'Content-Type must be application/json.' },
        },
        415
      );
    }
    const bodyRead = await readBoundedJsonRequest(request);
    if (!bodyRead.ok) {
      if (bodyRead.reason === 'too_large') {
        return jsonRpcError(
          null,
          INVALID_REQUEST,
          'Request body exceeds maximum allowed size.',
          undefined,
          413
        );
      }
      return jsonRpcError(null, PARSE_ERROR, 'Request body is not valid JSON.');
    }
    const raw: unknown = bodyRead.value;
    if (Array.isArray(raw)) {
      return jsonRpcError(
        null,
        INVALID_REQUEST,
        'Batch requests are not supported; send one JSON-RPC message per request.'
      );
    }
    const parsed = jsonRpcEnvelopeSchema.safeParse(raw);
    if (!parsed.success) {
      // Recover the id when it is a valid string or integer so a client can correlate the error.
      const rawId = isRecord(raw) ? raw['id'] : undefined;
      const id =
        typeof rawId === 'string' || (typeof rawId === 'number' && Number.isInteger(rawId))
          ? rawId
          : null;
      return jsonRpcError(
        id,
        INVALID_REQUEST,
        'Expected a JSON-RPC 2.0 request with jsonrpc "2.0", a string "method", and a non-null string/integer "id" (if present).'
      );
    }

    const reqId = parsed.data.id ?? null;
    const headerProtocolVersion = request.headers.get('MCP-Protocol-Version')?.trim();
    const normalizedHeaderVersion =
      headerProtocolVersion && headerProtocolVersion.length > 0 ? headerProtocolVersion : undefined;
    const modernMeta = extractModernMeta(parsed.data.params);

    // Check header-vs-body version mismatch before checking whether the version is supported
    // so a mismatched header/body always returns HeaderMismatch (-32020) per SEP-2243.
    if (
      normalizedHeaderVersion !== undefined &&
      modernMeta.protocolVersion !== undefined &&
      normalizedHeaderVersion !== modernMeta.protocolVersion
    ) {
      return jsonRpcError(
        reqId,
        HEADER_MISMATCH_ERROR_CODE,
        `Header mismatch: MCP-Protocol-Version "${normalizedHeaderVersion}" does not match params._meta "${modernMeta.protocolVersion}".`,
        undefined,
        400
      );
    }

    const requestedVersion = modernMeta.protocolVersion ?? normalizedHeaderVersion;

    if (
      requestedVersion !== undefined &&
      !Object.prototype.hasOwnProperty.call(SUPPORTED_PROTOCOL_VERSIONS, requestedVersion)
    ) {
      return jsonRpcError(
        reqId,
        UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE,
        'Unsupported protocol version',
        {
          supported: [...SUPPORTED_PROTOCOL_VERSIONS_ORDERED],
          requested: requestedVersion,
        },
        400
      );
    }

    const isNotification =
      parsed.data.id === undefined && parsed.data.method.startsWith('notifications/');
    if (isNotification) {
      const notifHeaderFailure = validatePresentMcpHeaders({
        request,
        method: parsed.data.method,
        params: parsed.data.params,
        toolsWithPathHeader: TOOLS_WITH_PATH_HEADER,
      });
      if (notifHeaderFailure !== null) {
        return jsonRpcError(
          null,
          HEADER_MISMATCH_ERROR_CODE,
          notifHeaderFailure.message,
          undefined,
          400
        );
      }
      return withCorsHeaders(new Response(null, { status: 202 }));
    }

    const isModern =
      requestedVersion === MODERN_PROTOCOL_VERSION ||
      (parsed.data.method === 'server/discover' && requestedVersion === undefined);

    if (isModern) {
      const validationFailure = validateModernHeaders({
        request,
        method: parsed.data.method,
        params: parsed.data.params,
        meta: modernMeta,
        toolsWithPathHeader: TOOLS_WITH_PATH_HEADER,
      });
      if (validationFailure !== null) {
        return jsonRpcError(
          reqId,
          validationFailure.kind === 'invalid_meta' ? INVALID_PARAMS : HEADER_MISMATCH_ERROR_CODE,
          validationFailure.message,
          undefined,
          400
        );
      }
    } else {
      const validationFailure = validatePresentMcpHeaders({
        request,
        method: parsed.data.method,
        params: parsed.data.params,
        toolsWithPathHeader: TOOLS_WITH_PATH_HEADER,
      });
      if (validationFailure !== null) {
        return jsonRpcError(
          reqId,
          HEADER_MISMATCH_ERROR_CODE,
          validationFailure.message,
          undefined,
          400
        );
      }
    }

    // Hash only verified server-issued grant session IDs; never hash a
    // caller-controlled header such as `Mcp-Session-Id`. Compute lazily on the
    // first event that needs it and at most once for this request.
    const rawSessionId = auth.credential === 'uts' ? auth.utsSessionId : auth.sessionId;
    let sessionHashResolved = false;
    let resolvedSessionHash: string | undefined;
    const getSessionHash = (): string | undefined => {
      if (!sessionHashResolved) {
        sessionHashResolved = true;
        resolvedSessionHash = hashSessionIdSync(rawSessionId);
      }
      return resolvedSessionHash;
    };
    const requestAnalytics = deps.analytics?.beginRequest?.() ?? deps.analytics ?? noopAnalytics;

    try {
      return await handleRpcMessage(
        request,
        parsed.data,
        auth,
        deps,
        requestAnalytics,
        getSessionHash,
        normalizedHeaderVersion,
        isModern,
        modernMeta.clientName,
        modernMeta.clientCapabilities
      );
    } catch (error) {
      if (auth.credential === 'uts' && error instanceof DelegationRefused) {
        return withCorsHeaders(
          delegationRefusalResponse(request, error.refusal, auth.catalogScope)
        );
      }
      if (error instanceof InsufficientScopeError) {
        const headers = new Headers({
          'cache-control': 'no-store',
          'www-authenticate': `Bearer error="insufficient_scope", scope="${error.requiredScope}", resource_metadata="${resourceMetadataUrlOf(request.url)}"`,
        });
        return withCorsHeaders(
          Response.json(
            {
              error: 'insufficient_scope',
              error_description: `Additional scope "${error.requiredScope}" is required for this procedure.`,
            },
            { status: 403, headers }
          )
        );
      }
      throw error;
    } finally {
      requestAnalytics.flush?.();
    }
  };
}

/**
 * The bearer challenge this worker names when the library authenticated the
 * request but the grant carries no Kilo credential (the user must reconnect).
 * Mirrors the library's RFC 9728 challenge so an MCP client rediscovers the
 * authorization server.
 */
function unauthorizedResponse(request: Request): Response {
  const resourceMetadata = resourceMetadataUrlOf(request.url);
  return withCorsHeaders(
    new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: UNAUTHORIZED,
          message:
            'A valid Kilo MCP access token is required in the Authorization header. Reconnect the Kilo MCP server and sign in.',
        },
      }),
      {
        status: 401,
        headers: {
          'Content-Type': 'application/json',
          'WWW-Authenticate': `Bearer realm="OAuth", resource_metadata="${resourceMetadata}", error="invalid_token", scope="${MCP_SCOPE}"`,
        },
      }
    )
  );
}

/** The ExecutionContext the library hands the API handler carries the decrypted grant props. */
type McpApiContext = ExecutionContext & { props?: GrantProps };

/**
 * The `apiHandler` for `/mcp`. The OAuthProvider verifies the bearer and
 * decrypts the grant props before this runs, so identity comes entirely from
 * `ctx.props`. A grant with no Kilo token bound (a stale/foreign grant) is
 * rejected with the MCP 401 challenge and an anonymous auth_failure event.
 */
export const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const analytics = createMcpAnalytics({ env, ctx });
    let props = (ctx as McpApiContext).props;
    if (!props || typeof props.kiloToken !== 'string' || props.kiloToken.length === 0) {
      // Anonymous by construction: no Kilo user is bound, so the event must not
      // be attributed to a person ($process_person_profile: false).
      analytics.callRejected({ identity: null, reason: 'auth_failure' });
      return unauthorizedResponse(request);
    }
    if (props.cloudAgentAuthority !== undefined || hasCloudAgentAuthorityClaim(props.kiloToken)) {
      const identity = await verifyKiloSessionToken({
        webBaseUrl: env.WEB_BASE_URL,
        token: props.kiloToken,
        trace: extractTraceContext(undefined, request),
      });
      if (
        !identity?.cloudAgentAuthority ||
        identity.kiloUserId !== props.kiloUserId ||
        identity.cloudAgentAuthority.organizationId !== (props.organizationId ?? null)
      ) {
        return unauthorizedResponse(request);
      }
      props = {
        ...props,
        cloudAgentAuthority: identity.cloudAgentAuthority,
        adminEnabled: false,
        adminEligible: false,
      };
    }
    // The pending protected requests live in the worker's existing DO (o2).
    // Resolve it only when the binding is present so a handler built without one
    // still answers every non-guarded call; the protected tools then fail closed
    // rather than running a guarded call unapproved.
    const protectedRequests = env.KILO_MCP_OAUTH_STORE ? getKiloMcpOAuthStoreStub(env) : undefined;
    const expectedHostname = expectedHostnameFromEnv(env);
    const handler = createMcpHandler({
      catalog,
      webBaseUrl: env.WEB_BASE_URL,
      ...(expectedHostname !== undefined ? { expectedHostname } : {}),
      requireOrgPendingInteractionsConsent: true,
      semanticCandidates: createSemanticCandidates(env),
      // The per-account allowance for the paid semantic stage. Resolved only
      // when the binding is present so a handler built without one (tests)
      // still serves search.
      ...(env.SEARCH_RATE_LIMITER ? { searchAllowance: env.SEARCH_RATE_LIMITER } : {}),
      analytics,
      ...(protectedRequests ? { protectedRequests } : {}),
    });
    return handler(request, forwardedAuthFromProps(props));
  },
} satisfies ExportedHandler<Env>;

/**
 * UTS owns authorization: the legacy consent UI and its apps/web device pairing are never served,
 * for the canonical routes or any alias that reaches the provider without a UTS-specific route.
 */
const defaultHandler: ExportedHandler<Env> = {
  async fetch(): Promise<Response> {
    return new Response('Not found', { status: 404 });
  },
};

/**
 * The library's external-token resolver: a bearer that is not one of this provider's own access
 * tokens is validated as the signed-in app's Kilo session token, so the app connects with the
 * session it already has - no key pasted and no URL typed. During dual-accept both families work: a
 * UTS bearer is left to the UTS route and its verifier, and every other bearer takes this legacy
 * path. The organization the client sent on `ORGANIZATION_ID_HEADER` is a context selector only
 * (the bearer is the authorization), and apps/web re-checks membership on every proxied call.
 *
 * On a verified identity the returned props are exactly the ones the API handler forwards to
 * apps/web. Anything else returns `null`, which the library turns into a generic `invalid_token`
 * challenge. The audience is the canonical `/mcp` resource for the request's origin, matching the
 * resource the provider is configured with for that request.
 */
export async function resolveExternalToken(
  input: ResolveExternalTokenInput<Env>
): Promise<ResolveExternalTokenResult | null> {
  if (isUtsBearer(input.token)) return null;
  const identity = await verifyKiloSessionToken({
    webBaseUrl: input.env.WEB_BASE_URL,
    token: input.token,
    trace: extractTraceContext(undefined, input.request),
  });
  if (!identity) return null;

  const requestedOrganizationId = input.request.headers.get(ORGANIZATION_ID_HEADER) ?? undefined;
  const scope = identity.cloudAgentAuthority;
  if (
    scope &&
    requestedOrganizationId !== undefined &&
    requestedOrganizationId !== scope.organizationId
  )
    return null;
  const organizationId = scope ? (scope.organizationId ?? undefined) : requestedOrganizationId;
  return {
    props: {
      kiloToken: input.token,
      kiloUserId: identity.kiloUserId,
      ...(organizationId ? { organizationId } : {}),
      ...(scope ? { cloudAgentAuthority: scope, adminEnabled: false, adminEligible: false } : {}),
    },
    audience: resourceFromRequest(input.request),
  };
}

/**
 * The canonical protected resource served by this worker for a request's origin. The
 * provider is constructed per request from the origin, matching this worker's dynamic
 * dev/prod issuer and the resource path clients already connect to (`/mcp`).
 */
function resourceFromRequest(request: Request): string {
  return `${new URL(request.url).origin}/mcp`;
}

/**
 * The worker: `@cloudflare/workers-oauth-provider` owns the OAuth 2.1 protocol
 * endpoints (token, DCR, metadata) and the /mcp audience check; this module
 * supplies the /mcp JSON-RPC handler and a 404 `defaultHandler`, while UTS owns
 * authorization and no browser consent handler is served. The issuer is derived
 * from the request origin, matching this worker's dynamic dev/prod issuer; the
 * resource is the request origin's `/mcp` endpoint.
 */
function providerOptionsFor(resource: string): OAuthProviderOptions<Env> {
  return {
    apiRoute: '/mcp',
    apiHandler,
    defaultHandler,
    authorizeEndpoint: AUTH_PATHS.authorize,
    tokenEndpoint: TOKEN_ENDPOINT_PATH,
    clientRegistrationEndpoint: AUTH_PATHS.register,
    scopesSupported: [MCP_SCOPE],
    accessTokenTTL: 3600,
    // Session lifetime policy lives in ./oauth/session-lifetime: one month, with
    // the DCR record outliving the grant so a lapsed session re-authorizes.
    refreshTokenTTL: REFRESH_TOKEN_TTL_SECONDS,
    clientRegistrationTTL: CLIENT_REGISTRATION_TTL_SECONDS,
    resourceMetadata: {
      resource,
      resource_name: 'Kilo MCP',
      bearer_methods_supported: ['header'],
    },
    requiredScopes: [MCP_SCOPE],
    tokenExchangeCallback: options => tokenExchangeCallback(options),
    resolveExternalToken,
  };
}

/**
 * The provider configuration for the production canonical resource. Request
 * handling uses `providerOptionsFor(resourceFromRequest(request))`; this value
 * serves non-request callers (the Durable Object's grant revocation).
 */
export const providerOptions: OAuthProviderOptions<Env> = providerOptionsFor(
  `${KILO_MCP_PUBLIC_ORIGIN}/mcp`
);

function fetchWithProvider(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  attribution: TokenRequestContext = { tokenUserId: null, unverifiedTokenUserId: null }
): Promise<Response> {
  const analytics = createMcpAnalytics({ env, ctx });
  const provider = new OAuthProvider<Env>({
    ...providerOptionsFor(resourceFromRequest(request)),
    onError: error => onError(error, { analytics, ...attribution }),
  });
  return provider.fetch(request, env, ctx);
}

/**
 * All token exchanges use the existing named DO, not a per-Worker mutex.
 * The queue spans the provider's KV I/O without blocking consent RPCs or MCP.
 */
export class KiloMcpOAuthStore extends OAuthStore {
  private readonly forwardToken = createRefreshReuseHandler({
    store: this,
    revokeGrant: (grantId, userId) =>
      getOAuthApi(providerOptions, this.env).revokeGrant(grantId, userId),
    // Built lazily: only a reuse rejection emits, and the factory is pure.
    analytics: () => createMcpAnalytics({ env: this.env, ctx: this.ctx }),
  });

  /**
   * The token exchange stays inside this object on purpose: the refresh-reuse
   * guard (a) checks the presented hash, (b) records the rotation and (c) lets
   * the provider update the grant, and all three run against this object's
   * SQLite state so two racing redemptions cannot both win. `OAuthProvider`
   * parses the token `Request` and answers it inside `fetch`, so a typed RPC
   * would still have to rebuild a `Request` here and run the provider on it;
   * the forwarded `Request` is already that shim, and this object's `ctx`
   * supplies the request lifetime the provider's analytics needs.
   */
  fetch(request: Request): Promise<Response> {
    if (!isTokenRequest(request))
      return Promise.resolve(new Response('Not found', { status: 404 }));
    // The provider's token route never dispatches a handler or uses ctx beyond
    // our analytics waitUntil. The DO state supplies that request lifetime.
    const tokenContext: Pick<ExecutionContext, 'waitUntil' | 'props'> = this.ctx;
    return this.forwardToken(request, (req, context) =>
      fetchWithProvider(req, this.env, tokenContext as ExecutionContext, context)
    );
  }
}

async function serve(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const discovery = await discoveryRoute(request, SERVER_INFO, SUPPORTED_PROTOCOL_VERSIONS_ORDERED);
  if (discovery !== null) return discovery;
  // `wrangler types` reads each service binding as a plain `Fetcher`; the RPC
  // methods are the target entrypoints' (uts/runtime.ts McpUtsEnv), so narrow
  // the generated Env once at the worker boundary.
  const utsEnv = env as unknown as McpUtsEnv;
  const authorizationRoute = mcpAuthorizationRoute(request, utsEnv);
  if (authorizationRoute !== null) {
    // PRM routes set their own GET/HEAD/OPTIONS CORS headers; do not overwrite
    // them with the POST-only MCP endpoint CORS headers.
    return authorizationRoute.headers.has('access-control-allow-origin')
      ? authorizationRoute
      : withCorsHeaders(authorizationRoute);
  }
  if (request.method !== 'OPTIONS' && new URL(request.url).pathname === '/mcp') {
    const auth = await readUtsRequest(request, utsEnv, ctx);
    if (auth instanceof Response) return withCorsHeaders(auth);
    if (auth !== null) {
      const catalog =
        auth.catalogScope === KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE
          ? utsOrgPendingInteractionsCatalog
          : auth.catalogScope === KILO_MCP_CATALOG_INVOKE_SCOPE
            ? utsInvokeCatalog
            : utsReadCatalog;
      // A UTS caller is a delegated credential: the protected-request store and
      // the legacy org-consent gate never apply to it, and the selected catalog
      // is already the consent's scope. Search still runs its full semantic and
      // telemetry path, and the restricted catalog drops out-of-scope matches.
      const expectedHostname = expectedHostnameFromEnv(env);
      const handler = createMcpHandler({
        catalog,
        webBaseUrl: env.WEB_BASE_URL,
        ...(expectedHostname !== undefined ? { expectedHostname } : {}),
        resolveStepUpScope: resolveUtsStepUpScope,
        semanticCandidates: createSemanticCandidates(env),
        ...(env.SEARCH_RATE_LIMITER ? { searchAllowance: env.SEARCH_RATE_LIMITER } : {}),
        analytics: createMcpAnalytics({ env, ctx }),
      });
      return handler(request, auth);
    }
    const response = await fetchWithProvider(request, env, ctx);
    return response.status === 401 && utsConfigured(utsEnv)
      ? withCorsHeaders(utsChallenge(request, utsEnv, response))
      : response;
  }
  if (!isTokenRequest(request)) return fetchWithProvider(request, env, ctx);
  const body = await readTokenBody(request);
  if (body.kind === 'too_large') return bodyTooLargeResponse(request);
  return getKiloMcpOAuthStoreStub(env).fetch(forwardable(request, body.body));
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return serve(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
