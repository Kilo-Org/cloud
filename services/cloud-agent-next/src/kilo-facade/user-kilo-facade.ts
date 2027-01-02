import { cli_sessions_v2, organization_memberships } from '@kilocode/db/schema';
import { WORKSPACE_STOP_RETRY_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import { logger } from '../logger.js';
import { parseTraceContext, runWithTraceContext } from '../trace.js';
import {
  cloudAgentWorktreeIdSchema,
  MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE,
  sessionIdSchema,
  validateKiloSdkMessagesCursor,
  type CloudAgentRootSessionsPage,
} from '@kilocode/session-ingest-contracts';
import { DurableObject } from 'cloudflare:workers';
import { TRPCError } from '@trpc/server';
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';
import type {
  GetCloudAgentRootSessionMessagesParams,
  ListCloudAgentRootSessionsParams,
} from '../session-ingest-binding.js';
import type { BalanceOnlyResult } from '../balance-validation.js';
import type {
  QueueExecutionTurnCommand,
  SubmittedSessionMessageRequest,
  SessionMessageAdmissionResult,
} from '../execution/types.js';
import { getPgDb } from '../db/pg.js';
import { listHostedRootSessions } from '../session-sync-root-sessions.js';
import type { Env } from '../types.js';
import { sessionIngest } from '../session-ingest-auth.js';
import type { HostedTenant } from '../hosted-tenant.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { getSandboxSessionStub } from '../sandbox-session/session-stub.js';
import { sendSessionDO } from '../session/session-send-rpc.js';
import { createDOReplayBudget } from '../utils/do-replay-budget.js';
import { answerWithAdmission, type AnswerAdmissionOutcome } from '../session/answer-admission.js';
import {
  defaultValidatePromptBalance,
  type PromptBalanceParams,
} from '../session/prompt-balance.js';
import {
  buildControlPlaneMessagePayload,
  ControlPlaneMessageInputError,
} from '../session/control-plane-session-input.js';
import { fetchSessionMetadata } from '../session/metadata.js';
import { isControlSession } from '../session-identity.js';
import type { SessionId } from '../types/ids.js';
import type {} from '../control-plane/session/session-do.js';
import type {
  ControlPlaneAnswerReply,
  ControlPlaneControlResult,
} from '../shared/control-plane-protocol.js';
import { createMessageId } from '../session/message-id.js';
import { interruptControlSession } from '../router/control-plane-session.js';
import type { CloudAgentSessionState } from '../persistence/types.js';
import {
  inspectRuntimeAuthorizationStatus,
  preflightAndAdmitContinuation,
  pendingQueueFullAdmissionFailure,
  type QueueMessageContext,
  type RuntimeAuthorizationInspection,
} from '../session/queue-message.js';
import { preflightSessionRuntime } from '../session/model-preflight.js';
import { parseBasicKiloPrompt } from './basic-prompt.js';
import {
  readNativeLiveOperation,
  type NativeLiveReader,
  type NativeReadOutcome,
} from './native-live.js';
import { NATIVE_FACADE_RESNAPSHOT_EVENT } from './native-event-source.js';
import { openNativeEventTail } from './native-event-tail.js';
import type {
  NativeEventTail,
  NativeTailOpenResult,
  NativeTailResnapshotReason,
  NativeTailSink,
} from './native-event-tail.js';
import {
  classifyNativeRoute,
  parseNativeAnswerBody,
  parseNativeCommandBody,
  type NativeSessionRoute,
} from './native-routes.js';
import { type PublicCloudAgentExtensionEvent } from './cloud-agent-extension-events.js';
import { hasDuplicateQueryParameters } from '../shared/http-query.js';
import {
  projectPublicListedSession,
  projectPublicSession,
  projectPublicStoredMessages,
  publicCloudAgentDirectory,
} from './public-sdk-projection.js';
import { openSystemFeedStream, SYSTEM_FEED_KILO_PATH } from './system-feed.js';
import { decodeSessionHistoryCursor } from '../control-plane/session/history.js';
import { readPublicV2History, validatePublicV2HistoryCursor } from './persisted-v2-history.js';

export const KILO_FACADE_USER_ID_HEADER = 'x-kilo-facade-user-id';
export const KILO_FACADE_AUTH_TOKEN_HEADER = 'x-kilo-facade-auth-token';
/** A hosted CLI token's tenant: its organization id, or `personal`. Absent for other callers. */
export const KILO_FACADE_TENANT_HEADER = 'x-kilo-facade-tenant';

export const KILO_FACADE_GLOBAL_FEED_PATH = '/internal/kilo/global-feed';
const HEARTBEAT_INTERVAL_MS = 10_000;
/**
 * How often a global subscriber re-lists its roots. The heartbeat stays at
 * 10 s so a dead connection is noticed quickly, but the root list is a
 * `SESSION_INGEST` RPC per subscriber; it does not need that cadence.
 */
export const GLOBAL_NATIVE_REFRESH_INTERVAL_MS = 30_000;
const MAX_PUBLIC_GLOBAL_EVENT_QUEUE_SIZE = 64;
const SLOW_SUBSCRIBER_ERROR = 'Global event subscriber fell behind';
/** Open SSE responses one user's facade holds at a time, across every client. */
export const MAX_PUBLIC_SUBSCRIBERS = 64;
const SUPPORTED_SESSION_LIST_QUERY_PARAMS = new Set(['limit', 'start']);
const SUPPORTED_SESSION_MESSAGES_QUERY_PARAMS = new Set(['directory', 'limit', 'before']);
const KNOWN_UNSUPPORTED_ROUTES = new Set([
  'POST /session/viewed',
  'POST /sync/history',
  'GET /config',
  'GET /provider',
  'GET /project/current',
  'GET /global/health',
]);
const MAX_KILO_PROMPT_JSON_BYTES = 256 * 1024;
const MAX_TIMESTAMP_MILLISECONDS = 8_640_000_000_000_000;
const MAX_PUBLIC_SESSION_TITLE_CHARACTERS = 512;
const PUBLIC_VIRTUAL_SERVER_DIRECTORY = '/cloud-agent';

type KiloEventPayload = Record<string, unknown> & {
  id?: string;
  type: string;
  properties: Record<string, unknown>;
};

type KiloGlobalEventEnvelope = Record<string, unknown> & {
  directory?: string;
  project?: unknown;
  workspace?: unknown;
  payload?: KiloEventPayload;
};

type PublicSubscriber = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  heartbeat: ReturnType<typeof setInterval>;
  scope: { kind: 'global' } | { kind: 'session'; kiloSessionId: string };
  /** When the global root list was last refreshed from `SESSION_INGEST`. */
  globalRefreshedAt?: number;
};

export type KiloFacadeNativeTailOpener = (params: {
  env: Env;
  userId: string;
  cloudAgentSessionId: string;
  kiloSessionId: string;
  history?: boolean;
}) => Promise<NativeTailOpenResult>;

/** The single production default for the native tail seam. */
const defaultOpenNativeTail: KiloFacadeNativeTailOpener = openNativeEventTail;

function resolveNativeTailOpener(deps?: KiloFacadeRequestDeps): KiloFacadeNativeTailOpener {
  return deps?.openNativeTail ?? defaultOpenNativeTail;
}

export type KiloFacadeGlobalEvents = {
  openPublicGlobalEventStream(
    userId?: string,
    openNativeTail?: KiloFacadeNativeTailOpener
  ): Response;
  openPublicSessionEventStream(kiloSessionId: string, native?: { tail: NativeEventTail }): Response;
};

export type KiloFacadeRequestDeps = {
  resolveRootSessionForKiloSession?: (params: {
    env: Env;
    userId: string;
    kiloSessionId: string;
    tenant?: HostedTenant;
  }) => Promise<{ cloudAgentSessionId: string } | null>;
  admitPrompt?: (params: {
    env: Env;
    ctx?: SecretsExecutionContext;
    userId: string;
    cloudAgentSessionId: string;
    request: SubmittedSessionMessageRequest;
  }) => Promise<SessionMessageAdmissionResult>;
  validatePromptBalance?: (params: PromptBalanceParams) => Promise<BalanceOnlyResult>;
  interruptPrompt?: (params: {
    env: Env;
    userId: string;
    cloudAgentSessionId: string;
  }) => Promise<{ success: boolean; message?: string }>;
  /**
   * Performs one allowlisted native read against the selected hosted session.
   * Production resolves it to the Session DO; it never wakes compute.
   */
  nativeLiveRead?: (params: {
    env: Env;
    userId: string;
    cloudAgentSessionId: string;
    operation: Parameters<NativeLiveReader>[0];
  }) => Promise<ControlPlaneControlResult>;
  /**
   * Opens the hosted `/event` live tail: the session DO's `/stream` socket plus
   * the first snapshot page. Defaults to `openNativeEventTail`.
   */
  openNativeTail?: KiloFacadeNativeTailOpener;
  /**
   * Opens the bounded SSE system feed for an owned hosted session's
   * infrastructure lifecycle (preparation, Cloud status, sandbox status).
   */
  systemFeed?: typeof openSystemFeedStream;
  globalEvents?: KiloFacadeGlobalEvents;
  /** Takes one of the user's event stream slots; returns its release, or null at the limit. */
  reserveEventStream?: () => (() => void) | null;
};

const encoder = new TextEncoder();

function facadeError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, number>
): Response {
  return Response.json({ error: code, message, ...details }, { status });
}

function eventStreamLimitError(): Response {
  return facadeError(
    429,
    'KILO_EVENT_STREAM_LIMIT',
    'Too many open event streams. Close one and try again.'
  );
}

function kiloRelativePath(pathname: string): string {
  if (pathname === '/kilo') {
    return '/';
  }
  if (pathname.startsWith('/kilo/')) {
    return pathname.slice('/kilo'.length);
  }
  return pathname;
}

function parseRootSessionRoute(kiloPath: string): {
  encodedKiloSessionId: string;
  kiloSessionId: string;
} | null {
  const match = /^\/session\/([^/]+)(?:\/.*)?$/.exec(kiloPath);
  if (!match?.[1]) {
    return null;
  }
  try {
    return {
      encodedKiloSessionId: match[1],
      kiloSessionId: decodeURIComponent(match[1]),
    };
  } catch {
    return null;
  }
}

function isSessionIngestKiloSessionId(kiloSessionId: string): boolean {
  return sessionIdSchema.safeParse(kiloSessionId).success;
}

function missingRootKiloSessionResponse(): Response {
  return facadeError(404, 'KILO_SESSION_NOT_FOUND', 'Cloud Agent root Kilo session was not found');
}

/**
 * Projects a failed payer balance check. A payer scope the caller cannot reach
 * reads as a hidden root, so it does not confirm that the session exists.
 */
function promptBalanceFailureResponse(
  balance: Extract<BalanceOnlyResult, { success: false }>
): Response {
  if (balance.status === 404) return missingRootKiloSessionResponse();
  const response = facadeError(balance.status, 'KILO_BALANCE_VALIDATION_FAILED', balance.message);
  if (balance.status === 503) response.headers.set('Retry-After', '1');
  return response;
}

function pendingSessionSnapshotResponse(): Response {
  const response = facadeError(
    503,
    'KILO_SESSION_SNAPSHOT_PENDING',
    'Cloud Agent Kilo session snapshot is not available yet'
  );
  response.headers.set('Retry-After', '1');
  return response;
}

function sessionSnapshotTooLargeResponse(): Response {
  return facadeError(
    413,
    'KILO_SESSION_SNAPSHOT_TOO_LARGE',
    'Persisted Kilo session snapshot exceeds the safe cold-read budget'
  );
}

function retryableSessionReadResponse(): Response {
  const response = facadeError(
    503,
    'KILO_SESSION_READ_RETRYABLE',
    'Persisted Kilo session data is temporarily unavailable; retry the request'
  );
  response.headers.set('Retry-After', '1');
  return response;
}

function invalidPersistedSessionDataResponse(entity: 'session' | 'messages'): Response {
  return facadeError(502, 'KILO_UPSTREAM_RESPONSE_INVALID', `Kilo ${entity} response is not valid`);
}

function transcriptTooLargeResponse(): Response {
  return facadeError(
    413,
    'KILO_TRANSCRIPT_TOO_LARGE',
    'Persisted Kilo transcript exceeds the safe cold-read budget; use smaller bounded history when possible, or retry while a live runtime is available'
  );
}

function createPublicEventPayload(type: 'server.connected'): KiloEventPayload {
  return {
    id: `evt_${crypto.randomUUID()}`,
    type,
    properties: {},
  };
}

export { publicCloudAgentDirectory };

async function readBoundedBody(
  response: Response,
  maximumBytes: number
): Promise<Uint8Array | null> {
  if (!response.body) {
    return new Uint8Array();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) {
      break;
    }
    const value: unknown = chunk.value;
    if (!(value instanceof Uint8Array)) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    if (byteLength + value.byteLength > maximumBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
    byteLength += value.byteLength;
  }
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function duplicateQueryParametersResponse(): Response {
  return facadeError(400, 'KILO_QUERY_INVALID', 'Query parameters must be unique');
}

function parseSessionListQuery(
  url: URL
): Omit<ListCloudAgentRootSessionsParams, 'kiloUserId'> | Response {
  for (const key of url.searchParams.keys()) {
    if (!SUPPORTED_SESSION_LIST_QUERY_PARAMS.has(key)) {
      return facadeError(
        400,
        'KILO_SESSION_LIST_SELECTOR_UNSUPPORTED',
        `Session list query parameter is not supported: ${key}`
      );
    }
  }
  if (hasDuplicateQueryParameters(url.searchParams)) {
    return duplicateQueryParametersResponse();
  }

  const params: Omit<ListCloudAgentRootSessionsParams, 'kiloUserId'> = {};
  const limitParam = url.searchParams.get('limit');
  if (limitParam !== null) {
    const limit = Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return facadeError(
        400,
        'KILO_QUERY_INVALID',
        'Session list limit must be an integer from 1 to 100'
      );
    }
    params.limit = limit;
  }
  const startParam = url.searchParams.get('start');
  if (startParam !== null) {
    const start = Number(startParam);
    if (!Number.isSafeInteger(start) || start < 0 || start > MAX_TIMESTAMP_MILLISECONDS) {
      return facadeError(
        400,
        'KILO_QUERY_INVALID',
        'Session list start must be a non-negative integer'
      );
    }
    params.start = start;
  }
  return params;
}

function unsupportedSessionSelectorResponse(): Response {
  return facadeError(
    400,
    'KILO_SESSION_SELECTOR_UNSUPPORTED',
    'Only the matching public Cloud Agent session directory selector is supported'
  );
}

function validateIdScopedSelectors(
  url: URL,
  kiloSessionId: string,
  paginationKeys: Set<string>
): Response | null {
  for (const key of url.searchParams.keys()) {
    if (paginationKeys.has(key)) continue;
    if (key !== 'directory') return unsupportedSessionSelectorResponse();
  }
  if (hasDuplicateQueryParameters(url.searchParams)) {
    return duplicateQueryParametersResponse();
  }
  const directory = url.searchParams.get('directory');
  if (directory !== null && directory !== publicCloudAgentDirectory(kiloSessionId)) {
    return unsupportedSessionSelectorResponse();
  }
  return null;
}

function parseSessionMessagesQuery(
  url: URL
): Pick<GetCloudAgentRootSessionMessagesParams, 'limit' | 'before'> | Response {
  for (const key of url.searchParams.keys()) {
    if (!SUPPORTED_SESSION_MESSAGES_QUERY_PARAMS.has(key)) {
      return unsupportedSessionSelectorResponse();
    }
  }
  const params: Pick<GetCloudAgentRootSessionMessagesParams, 'limit' | 'before'> = {};
  const limitParam = url.searchParams.get('limit');
  if (limitParam !== null) {
    const limit = Number(limitParam);
    if (!Number.isInteger(limit) || limit < 0 || limit > MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE) {
      return facadeError(
        400,
        'KILO_QUERY_INVALID',
        `Session messages limit must be an integer from 0 to ${MAX_KILO_SDK_MESSAGE_HISTORY_PAGE_SIZE}`
      );
    }
    params.limit = limit;
  }
  const before = url.searchParams.get('before');
  if (before !== null) {
    if (before.length === 0 || params.limit === undefined || params.limit === 0) {
      return facadeError(
        400,
        'KILO_QUERY_INVALID',
        'Session messages before requires a positive limit'
      );
    }
    if (!validateKiloSdkMessagesCursor(before) && !isV2HistoryCursor(before)) {
      return facadeError(
        400,
        'KILO_QUERY_INVALID',
        'Session messages before is not a valid cursor'
      );
    }
    params.before = before;
  }
  return params;
}

function isV2HistoryCursor(cursor: string): boolean {
  try {
    decodeSessionHistoryCursor(cursor);
    return true;
  } catch {
    return false;
  }
}

function isExactSessionDetailRead(method: string, kiloPath: string, routePath: string): boolean {
  return method === 'GET' && kiloPath === `/session/${routePath}`;
}

function isExactSessionMessagesRead(method: string, kiloPath: string, routePath: string): boolean {
  return method === 'GET' && kiloPath === `/session/${routePath}/message`;
}

function isExactSessionPromptAsync(method: string, kiloPath: string, routePath: string): boolean {
  return method === 'POST' && kiloPath === `/session/${routePath}/prompt_async`;
}

function isExactSessionAbort(method: string, kiloPath: string, routePath: string): boolean {
  return method === 'POST' && kiloPath === `/session/${routePath}/abort`;
}

function promptAdmissionError(
  result: Extract<SessionMessageAdmissionResult, { success: false }>
): Response {
  switch (result.code) {
    case 'BAD_REQUEST':
      return facadeError(400, 'KILO_PROMPT_ADMISSION_REJECTED', result.error);
    case 'FORBIDDEN':
      return facadeError(403, 'KILO_PROMPT_ADMISSION_REJECTED', result.error);
    case 'MODEL_VALIDATION_UNAVAILABLE':
      return facadeError(503, result.code, result.error);
    case 'NOT_FOUND':
      return missingRootKiloSessionResponse();
    case 'PENDING_QUEUE_FULL':
      return facadeError(429, 'KILO_PROMPT_QUEUE_FULL', result.error);
    case 'PAYMENT_REQUIRED':
      return facadeError(402, 'KILO_PROMPT_PAYMENT_REQUIRED', result.error);
    case 'COMPUTE_STOPPING':
      return facadeError(409, 'KILO_BILLING_BLOCKED', 'Cloud Agent is saving and stopping compute');
    case 'BILLING_UNAVAILABLE':
      return facadeError(
        503,
        'KILO_BILLING_UNAVAILABLE',
        'Cloud Agent cannot verify compute billing right now'
      );
    case 'SANDBOX_CONNECT_FAILED':
    case 'WORKSPACE_SETUP_FAILED':
    case 'KILO_SERVER_FAILED':
    case 'WRAPPER_START_FAILED':
    case 'WRAPPER_FINALIZING':
      return facadeError(503, result.code, result.error);
    case 'INTERNAL':
      return facadeError(500, 'KILO_PROMPT_ADMISSION_FAILED', result.error);
  }
}

function promptPreflightError(error: unknown): Response {
  if (!(error instanceof TRPCError)) throw error;
  switch (error.code) {
    case 'BAD_REQUEST':
      return facadeError(400, 'KILO_PROMPT_ADMISSION_REJECTED', error.message);
    case 'NOT_FOUND':
      return missingRootKiloSessionResponse();
    case 'FORBIDDEN':
      return facadeError(403, 'KILO_PROMPT_ADMISSION_REJECTED', error.message);
    case 'SERVICE_UNAVAILABLE':
      return facadeError(503, 'MODEL_VALIDATION_UNAVAILABLE', error.message);
    default:
      throw error;
  }
}

type ReadRequestJsonResult =
  | { success: true; value: unknown }
  | { success: false; response: Response };

async function readRequestJson(request: Request): Promise<ReadRequestJsonResult> {
  const declaredLength = request.headers.get('content-length');
  if (declaredLength !== null) {
    const bodyBytes = Number(declaredLength);
    if (!Number.isSafeInteger(bodyBytes) || bodyBytes > MAX_KILO_PROMPT_JSON_BYTES) {
      return {
        success: false,
        response: facadeError(
          400,
          'KILO_BASIC_PROMPT_UNSUPPORTED',
          'Basic Kilo prompt body is not supported'
        ),
      };
    }
  }
  const response = new Response(request.body);
  const bytes = await readBoundedBody(response, MAX_KILO_PROMPT_JSON_BYTES);
  if (!bytes) {
    return {
      success: false,
      response: facadeError(
        400,
        'KILO_BASIC_PROMPT_UNSUPPORTED',
        'Basic Kilo prompt body is not supported'
      ),
    };
  }
  try {
    return { success: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return {
      success: false,
      response: facadeError(
        400,
        'KILO_BASIC_PROMPT_UNSUPPORTED',
        'Basic Kilo prompt body is not supported'
      ),
    };
  }
}

async function defaultAdmitPrompt(params: {
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  cloudAgentSessionId: string;
  request: SubmittedSessionMessageRequest;
}): Promise<SessionMessageAdmissionResult> {
  const sessionId = params.cloudAgentSessionId as SessionId;
  const metadata = await fetchSessionMetadata(params.env, params.userId, sessionId);
  if (!metadata) return { success: false, code: 'NOT_FOUND', error: 'Session not found' };
  let payload;
  try {
    payload = await buildControlPlaneMessagePayload({
      env: params.env,
      ctx: params.ctx,
      userId: params.userId,
      sessionId,
      metadata,
      turn: params.request.turn,
      ...(params.request.finalization === undefined
        ? {}
        : { finalization: params.request.finalization }),
      ...(params.request.agent === undefined ? {} : { agentOverride: params.request.agent }),
    });
  } catch (error) {
    return {
      success: false,
      code: 'BAD_REQUEST',
      error: error instanceof ControlPlaneMessageInputError ? error.detail : 'Invalid message',
    };
  }
  const result = await sendSessionDO(
    params.env,
    params.userId,
    sessionId,
    payload,
    createDOReplayBudget()
  );
  if (result.type === 'session-not-found') {
    return { success: false, code: 'NOT_FOUND', error: 'Session not found' };
  }
  if (result.type === 'queue-full') {
    return pendingQueueFullAdmissionFailure();
  }
  if (result.type === 'bot-runtime-stopped') {
    return { success: false, code: 'FORBIDDEN', error: 'Bot runtime stopped' };
  }
  return {
    success: true,
    outcome: 'queued',
    compatibilityDelivery: 'queued',
    messageId: payload.messageId,
  };
}

type PromptAdmissionReads = {
  balance: PromiseSettledResult<BalanceOnlyResult>;
  metadata: PromiseSettledResult<CloudAgentSessionState | null | undefined>;
  runtimeAuthorization: PromiseSettledResult<RuntimeAuthorizationInspection>;
};

async function settlePromptAdmissionReads(params: {
  env: Env;
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken: string;
  cloudAgentSessionId: string;
  procedure: string;
  admissionContext: QueueMessageContext;
  validatePromptBalance: (params: PromptBalanceParams) => Promise<BalanceOnlyResult>;
}): Promise<PromptAdmissionReads> {
  const [balance, metadata, runtimeAuthorization] = await Promise.allSettled([
    params.validatePromptBalance({
      env: params.env,
      ctx: params.ctx,
      authToken: params.authToken,
      userId: params.userId,
      cloudAgentSessionId: params.cloudAgentSessionId,
    }),
    preflightSessionRuntime({
      env: params.env,
      ctx: params.ctx,
      userId: params.userId,
      cloudAgentSessionId: params.cloudAgentSessionId,
      procedure: params.procedure,
    }),
    inspectRuntimeAuthorizationStatus(params.cloudAgentSessionId, params.admissionContext),
  ]);
  return { balance, metadata, runtimeAuthorization };
}

async function admitBasicPrompt(params: {
  request: Request;
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken?: string;
  cloudAgentSessionId: string;
  deps?: KiloFacadeRequestDeps;
}): Promise<SessionMessageAdmissionResult | Response> {
  const body = await readRequestJson(params.request);
  if (!body.success) {
    return body.response;
  }
  const parsed = parseBasicKiloPrompt(body.value);
  if (!parsed.success) {
    return facadeError(
      400,
      'KILO_BASIC_PROMPT_UNSUPPORTED',
      'Basic Kilo prompt body is not supported'
    );
  }
  if (!params.authToken) {
    return facadeError(500, 'KILO_FACADE_UNAVAILABLE', 'Durable prompt admission is unavailable');
  }
  if (params.request.headers.get('x-skip-balance-check') !== null) {
    return facadeError(
      400,
      'KILO_BALANCE_BYPASS_UNSUPPORTED',
      'Balance bypass is not supported for public Kilo prompt mutations'
    );
  }
  const admissionContext: QueueMessageContext = {
    env: params.env,
    executionCtx: params.ctx,
    userId: params.userId,
    authToken: params.authToken,
  };
  const reads = await settlePromptAdmissionReads({
    env: params.env,
    ctx: params.ctx,
    userId: params.userId,
    authToken: params.authToken,
    cloudAgentSessionId: params.cloudAgentSessionId,
    procedure: 'kilo.prompt_async',
    admissionContext,
    validatePromptBalance: params.deps?.validatePromptBalance ?? defaultValidatePromptBalance,
  });
  if (reads.balance.status === 'rejected') throw reads.balance.reason;
  if (!reads.balance.value.success) {
    return promptBalanceFailureResponse(reads.balance.value);
  }
  const command = {
    turn: {
      type: 'prompt',
      id: parsed.prompt.messageId,
      prompt: parsed.prompt.prompt,
    },
    ...(parsed.prompt.agent ? { agent: parsed.prompt.agent } : {}),
  } satisfies QueueExecutionTurnCommand;
  const request: SubmittedSessionMessageRequest = {
    userId: params.userId,
    ...command,
  };
  const admitPrompt = params.deps?.admitPrompt ?? defaultAdmitPrompt;
  try {
    if (reads.metadata.status === 'rejected') throw reads.metadata.reason;
    if (reads.runtimeAuthorization.status === 'rejected') {
      throw reads.runtimeAuthorization.reason;
    }
    return await preflightAndAdmitContinuation(
      { cloudAgentSessionId: params.cloudAgentSessionId, ...command },
      admissionContext,
      'kilo.prompt_async',
      () =>
        admitPrompt({
          env: params.env,
          ctx: params.ctx,
          userId: params.userId,
          cloudAgentSessionId: params.cloudAgentSessionId,
          request,
        }),
      {
        metadata: reads.metadata.value,
        runtimeAuthorization: reads.runtimeAuthorization.value,
      }
    );
  } catch (error) {
    return promptPreflightError(error);
  }
}

async function handlePromptAsyncMutation(params: {
  request: Request;
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken?: string;
  cloudAgentSessionId: string;
  deps?: KiloFacadeRequestDeps;
}): Promise<Response> {
  const admission = await admitBasicPrompt(params);
  if (admission instanceof Response) {
    return admission;
  }
  if (!admission.success) {
    return promptAdmissionError(admission);
  }
  return new Response(null, { status: 204 });
}

async function defaultInterruptPrompt(params: {
  env: Env;
  userId: string;
  cloudAgentSessionId: string;
}): Promise<Response> {
  const receipt = await interruptControlSession({
    env: params.env,
    ownerId: params.userId,
    sessionId: params.cloudAgentSessionId,
  });
  if (receipt?.state === 'workspace-stop-retry') {
    return facadeError(409, 'KILO_WORKSPACE_STOP_RETRY_REQUIRED', WORKSPACE_STOP_RETRY_MESSAGE);
  }
  return Response.json(true);
}

async function handleAbortMutation(params: {
  env: Env;
  userId: string;
  cloudAgentSessionId: string;
  deps?: KiloFacadeRequestDeps;
}): Promise<Response> {
  if (params.deps?.interruptPrompt === undefined) return defaultInterruptPrompt(params);
  await params.deps.interruptPrompt({
    env: params.env,
    userId: params.userId,
    cloudAgentSessionId: params.cloudAgentSessionId,
  });
  return Response.json(true);
}

function messagesPageResponse(
  requestUrl: URL,
  messages: unknown,
  nextCursor: string | null,
  omittedItemCount: number
): Response {
  const headers = new Headers({
    'content-type': 'application/json',
    'X-Kilo-Omitted-Item-Count': String(omittedItemCount),
  });
  if (nextCursor !== null) {
    const nextUrl = new URL(requestUrl);
    nextUrl.searchParams.set('before', nextCursor);
    headers.set('Link', `<${nextUrl.toString()}>; rel="next"`);
    headers.set('X-Next-Cursor', nextCursor);
  }
  return new Response(JSON.stringify(messages), { headers });
}

async function persistedSessionDetailResponse(params: {
  env: Env;
  userId: string;
  kiloSessionId: string;
}): Promise<Response> {
  const snapshot = await sessionIngest(params.env).getCloudAgentRootSessionSnapshot({
    kiloUserId: params.userId,
    kiloSessionId: params.kiloSessionId,
  });
  if (!snapshot) {
    return missingRootKiloSessionResponse();
  }
  switch (snapshot.snapshot.kind) {
    case 'pending':
      return pendingSessionSnapshotResponse();
    case 'too_large':
      return sessionSnapshotTooLargeResponse();
    case 'retryable_failure':
      return retryableSessionReadResponse();
    case 'invalid_data':
      return invalidPersistedSessionDataResponse('session');
    case 'value':
      return Response.json(projectPublicSession(snapshot.snapshot.info, snapshot.kiloSessionId));
  }
}

function publicRepositoryTitle(repositoryUrl: string | null): string | null {
  if (!repositoryUrl) return null;
  try {
    const repository = new URL(repositoryUrl);
    if (repository.protocol !== 'https:' || repository.username || repository.password) return null;
    const title = repository.pathname.split('/').filter(Boolean).slice(-2).join('/');
    return title.replace(/\.git$/i, '') || null;
  } catch {
    return null;
  }
}

async function groupedPendingSessionDetailResponse(params: {
  env: Env;
  userId: string;
  kiloSessionId: string;
  cloudAgentSessionId: string;
}): Promise<Response | null> {
  const snapshot = await sessionIngest(params.env).getCloudAgentRootSessionSnapshot({
    kiloUserId: params.userId,
    kiloSessionId: params.kiloSessionId,
  });
  if (
    !snapshot ||
    snapshot.kiloSessionId !== params.kiloSessionId ||
    snapshot.cloudAgentSessionId !== params.cloudAgentSessionId
  ) {
    return missingRootKiloSessionResponse();
  }
  if (snapshot.snapshot.kind !== 'pending') return null;

  const [ownership] = await getPgDb(params.env)
    .select({
      kiloSessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      userId: cli_sessions_v2.kilo_user_id,
      organizationId: cli_sessions_v2.organization_id,
      organizationMembershipId: organization_memberships.id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
      title: cli_sessions_v2.title,
      repositoryUrl: cli_sessions_v2.git_url,
      createdAt: cli_sessions_v2.created_at,
      updatedAt: cli_sessions_v2.updated_at,
    })
    .from(cli_sessions_v2)
    .leftJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, cli_sessions_v2.organization_id),
        eq(organization_memberships.kilo_user_id, params.userId)
      )
    )
    .where(
      and(
        eq(cli_sessions_v2.session_id, params.kiloSessionId),
        eq(cli_sessions_v2.kilo_user_id, params.userId),
        eq(cli_sessions_v2.cloud_agent_session_id, params.cloudAgentSessionId),
        isNull(cli_sessions_v2.parent_session_id),
        or(isNull(cli_sessions_v2.organization_id), isNotNull(organization_memberships.id))
      )
    )
    .limit(1);

  if (
    !ownership ||
    ownership.userId !== params.userId ||
    ownership.kiloSessionId !== params.kiloSessionId ||
    ownership.cloudAgentSessionId !== params.cloudAgentSessionId ||
    (ownership.organizationId !== null && ownership.organizationMembershipId === null)
  ) {
    return missingRootKiloSessionResponse();
  }
  if (
    ownership.cloudAgentSessionScopeId !== params.cloudAgentSessionId ||
    !cloudAgentWorktreeIdSchema.safeParse(ownership.worktreeId).success
  ) {
    return null;
  }

  const created = new Date(ownership.createdAt).getTime();
  const updated = new Date(ownership.updatedAt).getTime();
  if (!Number.isFinite(created) || !Number.isFinite(updated)) {
    return invalidPersistedSessionDataResponse('session');
  }

  return Response.json(
    projectPublicListedSession({
      kiloSessionId: ownership.kiloSessionId,
      cloudAgentSessionId: params.cloudAgentSessionId,
      workspaceId: cloudAgentWorktreeIdSchema.parse(ownership.worktreeId),
      userId: ownership.userId,
      organizationId: ownership.organizationId,
      title:
        (ownership.title ?? publicRepositoryTitle(ownership.repositoryUrl))?.slice(
          0,
          MAX_PUBLIC_SESSION_TITLE_CHARACTERS
        ) ?? null,
      gitUrl: ownership.repositoryUrl,
      gitBranch: null,
      profileId: null,
      createdOnPlatform: 'unknown',
      created,
      updated,
    })
  );
}

async function persistedSessionMessagesResponse(params: {
  env: Env;
  userId: string;
  kiloSessionId: string;
  cloudAgentSessionId: string;
  url: URL;
  query: Pick<GetCloudAgentRootSessionMessagesParams, 'limit' | 'before'>;
}): Promise<Response> {
  let source;
  try {
    source = await getSandboxSessionStub(
      params.env,
      params.userId,
      params.cloudAgentSessionId
    ).getSessionHistorySource(params.kiloSessionId);
  } catch {
    return retryableSessionReadResponse();
  }
  if (source === null) return missingRootKiloSessionResponse();
  if (source === 'v2') {
    if (!validatePublicV2HistoryCursor(params))
      return facadeError(
        400,
        'KILO_QUERY_INVALID',
        'Session messages before is not a valid cursor'
      );
    const history = await readPublicV2History(params);
    switch (history.kind) {
      case 'not_found':
        return missingRootKiloSessionResponse();
      case 'retryable_failure':
        return retryableSessionReadResponse();
      case 'invalid_data':
        return invalidPersistedSessionDataResponse('messages');
      case 'too_large':
        return transcriptTooLargeResponse();
      case 'success':
        return messagesPageResponse(
          params.url,
          history.messages,
          history.nextCursor,
          history.omittedItemCount
        );
    }
  }
  if (params.query.before !== undefined && !validateKiloSdkMessagesCursor(params.query.before))
    return facadeError(400, 'KILO_QUERY_INVALID', 'Session messages before is not a valid cursor');
  const result = await sessionIngest(params.env).getCloudAgentRootSessionMessages({
    kiloUserId: params.userId,
    kiloSessionId: params.kiloSessionId,
    ...params.query,
  });
  if (!result) {
    return missingRootKiloSessionResponse();
  }
  if (result.history === null) {
    return pendingSessionSnapshotResponse();
  }
  if ('kind' in result.history) {
    switch (result.history.kind) {
      case 'too_large':
        return transcriptTooLargeResponse();
      case 'retryable_failure':
        return retryableSessionReadResponse();
      case 'invalid_data':
        return invalidPersistedSessionDataResponse('messages');
    }
  }
  const publicMessages = projectPublicStoredMessages(result.history.messages, params.kiloSessionId);
  return messagesPageResponse(
    params.url,
    publicMessages,
    result.history.nextCursor,
    result.history.omittedItemCount ?? 0
  );
}

type PersistedSessionRead =
  | { kind: 'detail' }
  | {
      kind: 'messages';
      query: Pick<GetCloudAgentRootSessionMessagesParams, 'limit' | 'before'>;
    };

function persistedSessionReadResponse(params: {
  env: Env;
  userId: string;
  kiloSessionId: string;
  cloudAgentSessionId: string;
  url: URL;
  read: PersistedSessionRead;
}): Promise<Response> {
  switch (params.read.kind) {
    case 'detail':
      return persistedSessionDetailResponse(params);
    case 'messages':
      return persistedSessionMessagesResponse({ ...params, query: params.read.query });
  }
}

function parsePublicSessionDirectory(directory: string): string | null {
  const match = /^\/cloud-agent\/sessions\/([^/]+)$/.exec(directory);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export function encodeSseData(data: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
}

function encodeSseComment(comment: string): Uint8Array {
  return encoder.encode(`: ${comment}\n\n`);
}

export async function defaultResolveRootSessionForKiloSession(params: {
  env: Env;
  userId: string;
  kiloSessionId: string;
  tenant?: HostedTenant;
}): Promise<{ cloudAgentSessionId: string } | null> {
  const lookup = { kiloUserId: params.userId, kiloSessionId: params.kiloSessionId };
  const ingest = sessionIngest(params.env);
  return params.tenant
    ? ingest.resolveTenantCloudAgentRootSession(params.tenant.organizationId, lookup)
    : ingest.resolveCloudAgentRootSessionForKiloSession(lookup);
}

/**
 * Resolves the hosted session named by the public directory selector. This is
 * the only accepted handle, and authorization runs for exactly that owner/org
 * session, so a sibling workspace can never be selected.
 */
async function resolvePublicEventTarget(params: {
  env: Env;
  userId: string;
  tenant?: HostedTenant;
  deps?: KiloFacadeRequestDeps;
  url: URL;
}): Promise<{ kiloSessionId: string; cloudAgentSessionId: string } | Response> {
  if ([...params.url.searchParams.keys()].some(key => key !== 'directory')) {
    return facadeError(
      400,
      'KILO_EVENT_SELECTOR_UNSUPPORTED',
      'Only the Cloud Agent session directory selector is supported'
    );
  }
  if (hasDuplicateQueryParameters(params.url.searchParams)) {
    return duplicateQueryParametersResponse();
  }
  const directory = params.url.searchParams.get('directory');
  if (!directory) {
    return facadeError(
      400,
      'KILO_EVENT_DIRECTORY_REQUIRED',
      'A Cloud Agent session directory selector is required'
    );
  }
  const kiloSessionId = parsePublicSessionDirectory(directory);
  if (!kiloSessionId) {
    return facadeError(
      400,
      'KILO_EVENT_SELECTOR_UNSUPPORTED',
      'Only a Cloud Agent root session directory selector is supported'
    );
  }
  if (!isSessionIngestKiloSessionId(kiloSessionId)) {
    return missingRootKiloSessionResponse();
  }
  const resolveRoot =
    params.deps?.resolveRootSessionForKiloSession ?? defaultResolveRootSessionForKiloSession;
  const root = await resolveRoot({
    env: params.env,
    userId: params.userId,
    kiloSessionId,
    tenant: params.tenant,
  });
  if (!root) {
    return missingRootKiloSessionResponse();
  }
  if (!isControlSession(root.cloudAgentSessionId)) {
    return missingRootKiloSessionResponse();
  }
  return { kiloSessionId, cloudAgentSessionId: root.cloudAgentSessionId };
}

async function eventStreamResponse(params: {
  request: Request;
  env: Env;
  ctx?: SecretsExecutionContext;
  userId: string;
  tenant?: HostedTenant;
  deps?: KiloFacadeRequestDeps;
  url: URL;
  kiloPath: string;
}): Promise<Response | null> {
  const { request, env, userId, tenant, deps, url, kiloPath } = params;
  if (kiloPath === '/global/event') {
    if (request.method !== 'GET') {
      return facadeError(501, 'KILO_ROUTE_UNSUPPORTED', 'Kilo facade route is not supported');
    }
    if (url.search.length > 0) {
      return facadeError(
        400,
        'KILO_EVENT_SELECTOR_UNSUPPORTED',
        'Global event selectors are not supported'
      );
    }
    if (tenant !== undefined) {
      return facadeError(
        403,
        'KILO_TENANT_GLOBAL_UNSUPPORTED',
        'Global event stream is not available to a tenant-bound credential'
      );
    }
    const globalEvents = deps?.globalEvents;
    if (!globalEvents) {
      return facadeError(500, 'KILO_FACADE_UNAVAILABLE', 'Kilo facade stream is unavailable');
    }
    return globalEvents.openPublicGlobalEventStream(userId, resolveNativeTailOpener(deps));
  }

  if (kiloPath === SYSTEM_FEED_KILO_PATH) {
    if (request.method !== 'GET') {
      return facadeError(501, 'KILO_ROUTE_UNSUPPORTED', 'Kilo facade route is not supported');
    }
    const target = await resolvePublicEventTarget({ env, userId, tenant, deps, url });
    if (target instanceof Response) {
      return target;
    }
    const release = deps?.reserveEventStream?.();
    if (release === null) return eventStreamLimitError();
    let opened = false;
    try {
      const response = await (deps?.systemFeed ?? openSystemFeedStream)({
        env,
        ctx: params.ctx,
        userId,
        cloudAgentSessionId: target.cloudAgentSessionId,
        kiloSessionId: target.kiloSessionId,
        ...(tenant === undefined ? {} : { tenant }),
        ...(deps?.resolveRootSessionForKiloSession === undefined
          ? {}
          : { resolveRootSession: deps.resolveRootSessionForKiloSession }),
        onClose: release,
      });
      opened = response.ok;
      return response;
    } finally {
      if (!opened) release?.();
    }
  }

  if (kiloPath !== '/event') {
    return null;
  }
  if (request.method !== 'GET') {
    return facadeError(501, 'KILO_ROUTE_UNSUPPORTED', 'Kilo facade route is not supported');
  }
  const target = await resolvePublicEventTarget({ env, userId, tenant, deps, url });
  if (target instanceof Response) {
    return target;
  }
  return openHostedNativeAttachment({
    env,
    userId,
    deps,
    cloudAgentSessionId: target.cloudAgentSessionId,
    kiloSessionId: target.kiloSessionId,
  });
}

/**
 * Hosted native attach. The tail opens the session DO's `/stream` socket and
 * the first snapshot page before SSE starts, so a stopped runtime is reported
 * as such instead of being woken and a gap during paging is buffered. The
 * response then writes the snapshot pages, the fence, and the live tail.
 */
async function openHostedNativeAttachment(params: {
  env: Env;
  userId: string;
  deps?: KiloFacadeRequestDeps;
  cloudAgentSessionId: string;
  kiloSessionId: string;
}): Promise<Response> {
  const { env, userId, deps, cloudAgentSessionId, kiloSessionId } = params;
  const globalEvents = deps?.globalEvents;
  if (!globalEvents)
    return facadeError(500, 'KILO_FACADE_UNAVAILABLE', 'Kilo facade stream is unavailable');
  // Holds a slot while the tail opens; the subscriber below takes it over with no await between.
  const release = deps?.reserveEventStream?.();
  if (release === null) return eventStreamLimitError();
  const open = resolveNativeTailOpener(deps);
  let opened: NativeTailOpenResult;
  try {
    opened = await open({ env, userId, cloudAgentSessionId, kiloSessionId });
  } catch {
    return facadeError(503, 'KILO_SESSION_READ_RETRYABLE', 'Native event stream is unavailable');
  } finally {
    release?.();
  }
  if (opened.kind === 'stopped')
    return facadeError(
      503,
      'KILO_LIVE_RUNTIME_UNAVAILABLE',
      'Cloud Agent Kilo runtime is not live'
    );
  if (opened.kind === 'unavailable') return facadeError(503, opened.code, opened.message);
  return globalEvents.openPublicSessionEventStream(kiloSessionId, { tail: opened.tail });
}

async function readOwnedKiloSession(params: {
  env: Env;
  userId: string;
  url: URL;
  kiloSessionId: string;
  cloudAgentSessionId: string;
  read: PersistedSessionRead;
}): Promise<Response> {
  if (params.read.kind === 'detail') {
    const pendingResponse = await groupedPendingSessionDetailResponse({
      env: params.env,
      userId: params.userId,
      kiloSessionId: params.kiloSessionId,
      cloudAgentSessionId: params.cloudAgentSessionId,
    });
    if (pendingResponse) return pendingResponse;
  }
  return persistedSessionReadResponse({
    env: params.env,
    userId: params.userId,
    kiloSessionId: params.kiloSessionId,
    cloudAgentSessionId: params.cloudAgentSessionId,
    url: params.url,
    read: params.read,
  });
}

export async function handleKiloFacadeRequest(params: {
  request: Request;
  env: Env;
  /** The invocation's context for background cleanup and secret bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  /** A hosted CLI token's tenant; every session it reaches must belong to it. */
  tenant?: HostedTenant;
  authToken?: string;
  deps?: KiloFacadeRequestDeps;
}): Promise<Response> {
  return runWithTraceContext(parseTraceContext(params.request.headers), () =>
    handleKiloFacadeRequestWithTrace(params)
  );
}

async function handleKiloFacadeRequestWithTrace(params: {
  request: Request;
  env: Env;
  /** The invocation's context for background cleanup and secret bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  /** A hosted CLI token's tenant; every session it reaches must belong to it. */
  tenant?: HostedTenant;
  authToken?: string;
  deps?: KiloFacadeRequestDeps;
}): Promise<Response> {
  const { request, env, ctx, userId, tenant, authToken, deps } = params;
  const url = new URL(request.url);
  const kiloPath = kiloRelativePath(url.pathname);

  const streamResponse = await eventStreamResponse({
    request,
    env,
    ctx,
    userId,
    tenant,
    deps,
    url,
    kiloPath,
  });
  if (streamResponse) {
    return streamResponse;
  }

  if (kiloPath === '/session' && request.method === 'GET') {
    const query = parseSessionListQuery(url);
    if (query instanceof Response) {
      return query;
    }
    const sessions = await listHostedRootSessions(env, ctx, {
      userId,
      organizationId: tenant?.organizationId ?? null,
      ...query,
    });
    if (sessions === null) {
      return Response.json({ error: 'Session Sync summaries are unavailable' }, { status: 503 });
    }
    return Response.json(sessions.items.map(projectPublicListedSession));
  }

  if (
    kiloPath === '/session' ||
    KNOWN_UNSUPPORTED_ROUTES.has(`${request.method} ${kiloPath}`) ||
    (kiloPath === '/session/status' && request.method !== 'GET')
  ) {
    return facadeError(501, 'KILO_ROUTE_UNSUPPORTED', 'Kilo facade route is not supported');
  }

  const collectionNativeRoute = classifyNativeRoute(request.method, kiloPath, null);
  if (collectionNativeRoute?.kind === 'answering') {
    const session = await resolveNativeRouteSession({ env, userId, tenant, deps, url });
    if (session instanceof Response) return session;
    return answerOwnedNativeInteraction({
      request,
      env,
      ctx,
      userId,
      authToken,
      cloudAgentSessionId: session.cloudAgentSessionId,
      route: collectionNativeRoute,
      deps,
    });
  }
  if (collectionNativeRoute !== null) {
    return handleCollectionNativeRoute({
      request,
      env,
      ctx,
      userId,
      tenant,
      deps,
      url,
      route: collectionNativeRoute,
    });
  }

  const route = parseRootSessionRoute(kiloPath);
  if (!route) {
    return facadeError(501, 'KILO_ROUTE_UNSUPPORTED', 'Kilo facade route is not supported');
  }
  if (!isSessionIngestKiloSessionId(route.kiloSessionId)) {
    return missingRootKiloSessionResponse();
  }

  const resolveRoot =
    deps?.resolveRootSessionForKiloSession ?? defaultResolveRootSessionForKiloSession;
  const root = await resolveRoot({ env, userId, kiloSessionId: route.kiloSessionId, tenant });
  if (!root) {
    return missingRootKiloSessionResponse();
  }
  if (!isControlSession(root.cloudAgentSessionId)) {
    return missingRootKiloSessionResponse();
  }

  const sessionNativeRoute = classifyNativeRoute(
    request.method,
    kiloPath,
    route.encodedKiloSessionId
  );

  if (sessionNativeRoute?.kind === 'answering') {
    return answerOwnedNativeInteraction({
      request,
      env,
      ctx,
      userId,
      authToken,
      cloudAgentSessionId: root.cloudAgentSessionId,
      route: sessionNativeRoute,
      deps,
    });
  }

  if (sessionNativeRoute !== null) {
    return handleSessionNativeRoute({
      request,
      env,
      ctx,
      userId,
      authToken,
      deps,
      url,
      kiloSessionId: route.kiloSessionId,
      cloudAgentSessionId: root.cloudAgentSessionId,
      route: sessionNativeRoute,
    });
  }

  const routeClassification = {
    detailRead: isExactSessionDetailRead(request.method, kiloPath, route.encodedKiloSessionId),
    messagesRead: isExactSessionMessagesRead(request.method, kiloPath, route.encodedKiloSessionId),
    promptAsync: isExactSessionPromptAsync(request.method, kiloPath, route.encodedKiloSessionId),
    abort: isExactSessionAbort(request.method, kiloPath, route.encodedKiloSessionId),
  };
  if (
    !routeClassification.detailRead &&
    !routeClassification.messagesRead &&
    !routeClassification.promptAsync &&
    !routeClassification.abort
  ) {
    return facadeError(501, 'KILO_ROUTE_UNSUPPORTED', 'Kilo facade route is not supported');
  }
  const paginationKeys = routeClassification.messagesRead
    ? new Set(['limit', 'before'])
    : new Set<string>();
  const selectorResponse = validateIdScopedSelectors(url, route.kiloSessionId, paginationKeys);
  if (selectorResponse) return selectorResponse;

  if (routeClassification.promptAsync) {
    return handlePromptAsyncMutation({
      request,
      env,
      ctx,
      userId,
      authToken,
      cloudAgentSessionId: root.cloudAgentSessionId,
      deps,
    });
  }
  if (routeClassification.abort) {
    return handleAbortMutation({
      env,
      userId,
      cloudAgentSessionId: root.cloudAgentSessionId,
      deps,
    });
  }

  let persistedRead: PersistedSessionRead = { kind: 'detail' };
  if (routeClassification.messagesRead) {
    const messageQuery = parseSessionMessagesQuery(url);
    if (messageQuery instanceof Response) {
      return messageQuery;
    }
    persistedRead = { kind: 'messages', query: messageQuery };
  }
  return readOwnedKiloSession({
    env,
    userId,
    url,
    kiloSessionId: route.kiloSessionId,
    cloudAgentSessionId: root.cloudAgentSessionId,
    read: persistedRead,
  });
}

/** Binds the test seam to one session without inventing a second default. */
function nativeLiveReadSeam(
  seam: KiloFacadeRequestDeps['nativeLiveRead'],
  params: { env: Env; userId: string; cloudAgentSessionId: string }
): { read?: NativeLiveReader } {
  if (seam === undefined) return {};
  return {
    read: operation => seam({ ...params, operation }),
  };
}

function nativeReadErrorResponse(outcome: NativeReadOutcome): Response {
  if (outcome.kind === 'too_large') {
    return facadeError(413, 'KILO_TRANSCRIPT_TOO_LARGE', 'Kilo response exceeds the public budget');
  }
  if (outcome.kind === 'not_ready') {
    return facadeError(503, 'KILO_LIVE_RUNTIME_UNAVAILABLE', outcome.message);
  }
  if (outcome.kind === 'failed') {
    const status =
      outcome.code === 'KILO_LIVE_RUNTIME_UNAVAILABLE'
        ? 503
        : outcome.code === 'KILO_UPSTREAM_RESPONSE_INVALID'
          ? 502
          : 500;
    return facadeError(status, outcome.code, outcome.message);
  }
  return new Response(outcome.encodedBody, {
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Resolves the hosted session a non-session native route names. The public
 * directory selector is the only accepted handle, and authorization runs for
 * exactly that owner/org session, so a sibling workspace can never answer.
 */
async function resolveNativeRouteSession(params: {
  env: Env;
  userId: string;
  tenant?: HostedTenant;
  deps?: KiloFacadeRequestDeps;
  url: URL;
}): Promise<{ kiloSessionId: string; cloudAgentSessionId: string } | Response> {
  for (const key of params.url.searchParams.keys()) {
    if (key !== 'directory') return unsupportedSessionSelectorResponse();
  }
  if (hasDuplicateQueryParameters(params.url.searchParams)) {
    return unsupportedSessionSelectorResponse();
  }
  const directory = params.url.searchParams.get('directory');
  if (!directory) {
    return facadeError(
      400,
      'KILO_EVENT_DIRECTORY_REQUIRED',
      'A Cloud Agent session directory selector is required'
    );
  }
  const kiloSessionId = parsePublicSessionDirectory(directory);
  if (!kiloSessionId) return unsupportedSessionSelectorResponse();
  if (!isSessionIngestKiloSessionId(kiloSessionId)) return missingRootKiloSessionResponse();
  const resolveRoot =
    params.deps?.resolveRootSessionForKiloSession ?? defaultResolveRootSessionForKiloSession;
  const root = await resolveRoot({
    env: params.env,
    userId: params.userId,
    kiloSessionId,
    tenant: params.tenant,
  });
  if (!root) return missingRootKiloSessionResponse();
  if (!isControlSession(root.cloudAgentSessionId)) return missingRootKiloSessionResponse();
  return { kiloSessionId, cloudAgentSessionId: root.cloudAgentSessionId };
}

async function handleCollectionNativeRoute(params: {
  request: Request;
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  tenant?: HostedTenant;
  deps?: KiloFacadeRequestDeps;
  url: URL;
  route: Exclude<NativeSessionRoute, { kind: 'answering' }>;
}): Promise<Response> {
  const { env, userId, deps, route } = params;
  const session = await resolveNativeRouteSession(params);
  if (session instanceof Response) return session;

  if (route.kind === 'read') {
    const outcome = await readNativeLiveOperation({
      env,
      userId,
      cloudAgentSessionId: session.cloudAgentSessionId,
      kiloSessionId: session.kiloSessionId,
      operation: route.operation,
      ...nativeLiveReadSeam(deps?.nativeLiveRead, {
        env,
        userId,
        cloudAgentSessionId: session.cloudAgentSessionId,
      }),
    });
    return nativeReadErrorResponse(outcome);
  }
  return facadeError(501, 'KILO_ROUTE_UNSUPPORTED', 'Kilo facade route is not supported');
}

async function handleSessionNativeRoute(params: {
  request: Request;
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken?: string;
  deps?: KiloFacadeRequestDeps;
  url: URL;
  kiloSessionId: string;
  cloudAgentSessionId: string;
  route: NativeSessionRoute;
}): Promise<Response> {
  const { request, env, ctx, userId, deps, url, kiloSessionId, cloudAgentSessionId, route } =
    params;
  const selectorResponse = validateIdScopedSelectors(url, kiloSessionId, new Set());
  if (selectorResponse) return selectorResponse;

  if (route.kind === 'read') {
    const outcome = await readNativeLiveOperation({
      env,
      userId,
      cloudAgentSessionId,
      kiloSessionId,
      operation: route.operation,
      ...nativeLiveReadSeam(deps?.nativeLiveRead, { env, userId, cloudAgentSessionId }),
    });
    return nativeReadErrorResponse(outcome);
  }
  if (request.headers.get('x-skip-balance-check') !== null) {
    return facadeError(
      400,
      'KILO_BALANCE_BYPASS_UNSUPPORTED',
      'Balance bypass is not supported for public Kilo prompt mutations'
    );
  }
  const body = await parseNativeCommandBody(request);
  if (!body.ok) return facadeError(body.status, body.code, body.message);
  return admitHostedCommand({
    env,
    ctx,
    userId,
    authToken: params.authToken,
    cloudAgentSessionId,
    body: body.body,
    deps,
  });
}

async function answerOwnedNativeInteraction(params: {
  request: Request;
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken?: string;
  cloudAgentSessionId: string;
  route: Extract<NativeSessionRoute, { kind: 'answering' }>;
  deps?: KiloFacadeRequestDeps;
}): Promise<Response> {
  const body = await parseNativeAnswerBody(params.request, params.route);
  if (!body.ok) return facadeError(body.status, body.code, body.message);
  return answerHostedNativeInteraction({
    env: params.env,
    ctx: params.ctx,
    userId: params.userId,
    ...(params.authToken === undefined ? {} : { authToken: params.authToken }),
    cloudAgentSessionId: params.cloudAgentSessionId,
    reply: body.reply,
    ...(params.deps === undefined ? {} : { deps: params.deps }),
  });
}

/**
 * Questions and permissions route through the Session DO's answer path, which
 * names the route itself and validates membership of the pending set. A stale
 * runtime id or a sibling attachment therefore cannot answer anything. An
 * answer that would become a new turn is preflighted here, with the caller's
 * verified bearer, exactly like a prompt.
 */
async function answerHostedNativeInteraction(params: {
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken?: string;
  cloudAgentSessionId: string;
  reply: Extract<NativeSessionRoute, { kind: 'answering' }>['reply'];
  deps?: KiloFacadeRequestDeps;
}): Promise<Response> {
  const payload: ControlPlaneAnswerReply =
    params.reply.action === 'question.reply'
      ? { action: 'answer', questionId: params.reply.questionId, answers: params.reply.answers }
      : params.reply.action === 'question.reject'
        ? { action: 'reject', questionId: params.reply.questionId }
        : {
            action: 'permission',
            permissionId: params.reply.permissionId,
            response: params.reply.response,
          };
  let outcome: AnswerAdmissionOutcome;
  try {
    outcome = await answerWithAdmission({
      env: params.env,
      ctx: params.ctx,
      userId: params.userId,
      ...(params.authToken === undefined ? {} : { authToken: params.authToken }),
      cloudAgentSessionId: params.cloudAgentSessionId,
      reply: payload,
      ...(params.deps?.validatePromptBalance === undefined
        ? {}
        : { deps: { validatePromptBalance: params.deps.validatePromptBalance } }),
    });
  } catch (error) {
    return promptPreflightError(error);
  }
  if (outcome.outcome === 'sent') return Response.json(true);
  if (outcome.outcome === 'balance') {
    // Same projection a prompt uses, so one payer scope failure reads the same
    // on every mutation of the session.
    return promptBalanceFailureResponse({
      success: false,
      status: outcome.status,
      message: outcome.message,
    });
  }
  if (outcome.outcome === 'not_found') {
    return missingRootKiloSessionResponse();
  }
  if (outcome.outcome === 'unavailable') {
    return facadeError(500, 'KILO_FACADE_UNAVAILABLE', 'Durable prompt admission is unavailable');
  }
  if (outcome.outcome === 'queue-full') {
    // The same retryable capacity refusal a prompt reports.
    return facadeError(429, 'KILO_PROMPT_QUEUE_FULL', pendingQueueFullAdmissionFailure().error);
  }
  if (outcome.outcome === 'invalid') {
    // The reply carries nothing to send. The interaction still waits, so a
    // distinct 400 keeps a client from reading it as a dead interaction.
    return facadeError(400, 'KILO_ANSWER_INVALID', 'The answer carries no text; reply again');
  }
  if (outcome.outcome === 'retryable') {
    // The interaction still waits, but the session moved on, so the same reply
    // is admitted once it settles again. A distinct code keeps a client from
    // reading a retry as a dead interaction.
    const response = facadeError(
      409,
      'KILO_ANSWER_RETRY_REQUIRED',
      'The session moved on; send the answer again'
    );
    response.headers.set('Retry-After', '1');
    return response;
  }
  return facadeError(
    409,
    'KILO_INTERACTION_UNAVAILABLE',
    'The session does not wait on this interaction'
  );
}

/**
 * Commands are admitted exactly like prompts: balance, model policy, durable
 * queue, and idempotency all apply, so the native facade cannot bypass Cloud's
 * controls by proxying a mutation straight to the sandbox.
 */
async function admitHostedCommand(params: {
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  authToken?: string;
  cloudAgentSessionId: string;
  body: { messageID?: string; command: string; arguments?: string; agent?: string; model?: string };
  deps?: KiloFacadeRequestDeps;
}): Promise<Response> {
  if (!params.authToken) {
    return facadeError(500, 'KILO_FACADE_UNAVAILABLE', 'Durable prompt admission is unavailable');
  }
  const admissionContext: QueueMessageContext = {
    env: params.env,
    executionCtx: params.ctx,
    userId: params.userId,
    authToken: params.authToken,
  };
  const reads = await settlePromptAdmissionReads({
    env: params.env,
    ctx: params.ctx,
    userId: params.userId,
    authToken: params.authToken,
    cloudAgentSessionId: params.cloudAgentSessionId,
    procedure: 'kilo.command',
    admissionContext,
    validatePromptBalance: params.deps?.validatePromptBalance ?? defaultValidatePromptBalance,
  });
  if (reads.balance.status === 'rejected') throw reads.balance.reason;
  if (!reads.balance.value.success) {
    return promptBalanceFailureResponse(reads.balance.value);
  }
  const messageId = params.body.messageID ?? createMessageId();
  const command = {
    turn: {
      type: 'command',
      id: messageId,
      command: params.body.command,
      arguments: params.body.arguments ?? '',
    },
    ...(params.body.agent === undefined && params.body.model === undefined
      ? {}
      : {
          agent: {
            ...(params.body.agent === undefined ? {} : { mode: params.body.agent }),
            ...(params.body.model === undefined ? {} : { model: params.body.model }),
          },
        }),
  } satisfies QueueExecutionTurnCommand;
  const request: SubmittedSessionMessageRequest = { userId: params.userId, ...command };
  const admitPrompt = params.deps?.admitPrompt ?? defaultAdmitPrompt;
  let admission: SessionMessageAdmissionResult;
  try {
    if (reads.metadata.status === 'rejected') throw reads.metadata.reason;
    if (reads.runtimeAuthorization.status === 'rejected') {
      throw reads.runtimeAuthorization.reason;
    }
    admission = await preflightAndAdmitContinuation(
      { cloudAgentSessionId: params.cloudAgentSessionId, ...command },
      admissionContext,
      'kilo.command',
      () =>
        admitPrompt({
          env: params.env,
          ctx: params.ctx,
          userId: params.userId,
          cloudAgentSessionId: params.cloudAgentSessionId,
          request,
        }),
      {
        metadata: reads.metadata.value,
        runtimeAuthorization: reads.runtimeAuthorization.value,
      }
    );
  } catch (error) {
    return promptPreflightError(error);
  }
  if (!admission.success) return promptAdmissionError(admission);
  return new Response(null, { status: 204 });
}

export class UserKiloFacade extends DurableObject<Env> implements KiloFacadeGlobalEvents {
  private subscribers = new Map<string, PublicSubscriber>();
  /** Slots of system feeds and of native tails that are still opening. */
  private readonly reservedStreams = new Set<symbol>();
  /** SSE backpressure waiters keyed by subscriber for the hosted session tail. */
  private readonly nativeWaiters = new Map<string, () => void>();
  /** Close handles for the hosted session tails keyed by subscriber. */
  private readonly nativeTails = new Map<string, () => void>();
  /** One live-only tail for every owned control root, shared by this user's global subscribers. */
  private readonly globalNativeTails = new Map<string, { close(): void }>();
  private readonly globalTailOpenings = new Map<string, Promise<void>>();
  private readonly globalRefreshes = new Map<string, Promise<void>>();
  /**
   * One successful global root page for this facade's user, reused for one refresh window.
   * Subscribers refresh every `GLOBAL_NATIVE_REFRESH_INTERVAL_MS`, and the page spans the personal
   * index plus every accessible organization, so the fans-out read is shared instead of repeated
   * per subscriber. A failed read is not cached, so the next refresh retries it.
   */
  private globalRootPage: {
    userId: string;
    readAt: number;
    page: CloudAgentRootSessionsPage;
  } | null = null;

  private async readGlobalRootPage(
    userId: string
  ): Promise<{ page: CloudAgentRootSessionsPage; readAt: number } | null> {
    const now = Date.now();
    const cached = this.globalRootPage;
    if (
      cached !== null &&
      cached.userId === userId &&
      now - cached.readAt < GLOBAL_NATIVE_REFRESH_INTERVAL_MS
    ) {
      return { page: cached.page, readAt: cached.readAt };
    }
    const page = await listHostedRootSessions(this.env, undefined, {
      userId,
      // An unbound subscriber tails every root it can reach, as the retired reader did. Each
      // bound request stays scoped to its tenant.
      organizationId: undefined,
      limit: 100,
    });
    if (page === null) return null;
    this.globalRootPage = { userId, readAt: now, page };
    return { page, readAt: now };
  }

  async fetch(request: Request): Promise<Response> {
    const userId = request.headers.get(KILO_FACADE_USER_ID_HEADER);
    if (!userId) {
      return facadeError(401, 'UNAUTHENTICATED', 'Missing authenticated user context');
    }
    const authToken = request.headers.get(KILO_FACADE_AUTH_TOKEN_HEADER) ?? undefined;
    const tenant = request.headers.get(KILO_FACADE_TENANT_HEADER);

    return handleKiloFacadeRequest({
      request,
      env: this.env,
      ctx: this.ctx,
      userId,
      ...(tenant === null
        ? {}
        : { tenant: { organizationId: tenant === 'personal' ? null : tenant } }),
      authToken,
      deps: { globalEvents: this, reserveEventStream: () => this.reserveEventStream() },
    });
  }

  /** Counts a stream that is not a subscriber against the same per-user limit. */
  reserveEventStream(): (() => void) | null {
    if (this.atStreamLimit()) return null;
    const slot = Symbol('event stream');
    this.reservedStreams.add(slot);
    return () => void this.reservedStreams.delete(slot);
  }

  private atStreamLimit(): boolean {
    return this.subscribers.size + this.reservedStreams.size >= MAX_PUBLIC_SUBSCRIBERS;
  }

  openPublicGlobalEventStream(
    userId?: string,
    openNativeTail?: KiloFacadeNativeTailOpener
  ): Response {
    return this.openPublicEventStream(
      { kind: 'global' },
      undefined,
      userId,
      openNativeTail ?? defaultOpenNativeTail
    );
  }

  openPublicSessionEventStream(
    kiloSessionId: string,
    native?: { tail: NativeEventTail }
  ): Response {
    return this.openPublicEventStream({ kind: 'session', kiloSessionId }, native);
  }

  async publishCloudAgentExtensionEvent(input: {
    kiloUserId: string;
    cloudAgentSessionId: string;
    kiloSessionId: string;
    organizationId?: string;
    event: PublicCloudAgentExtensionEvent;
  }): Promise<void> {
    if (input.organizationId) {
      if (!this.env.SESSION_INGEST) return;
      const resolved = await sessionIngest(
        this.env,
        this.ctx
      ).resolveCloudAgentRootSessionForKiloSession({
        kiloUserId: input.kiloUserId,
        kiloSessionId: input.kiloSessionId,
      });
      if (resolved?.cloudAgentSessionId !== input.cloudAgentSessionId) return;
    }
    this.broadcastGlobalEvent(
      { directory: publicCloudAgentDirectory(input.kiloSessionId), payload: input.event },
      input.kiloSessionId
    );
  }

  private openPublicEventStream(
    scope: PublicSubscriber['scope'],
    native?: { tail: NativeEventTail },
    globalUserId?: string,
    openNativeTail?: KiloFacadeNativeTailOpener
  ): Response {
    if (this.atStreamLimit()) {
      native?.tail.close();
      return eventStreamLimitError();
    }
    const subscriberId = crypto.randomUUID();
    const publicConnectionEvent = () =>
      scope.kind === 'global'
        ? {
            directory: PUBLIC_VIRTUAL_SERVER_DIRECTORY,
            payload: createPublicEventPayload('server.connected'),
          }
        : createPublicEventPayload('server.connected');

    const stream = new ReadableStream<Uint8Array>(
      {
        start: controller => {
          const subscriber: PublicSubscriber = {
            controller,
            scope,
            heartbeat: setInterval(() => {
              if (globalUserId !== undefined) {
                const now = Date.now();
                const refreshedAt = subscriber.globalRefreshedAt;
                if (
                  refreshedAt === undefined ||
                  now - refreshedAt >= GLOBAL_NATIVE_REFRESH_INTERVAL_MS
                ) {
                  subscriber.globalRefreshedAt = now;
                  this.ctx.waitUntil(
                    this.refreshGlobalNativeTails(
                      subscriberId,
                      globalUserId,
                      openNativeTail ?? defaultOpenNativeTail
                    )
                  );
                }
              }
              if (this.nativeWaiters.has(subscriberId)) return;
              this.sendCommentToSubscriber(subscriberId, 'heartbeat');
            }, HEARTBEAT_INTERVAL_MS),
          };
          this.subscribers.set(subscriberId, subscriber);
          if (globalUserId === undefined) {
            this.sendToSubscriber(subscriberId, publicConnectionEvent());
          } else {
            subscriber.globalRefreshedAt = Date.now();
            this.ctx.waitUntil(
              this.refreshGlobalNativeTails(
                subscriberId,
                globalUserId,
                openNativeTail ?? defaultOpenNativeTail
              ).then(() => {
                this.sendToSubscriber(subscriberId, publicConnectionEvent());
              })
            );
          }
          if (native !== undefined && scope.kind === 'session') {
            this.ctx.waitUntil(this.runNativeTail(subscriberId, scope.kiloSessionId, native.tail));
          }
        },
        cancel: () => {
          this.removeSubscriber(subscriberId);
        },
        pull: () => {
          this.nativeWaiters.get(subscriberId)?.();
        },
      },
      { highWaterMark: MAX_PUBLIC_GLOBAL_EVENT_QUEUE_SIZE, size: () => 1 }
    );

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  /**
   * Runs the hosted session's `/event` tail for one SSE subscriber. The tail
   * writes the snapshot pages, the fence, then the live frames. A continuity
   * failure ends the response with `kilo.native.resnapshot`.
   */
  private async runNativeTail(
    subscriberId: string,
    kiloSessionId: string,
    tail: NativeEventTail
  ): Promise<void> {
    this.nativeTails.set(subscriberId, () => tail.close());
    const waitForCapacity = async (): Promise<boolean> => {
      for (;;) {
        const controller = this.subscribers.get(subscriberId)?.controller;
        if (controller === undefined) return false;
        if (controller.desiredSize === null || controller.desiredSize > 0) return true;
        await new Promise<void>(resolve => this.nativeWaiters.set(subscriberId, resolve));
        this.nativeWaiters.delete(subscriberId);
      }
    };
    const sink: NativeTailSink = {
      send: async event => {
        if (await waitForCapacity()) this.sendToSubscriber(subscriberId, event);
      },
      finish: reason => {
        this.endSubscriber(subscriberId, kiloSessionId, reason);
      },
    };
    try {
      await tail.run(sink);
    } catch {
      this.removeSubscriber(subscriberId);
    }
  }

  /**
   * Sends the final notice for a session tail. Only proven-lost continuity, or
   * a completed tail, closes the response; a `snapshot_*` notice is advisory and
   * the client re-attaches on its own, so the response stays open.
   */
  private endSubscriber(
    subscriberId: string,
    kiloSessionId: string,
    reason: NativeTailResnapshotReason | undefined
  ): void {
    const controller = this.subscribers.get(subscriberId)?.controller;
    if (controller === undefined) return;
    if (reason !== undefined) {
      try {
        controller.enqueue(
          encodeSseData({
            type: NATIVE_FACADE_RESNAPSHOT_EVENT,
            properties: {
              sessionID: kiloSessionId,
              directory: publicCloudAgentDirectory(kiloSessionId),
              reason,
            },
          })
        );
      } catch {
        // The response is already gone.
        this.removeSubscriber(subscriberId);
        return;
      }
    }
    if (reason !== undefined && reason !== 'continuity_unproven') return;
    try {
      controller.close();
    } catch {
      // Already closed.
    }
    this.removeSubscriber(subscriberId);
  }

  private sendFrameToSubscriber(subscriberId: string, frame: Uint8Array): void {
    const subscriber = this.subscribers.get(subscriberId);
    if (!subscriber) return;
    if (subscriber.controller.desiredSize !== null && subscriber.controller.desiredSize <= 0) {
      this.removeSubscriber(subscriberId);
      subscriber.controller.error(new Error(SLOW_SUBSCRIBER_ERROR));
      return;
    }
    try {
      subscriber.controller.enqueue(frame);
    } catch {
      this.removeSubscriber(subscriberId);
    }
  }

  private sendToSubscriber(subscriberId: string, event: unknown): void {
    this.sendFrameToSubscriber(subscriberId, encodeSseData(event));
  }

  private sendToGlobalSubscribers(event: unknown): void {
    const frame = encodeSseData(event);
    for (const [subscriberId, subscriber] of this.subscribers) {
      if (subscriber.scope.kind === 'global') this.sendFrameToSubscriber(subscriberId, frame);
    }
  }

  private hasGlobalSubscriber(): boolean {
    for (const subscriber of this.subscribers.values()) {
      if (subscriber.scope.kind === 'global') return true;
    }
    return false;
  }

  private sendCommentToSubscriber(subscriberId: string, comment: string): void {
    this.sendFrameToSubscriber(subscriberId, encodeSseComment(comment));
  }

  private broadcastGlobalEvent(event: KiloGlobalEventEnvelope, kiloSessionId: string): void {
    for (const [subscriberId, subscriber] of this.subscribers.entries()) {
      if (subscriber.scope.kind === 'global') {
        this.sendToSubscriber(subscriberId, event);
        continue;
      }
      if (subscriber.scope.kiloSessionId === kiloSessionId && event.payload) {
        this.sendToSubscriber(subscriberId, event.payload);
      }
    }
  }

  private removeSubscriber(subscriberId: string): void {
    const subscriber = this.subscribers.get(subscriberId);
    if (!subscriber) return;
    clearInterval(subscriber.heartbeat);
    this.subscribers.delete(subscriberId);
    this.nativeWaiters.get(subscriberId)?.();
    this.nativeWaiters.delete(subscriberId);
    this.nativeTails.get(subscriberId)?.();
    this.nativeTails.delete(subscriberId);
    this.globalRefreshes.delete(subscriberId);
    if (subscriber.scope.kind !== 'global' || this.hasGlobalSubscriber()) return;
    for (const tail of this.globalNativeTails.values()) tail.close();
    this.globalNativeTails.clear();
  }

  private refreshGlobalNativeTails(
    subscriberId: string,
    userId: string,
    openNativeTail: KiloFacadeNativeTailOpener
  ): Promise<void> {
    const pending = this.globalRefreshes.get(subscriberId);
    if (pending !== undefined) return pending;
    const refresh = this.openGlobalNativeTails(subscriberId, userId, openNativeTail)
      .catch(error => {
        logger.withFields({ error: String(error) }).error('Failed to list global native roots');
        this.sendToSubscriber(subscriberId, {
          directory: PUBLIC_VIRTUAL_SERVER_DIRECTORY,
          payload: {
            type: NATIVE_FACADE_RESNAPSHOT_EVENT,
            properties: { reason: 'continuity_unproven' },
          },
        });
      })
      .finally(() => this.globalRefreshes.delete(subscriberId));
    this.globalRefreshes.set(subscriberId, refresh);
    return refresh;
  }

  private async openGlobalNativeTails(
    subscriberId: string,
    userId: string,
    openNativeTail: KiloFacadeNativeTailOpener
  ): Promise<void> {
    if (!this.subscribers.has(subscriberId)) return;
    const read = await this.readGlobalRootPage(userId);
    // An unavailable list must not close a live tail: keep what the subscriber already has.
    if (read === null) return;
    // Schedule the next refresh from when this page was read, so a page served from the cache
    // does not stretch one refresh window into two for a newly connected subscriber.
    const subscriber = this.subscribers.get(subscriberId);
    if (subscriber !== undefined) subscriber.globalRefreshedAt = read.readAt;
    const roots = read.page.items;
    if (!this.subscribers.has(subscriberId)) return;
    const authorized = new Set(roots.map(root => root.kiloSessionId));
    for (const [kiloSessionId, tail] of this.globalNativeTails) {
      if (authorized.has(kiloSessionId)) continue;
      tail.close();
      this.globalNativeTails.delete(kiloSessionId);
    }
    // Open every new root concurrently so one hung root cannot delay the rest.
    await Promise.all(
      roots
        .filter(root => isControlSession(root.cloudAgentSessionId))
        .map(root => this.ensureGlobalNativeTail(root, userId, openNativeTail))
    );
  }

  /** Resolves once the root's shared tail is open or its open failed; one open runs at a time. */
  private ensureGlobalNativeTail(
    root: CloudAgentRootSessionsPage['items'][number],
    userId: string,
    openNativeTail: KiloFacadeNativeTailOpener
  ): Promise<void> {
    const { kiloSessionId, cloudAgentSessionId } = root;
    if (this.globalNativeTails.has(kiloSessionId)) return Promise.resolve();
    const pending = this.globalTailOpenings.get(kiloSessionId);
    if (pending !== undefined) return pending;
    const opening = (async () => {
      let opened: NativeTailOpenResult;
      try {
        opened = await openNativeTail({
          env: this.env,
          userId,
          cloudAgentSessionId,
          kiloSessionId,
          history: false,
        });
      } catch (error) {
        logger.withFields({ error: String(error) }).warn('Failed to open global native tail');
        return;
      }
      if (opened.kind !== 'open') return;
      if (!this.hasGlobalSubscriber()) {
        opened.tail.close();
        return;
      }
      this.runGlobalNativeTail(kiloSessionId, opened.tail);
    })().finally(() => this.globalTailOpenings.delete(kiloSessionId));
    this.globalTailOpenings.set(kiloSessionId, opening);
    return opening;
  }

  private runGlobalNativeTail(kiloSessionId: string, tail: NativeEventTail): void {
    const handle = { close: () => tail.close() };
    this.globalNativeTails.set(kiloSessionId, handle);
    const drop = () => {
      // A closed tail can finish after a new one took its place.
      if (this.globalNativeTails.get(kiloSessionId) !== handle) return;
      this.globalNativeTails.delete(kiloSessionId);
      tail.close();
    };
    const sink: NativeTailSink = {
      send: async event => {
        if (this.globalNativeTails.get(kiloSessionId) !== handle) return;
        this.sendToGlobalSubscribers({
          directory: publicCloudAgentDirectory(kiloSessionId),
          payload: event,
        });
      },
      finish: reason => {
        drop();
        if (reason === undefined) return;
        this.sendToGlobalSubscribers({
          directory: publicCloudAgentDirectory(kiloSessionId),
          payload: {
            type: NATIVE_FACADE_RESNAPSHOT_EVENT,
            properties: { sessionID: kiloSessionId, reason },
          },
        });
      },
    };
    this.ctx.waitUntil(tail.run(sink).catch(drop));
  }
}
