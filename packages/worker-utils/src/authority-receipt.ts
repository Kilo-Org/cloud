import { sha256Hex } from './sha256';

/**
 * One `authority_receipt` line for every authority decision on a credential path: what was decided
 * (allowed, denied, error), for which operation and workload, and how long it took.
 *
 * The record is built from a fixed allowlist rather than spread from the caller, so a caller that
 * passes a token, a repository name or a client address by mistake cannot publish it. Every free
 * text field is checked against a shape; a value outside it is dropped. An installation id is
 * hashed, and a repository is named only by its immutable numeric id.
 */

export const AUTHORITY_RECEIPT_EVENT = 'authority_receipt';

const WORKLOAD = /^[a-z][a-z0-9_-]{0,63}$/;
const DETAIL = /^[a-z][a-z0-9_-]{0,63}$/;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_DURATION_MS = 86_400_000;
const HASH_HEX_LENGTH = 16;

export type AuthorityReceiptOutcome = 'allowed' | 'denied' | 'error';

/**
 * The authority operations this record may name. A value outside it is published as `unknown`
 * rather than echoed: an operation string is caller input, and a caller that passes a token or a
 * repository name by mistake must not get it published.
 */
const OPERATIONS: ReadonlySet<string> = new Set([
  'getTokenForRepo',
  'getTokenForRepositoryId',
  'authorizeCloudAgentGitHubRepo',
  'listHostedWorkspaceGitHubRepositories',
  'resolveHostedWorkspaceGitHubRepositories',
  'getCloudAgentAuthForRepo',
  'issueGitHubSessionCapability',
  'redeemGitHubSessionCapability',
  'getToken',
  'getRepositoryToken',
  'getTokenForIntegration',
  'getGitLabToken',
  'getBitbucketToken',
  'issueBitbucketSessionCapability',
  'redeemBitbucketSessionCapability',
  'issueGitLabSessionCapability',
  'redeemGitLabSessionCapability',
  'resolveRuntimeCredentialProxyGrant',
  'getRuntimeCredentialProxyFence',
]);

/** The fixed decision codes the credential paths emit; anything else is dropped. */
const DECISIONS: ReadonlySet<string> = new Set([
  'fence_returned',
  'fence_denied',
  'fence_error',
  'invalid_request',
  'grant_returned',
  'grant_denied',
  'resolution_error',
]);

export type AuthorityReceiptInput = {
  operation: string;
  outcome: AuthorityReceiptOutcome;
  /** The service that made the decision, such as `git-token-service`. */
  workload: string;
  /** How the caller reached the service: `worker-binding`, `rpc`, an HTTP route name. */
  caller?: string;
  /** Hashed before publication; never emitted raw. */
  installationId?: string;
  /** GitHub's immutable numeric repository id, which names no repository. */
  repositoryId?: number;
  /** The narrowest permission scope the decision applied, such as `repository`. */
  permissionScope?: string;
  /** An opaque session or sandbox identifier, which correlates other log lines. */
  sessionId?: string;
  sandboxId?: string;
  /** The grant or fence decision, such as `fence_returned` or `grant_denied`. */
  decision?: string;
  /** A fixed reason code, never a provider message or an error's text. */
  reason?: string;
  durationMs: number;
};

export type AuthorityReceiptRecord = {
  event: typeof AUTHORITY_RECEIPT_EVENT;
  operation: string;
  outcome: AuthorityReceiptOutcome;
  workload: string;
  durationMs: number;
  caller?: string;
  installationIdHash?: string;
  repositoryId?: number;
  permissionScope?: string;
  sessionId?: string;
  sandboxId?: string;
  decision?: string;
  reason?: string;
};

/** The allowlisted record for `input`, with every value shaped or dropped. */
export async function authorityReceipt(
  input: AuthorityReceiptInput
): Promise<AuthorityReceiptRecord> {
  const record: AuthorityReceiptRecord = {
    event: AUTHORITY_RECEIPT_EVENT,
    operation: allowed(input.operation, OPERATIONS) ?? 'unknown',
    outcome: allowedOutcome(input.outcome),
    workload: shape(input.workload, WORKLOAD) ?? 'unknown',
    durationMs: !Number.isFinite(input.durationMs)
      ? 0
      : Math.min(Math.max(Math.round(input.durationMs), 0), MAX_DURATION_MS),
  };
  const caller = shape(input.caller, DETAIL);
  if (caller !== undefined) record.caller = caller;
  const installationIdHash = await hashOpaque(input.installationId);
  if (installationIdHash !== undefined) record.installationIdHash = installationIdHash;
  if (isRepositoryId(input.repositoryId)) record.repositoryId = input.repositoryId;
  const permissionScope = shape(input.permissionScope, DETAIL);
  if (permissionScope !== undefined) record.permissionScope = permissionScope;
  const sessionId = shape(input.sessionId, OPAQUE_ID);
  if (sessionId !== undefined) record.sessionId = sessionId;
  const sandboxId = shape(input.sandboxId, OPAQUE_ID);
  if (sandboxId !== undefined) record.sandboxId = sandboxId;
  const decision = allowed(input.decision, DECISIONS);
  if (decision !== undefined) record.decision = decision;
  const reason = shape(input.reason, DETAIL);
  if (reason !== undefined) record.reason = reason;
  return record;
}

/**
 * One line as a receipt: `console.log` for allowed and denied, `console.error` for error. A
 * receipt never fails or delays the request it describes beyond building itself; a failure while
 * building it is dropped rather than surfacing on a credential path.
 */
export async function logAuthorityReceipt(input: AuthorityReceiptInput): Promise<void> {
  try {
    const record = await authorityReceipt(input);
    const line = JSON.stringify(record);
    if (record.outcome === 'error') console.error(line);
    else console.log(line);
  } catch {
    // A receipt is observability, never a request outcome.
  }
}

/** A runtime string is checked before `RegExp.test`, which would coerce an array to text. */
function shape(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

function allowed(value: unknown, allowedValues: ReadonlySet<string>): string | undefined {
  return typeof value === 'string' && allowedValues.has(value) ? value : undefined;
}

function allowedOutcome(value: unknown): AuthorityReceiptOutcome {
  return value === 'allowed' || value === 'denied' || value === 'error' ? value : 'error';
}

function isRepositoryId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

async function hashOpaque(value: unknown): Promise<string | undefined> {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128) return undefined;
  return (await sha256Hex(value)).slice(0, HASH_HEX_LENGTH);
}
