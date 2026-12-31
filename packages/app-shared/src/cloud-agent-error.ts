import { SANDBOX_UNREACHABLE_MESSAGE } from './cloud-agent';
import { REPOSITORY_CLONE_TIMEOUT_MESSAGE } from './code-review/action-required';

/**
 * The parts of a cloud-agent error that every caller (web tRPC client, mobile
 * app, internal REST fetchers) needs, read from whichever shape it arrived in.
 *
 * `@trpc/client@11.19.0` builds `TRPCClientError` with `data = shape.data`, so a
 * real error carries both bags with the same values. Plain error-like objects
 * and REST responses do not, which is why both are read rather than one.
 *
 * Precedence is `data` first, then `shape.data`, then `shape`: `data` is the
 * documented tRPC error payload, `shape` is the raw transport error, and only
 * `shape` carries the numeric JSON-RPC code. A code is the tRPC semantic string
 * (`CONFLICT`), never that number, so numeric `code` values are ignored.
 */
export type CloudAgentErrorFields = {
  /** The tRPC error code the server sent, when it sent a string one. */
  code?: string;
  /** The HTTP status the server reported alongside the code. */
  httpStatus?: number;
  /**
   * True when the value carries the server's own error envelope in any of its
   * three forms: a string code, an HTTP status, or the numeric JSON-RPC code.
   * That means the request reached the server and this was its answer, which is
   * a different question from what code it carries.
   */
  answeredByServer: boolean;
};

/**
 * The canonical HTTP status to tRPC error-code mapping shared by the Cloud
 * Agent Worker and the web client.
 */
export const CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHORIZED',
  402: 'PAYMENT_REQUIRED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_SUPPORTED',
  408: 'TIMEOUT',
  409: 'CONFLICT',
  412: 'PRECONDITION_FAILED',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'UNPROCESSABLE_CONTENT',
  429: 'TOO_MANY_REQUESTS',
  499: 'CLIENT_CLOSED_REQUEST',
  500: 'INTERNAL_SERVER_ERROR',
  501: 'NOT_IMPLEMENTED',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
} as const;

export type CloudAgentTrpcErrorCode =
  (typeof CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE)[keyof typeof CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE];

/**
 * The worker statuses that prove it refused a send before admitting it,
 * classified explicitly per status so a change to the shared map cannot leave
 * this classification stale.
 *
 * 408 TIMEOUT and 499 CLIENT_CLOSED_REQUEST say nothing about admission, and
 * neither does any server-side status, so they are false here along with every
 * status the map does not name.
 *
 * The residual error is deliberately one-sided: a refusal left out of this
 * classification leaves a 'linked' row the reaper never claims, while
 * releasing the rows of a turn the worker did admit lets the reaper delete
 * objects that turn still references.
 */
export const CLOUD_AGENT_HTTP_STATUS_IS_REFUSAL = {
  400: true,
  401: true,
  402: true,
  403: true,
  404: true,
  405: true,
  408: false,
  409: true,
  412: true,
  413: true,
  415: true,
  422: true,
  429: true,
  499: false,
  500: false,
  501: false,
  502: false,
  503: false,
  504: false,
} as const satisfies Record<keyof typeof CLOUD_AGENT_HTTP_STATUS_TO_TRPC_CODE, boolean>;

/** Whether a worker HTTP status proves it refused a send before admitting it. */
export function isCloudAgentRefusalStatus(status: number): boolean {
  return (
    (CLOUD_AGENT_HTTP_STATUS_IS_REFUSAL as Record<number, boolean | undefined>)[status] === true
  );
}

export const UNCONFIRMED_SESSION_REGISTRATION_MESSAGE =
  'Session registration could not be confirmed.';

/**
 * The organization subscription gate's sentence for a trial that passed its
 * enforcement window without a replacing entitlement. The mobile app maps this
 * exact text to the plan-refusal copy, and Cloud Agent automation returns it
 * when it refuses to start a run for the access-blocked organization.
 */
export const ORGANIZATION_TRIAL_EXPIRED_MESSAGE = 'Organization trial has expired.';

/**
 * The Worker's answer for a Cloud Agent session it could not authorize because the
 * secret that seals the runtime authorization could not be read from the secret store.
 * The read is retryable, so the Worker answers SERVICE_UNAVAILABLE and the caller may
 * send the prepare again. The message names no secret.
 */
export const SESSION_AUTHORIZATION_UNAVAILABLE_MESSAGE = 'Authentication unavailable';

/** Whether a Worker answer is the retryable authorization-unavailable prepare failure. */
export function isRetryableSessionAuthorizationUnavailable(
  code: string | undefined,
  message: string
): boolean {
  return code === 'SERVICE_UNAVAILABLE' && message === SESSION_AUTHORIZATION_UNAVAILABLE_MESSAGE;
}

/**
 * The worker's client error code for an Agent board or background activity read
 * whose wrapper socket stayed lost after the single replay. The read answers a
 * retryable 503, both readers retry with backoff, and the worker logs the loss
 * in Axiom. The web Sentry initializer drops that expected outcome; every other
 * worker failure keeps its report.
 */
export const WRAPPER_SOCKET_LOSS_ERROR_CODE = 'WRAPPER_SOCKET_LOSS';

/**
 * Canonical wrapper control-plane failure messages. The worker emits these,
 * and the terminal retry classifiers across web, mobile, and shared code read
 * them from this one list so a reconnectable wrapper failure is never
 * mistaken for a permanent terminal error.
 */
export const WRAPPER_NOT_CONNECTED = 'Wrapper is not connected';
export const WRAPPER_WRITE_FAILED = 'Wrapper socket write failed';
export const WRAPPER_DISCONNECTED = 'Wrapper disconnected';
export const WRAPPER_REQUEST_TIMED_OUT = 'Wrapper request timed out';

export const RETRYABLE_WRAPPER_MESSAGES = [
  WRAPPER_NOT_CONNECTED,
  WRAPPER_WRITE_FAILED,
  WRAPPER_DISCONNECTED,
  WRAPPER_REQUEST_TIMED_OUT,
] as const;

/**
 * The Worker's client error code for a retryable outage of Kilo's own AWS setup path.
 * Web retry classification and the Worker setup routes share this code.
 */
export const AWS_SETUP_UNAVAILABLE_CODE = 'byoc_aws_setup_unavailable';

/**
 * The Worker's client error code for a management call whose target is the
 * invoking workspace session. A workspace manages its direct children only, so
 * the Worker refuses its own session by design. The code separates that
 * expected refusal from a genuine cross-session target.
 */
export const CLOUD_AGENT_SELF_TARGET_ERROR_CODE = 'CLOUD_AGENT_SELF_TARGET';

export const UNCONFIRMED_INITIAL_ADMISSION_MESSAGE =
  'Initial session admission could not be confirmed';

export function isUnconfirmedInitialAdmission(code: string | undefined, message: string): boolean {
  return code === 'SERVICE_UNAVAILABLE' && message === UNCONFIRMED_INITIAL_ADMISSION_MESSAGE;
}

/**
 * The Worker's answer when a session message send and its single replay both
 * hit a confirmed platform failure. The message may already be queued, so the
 * caller sees a retryable refusal, not an internal error.
 */
export const UNCONFIRMED_MESSAGE_SEND_MESSAGE = 'Message delivery could not be confirmed';

export function isUnconfirmedMessageSend(code: string | undefined, message: string): boolean {
  return code === 'SERVICE_UNAVAILABLE' && message === UNCONFIRMED_MESSAGE_SEND_MESSAGE;
}

/**
 * The Worker's refusal for a session it keeps no runtime state for. A caller
 * that has already proved access from the database reads this as "not
 * registered yet", not as a permanent absence.
 */
export const WORKER_SESSION_NOT_FOUND_MESSAGE = 'Session not found';

export const SESSION_READ_UNAVAILABLE_MESSAGES = {
  getMetadata: 'Session metadata is temporarily unavailable',
  getSessionMetadataSummary: 'Session summary is temporarily unavailable',
  getSession: 'Session state is temporarily unavailable',
  getMessageResult: 'Message result is temporarily unavailable',
  getRuntimeAuthorizationStatus: 'Session runtime authorization is temporarily unavailable',
  getTurnResult: 'Turn result is temporarily unavailable',
  getPreparationAttempts: 'Preparation attempts are temporarily unavailable',
  getLatestPreparationAttempt: 'Latest preparation attempt is temporarily unavailable',
  /**
   * The artifacts reads are procedures, not Session DO reads: they read session
   * metadata but answer their own retryable copy. A session that exists in the
   * database and is not registered in its DO yet is not missing, so both the
   * list and the download answer this copy and the panel retries it.
   */
  workspaceArtifacts: 'Workspace artifacts are temporarily unavailable',
} as const;

export function sessionReadUnavailableMessage(error: unknown): string | undefined {
  if (!(error instanceof Error) || readCloudAgentErrorFields(error).code !== 'SERVICE_UNAVAILABLE')
    return undefined;
  const message = error.message;
  const messages: readonly string[] = Object.values(SESSION_READ_UNAVAILABLE_MESSAGES);
  return messages.includes(message) ? message : undefined;
}

type ErrorField = 'data' | 'shape' | 'code' | 'httpStatus';

/** One field of a value that may be any error shape; `unknown` when absent. */
function readField(source: unknown, key: ErrorField): unknown {
  if (typeof source !== 'object' || source === null) return undefined;
  return (source as Record<ErrorField, unknown>)[key];
}

function firstString(values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function firstFiniteNumber(values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

export function readCloudAgentErrorFields(error: unknown): CloudAgentErrorFields {
  const data = readField(error, 'data');
  const shape = readField(error, 'shape');
  const shapeData = readField(shape, 'data');

  const dataCode = readField(data, 'code');
  const shapeDataCode = readField(shapeData, 'code');
  const shapeCode = readField(shape, 'code');
  const dataHttpStatus = readField(data, 'httpStatus');
  const shapeDataHttpStatus = readField(shapeData, 'httpStatus');

  const code = firstString([dataCode, shapeDataCode, shapeCode]);
  const httpStatus = firstFiniteNumber([dataHttpStatus, shapeDataHttpStatus]);

  // `code` already folds the three string candidates, so the string half is that
  // one check. The numeric tests stay explicit: they accept the numeric JSON-RPC
  // `shape.code`, which is never returned as a code, and any numeric
  // `httpStatus`, including a non-finite one that `firstFiniteNumber` rejects.
  const answeredByServer =
    code !== undefined ||
    typeof shapeCode === 'number' ||
    typeof dataHttpStatus === 'number' ||
    typeof shapeDataHttpStatus === 'number';

  const fields: CloudAgentErrorFields = { answeredByServer };
  if (code !== undefined) fields.code = code;
  if (httpStatus !== undefined) fields.httpStatus = httpStatus;
  return fields;
}

/**
 * Whether an error is a permanent denial that retrying cannot resolve: a
 * forbidden, unauthenticated, or missing resource answer, by tRPC code or HTTP
 * status, in any of the envelopes `readCloudAgentErrorFields` reads.
 */
export function isTerminalCloudAgentAccessError(error: unknown): boolean {
  const { code, httpStatus } = readCloudAgentErrorFields(error);
  return (
    code === 'FORBIDDEN' ||
    code === 'UNAUTHORIZED' ||
    code === 'NOT_FOUND' ||
    httpStatus === 403 ||
    httpStatus === 404
  );
}

export const BYOK_INVALID_REQUEST_MESSAGE =
  'Your provider rejected the request. Check your provider account and settings.';

export const PREPARATION_CANCELLED_MESSAGE = 'Environment preparation was stopped';

export const SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE =
  'This session is missing a required credential upgrade. Start a new session to continue.';

/**
 * Canonical user-visible failure copy for every Cloud Agent failure code. The
 * server maps its failure-code union onto these values at compile time, and the
 * mobile reader consumes the same strings through
 * `CLOUD_AGENT_SAFE_FAILURE_MESSAGES`.
 */
export const CLOUD_AGENT_USER_FAILURE_MESSAGES = {
  sandbox_connect_failed: 'Could not connect to the sandbox',
  workspace_setup_failed: 'Workspace setup failed',
  kilo_server_failed: 'Kilo server failed to start',
  wrapper_start_failed: 'Agent wrapper failed to start',
  invalid_delivery_request: 'The message could not be delivered',
  session_metadata_missing: 'Session metadata is unavailable',
  model_missing: 'No model was selected',
  delivery_failure_unknown: 'The message could not be delivered',
  wrapper_disconnected: 'Agent wrapper disconnected',
  wrapper_no_output: 'Agent wrapper made no execution progress during the watchdog window',
  wrapper_ping_timeout: 'Agent wrapper stopped responding',
  wrapper_error_before_activity: 'Agent wrapper failed before processing the message',
  assistant_error: 'Assistant request failed',
  wrapper_error_after_activity: 'Agent wrapper failed while processing the message',
  missing_assistant_reply: 'No assistant reply was produced',
  payment_required: 'Assistant request failed: insufficient credits',
  admission_billing_unavailable:
    'Sandbox billing or capacity verification is unavailable. Try again shortly.',
  container_limit_reached:
    'Concurrent container limit reached. Stop an existing container before starting another.',
  compute_account_limit_reached:
    'The compute account reached its quota limit. Free unused resources or request a quota increase in the compute account, then try again.',
  account_blocked: 'This account is blocked.',
  user_interrupt: 'The message was interrupted by the user',
  container_shutdown: 'The agent container shut down',
  system_interrupt: 'The message was interrupted',
  unclassified: 'The message failed',
} as const;

const CLOUD_AGENT_MODEL_CATALOG_UNAVAILABLE_MESSAGE = 'The Kilo model catalog could not be loaded';

const CLOUD_AGENT_MODEL_CATALOG_DETAIL_SUFFIX_PATTERN =
  /^\((?:network error|unreadable response|HTTP error|HTTP \d{3})\)$/;

/**
 * Whether `message` is the canonical model-catalog failure copy: the bare
 * sentence or the bounded detail suffix `catalogLoadMessage` emits.
 */
export function isCloudAgentModelCatalogUnavailableMessage(message: string): boolean {
  if (message === CLOUD_AGENT_MODEL_CATALOG_UNAVAILABLE_MESSAGE) return true;
  const prefix = `${CLOUD_AGENT_MODEL_CATALOG_UNAVAILABLE_MESSAGE} `;
  return (
    message.startsWith(prefix) &&
    CLOUD_AGENT_MODEL_CATALOG_DETAIL_SUFFIX_PATTERN.test(message.slice(prefix.length))
  );
}

/** Canonical user-visible copy for every workspace failure subtype. */
export const CLOUD_AGENT_WORKSPACE_FAILURE_MESSAGES = {
  git_clone_timeout: REPOSITORY_CLONE_TIMEOUT_MESSAGE,
  git_checkout_timeout: 'Repository checkout timed out',
  commit_read_timeout: 'Reading the repository commit timed out',
  git_authentication_failed: 'Repository authentication failed',
  git_ip_allow_list_blocked:
    "GitHub refused the repository operation because the organization has an IP allow list and this container's address is not on it. Start the session on AWS compute, whose fixed egress address can be added to the allow list.",
  git_rate_limited: 'Repository request was rate limited',
  git_network_failed: 'Repository network request failed',
  git_remote_server_error: 'Repository server error',
  git_pack_corrupt: 'Repository data is corrupt',
  git_checkout_conflict: 'Repository checkout conflict',
  git_branch_missing: 'Requested repository branch was not found',
  base_branch_changed: 'Base branch changed while the workspace was starting',
  base_branch_missing: 'Base branch has not been pushed',
  base_branch_stale:
    'Base branch no longer contains this workspace’s recorded base; recreate the stacked workspace',
  sandbox_storage_full: 'Workspace setup failed: sandbox storage full',
  kilo_import_timeout: 'Session import timed out',
  kilo_import_failed: 'Session import failed',
  setup_command_timeout: 'Setup command timed out',
  setup_command_failed: 'Setup command failed',
  workspace_snapshot_start_failed: 'Workspace snapshot could not be restored',
  environment_snapshot_required: 'Sandbox could not start from the environment snapshot',
  workspace_setup_unknown: 'Workspace setup failed',
} as const;

/** Canonical user-visible copy for every assistant failure reason. */
export const CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES = {
  insufficient_credits: 'Assistant request failed: insufficient credits',
  rate_limited: 'Assistant request was rate limited',
  model_unavailable: 'Assistant request failed: model not found',
  provider_authentication: 'Assistant request was not authorized',
  provider_unavailable: 'Assistant service is unavailable',
  provider_disconnect: 'Assistant provider connection was lost',
  gateway_unavailable: 'Assistant gateway was temporarily unavailable',
  timeout: 'Assistant request timed out',
  invalid_request: 'Assistant request was invalid',
  context_limit: 'The model context limit was exceeded',
  output_limit: 'The model output limit was reached',
  content_filter: 'The model provider blocked the response under its content policy',
  structured_output: 'The model response did not match the required format',
  model_catalog_unavailable: CLOUD_AGENT_MODEL_CATALOG_UNAVAILABLE_MESSAGE,
  chatgpt_usage_limit: 'The ChatGPT usage limit was reached; check usage in ChatGPT settings',
  account_quota_exceeded: 'The usage limit for this account is reached. Try again later',
  organization_unavailable: 'The organization for this session is not available to this account',
  variant_unsupported: 'The selected model does not support the selected variant',
  unknown: 'Assistant request failed',
} as const;

/** Canonical user-visible copy for every control-plane failure reason. */
export const CLOUD_AGENT_CONTROL_REASON_MESSAGES = {
  runtime_artifact_unauthorized: 'Runtime download was not authorized',
  runtime_artifact_invalid: 'Runtime artifact verification failed',
  runtime_cli_probe_failed: 'Runtime CLI validation failed',
  runtime_supervisor_missing: 'Runtime supervisor is missing',
  runtime_startup_failed:
    'The sandbox runtime could not start after several attempts. Try again shortly.',
  environment_restore_failed:
    'Prepared environment restoration failed. Rebuild the environment and try again.',
  environment_restore_unavailable:
    'Prepared environment restoration was interrupted. Send a new message to retry. If the failure continues, contact Kilo.',
  preparation_timeout: 'Environment preparation timed out',
  preparation_cancelled: PREPARATION_CANCELLED_MESSAGE,
  workspace_setup_failed: 'Workspace setup failed',
  factory_authorization_unavailable: 'Factory workflow authorization could not be verified',
  credential_upgrade_required: SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE,
  repository_access_failed:
    'A workspace repository could not be accessed. Check that the integration covers every repository, then try again.',
  github_repository_access_denied:
    'The Kilo GitHub App cannot access this repository. Check the GitHub connection in Kilo, and check that the app can access this repository on GitHub. Then try again.',
  github_integration_mismatch:
    'This session can no longer use its original GitHub connection. Check that the Kilo GitHub App can access this repository on GitHub, or start a new session if you reconnected GitHub.',
  github_installation_token_rejected:
    'GitHub did not issue a repository credential. Try again shortly.',
  github_ip_allow_list:
    'The GitHub organization IP allow list blocks Kilo from getting a repository credential. Ask a GitHub organization administrator to review the allow list, then try again.',
  agent_unavailable: 'The agent became unavailable',
  billing_blocked: 'Sandbox billing requires additional credits',
  billing_unavailable:
    'Sandbox billing or capacity verification is unavailable. Try again shortly.',
  compute_admission_unavailable:
    'Sandbox compute eligibility could not be verified. Try again shortly.',
  container_limit_reached:
    'Container limit reached. Stop an existing container before starting another.',
  account_blocked: 'This account is blocked.',
  invalid_configuration: 'Sandbox configuration is invalid or unsupported',
  network_secret_configuration_invalid:
    'Network secret configuration is invalid. Check the variable names and allowed domains.',
  sandbox_create_failed: 'The sandbox could not be created',
  disk_recovery_pending:
    'The workspace disk is being released. Send a new message in a few minutes.',
  sandbox_unreachable: SANDBOX_UNREACHABLE_MESSAGE,
  connection_lost: 'The sandbox connection was lost',
  sandbox_lost: 'The sandbox was lost',
  agent_restarted: 'The agent restarted',
  sandbox_out_of_memory: 'The sandbox ran out of memory',
  agent_unresponsive: 'Kilo was not responding and was restarted',
  no_progress: 'The turn made no progress',
  no_outcome: 'The turn did not complete',
  completion_unconfirmed:
    'The assistant finished its reply, but session completion could not be confirmed. Send a new message to continue.',
  completion_quiet_drain:
    'The assistant finished its reply, but background work did not finish in time. Send a new message to continue.',
  prompt_failed: 'Prompt delivery failed',
  sandbox_stopped: 'The sandbox stopped while waiting for an answer',
  execution_limit: 'The turn exceeded its time limit',
  provider_lifetime_exhausted:
    'The sandbox reached its provider lifetime limit. Send a new message to start another sandbox.',
  provider_cleanup_required:
    'Sandbox launch status could not be recovered. Contact support to reconcile the allocation before starting another sandbox.',
  byoc_credential_missing: 'The compute connection is no longer available',
  byoc_aws_not_ready: 'AWS compute setup is not ready',
  byoc_aws_forbidden:
    'AWS rejected access to your compute account. Check the customer role and ExternalId.',
  byoc_aws_quota_exceeded:
    'The AWS account reached an EC2 quota limit (volumes, vCPU, instances, IP addresses or Spot capacity). Free unused resources or request a quota increase in the AWS account, then try again.',
  byoc_aws_stack_outdated:
    'The AWS stack needs an update before this sandbox can start. Update the existing CloudFormation stack, then try again.',
  byoc_aws_stack_unavailable:
    'The AWS stack is updating or could not be read. Try again in a few minutes.',
  byoc_aws_proxy_unavailable:
    'The AWS security proxy is unavailable. Try again. If it remains unavailable, contact Kilo.',
  byoc_aws_proxy_expired:
    'The AWS proxy certificate needs replacement. Contact Kilo to update the existing connection.',
  byoc_aws_scm_host_unsupported: 'AWS compute supports managed SCM on standard public hosts only.',
  byoc_aws_connection_changed:
    'The AWS proxy configuration changed. Contact Kilo to repair the existing connection.',
  byoc_vercel_not_ready: 'Vercel compute setup is not ready',
  byoc_vercel_forbidden: 'Vercel rejected access to your compute account',
  byoc_vercel_capacity: 'Vercel compute capacity is unavailable',
  byoc_vercel_snapshot_missing: 'The Vercel runtime snapshot is missing. Run setup again.',
  provider_identity_mismatch: 'Sandbox credential containment could not verify provider identity.',
  network_policy_failed:
    'The network allowlist could not be applied to the sandbox, so the sandbox did not start or was stopped.',
} as const;

/**
 * Every server-emitted safe failure sentence a client may pass through without
 * translation. `BYOK_INVALID_REQUEST_MESSAGE` is deliberately absent: it is
 * accepted only as an exact match so a provider suffix cannot masquerade as
 * safe copy.
 */
export const CLOUD_AGENT_SAFE_FAILURE_MESSAGES = [
  ...Object.values(CLOUD_AGENT_USER_FAILURE_MESSAGES),
  ...Object.values(CLOUD_AGENT_WORKSPACE_FAILURE_MESSAGES),
  ...Object.values(CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES),
  ...Object.values(CLOUD_AGENT_CONTROL_REASON_MESSAGES),
] as const;

/**
 * Canonical execution-stopped guidance the Worker persists as a session error.
 * The mobile reader matches these exact strings, including the retrying variant
 * built from canonical assistant retry copy, and never through a prefix match.
 */
export const CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES = {
  agent_unresponsive:
    'Execution stopped because Kilo was not responding and was restarted. You can continue in this chat.',
  agent_restarted: 'Execution stopped because the agent restarted. You can continue in this chat.',
  no_progress: 'Execution stopped because it made no progress. You can continue in this chat.',
  execution_limit:
    'Execution stopped because it reached its time limit. You can continue in this chat.',
} as const;

export function cloudAgentExecutionStoppedMessage(
  reason: keyof typeof CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES,
  safeRetryMessage?: string
): string {
  return safeRetryMessage === undefined
    ? CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES[reason]
    : `Execution stopped while the model request kept retrying: ${safeRetryMessage}. You can continue in this chat.`;
}

const CLOUD_AGENT_EXECUTION_RETRY_DETAILS: ReadonlySet<string> = new Set([
  ...Object.values(CLOUD_AGENT_ASSISTANT_FAILURE_MESSAGES),
  BYOK_INVALID_REQUEST_MESSAGE,
]);

const CLOUD_AGENT_EXECUTION_RETRY_PREFIX =
  'Execution stopped while the model request kept retrying: ';
const CLOUD_AGENT_EXECUTION_RETRY_SUFFIX = '. You can continue in this chat.';

/**
 * Whether `message` is one of the canonical execution-stopped sentences:
 * a fixed reason or the retrying variant with canonical assistant retry copy.
 */
export function isCloudAgentExecutionStoppedMessage(message: string): boolean {
  if (
    (Object.values(CLOUD_AGENT_EXECUTION_STOPPED_MESSAGES) as readonly string[]).includes(message)
  ) {
    return true;
  }
  if (
    !message.startsWith(CLOUD_AGENT_EXECUTION_RETRY_PREFIX) ||
    !message.endsWith(CLOUD_AGENT_EXECUTION_RETRY_SUFFIX)
  ) {
    return false;
  }
  const detail = message.slice(
    CLOUD_AGENT_EXECUTION_RETRY_PREFIX.length,
    message.length - CLOUD_AGENT_EXECUTION_RETRY_SUFFIX.length
  );
  return CLOUD_AGENT_EXECUTION_RETRY_DETAILS.has(detail);
}

const CLOUD_AGENT_MISSING_AGENT_MESSAGE_PATTERN =
  /^Agent "([a-z][a-z0-9-]{0,49})" was not found in the repository or profile$/;
const CLOUD_AGENT_BYOK_PREFIX = '[BYOK] ';

/** Canonical missing-agent sentence for a bounded agent slug. */
export function cloudAgentMissingAgentMessage(slug: string): string {
  return `Agent "${slug}" was not found in the repository or profile`;
}

/**
 * Whether `message` is the canonical missing-agent sentence, optionally with
 * the `[BYOK] ` prefix. Malformed slugs and trailing text are rejected.
 */
export function isCloudAgentMissingAgentMessage(message: string): boolean {
  const text = message.startsWith(CLOUD_AGENT_BYOK_PREFIX)
    ? message.slice(CLOUD_AGENT_BYOK_PREFIX.length)
    : message;
  return CLOUD_AGENT_MISSING_AGENT_MESSAGE_PATTERN.test(text);
}

export const WORKSPACE_STOP_RETRY_MESSAGE = 'Could not stop workspace preparation. Try Stop again.';

export function workspaceStopRetryMessage(error: unknown): string | undefined {
  if (
    error instanceof Error &&
    error.message === WORKSPACE_STOP_RETRY_MESSAGE &&
    readCloudAgentErrorFields(error).code === 'CONFLICT'
  ) {
    return error.message;
  }
  return undefined;
}
