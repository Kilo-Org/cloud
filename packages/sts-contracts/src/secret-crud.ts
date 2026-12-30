import { z } from 'zod';
import { RetryAfterSchema, SecretNameSchema } from './bundle';
import {
  APPROVER_STEP_UP_MAX_AGE_SECONDS,
  SECRET_CRUD_APPROVAL_ACTIONS,
  SECRET_CRUD_APPROVAL_NONCE_MAX_LENGTH,
  SECRET_CRUD_APPROVAL_NONCE_MIN_LENGTH,
  SECRET_CRUD_DECISIONS,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  SECRET_CRUD_VALUE_SHA256_PATTERN,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  WORKLOAD_NAME_PATTERN,
} from './service-names';

export {
  APPROVER_STEP_UP_MAX_AGE_SECONDS,
  SECRET_CRUD_DECISIONS,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  SECRET_CRUD_VALUE_SHA256_PATTERN,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
};

/** Fragment parameter keys of the UTS-origin secret-CRUD confirmation return to the admin page. */
export const SECRET_CRUD_CONFIRM_RETURN_PARAMS = {
  confirmCode: 'confirm_code',
  requestId: 'request_id',
  decision: 'decision',
} as const;

/**
 * Self-serve secret CRUD (Step 14 / IMP-18). Split custody:
 *
 * - `apps/web` (`/admin/secrets`) is a thin UI + BFF proxy. It holds no approval state.
 * - `services/sts` owns everything security-bearing: the production approval ledger lives in
 *   `SecretCrudDO` (a Durable Object, not App Postgres — a compromised web app holds full DML
 *   there and could otherwise forge approvals), every Infisical EU call runs in STS, and STS
 *   verifies two credentials on every route here: the scoped `web` STS service token
 *   (`Authorization`, audience `sts`, scope `sts:secret-crud`) and the staff member's own UTS
 *   access token (`X-Uts-Staff-Authorization`, same audience/scope, minted by the BFF from the
 *   staff browser session). Approvals additionally require the token's `sub` to sit on STS's
 *   configured super-admin allowlist with a fresh passkey `auth_time`.
 *
 * Production has NO value-read route by design: metadata, blind write and delete only. Value
 * reads exist only for the isolated `dev` Infisical environment.
 */

/** Header carrying the staff member's UTS access token (`Bearer <token>`). */
export const UTS_STAFF_AUTHORIZATION_HEADER = 'X-Uts-Staff-Authorization';
/** Opt-in header (`1`) asking STS to include `rejectedBySub` in secret-CRUD views; absent keeps legacy strict-object views. */
export const STS_SECRET_CRUD_INCLUDE_REJECTED_BY_HEADER = 'x-sts-secret-crud-include-rejected-by';
/**
 * Opt-in (`1`) asking STS to include `requesterSub`, `reasonCode` and `ticketRef` in a
 * secret-CRUD challenge view; absent keeps the legacy six-field view. The challenge lookup
 * travels over the broker RPC, so an RPC caller sends the equivalent `{ includeContext: true }`
 * option instead of this header; either way an older consumer never receives fields its
 * strict-object schema would reject.
 */
export const STS_SECRET_CRUD_CHALLENGE_CONTEXT_HEADER = 'x-sts-challenge-context';

const BASE = '/v1/internal/secret-crud';
export const STS_SECRET_CRUD_LIST_METADATA_PATH = `${BASE}/list-metadata`;
export const STS_SECRET_CRUD_VALIDATE_CREATE_PATH = `${BASE}/validate-create`;
export const STS_SECRET_CRUD_SUBMIT_REQUEST_PATH = `${BASE}/requests`;
export const STS_SECRET_CRUD_LIST_REQUESTS_PATH = `${BASE}/requests/list`;
export const STS_SECRET_CRUD_APPROVE_PATH = `${BASE}/requests/approve`;
export const STS_SECRET_CRUD_REJECT_PATH = `${BASE}/requests/reject`;
export const STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH = `${BASE}/requests/approval-challenge`;
export const STS_SECRET_CRUD_OPEN_SLOT_PATH = `${BASE}/requests/open-slot`;
export const STS_SECRET_CRUD_EXECUTE_WRITE_PATH = `${BASE}/execute-write`;
export const STS_SECRET_CRUD_EXECUTE_DELETE_PATH = `${BASE}/execute-delete`;
export const STS_SECRET_CRUD_DEV_LIST_PATH = `${BASE}/dev-list`;
export const STS_SECRET_CRUD_DEV_READ_PATH = `${BASE}/dev-read`;
export const STS_SECRET_CRUD_DEV_WRITE_PATH = `${BASE}/dev-write`;
export const STS_SECRET_CRUD_DEV_DELETE_PATH = `${BASE}/dev-delete`;
export const STS_SECRET_CRUD_DEV_EXPORT_PATH = `${BASE}/dev-export`;

export const SECRET_CRUD_PATHS = [
  STS_SECRET_CRUD_LIST_METADATA_PATH,
  STS_SECRET_CRUD_VALIDATE_CREATE_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
  STS_SECRET_CRUD_LIST_REQUESTS_PATH,
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_REJECT_PATH,
  STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
  STS_SECRET_CRUD_OPEN_SLOT_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_DEV_LIST_PATH,
  STS_SECRET_CRUD_DEV_READ_PATH,
  STS_SECRET_CRUD_DEV_WRITE_PATH,
  STS_SECRET_CRUD_DEV_DELETE_PATH,
  STS_SECRET_CRUD_DEV_EXPORT_PATH,
] as const;
export type SecretCrudPath = (typeof SECRET_CRUD_PATHS)[number];

/**
 * Shared timeout budgets for the secret-CRUD routes. Callers' allowances strictly exceed the
 * matching STS route deadlines so a mutation can finish settling before the caller aborts.
 */
export const SECRET_CRUD_ROUTE_TIMEOUT_MS = {
  default: 20_000,
  executeWrite: 25_000,
  executeDelete: 35_000,
  listMetadataDeadline: 15_000,
  executeWritePreMutation: 13_000,
  executeDeletePreMutation: 23_000,
} as const;

/**
 * STS stops waiting for one approval-ledger Durable Object RPC after this long; a wedged cached
 * stub rejects instead of hanging the Worker or stretching a delete gate past its budget.
 */
export const SECRET_CRUD_LEDGER_DEADLINE_MS = 5_000;

/** Bounded increasing backoff around settlement readback retries. */
export const SECRET_CRUD_SETTLE_RETRY_DELAYS_MS = [100, 250] as const;

/**
 * Reserved tail of each mutating route's budget for settling an applied mutation. Covers one
 * full ledger RPC timeout plus the bounded backoff and a retry/readback RPC, so an ambiguous
 * commit can still be resolved inside the route budget. Pre-mutation work and the Infisical
 * call are bounded by the route deadline minus this window.
 */
export const SECRET_CRUD_SETTLEMENT_RESERVE_MS =
  SECRET_CRUD_LEDGER_DEADLINE_MS * 2 + SECRET_CRUD_SETTLE_RETRY_DELAYS_MS[1];

/**
 * Whole-route STS deadlines derived from the pre-mutation budgets plus the settlement reserve.
 * Each stays strictly below the caller's matching allowance in `SECRET_CRUD_ROUTE_TIMEOUT_MS`.
 */
export const SECRET_CRUD_ROUTE_DEADLINE_MS = {
  executeWrite:
    SECRET_CRUD_ROUTE_TIMEOUT_MS.executeWritePreMutation + SECRET_CRUD_SETTLEMENT_RESERVE_MS,
  executeDelete:
    SECRET_CRUD_ROUTE_TIMEOUT_MS.executeDeletePreMutation + SECRET_CRUD_SETTLEMENT_RESERVE_MS,
  listMetadata: SECRET_CRUD_ROUTE_TIMEOUT_MS.listMetadataDeadline,
} as const;

/** Carries the largest secret value (32 KiB UTF-8) at JSON's worst 6x escape expansion, plus fields. */
export const SECRET_CRUD_MAX_BODY_BYTES = 256 * 1024;
export const SECRET_VALUE_MAX_BYTES = 32 * 1024;
/** A blind-write slot lives 8 hours from approval and is single-use. */
export const BLIND_WRITE_SLOT_TTL_MS = 8 * 60 * 60 * 1000;
/** A single-use approval challenge binds one approver to one request for five minutes. */
export const APPROVAL_CHALLENGE_TTL_MS = 5 * 60 * 1000;

/** A request still awaiting approval 72 hours after creation expires, freeing its per-key lock. */
export const PENDING_REQUEST_TTL_MS = 72 * 60 * 60 * 1000;
/** Most active (pending/approved/executing) requests one requester may hold at once. */
export const MAX_ACTIVE_REQUESTS_PER_REQUESTER = 5;

const utf8Encoder = new TextEncoder();
/** Secret values are bounded by UTF-8 byte length, not UTF-16 code units. */
export const SecretValueSchema = z
  .string()
  .min(1)
  .refine(value => utf8Encoder.encode(value).byteLength <= SECRET_VALUE_MAX_BYTES, {
    message: 'secret value exceeds the byte limit',
  });

export const SecretChangeOperationSchema = z.enum(['create', 'update', 'delete']);
export type SecretChangeOperation = z.infer<typeof SecretChangeOperationSchema>;

/** Structured reason codes only; free-form text never enters audit logs. */
export const SECRET_CHANGE_REASON_CODES = [
  'new_integration',
  'key_rotation',
  'incident_remediation',
  'decommission',
  'config_fix',
] as const;
export const SecretChangeReasonCodeSchema = z.enum(SECRET_CHANGE_REASON_CODES);
export type SecretChangeReasonCode = z.infer<typeof SecretChangeReasonCodeSchema>;

/** Structured ticket/PR reference, e.g. `KILO-123` or `PR#14250`; never free-form text. */
export const TicketRefSchema = z.string().regex(/^[A-Z0-9#/_-]{2,40}$/);

/** Secret key names are SCREAMING_SNAKE_CASE env names. */
export const SecretKeySchema = SecretNameSchema;

export const SHARED_SECRET_FOLDER_PATH = '/shared';

const SECRET_FOLDER_PATTERN = new RegExp(
  `^\\/(${SHARED_SECRET_FOLDER_PATH.slice(1)}|(workloads|ci)\\/${WORKLOAD_NAME_PATTERN.source.slice(1, -1)})$`
);

/** Canonical Infisical folders: `/workloads/<w>`, `/shared`, `/ci/<w>`. */
export const SecretFolderSchema = z.string().regex(SECRET_FOLDER_PATTERN);

export const MINTING_FOLDER_PATH = '/ci/minting';

/** Hard block: `/ci/minting` and everything below it is never reachable through secret CRUD. */
export function isMintingFolder(folder: string): boolean {
  return folder === MINTING_FOLDER_PATH || folder.startsWith(`${MINTING_FOLDER_PATH}/`);
}

/** The production request lifecycle, one discriminated union in `SecretCrudDO`. */
export const SECRET_CHANGE_REQUEST_STATUSES = [
  'pending_approvals',
  'approved_awaiting_write',
  'executing',
  'executed',
  'expired',
  'rejected',
  'failed',
] as const;
export const SecretChangeRequestStatusSchema = z.enum(SECRET_CHANGE_REQUEST_STATUSES);
export type SecretChangeRequestStatus = z.infer<typeof SecretChangeRequestStatusSchema>;
const ACTIVE_SECRET_CHANGE_REQUEST_STATUSES: ReadonlySet<SecretChangeRequestStatus> = new Set([
  'pending_approvals',
  'approved_awaiting_write',
  'executing',
]);
/** Lifecycle statuses that still occupy the active queue and per-key/per-requester caps. */
export const SECRET_CHANGE_REQUEST_ACTIVE_STATUSES = SECRET_CHANGE_REQUEST_STATUSES.filter(status =>
  ACTIVE_SECRET_CHANGE_REQUEST_STATUSES.has(status)
);
/** Whether a request status is still active (pending, awaiting write, or executing). */
export function isActiveSecretChangeRequestStatus(status: SecretChangeRequestStatus): boolean {
  return ACTIVE_SECRET_CHANGE_REQUEST_STATUSES.has(status);
}

/** One production change request as the BFF may see it: subjects and metadata, never a value. */
export const SecretChangeRequestViewSchema = z.strictObject({
  id: z.uuid(),
  operation: SecretChangeOperationSchema,
  folder: z.string(),
  key: z.string(),
  reasonCode: SecretChangeReasonCodeSchema,
  ticketRef: TicketRefSchema,
  requesterSub: z.string(),
  status: SecretChangeRequestStatusSchema,
  approver1Sub: z.string().nullable(),
  approver2Sub: z.string().nullable(),
  rejectedBySub: z.string().nullable().optional(),
  approvals: z.number().int().min(0).max(2),
  slotExpiresAt: z.string().nullable(),
  infisicalVersion: z.number().int().nonnegative().nullable(),
  failureCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SecretChangeRequestView = z.infer<typeof SecretChangeRequestViewSchema>;

export const SecretMetadataSchema = z.strictObject({
  folder: z.string(),
  key: z.string(),
  version: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
});
export type SecretMetadata = z.infer<typeof SecretMetadataSchema>;

const ProdTarget = {
  environment: z.literal('production'),
  folder: SecretFolderSchema,
  key: SecretKeySchema,
};
const DevTarget = {
  environment: z.literal('dev'),
  folder: SecretFolderSchema,
  key: SecretKeySchema,
};

export const SecretCrudListMetadataRequestSchema = z.strictObject({
  environment: z.literal('production'),
});
export const SecretCrudValidateCreateRequestSchema = z.strictObject({
  ...ProdTarget,
  operation: SecretChangeOperationSchema,
});
export const SecretCrudSubmitRequestSchema = z.strictObject({
  ...ProdTarget,
  operation: SecretChangeOperationSchema,
  reasonCode: SecretChangeReasonCodeSchema,
  ticketRef: TicketRefSchema,
});
export const SecretCrudListRequestsRequestSchema = z.strictObject({
  activeCursor: z.string().min(1).max(200).optional(),
});
export const SecretCrudApprovalChallengeRequestSchema = z.strictObject({
  requestId: z.uuid(),
  /** The decision the approver is about to confirm on the UTS origin; STS records it with the challenge. */
  decision: z.enum(SECRET_CRUD_DECISIONS),
});
export const SecretCrudApproveRequestSchema = z.strictObject({
  requestId: z.uuid(),
  approvalNonce: z
    .string()
    .min(SECRET_CRUD_APPROVAL_NONCE_MIN_LENGTH)
    .max(SECRET_CRUD_APPROVAL_NONCE_MAX_LENGTH),
});
export const SecretCrudRejectRequestSchema = z.strictObject({
  requestId: z.uuid(),
  approvalNonce: z
    .string()
    .min(SECRET_CRUD_APPROVAL_NONCE_MIN_LENGTH)
    .max(SECRET_CRUD_APPROVAL_NONCE_MAX_LENGTH),
});

/**
 * Signed `decision_binding` claim binding a staff token to one secret-CRUD approval decision or
 * one blind write. Shared by the UTS access-token profile and the STS staff verifier.
 */
export const SecretCrudDecisionBindingSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.enum(SECRET_CRUD_APPROVAL_ACTIONS),
    request_id: z.uuid(),
    nonce: z
      .string()
      .min(SECRET_CRUD_APPROVAL_NONCE_MIN_LENGTH)
      .max(SECRET_CRUD_APPROVAL_NONCE_MAX_LENGTH),
  }),
  z.strictObject({
    action: z.literal(SECRET_CRUD_EXECUTE_WRITE_ACTION),
    request_id: z.uuid(),
    value_sha256: z.string().regex(SECRET_CRUD_VALUE_SHA256_PATTERN),
  }),
]);
export type SecretCrudDecisionBinding = z.infer<typeof SecretCrudDecisionBindingSchema>;
export const SecretCrudOpenSlotRequestSchema = z.strictObject({ requestId: z.uuid() });
export const SecretCrudExecuteWriteRequestSchema = z.strictObject({
  requestId: z.uuid(),
  /** Optional for direct blind-write claim; older clients still open a slot and send its token. */
  slotToken: z.string().min(32).max(128).optional(),
  /** In-memory only: forwarded to Infisical, never stored or logged by either service. */
  value: SecretValueSchema,
  acknowledgeDuplicateOfShared: z.boolean(),
});
export const SecretCrudExecuteDeleteRequestSchema = z.strictObject({ requestId: z.uuid() });
export const SecretCrudDevListRequestSchema = z.strictObject({
  environment: z.literal('dev'),
});
export const SecretCrudDevReadRequestSchema = z.strictObject({ ...DevTarget });
export const SecretCrudDevWriteRequestSchema = z.strictObject({
  ...DevTarget,
  operation: z.enum(['create', 'update']),
  value: SecretValueSchema,
});
export const SecretCrudDevDeleteRequestSchema = z.strictObject({ ...DevTarget });
export const SecretCrudDevExportRequestSchema = z.strictObject({
  environment: z.literal('dev'),
  folder: SecretFolderSchema,
});

export type SecretCrudSubmitRequest = z.infer<typeof SecretCrudSubmitRequestSchema>;
export type SecretCrudExecuteWriteRequest = z.infer<typeof SecretCrudExecuteWriteRequestSchema>;
export type SecretCrudDevWriteRequest = z.infer<typeof SecretCrudDevWriteRequestSchema>;

/** Closed refusal reasons; a refusal never carries a secret value or free-form upstream text. */
export const SECRET_CRUD_REFUSAL_REASONS = [
  'minting_folder_blocked',
  'undeclared_in_production_policy',
  'folder_not_canonical_owner',
  'duplicate_of_shared',
  'still_referenced_in_policy',
  'imported_by_folder',
  'recent_reads_in_axiom',
  'axiom_unavailable',
  'invalid_reference_value',
  'incomplete_visibility',
  'not_found',
  'already_exists',
  'duplicate_pending_request',
  'self_approval',
  'duplicate_approver',
  'not_super_admin',
  'not_staff',
  'step_up_stale',
  'approval_challenge_invalid',
  'approval_replayed',
  'not_requester',
  'operation_mismatch',
  'already_executing',
  'reference_not_allowed',
  'historical_index_warming_up',
  'slot_expired',
  'slot_consumed',
  'slot_invalid',
  'request_not_pending',
  'request_not_awaiting_write',
  'scope_mismatch',
  'approver_revoked',
  'decision_binding_mismatch',
  'not_configured',
  'requester_limit_reached',
  'not_in_production',
] as const;
export type SecretCrudRefusalReason = (typeof SECRET_CRUD_REFUSAL_REASONS)[number];

export const SecretCrudResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    secrets: z.array(SecretMetadataSchema).optional(),
    requests: z.array(SecretChangeRequestViewSchema).optional(),
    request: SecretChangeRequestViewSchema.optional(),
    /** Dev reads only; never a production secret value. */
    value: z.string().optional(),
    /** Dev export rows for one folder; values exist only for the dev environment. */
    entries: z.array(z.strictObject({ key: z.string(), value: z.string() })).optional(),
    slotToken: z.string().optional(),
    approvalNonce: z.string().optional(),
    activeHasMore: z.boolean().optional(),
    activeCursor: z.string().nullable().optional(),
    version: z.number().int().nonnegative().optional(),
    duplicateOfShared: z.boolean().optional(),
    /** True when this approval fully approved the request. */
    fullyApproved: z.boolean().optional(),
  }),
  z.strictObject({
    status: z.literal('refused'),
    reason: z.enum(SECRET_CRUD_REFUSAL_REASONS),
    duplicateOfShared: z.boolean().optional(),
  }),
  z.strictObject({ status: z.literal('not_configured') }),
  z.strictObject({ status: z.literal('identity_rejected') }),
  z.strictObject({ status: z.literal('invalid_request') }),
  z.strictObject({
    status: z.literal('unavailable'),
    retryAfterSeconds: RetryAfterSchema,
  }),
]);
export type SecretCrudResult = z.infer<typeof SecretCrudResultSchema>;

export function secretCrudResultHttpStatus(
  result: SecretCrudResult
): 200 | 400 | 401 | 403 | 409 | 429 | 503 {
  switch (result.status) {
    case 'ok':
      return 200;
    case 'refused':
      if (result.reason === 'requester_limit_reached') return 429;
      if (result.reason === 'not_configured') return 503;
      if (result.reason === 'step_up_stale') return 401;
      // A wrong-scope token, mismatched decision binding or revoked approver is an
      // authorization refusal, not a conflicting ledger state.
      return result.reason === 'scope_mismatch' ||
        result.reason === 'approver_revoked' ||
        result.reason === 'decision_binding_mismatch'
        ? 403
        : 409;
    case 'invalid_request':
      return 400;
    case 'identity_rejected':
      return 401;
    case 'not_configured':
    case 'unavailable':
      return 503;
  }
}

/**
 * The UTS→STS broker lookup behind the UTS-origin confirmation page: UTS presents the
 * challenge nonce's SHA-256 hex and STS answers the canonical change straight from the
 * approval ledger, or null. The web BFF never supplies these fields.
 */
export const SecretCrudChallengeLookupRequestSchema = z.strictObject({
  requestId: z.uuid(),
  nonceHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type SecretCrudChallengeLookupRequest = z.infer<
  typeof SecretCrudChallengeLookupRequestSchema
>;
export const SecretCrudChallengeLookupResultSchema = z.nullable(
  z.strictObject({
    decision: z.enum(SECRET_CRUD_DECISIONS),
    operation: SecretChangeOperationSchema,
    environment: z.literal('production'),
    folder: SecretFolderSchema,
    key: SecretKeySchema,
    approverSub: z.string().min(1),
    // Opt-in only (`STS_SECRET_CRUD_CHALLENGE_CONTEXT_HEADER`): STS surfaces requester/reason/
    // ticket for the passkey confirmation page solely when the caller opts in, so a consumer
    // on the legacy strict-object schema never sees keys it would reject. Older producers omit
    // all three and the page renders unchanged.
    requesterSub: z.string().min(1).optional(),
    reasonCode: SecretChangeReasonCodeSchema.optional(),
    ticketRef: TicketRefSchema.optional(),
  })
);
export type SecretCrudChallengeLookupResult = z.infer<typeof SecretCrudChallengeLookupResultSchema>;
