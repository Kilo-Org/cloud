import {
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
  STS_SECRET_CRUD_APPROVE,
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_DEV_DELETE_PATH,
  STS_SECRET_CRUD_DEV_EXPORT_PATH,
  STS_SECRET_CRUD_DEV_LIST_PATH,
  STS_SECRET_CRUD_DEV_READ_PATH,
  STS_SECRET_CRUD_DEV_WRITE_PATH,
  STS_SECRET_CRUD_EXECUTE_DELETE_PATH,
  STS_SECRET_CRUD_EXECUTE_WRITE_PATH,
  STS_SECRET_CRUD_LIST_METADATA_PATH,
  STS_SECRET_CRUD_LIST_REQUESTS_PATH,
  STS_SECRET_CRUD_OPEN_SLOT_PATH,
  STS_SECRET_CRUD_REJECT_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
  STS_SECRET_CRUD_VALIDATE_CREATE_PATH,
  SecretCrudApprovalChallengeRequestSchema,
  SecretCrudApproveRequestSchema,
  SecretCrudDevDeleteRequestSchema,
  SecretCrudDevExportRequestSchema,
  SecretCrudDevListRequestSchema,
  SecretCrudDevReadRequestSchema,
  SecretCrudDevWriteRequestSchema,
  SecretCrudExecuteDeleteRequestSchema,
  SecretCrudExecuteWriteRequestSchema,
  SecretCrudListMetadataRequestSchema,
  SecretCrudListRequestsRequestSchema,
  SecretCrudOpenSlotRequestSchema,
  SecretCrudRejectRequestSchema,
  SecretCrudSubmitRequestSchema,
  SecretCrudValidateCreateRequestSchema,
  isMintingFolder,
  type SecretChangeRequestView,
  type SecretCrudPath,
  type SecretCrudRefusalReason,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import type { SecretCrudDO } from '../dos/SecretCrudDO';
import type { ManagerConfig } from '../env';
import type { InfisicalClient } from '../infisical/client';
import type { Policy } from '../policy/schema';
import { checkAxiomZeroReads, DELETE_EVIDENCE_WINDOW_HOURS } from './axiom';
import {
  checkProductionValue,
  checkProductionWriteTarget,
  checkZeroPolicyRefs,
  duplicateOfShared,
  gateForOperation,
  readerWorkloads,
  sha256Hex,
  valueReferencesSecret,
} from './gates';
import { approverRefusal, type StaffIdentity } from './staff-token';
import { toView } from './state';
import type { SecretCrudAuditRecord } from '../audit/events';

/**
 * Every secret-CRUD route's business logic (Step 14). The HTTP layer has already verified the
 * scoped `web` STS token and the staff member's UTS token; `staff.sub` here is cryptographic,
 * never BFF-asserted, and staff entitlement is re-checked against STS's own allowlist before
 * anything else. All Infisical calls and the approval ledger live on this side of the
 * boundary. No production value read exists in this file.
 */

export type SecretCrudLedger = Pick<
  DurableObjectStub<SecretCrudDO>,
  | 'submit'
  | 'list'
  | 'issueChallenge'
  | 'approve'
  | 'reject'
  | 'openSlot'
  | 'consumeSlot'
  | 'claimDelete'
  | 'releaseDeleteClaim'
  | 'releaseExecution'
  | 'target'
  | 'markExecuted'
  | 'markFailed'
  | 'recordAudit'
  | 'authorizeDev'
>;

export type SecretCrudDeps = {
  /** The CRUD manager identity config, or null when not provisioned (all routes 503). */
  crud: ManagerConfig | null;
  client: Pick<
    InfisicalClient,
    | 'scanForDelete'
    | 'readFolderForCrud'
    | 'listMetadataForCrud'
    | 'writeSecretForCrud'
    | 'deleteSecretForCrud'
  > | null;
  ledger: SecretCrudLedger;
  /**
   * A newly created ledger stub for settlement retries after a transport failure: Cloudflare
   * advises recreating a Durable Object stub once an RPC throws, because the cached stub may
   * keep failing. Omitted: the original ledger is reused.
   */
  freshLedger?: () => SecretCrudDeps['ledger'];
  /**
   * The local STS delivery tail for one workload's BundleDO audit stream: deliveries
   * naming the key among rows Axiom may not hold yet. Null refuses the delete.
   */
  deliveryTail: (
    workload: string,
    key: string,
    sinceMs: number,
    ownFolderOnly: boolean
  ) => Promise<{
    deliveriesNamingKey: number;
    unrelayed: number;
    unrelayedCount: number;
    scannedAll: boolean;
    producerHighSeq: number;
    producerLastEventAt: number | null;
    scannedFromSeq: number;
    scannedMaxSeq: number;
  } | null>;
  /**
   * Every workload this deployment has ever filled a bundle for (the refresher's
   * historical index) and when that index started, so a `/shared` delete also proves the
   * tails of workloads whose policies were removed — but only once the index has covered
   * a full local-tail window. Null refuses the delete.
   */
  knownWorkloads: () => Promise<{ workloads: string[]; indexedSinceMs: number } | null>;
  policies: readonly Policy[];
  superAdmins: readonly string[];
  /** Staff allowlist (`SECRET_CRUD_STAFF`); super-admins are staff too. Fail closed when empty. */
  staff: readonly string[];
  axiomToken: string | null;
  axiomEdgeUrl: string;
  axiomAuditDataset?: string | null;
  axiomRelayScript?: string | null;
  /** This STS deployment's environment, for the audit-stream watermark's producer source. */
  stsEnvironment: string;
  /** Opt-in from the HTTP header: include `rejectedBySub` in list/reject views. Absent keeps legacy views. */
  includeRejectedBy?: boolean;
  now?: () => number;
};

const DEV_ENVIRONMENT_SLUG = 'dev';
/**
 * The whole delete gate's budget — scan, Axiom, every local tail and the final DELETE —
 * inside the BFF's 35 s delete-route allowance.
 */
const DELETE_GATE_DEADLINE_MS = 28_000;
/** BundleDO tails are proven in bounded parallel waves, never one unbounded serial walk. */
const DELETE_TAIL_CONCURRENCY = 8;
/**
 * How far back the local BundleDO tail reaches regardless of Axiom's watermark: queue
 * acceptance is not Axiom ingestion, so relayed rows inside this window are re-scanned
 * locally instead of trusting that Axiom already holds them. The historical workload
 * index must have covered at least this window before a `/shared` delete trusts it.
 */
const LOCAL_DELIVERY_TAIL_WINDOW_MS = 24 * 60 * 60 * 1000;
const DELETE_EVIDENCE_WINDOW_MS = DELETE_EVIDENCE_WINDOW_HOURS * 60 * 60 * 1000;
const ISOLATE_DRAIN_MARGIN_MS = 60 * 60 * 1000;
const UNAVAILABLE: SecretCrudResult = { status: 'unavailable', retryAfterSeconds: 30 };
const INVALID: SecretCrudResult = { status: 'invalid_request' };

/** Settlement attempts for the `executed` transition; only the ledger RPC is ever retried. */
const SETTLE_ATTEMPTS = 3;

/**
 * Commits the `executed` transition of a claim the Worker already made. A lost reply is not a
 * failure: the object may have committed `executed` before its reply was dropped, so the row
 * is re-read and a terminal execution answers ok. A row still `executing` means the commit did
 * not land, so the ledger RPC — never Infisical, whose write already happened — is attempted
 * again, up to a bounded count. Never calls `markFailed`, which would overwrite the executed
 * state — a row still not executed answers unavailable instead.
 */
async function settleExecuted(
  deps: SecretCrudDeps,
  params: { requestId: string; requesterSub: string; infisicalVersion: number | null; now: number }
): Promise<
  | { kind: 'executed'; request: SecretChangeRequestView }
  | { kind: 'refused'; reason: SecretCrudRefusalReason }
  | { kind: 'unavailable' }
> {
  const freshLedger = deps.freshLedger ?? (() => deps.ledger);
  let ledger = deps.ledger;
  for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
    try {
      const done = await ledger.markExecuted(params);
      return done.ok
        ? { kind: 'executed', request: done.request }
        : { kind: 'refused', reason: done.reason };
    } catch {
      // Recreate the stub after a transport exception: the cached one may keep failing.
      ledger = freshLedger();
      const row = await ledger
        .target({ requestId: params.requestId, staffSub: params.requesterSub, now: params.now })
        .catch(() => null);
      if (row === null || 'reason' in row) return { kind: 'unavailable' };
      if (row.status === 'executed') return { kind: 'executed', request: toView(row) };
      // Only `executing` is retryable: another status means this claim cannot be moved to
      // `executed` by repeating the RPC.
      if (row.status !== 'executing') return { kind: 'unavailable' };
    }
  }
  return { kind: 'unavailable' };
}

/**
 * Races `promise` against the delete gate's shared deadline: an RPC that would outlast
 * the budget rejects instead, so no single hop can stretch the gate past 28 s. The
 * underlying call may still settle later; its result is discarded.
 */
async function withDeadline<T>(
  promise: PromiseLike<T>,
  deadlineMs: number,
  now: () => number
): Promise<T> {
  const remainingMs = deadlineMs - now();
  if (remainingMs <= 0) throw new Error('delete gate deadline exceeded');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('delete gate deadline exceeded')), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function refused(reason: SecretCrudRefusalReason): SecretCrudResult {
  // The ledger's emergency-disable refusal is the deployment-level not_configured answer.
  if (reason === 'not_configured') return { status: 'not_configured' };
  return { status: 'refused', reason };
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

/** The audit name a denied record gives the route it refused. */
const ATTEMPTED_ACTIONS: Record<SecretCrudPath, string> = {
  [STS_SECRET_CRUD_LIST_METADATA_PATH]: 'list_metadata',
  [STS_SECRET_CRUD_VALIDATE_CREATE_PATH]: 'validate_create',
  [STS_SECRET_CRUD_SUBMIT_REQUEST_PATH]: 'submit_request',
  [STS_SECRET_CRUD_LIST_REQUESTS_PATH]: 'list_requests',
  [STS_SECRET_CRUD_APPROVE_PATH]: 'approve',
  [STS_SECRET_CRUD_REJECT_PATH]: 'reject',
  [STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH]: 'approval_challenge',
  [STS_SECRET_CRUD_OPEN_SLOT_PATH]: 'open_slot',
  [STS_SECRET_CRUD_EXECUTE_WRITE_PATH]: 'execute_write',
  [STS_SECRET_CRUD_EXECUTE_DELETE_PATH]: 'execute_delete',
  [STS_SECRET_CRUD_DEV_LIST_PATH]: 'dev_list',
  [STS_SECRET_CRUD_DEV_READ_PATH]: 'dev_read',
  [STS_SECRET_CRUD_DEV_WRITE_PATH]: 'dev_write',
  [STS_SECRET_CRUD_DEV_DELETE_PATH]: 'dev_delete',
  [STS_SECRET_CRUD_DEV_EXPORT_PATH]: 'dev_export',
};

/** The audit action name a refusal of `path` records (shared with the HTTP boundary). */
export function secretCrudAttemptedAction(path: SecretCrudPath): string {
  return ATTEMPTED_ACTIONS[path];
}

/** The Infisical environment a route targets: dev routes audit as `dev`, the rest production. */
export function secretCrudTargetEnvironment(path: SecretCrudPath): 'dev' | 'production' {
  return path === STS_SECRET_CRUD_DEV_LIST_PATH ||
    path === STS_SECRET_CRUD_DEV_READ_PATH ||
    path === STS_SECRET_CRUD_DEV_WRITE_PATH ||
    path === STS_SECRET_CRUD_DEV_DELETE_PATH ||
    path === STS_SECRET_CRUD_DEV_EXPORT_PATH
    ? 'dev'
    : 'production';
}

/** Dev and metadata routes audit every outcome here; production transitions audit in the DO. */
const SERVE_AUDITED_ACTIONS = new Map<SecretCrudPath, SecretCrudAuditRecord['action']>([
  [STS_SECRET_CRUD_DEV_READ_PATH, 'dev_read'],
  [STS_SECRET_CRUD_DEV_EXPORT_PATH, 'dev_export'],
  [STS_SECRET_CRUD_DEV_WRITE_PATH, 'dev_write'],
  [STS_SECRET_CRUD_DEV_DELETE_PATH, 'dev_delete'],
  [STS_SECRET_CRUD_DEV_LIST_PATH, 'dev_list'],
  [STS_SECRET_CRUD_LIST_METADATA_PATH, 'metadata_listed'],
]);

/** One allowlisted string field of a schema-validated body; secret values are never read here. */
function bodyField(body: unknown, name: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : undefined;
}

/**
 * The route's own schema applied to `body` for audit metadata: only a body the route
 * itself accepts may name folders, keys, request ids or ticket refs into the audit
 * stream. A malformed body yields null, so its refusal record carries the actor, the
 * attempted action and `invalid_request` alone — never an echo of unvalidated input.
 */
function validatedBody(path: SecretCrudPath, body: unknown): unknown {
  const parsed = ((): { success: boolean; data?: unknown } => {
    switch (path) {
      case STS_SECRET_CRUD_LIST_METADATA_PATH:
        return SecretCrudListMetadataRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_VALIDATE_CREATE_PATH:
        return SecretCrudValidateCreateRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_SUBMIT_REQUEST_PATH:
        return SecretCrudSubmitRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_LIST_REQUESTS_PATH:
        return SecretCrudListRequestsRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH:
        return SecretCrudApprovalChallengeRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_APPROVE_PATH:
        return SecretCrudApproveRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_REJECT_PATH:
        return SecretCrudRejectRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_OPEN_SLOT_PATH:
        return SecretCrudOpenSlotRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_EXECUTE_WRITE_PATH:
        return SecretCrudExecuteWriteRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_EXECUTE_DELETE_PATH:
        return SecretCrudExecuteDeleteRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_DEV_LIST_PATH:
        return SecretCrudDevListRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_DEV_READ_PATH:
        return SecretCrudDevReadRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_DEV_WRITE_PATH:
        return SecretCrudDevWriteRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_DEV_DELETE_PATH:
        return SecretCrudDevDeleteRequestSchema.safeParse(body);
      case STS_SECRET_CRUD_DEV_EXPORT_PATH:
        return SecretCrudDevExportRequestSchema.safeParse(body);
    }
  })();
  return parsed.success ? parsed.data : null;
}

type ServeAuditContext = { devAttempted: boolean; ledger: SecretCrudLedger };

/**
 * The Worker-side half of the tamper-evident stream: every dev operation and metadata
 * listing, and every refusal this layer or the ledger produced, lands in SecretCrudDO's
 * AUDIT_QUEUE stream under the cryptographic staff subject. Production transitions the
 * ledger commits are audited inside the object with the state change itself, so an ok
 * production result is never double-counted here. A record the object refuses to store
 * fails the call closed: no dev value leaves and no refusal answers unaudited.
 */
async function auditServeOutcome(
  path: SecretCrudPath,
  body: unknown,
  staff: StaffIdentity,
  deps: SecretCrudDeps,
  result: SecretCrudResult,
  auditCtx: ServeAuditContext
): Promise<void | { reason: 'not_configured' | 'not_staff' }> {
  // When this Worker isolate itself is unconfigured, no ledger audit is expected; when a
  // stale isolate reached a frozen ledger and the ledger returned `not_configured`, audit
  // the refusal so the freeze leaves a durable denial trail.
  if (result.status === 'not_configured' && (deps.crud === null || deps.client === null)) return;
  const auditedAction = SERVE_AUDITED_ACTIONS.get(path);
  const authorizationDenied =
    result.status === 'not_configured' ||
    (result.status === 'refused' && result.reason === 'not_staff');
  // A dev mutation that was attempted settles as its failure action, not a plain denied.
  const failedAction =
    auditCtx.devAttempted && result.status !== 'ok' && !authorizationDenied
      ? path === STS_SECRET_CRUD_DEV_WRITE_PATH
        ? 'dev_write_failed'
        : path === STS_SECRET_CRUD_DEV_DELETE_PATH
          ? 'dev_delete_failed'
          : undefined
      : undefined;
  const base: SecretCrudAuditRecord = {
    action: failedAction ?? auditedAction ?? 'denied',
    actorSub: staff.sub,
    outcome:
      result.status === 'ok'
        ? 'success'
        : failedAction !== undefined
          ? 'failure'
          : result.status === 'refused' || result.status === 'not_configured'
            ? 'denied'
            : 'failure',
    attemptedAction: ATTEMPTED_ACTIONS[path],
    targetEnvironment: secretCrudTargetEnvironment(path),
  };
  const validated = validatedBody(path, body);
  const pick = (
    name: 'requestId' | 'folder' | 'key' | 'operation' | 'reasonCode' | 'ticketRef'
  ) => {
    const value = bodyField(validated, name);
    if (value !== undefined) base[name] = value;
  };
  pick('requestId');
  pick('folder');
  pick('key');
  pick('operation');
  pick('reasonCode');
  pick('ticketRef');
  if (result.status === 'ok' && result.request !== undefined) {
    base.requestId = result.request.id;
    base.folder = result.request.folder;
    base.key = result.request.key;
    base.operation = result.request.operation;
    base.reasonCode = result.request.reasonCode;
    base.ticketRef = result.request.ticketRef;
    base.status = result.request.status;
  }
  if (auditedAction === undefined) {
    // Production routes: only refusals (and malformed calls) audit at this layer.
    if (
      result.status !== 'refused' &&
      result.status !== 'invalid_request' &&
      result.status !== 'not_configured'
    ) {
      return;
    }
    base.refusalReason = result.status === 'refused' ? result.reason : result.status;
    if (base.requestId !== undefined && base.folder === undefined) {
      const target = await auditCtx.ledger.target({
        requestId: base.requestId,
        staffSub: staff.sub,
        now: (deps.now ?? Date.now)(),
      });
      if (target !== null && !('reason' in target)) {
        base.folder = target.folder;
        base.key = target.key;
        base.operation = target.operation;
        base.reasonCode = target.reasonCode;
        base.ticketRef = target.ticketRef;
        base.status = target.status;
      }
    }
  } else if (result.status === 'refused') {
    base.refusalReason = result.reason;
  } else if (result.status !== 'ok') {
    base.refusalReason = result.status;
  }
  return auditCtx.ledger.recordAudit(base, true);
}

export async function serveSecretCrud(
  path: SecretCrudPath,
  body: unknown,
  staff: StaffIdentity,
  deps: SecretCrudDeps
): Promise<SecretCrudResult> {
  const auditCtx: ServeAuditContext = { devAttempted: false, ledger: deps.ledger };
  const result = await serveSecretCrudRoutes(path, body, staff, deps, auditCtx);
  const auditRefusal = await auditServeOutcome(path, body, staff, deps, result, auditCtx);
  if (auditRefusal === undefined) return result;
  const denied = refused(auditRefusal.reason);
  await auditServeOutcome(path, body, staff, deps, denied, auditCtx);
  return denied;
}

async function serveSecretCrudRoutes(
  path: SecretCrudPath,
  body: unknown,
  staff: StaffIdentity,
  deps: SecretCrudDeps,
  auditCtx: ServeAuditContext
): Promise<SecretCrudResult> {
  if (deps.crud === null || deps.client === null) return { status: 'not_configured' };
  // Entitlement rests on STS's own allowlists, never on the caller's staff admission: an
  // ordinary customer UTS session must fail here even through a compromised BFF.
  if (!deps.staff.includes(staff.sub) && !deps.superAdmins.includes(staff.sub)) {
    return refused('not_staff');
  }
  // Exact scope per route, before anything reads the body or calls Infisical: only the
  // decision routes accept the step-up approve scope, and it must carry its decision
  // binding; every other route accepts the base staff scope without one. A spent or
  // unspent approve token can never reach a plain CRUD route.
  const deciding = path === STS_SECRET_CRUD_APPROVE_PATH || path === STS_SECRET_CRUD_REJECT_PATH;
  if (
    deciding
      ? staff.scope !== STS_SECRET_CRUD_APPROVE.scope
      : staff.scope !== STS_SECRET_CRUD.scope || staff.decisionBinding !== undefined
  ) {
    return refused('scope_mismatch');
  }
  const now = deps.now ?? Date.now;
  const prodSlug = deps.crud.environmentSlug;
  const client = deps.client;

  switch (path) {
    case STS_SECRET_CRUD_LIST_METADATA_PATH: {
      if (!SecretCrudListMetadataRequestSchema.safeParse(body).success) return INVALID;
      const auth = await deps.ledger.authorizeDev({ staffSub: staff.sub });
      if (!auth.ok) return refused(auth.reason);
      const read = await client.listMetadataForCrud(prodSlug);
      if (read.status !== 'fresh') return UNAVAILABLE;
      return { status: 'ok', secrets: sortMetadata(read.secrets) };
    }

    case STS_SECRET_CRUD_VALIDATE_CREATE_PATH: {
      const parsed = SecretCrudValidateCreateRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const auth = await deps.ledger.authorizeDev({ staffSub: staff.sub });
      if (!auth.ok) return refused(auth.reason);
      const gate = gateForOperation(
        deps.policies,
        parsed.data.operation,
        parsed.data.folder,
        parsed.data.key
      );
      return gate.ok ? { status: 'ok' } : refused(gate.reason);
    }

    case STS_SECRET_CRUD_SUBMIT_REQUEST_PATH: {
      const parsed = SecretCrudSubmitRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const gate = gateForOperation(
        deps.policies,
        parsed.data.operation,
        parsed.data.folder,
        parsed.data.key
      );
      if (!gate.ok) {
        const auth = await deps.ledger.authorizeDev({ staffSub: staff.sub });
        return refused(auth.ok ? gate.reason : auth.reason);
      }
      const result = await deps.ledger.submit({
        id: crypto.randomUUID(),
        operation: parsed.data.operation,
        folder: parsed.data.folder,
        key: parsed.data.key,
        reasonCode: parsed.data.reasonCode,
        ticketRef: parsed.data.ticketRef,
        requesterSub: staff.sub,
        now: now(),
      });
      return result.ok ? { status: 'ok', request: result.request } : refused(result.reason);
    }

    case STS_SECRET_CRUD_LIST_REQUESTS_PATH: {
      const parsed = SecretCrudListRequestsRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const listed = await deps.ledger.list({
        staffSub: staff.sub,
        now: now(),
        limit: 200,
        ...(parsed.data.activeCursor === undefined
          ? {}
          : { activeCursor: parsed.data.activeCursor }),
        ...(deps.includeRejectedBy === true ? { includeRejectedBy: true } : {}),
      });
      if ('reason' in listed) return refused(listed.reason);
      return {
        status: 'ok',
        requests: listed.requests,
        activeHasMore: listed.activeHasMore,
        activeCursor: listed.activeCursor,
      };
    }

    case STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH: {
      const parsed = SecretCrudApprovalChallengeRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      // Issuing a five-minute single-use nonce mutates no secret and records no approval,
      // so only the super-admin allowlist gates it. Freshness is enforced on approve and
      // reject, after the browser reaches the UTS confirmation page and runs its live
      // passkey ceremony, which refreshes the token's auth_time and amr; requiring a
      // fresh step-up here would refuse the very navigation that produces it.
      if (!deps.superAdmins.includes(staff.sub)) return refused('not_super_admin');
      const approvalNonce = randomToken();
      const result = await deps.ledger.issueChallenge({
        requestId: parsed.data.requestId,
        approverSub: staff.sub,
        decision: parsed.data.decision,
        nonceHash: await sha256Hex(approvalNonce),
        now: now(),
      });
      if (!result.ok) return refused(result.reason);
      return { status: 'ok', request: result.request, approvalNonce };
    }

    case STS_SECRET_CRUD_APPROVE_PATH:
    case STS_SECRET_CRUD_REJECT_PATH: {
      const schema =
        path === STS_SECRET_CRUD_APPROVE_PATH
          ? SecretCrudApproveRequestSchema
          : SecretCrudRejectRequestSchema;
      const parsed = schema.safeParse(body);
      if (!parsed.success) return INVALID;
      const expectedAction =
        path === STS_SECRET_CRUD_APPROVE_PATH ? 'secret_crud_approve' : 'secret_crud_reject';
      if (
        staff.decisionBinding === undefined ||
        staff.decisionBinding.action !== expectedAction ||
        staff.decisionBinding.request_id !== parsed.data.requestId ||
        staff.decisionBinding.nonce !== parsed.data.approvalNonce
      ) {
        return refused('approval_challenge_invalid');
      }
      const refusal = approverRefusal(staff, deps.superAdmins, Math.floor(now() / 1000));
      if (refusal !== null) return refused(refusal);
      const decision = {
        requestId: parsed.data.requestId,
        approverSub: staff.sub,
        nonceHash: await sha256Hex(parsed.data.approvalNonce),
        staffJti: staff.jti,
        now: now(),
      };
      const result =
        path === STS_SECRET_CRUD_APPROVE_PATH
          ? await deps.ledger.approve(decision)
          : await deps.ledger.reject({
              ...decision,
              ...(deps.includeRejectedBy === true ? { includeRejectedBy: true } : {}),
            });
      if (!result.ok) return refused(result.reason);
      return {
        status: 'ok',
        request: result.request,
        ...(result.fullyApproved === undefined ? {} : { fullyApproved: result.fullyApproved }),
      };
    }

    case STS_SECRET_CRUD_OPEN_SLOT_PATH: {
      const parsed = SecretCrudOpenSlotRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const slotToken = randomToken();
      const result = await deps.ledger.openSlot({
        requestId: parsed.data.requestId,
        requesterSub: staff.sub,
        slotTokenHash: await sha256Hex(slotToken),
        now: now(),
      });
      if (!result.ok) return refused(result.reason);
      // The plaintext leaves exactly once, to the verified requester over this response.
      return { status: 'ok', request: result.request, slotToken };
    }

    case STS_SECRET_CRUD_EXECUTE_WRITE_PATH: {
      const parsed = SecretCrudExecuteWriteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      const target = await deps.ledger.target({
        requestId: parsed.data.requestId,
        staffSub: staff.sub,
        now: now(),
      });
      if (target === null) return refused('not_found');
      if ('reason' in target) return refused(target.reason);
      if (target.operation === 'delete') return refused('operation_mismatch');
      // CRUD writes are literals only: a reference value is refused before the slot is
      // claimed, so this route can never create a cross-key dependency (and a refused
      // syntax check never burns the slot).
      if (parsed.data.value.includes('${')) return refused('reference_not_allowed');
      // Authorize and reserve FIRST: requester identity, approval state and the slot token
      // are all validated by the atomic claim before any production value is compared, so
      // this route can never serve as an unapproved value-equality oracle.
      const consumed = await deps.ledger.consumeSlot({
        requestId: parsed.data.requestId,
        requesterSub: staff.sub,
        protocolVersion: 2,
        slotTokenHash: await sha256Hex(parsed.data.slotToken),
        now: now(),
      });
      if (!consumed.ok) return refused(consumed.reason);
      // The slot is non-renewable: every post-claim refusal settles the request as failed,
      // so one approval can never be reused to probe /shared equality more than once.
      const settlement = {
        ledger: deps.ledger,
        requestId: parsed.data.requestId,
        requesterSub: staff.sub,
        now,
      };
      let mutationOutcome: 'not_applied' | 'unknown' = 'not_applied';
      try {
        // Re-run every gate at write time: policy may have changed since approval.
        const gate = checkProductionWriteTarget(deps.policies, target.folder, target.key);
        if (!gate.ok) return await settleFailed(settlement, refused(gate.reason));
        const shared = await client.readFolderForCrud(prodSlug, '/shared');
        if (shared.status !== 'fresh') return await settleFailed(settlement, UNAVAILABLE);
        const valueCheck = checkProductionValue(deps.policies, {
          folder: target.folder,
          key: target.key,
          value: parsed.data.value,
        });
        if (!valueCheck.ok) return await settleFailed(settlement, refused(valueCheck.reason));
        if (shared.hidden > 0 && !parsed.data.acknowledgeDuplicateOfShared) {
          return await settleFailed(settlement, refused('incomplete_visibility'));
        }
        const duplicate = await duplicateOfShared(shared.entries, parsed.data.value);
        if (duplicate !== null && !parsed.data.acknowledgeDuplicateOfShared) {
          // Boolean only: the matching key's name never leaves STS.
          return await settleFailed(settlement, {
            status: 'refused',
            reason: 'duplicate_of_shared',
            duplicateOfShared: true,
          });
        }
        mutationOutcome = 'unknown';
        const written = await client.writeSecretForCrud({
          environmentSlug: prodSlug,
          folder: target.folder,
          key: target.key,
          value: parsed.data.value,
          operation: target.operation === 'create' ? 'create' : 'update',
        });
        if (written.status === 'conflict' || written.status === 'not_found') {
          mutationOutcome = 'not_applied';
          // Nothing was written, but the slot stays burned: a fresh request is the retry.
          return await settleFailed(
            settlement,
            refused(written.status === 'conflict' ? 'already_exists' : 'not_found')
          );
        }
        if (written.status === 'unreachable') {
          mutationOutcome = written.mutationOutcome ?? 'unknown';
          return await settleFailed(
            settlement,
            UNAVAILABLE,
            'infisical_unavailable',
            mutationOutcome
          );
        }
        const settled = await settleExecuted(deps, {
          requestId: parsed.data.requestId,
          requesterSub: staff.sub,
          infisicalVersion: written.version,
          now: now(),
        });
        if (settled.kind === 'refused') return refused(settled.reason);
        if (settled.kind === 'unavailable') return UNAVAILABLE;
        return {
          status: 'ok',
          request: settled.request,
          version: written.version,
          duplicateOfShared: duplicate !== null,
        };
      } catch {
        // Every post-claim error settles the row: uncertain outcomes fail, never hang.
        auditCtx.ledger = deps.freshLedger?.() ?? deps.ledger;
        return settleFailed(
          { ...settlement, ledger: auditCtx.ledger },
          UNAVAILABLE,
          'execution_error',
          mutationOutcome
        );
      }
    }

    case STS_SECRET_CRUD_EXECUTE_DELETE_PATH: {
      const parsed = SecretCrudExecuteDeleteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      // One deadline and one settlement boundary for the whole gate: claim, scan,
      // Axiom, every local tail and the DELETE all run inside both.
      const deadlineMs = now() + DELETE_GATE_DEADLINE_MS;
      const attemptId = crypto.randomUUID();
      let claimed: Awaited<ReturnType<typeof deps.ledger.claimDelete>>;
      try {
        claimed = await withDeadline(
          Promise.resolve(
            deps.ledger.claimDelete({
              requestId: parsed.data.requestId,
              requesterSub: staff.sub,
              protocolVersion: 2,
              attemptId,
              deadlineMs,
              now: now(),
            })
          ),
          deadlineMs,
          now
        );
      } catch {
        // The claim may have committed `executing` after this call timed out: release
        // it best-effort (bounded) so the approved request is not stranded. Only this
        // attempt can release it, and no Infisical DELETE was ever sent.
        try {
          auditCtx.ledger = deps.freshLedger?.() ?? deps.ledger;
          const released = await withDeadline(
            Promise.resolve(
              auditCtx.ledger.releaseDeleteClaim({
                requestId: parsed.data.requestId,
                requesterSub: staff.sub,
                attemptId,
                now: now(),
              })
            ),
            now() + 5_000,
            now
          );
          if (released?.reason === 'not_staff' || released?.reason === 'not_configured') {
            return refused(released.reason);
          }
        } catch {
          // Best effort: a stuck claim still fails once the executing grace passes.
        }
        return UNAVAILABLE;
      }
      if (!claimed.ok) {
        return 'deadlineExceeded' in claimed ? UNAVAILABLE : refused(claimed.reason);
      }
      const settlement = {
        ledger: deps.ledger,
        requestId: parsed.data.requestId,
        requesterSub: staff.sub,
        now,
      };
      let mutationOutcome: 'not_applied' | 'unknown' = 'not_applied';
      try {
        const target = claimed.request;
        const release = async (result: SecretCrudResult): Promise<SecretCrudResult> => {
          const settled = await deps.ledger.releaseExecution({
            requestId: parsed.data.requestId,
            requesterSub: staff.sub,
            now: now(),
          });
          if (
            !settled.ok &&
            (settled.reason === 'not_staff' || settled.reason === 'not_configured')
          ) {
            return refused(settled.reason);
          }
          return result;
        };
        const refs = checkZeroPolicyRefs(deps.policies, target.folder, target.key);
        if (!refs.ok) return release(refused(refs.reason));
        // One streamed pass over every Infisical environment under a single deadline:
        // references and imports pointing at the target can sit outside production.
        const scan = await client.scanForDelete({
          targetEnvironmentSlug: prodSlug,
          targetFolder: target.folder,
          deadlineMs,
          isReference: (environmentSlug, entry) =>
            valueReferencesSecret({
              entryEnvironmentSlug: environmentSlug,
              entry,
              targetEnvironmentSlug: prodSlug,
              targetFolder: target.folder,
              targetKey: target.key,
            }),
          // A folder that imports the target folder resolves the bare grammar against its
          // secrets, so the same reference in any environment counts for such a folder.
          isRelativeTargetReference: (environmentSlug, entry) =>
            valueReferencesSecret({
              entryEnvironmentSlug: environmentSlug,
              entry,
              targetEnvironmentSlug: prodSlug,
              targetFolder: target.folder,
              targetKey: target.key,
              relativeToTargetFolder: true,
            }),
        });
        if (scan.status !== 'fresh')
          return await settleFailed(settlement, UNAVAILABLE, 'infisical_unavailable');
        if (scan.hidden > 0) return release(refused('incomplete_visibility'));
        if (scan.referenced) return release(refused('still_referenced_in_policy'));
        // Reader workloads first: the Axiom check also proves each one's sequence coverage.
        // The refresher lives in this same Worker and stamps its workload-index floor
        // once at deploy, so that one timestamp is also the shared silence clock for
        // producers retired before the per-producer stamp existed — read it for every
        // delete, not only `/shared`.
        const known = await withDeadline(deps.knownWorkloads(), deadlineMs, now);
        if (known === null) return release(refused('axiom_unavailable'));
        const indexedSinceMs = known.indexedSinceMs > 0 ? known.indexedSinceMs : null;
        let historical: string[] = [];
        if (target.folder === '/shared') {
          // The index only proves removed workloads' tails once it has watched a whole
          // local-tail window: before that, a workload removed earlier may be missing.
          if (now() - known.indexedSinceMs < LOCAL_DELIVERY_TAIL_WINDOW_MS) {
            return release(refused('historical_index_warming_up'));
          }
          historical = known.workloads;
        }
        const tailWorkloads = readerWorkloads(deps.policies, target.folder, historical);
        const axiom = await checkAxiomZeroReads({
          endpoint: deps.axiomEdgeUrl,
          token: deps.axiomToken,
          folder: target.folder,
          key: target.key,
          stsEnvironment: deps.stsEnvironment,
          auditDataset: deps.axiomAuditDataset,
          relayScript: deps.axiomRelayScript,
          workloads: tailWorkloads,
          // An own-folder folder has exactly one reader workload (readerWorkloads above);
          // /shared scans every workload.
          ...(target.folder === '/shared' ? {} : { ownerWorkload: tailWorkloads[0] }),
          now: now(),
          deadlineMs,
        });
        if (!axiom.ok) return release(refused(axiom.reason));
        if (scan.imported) return release(refused('imported_by_folder'));
        // Per-workload local tail: Axiom proves the relayed 744 h history; each reader
        // workload's own BundleDO audit stream re-proves everything unrelayed plus the
        // last 24 h of relayed rows, because queue acceptance is not Axiom ingestion and
        // the aggregate Axiom watermark says nothing about this workload's rows. A
        // `/shared` delete also covers workloads whose policies were since removed.
        // Sequence coverage must be gap-free per workload: Axiom's highest ingested
        // sequence and the locally scanned suffix together reach the producer's highest
        // emitted sequence, and Axiom reaches at least the suffix's first sequence - 1,
        // so neither a dropped final batch nor a pruned prefix can slip between them.
        const tailSinceMs = now() - LOCAL_DELIVERY_TAIL_WINDOW_MS;
        for (let at = 0; at < tailWorkloads.length; at += DELETE_TAIL_CONCURRENCY) {
          if (now() > deadlineMs) return release(refused('axiom_unavailable'));
          const wave = tailWorkloads.slice(at, at + DELETE_TAIL_CONCURRENCY);
          const tails = await withDeadline(
            Promise.all(
              wave.map(workload =>
                deps.deliveryTail(workload, target.key, tailSinceMs, target.folder !== '/shared')
              )
            ),
            deadlineMs,
            now
          );
          for (const [index, tail] of tails.entries()) {
            if (tail === null || !tail.scannedAll) return release(refused('axiom_unavailable'));
            if (tail.deliveriesNamingKey > 0) return release(refused('recent_reads_in_axiom'));
            if (tail.producerHighSeq > 0) {
              // A retired workload proves itself when nothing is left unrelayed and
              // either its producer stamp (never pruned with the audit rows, backfilled
              // from the newest retained row for pre-rollout producers) is older than
              // the whole 744 h proof window, or — no stamp and no retained row at
              // all — the one shared deploy-time index clock (same Worker, same
              // deploy; starts for every legacy producer at once, overlapping the
              // relay registry's 744 h baseline) plus a 1 h isolate-drain margin has
              // elapsed: any delivery since deploy would have stamped the producer.
              // No in-window delivery can exist either way, so Axiom's in-window
              // max(seq) being 0 is exactly what silence looks like, not a dropped
              // suffix.
              const producerIdle =
                tail.unrelayedCount === 0 &&
                ((tail.producerLastEventAt !== null &&
                  tail.producerLastEventAt < now() - DELETE_EVIDENCE_WINDOW_MS) ||
                  (tail.producerLastEventAt === null &&
                    indexedSinceMs !== null &&
                    now() - indexedSinceMs >= DELETE_EVIDENCE_WINDOW_MS + ISOLATE_DRAIN_MARGIN_MS));
              if (!producerIdle) {
                const axiomMaxSeq = axiom.axiomMaxSeqByWorkload[wave[index]] ?? 0;
                const covered =
                  axiomMaxSeq >= tail.scannedFromSeq - 1 &&
                  Math.max(axiomMaxSeq, tail.scannedMaxSeq) >= tail.producerHighSeq;
                if (!covered) return release(refused('axiom_unavailable'));
              }
            }
          }
        }
        mutationOutcome = 'unknown';
        const deleted = await client.deleteSecretForCrud({
          environmentSlug: prodSlug,
          folder: target.folder,
          key: target.key,
          deadlineMs,
        });
        if (deleted.status === 'not_found') return release(refused('not_found'));
        if (deleted.status === 'conflict') return release(refused('already_exists'));
        if (deleted.status === 'unreachable') {
          mutationOutcome = deleted.mutationOutcome ?? 'unknown';
          return await settleFailed(
            settlement,
            UNAVAILABLE,
            'infisical_unavailable',
            mutationOutcome
          );
        }
        const settled = await settleExecuted(deps, {
          requestId: parsed.data.requestId,
          requesterSub: staff.sub,
          infisicalVersion: null,
          now: now(),
        });
        if (settled.kind === 'refused') return refused(settled.reason);
        if (settled.kind === 'unavailable') return UNAVAILABLE;
        return { status: 'ok', request: settled.request };
      } catch {
        auditCtx.ledger = deps.freshLedger?.() ?? deps.ledger;
        return settleFailed(
          { ...settlement, ledger: auditCtx.ledger },
          UNAVAILABLE,
          'execution_error',
          mutationOutcome
        );
      }
    }

    case STS_SECRET_CRUD_DEV_LIST_PATH: {
      if (!SecretCrudDevListRequestSchema.safeParse(body).success) return INVALID;
      const auth = await deps.ledger.authorizeDev({ staffSub: staff.sub });
      if (!auth.ok) return refused(auth.reason);
      const read = await client.listMetadataForCrud(DEV_ENVIRONMENT_SLUG);
      if (read.status !== 'fresh') return UNAVAILABLE;
      return { status: 'ok', secrets: sortMetadata(read.secrets) };
    }

    case STS_SECRET_CRUD_DEV_READ_PATH: {
      const parsed = SecretCrudDevReadRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      const devAuth = await deps.ledger.authorizeDev({ staffSub: staff.sub });
      if (!devAuth.ok) return refused(devAuth.reason);
      const read = await client.readFolderForCrud(DEV_ENVIRONMENT_SLUG, parsed.data.folder);
      if (read.status !== 'fresh') return UNAVAILABLE;
      const entry = read.entries.find(
        candidate => candidate.path === parsed.data.folder && candidate.name === parsed.data.key
      );
      if (entry === undefined) return refused('not_found');
      return { status: 'ok', value: entry.value, version: entry.version };
    }

    case STS_SECRET_CRUD_DEV_EXPORT_PATH: {
      const parsed = SecretCrudDevExportRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      const devAuth = await deps.ledger.authorizeDev({ staffSub: staff.sub });
      if (!devAuth.ok) return refused(devAuth.reason);
      const read = await client.readFolderForCrud(DEV_ENVIRONMENT_SLUG, parsed.data.folder);
      if (read.status !== 'fresh') return UNAVAILABLE;
      return {
        status: 'ok',
        entries: read.entries
          .filter(entry => entry.path === parsed.data.folder)
          .map(entry => ({ key: entry.name, value: entry.value }))
          .sort((a, b) => a.key.localeCompare(b.key)),
      };
    }

    case STS_SECRET_CRUD_DEV_WRITE_PATH: {
      const parsed = SecretCrudDevWriteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      // Dev values are literals: CRUD never creates a new Infisical reference.
      if (parsed.data.value.includes('${')) return refused('reference_not_allowed');
      // The attempt is durably audited BEFORE the mutation reaches Infisical, so even
      // a Worker crash or a failed settled-outcome audit cannot hide that it was sent.
      const devAuth = await deps.ledger.authorizeDev({ staffSub: staff.sub });
      if (!devAuth.ok) return refused(devAuth.reason);
      const auditRefusal = await deps.ledger.recordAudit(
        {
          action: 'dev_write_attempted',
          actorSub: staff.sub,
          outcome: 'success',
          attemptedAction: ATTEMPTED_ACTIONS[path],
          targetEnvironment: DEV_ENVIRONMENT_SLUG,
          folder: parsed.data.folder,
          key: parsed.data.key,
          operation: parsed.data.operation,
        },
        true
      );
      if (auditRefusal !== undefined) return refused(auditRefusal.reason);
      auditCtx.devAttempted = true;
      const written = await client.writeSecretForCrud({
        environmentSlug: DEV_ENVIRONMENT_SLUG,
        folder: parsed.data.folder,
        key: parsed.data.key,
        value: parsed.data.value,
        operation: parsed.data.operation,
      });
      if (written.status === 'conflict') return refused('already_exists');
      if (written.status === 'not_found') return refused('not_found');
      if (written.status !== 'ok') return UNAVAILABLE;
      return { status: 'ok', version: written.version };
    }

    case STS_SECRET_CRUD_DEV_DELETE_PATH: {
      const parsed = SecretCrudDevDeleteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      const devAuth = await deps.ledger.authorizeDev({ staffSub: staff.sub });
      if (!devAuth.ok) return refused(devAuth.reason);
      const auditRefusal = await deps.ledger.recordAudit(
        {
          action: 'dev_delete_attempted',
          actorSub: staff.sub,
          outcome: 'success',
          attemptedAction: ATTEMPTED_ACTIONS[path],
          targetEnvironment: DEV_ENVIRONMENT_SLUG,
          folder: parsed.data.folder,
          key: parsed.data.key,
          operation: 'delete',
        },
        true
      );
      if (auditRefusal !== undefined) return refused(auditRefusal.reason);
      auditCtx.devAttempted = true;
      const deleted = await client.deleteSecretForCrud({
        environmentSlug: DEV_ENVIRONMENT_SLUG,
        folder: parsed.data.folder,
        key: parsed.data.key,
      });
      if (deleted.status === 'not_found') return refused('not_found');
      if (deleted.status !== 'ok') return UNAVAILABLE;
      return { status: 'ok' };
    }
  }
}

async function settleFailed(
  {
    ledger,
    requestId,
    requesterSub,
    now,
  }: { ledger: SecretCrudLedger; requestId: string; requesterSub: string; now: () => number },
  result: SecretCrudResult,
  failureCode: string = result.status === 'refused' ? result.reason : result.status,
  mutationOutcome: 'not_applied' | 'unknown' = 'not_applied'
): Promise<SecretCrudResult> {
  const settled = await ledger.markFailed({ requestId, requesterSub, failureCode, now: now() });
  return mutationOutcome === 'not_applied' &&
    !settled.ok &&
    (settled.reason === 'not_staff' || settled.reason === 'not_configured')
    ? refused(settled.reason)
    : result;
}

function sortMetadata<T extends { folder: string; key: string }>(secrets: T[]): T[] {
  return [...secrets].sort((a, b) => `${a.folder}/${a.key}`.localeCompare(`${b.folder}/${b.key}`));
}
