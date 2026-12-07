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

const OPERATION = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const WORKLOAD = /^[a-z][a-z0-9_-]{0,63}$/;
const DETAIL = /^[a-z][a-z0-9_-]{0,63}$/;
const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_DURATION_MS = 86_400_000;
const HASH_HEX_LENGTH = 16;

export type AuthorityReceiptOutcome = 'allowed' | 'denied' | 'error';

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
    operation: shape(input.operation, OPERATION) ?? 'unknown',
    outcome: input.outcome,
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
  const decision = shape(input.decision, DETAIL);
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

function shape(value: string | undefined, pattern: RegExp): string | undefined {
  return value !== undefined && pattern.test(value) ? value : undefined;
}

function isRepositoryId(value: number | undefined): value is number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0;
}

async function hashOpaque(value: string | undefined): Promise<string | undefined> {
  if (value === undefined || value.length === 0 || value.length > 128) return undefined;
  return (await sha256Hex(value)).slice(0, HASH_HEX_LENGTH);
}
