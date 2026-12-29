import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import {
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  SECRET_CRUD_LEDGER_DEADLINE_MS,
  SECRET_CRUD_ROUTE_DEADLINE_MS,
  SECRET_CRUD_SETTLEMENT_RESERVE_MS,
  SECRET_CRUD_SETTLE_RETRY_DELAYS_MS,
  SECRET_CRUD_VALUE_SHA256_PATTERN,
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
  SHARED_SECRET_FOLDER_PATH,
  isMintingFolder,
  type SecretChangeRequestView,
  type SecretCrudPath,
  type SecretCrudRefusalReason,
  type SecretCrudResult,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { SECRET_CRUD_APPROVAL_ACTIONS } from '@kilocode/sts-contracts/service-names';
import { bytesToBase64url } from '@kilocode/worker-utils/base64url';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import type { z } from 'zod';
import type { SecretCrudDO } from '../dos/SecretCrudDO';
import { errorName } from '../dos/common';
import type { ManagerConfig } from '../env';
import type { InfisicalClient } from '../infisical/client';
import { hasSecretReferenceSyntax } from '../infisical/reference';
import type { Policy } from '../policy/schema';
import { callWithDeadline } from '../rpc';
import { checkAxiomZeroReads, DELETE_EVIDENCE_WINDOW_HOURS } from './axiom';
import {
  checkProductionValue,
  checkProductionWriteTarget,
  checkZeroPolicyRefs,
  duplicateOfShared,
  gateForOperation,
  isReservedSharedFolder,
  readerWorkloads,
  valueReferencesSecret,
} from './gates';
import { approverRefusal, staffScopeRequiresDecisionBinding } from './staff-token';
import type { StaffIdentity, StaffScope } from './staff-token';
import { toView } from './state';
import type { SecretCrudAuditRecord } from '../audit/events';
import type { DeliveryTail } from '../audit/log';

/**
 * Every secret-CRUD route's business logic (Step 14). The HTTP layer has already verified the
 * scoped `web` STS token and the staff member's UTS token; `staff.sub` here is cryptographic,
 * never BFF-asserted. Staff entitlement is re-checked against STS's own allowlist before
 * anything else on every route except dev list/read/export, which any verified Kilo admin
 * may use; the ledger re-checks the same split. All Infisical calls and the approval ledger
 * live on this side of the boundary. Execute-write reads production `/shared` values into
 * memory for blind-hash duplicate detection, but no production value is returned to clients,
 * logged, or persisted.
 */

type RawSecretCrudLedger = Pick<
  DurableObjectStub<SecretCrudDO>,
  | 'submit'
  | 'list'
  | 'issueChallenge'
  | 'approve'
  | 'reject'
  | 'openSlot'
  | 'consumeSlot'
  | 'claimDelete'
  | 'stillEntitled'
  | 'releaseDeleteClaim'
  | 'releaseExecution'
  | 'target'
  | 'markExecuted'
  | 'markFailed'
  | 'recordAudit'
  | 'authorizeDev'
>;

export type SecretCrudLedger = {
  [K in keyof RawSecretCrudLedger]: (
    ...args: Parameters<RawSecretCrudLedger[K]>
  ) => PromiseLike<Awaited<ReturnType<RawSecretCrudLedger[K]>>>;
};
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
    | 'hasSecretForCrud'
  > | null;
  /** Dedicated `dev`-only Infisical client (`DEV_CRUD_MANAGER_IDENTITY_ID`). Never falls back to `client`. */
  devClient: Pick<
    InfisicalClient,
    | 'readFolderForCrud'
    | 'listMetadataForCrud'
    | 'writeSecretForCrud'
    | 'deleteSecretForCrud'
    | 'ensureFolderForCrud'
  > | null;
  ledger: SecretCrudLedger;
  /**
   * Mints the internal DO capability token for one ledger method (`dos/capability-auth.ts`).
   * Omitted (tests, pre-provisioning): ledger calls carry no token and run the legacy path.
   */
  ledgerCapability?: (method: string) => Promise<string | undefined>;
  /** Overrides `SECRET_CRUD_LEDGER_DEADLINE_MS` for tests; production omits it. */
  ledgerDeadlineMs?: number;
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
  ) => Promise<(DeliveryTail & { producerLastEventAt: number | null }) | null>;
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
  stsEnvironment: StsEnvironment;
  /** Opt-in from the HTTP header: include `rejectedBySub` in list/reject views. Absent keeps legacy views. */
  includeRejectedBy?: boolean;
  now?: () => number;
  /** Deterministic settlement backoff hook for tests; production omits it. */
  sleep?: (ms: number) => Promise<void>;
};

/** Every ledger method with its RPC result disposed exactly once, at settlement. */
function disposingLedger(
  ledger: SecretCrudLedger,
  capability?: SecretCrudDeps['ledgerCapability'],
  deadlineMs: number = SECRET_CRUD_LEDGER_DEADLINE_MS
): SecretCrudLedger {
  const bounded = async <R extends void | object | null>(
    method: Parameters<NonNullable<SecretCrudDeps['ledgerCapability']>>[0],
    call: (cap: string | undefined) => PromiseLike<R> | Promise<R>
  ): Promise<R> => {
    const outcome = await callWithDeadline(
      async () => await call(await capability?.(method)),
      deadlineMs
    );
    if (outcome.status === 'answered') return outcome.value;
    if (outcome.status === 'failed') throw outcome.error;
    throw new Error(`secret-crud ledger ${method} RPC timed out after ${deadlineMs} ms`);
  };
  const call1 = async <P, R extends void | object | null>(
    method: Parameters<NonNullable<SecretCrudDeps['ledgerCapability']>>[0],
    fn: (params: P, cap?: string) => PromiseLike<R> | Promise<R>,
    params: P
  ): Promise<R> => bounded(method, cap => fn(params, cap));
  return {
    submit: params =>
      call1('submit', (p, c) => (c === undefined ? ledger.submit(p) : ledger.submit(p, c)), params),
    list: params =>
      call1('list', (p, c) => (c === undefined ? ledger.list(p) : ledger.list(p, c)), params),
    issueChallenge: params =>
      call1(
        'issueChallenge',
        (p, c) => (c === undefined ? ledger.issueChallenge(p) : ledger.issueChallenge(p, c)),
        params
      ),
    approve: params =>
      call1(
        'approve',
        (p, c) => (c === undefined ? ledger.approve(p) : ledger.approve(p, c)),
        params
      ),
    reject: params =>
      call1('reject', (p, c) => (c === undefined ? ledger.reject(p) : ledger.reject(p, c)), params),
    openSlot: params =>
      call1(
        'openSlot',
        (p, c) => (c === undefined ? ledger.openSlot(p) : ledger.openSlot(p, c)),
        params
      ),
    consumeSlot: params =>
      call1(
        'consumeSlot',
        (p, c) => (c === undefined ? ledger.consumeSlot(p) : ledger.consumeSlot(p, c)),
        params
      ),
    claimDelete: params =>
      call1(
        'claimDelete',
        (p, c) => (c === undefined ? ledger.claimDelete(p) : ledger.claimDelete(p, c)),
        params
      ),
    stillEntitled: params =>
      call1(
        'stillEntitled',
        (p, c) => (c === undefined ? ledger.stillEntitled(p) : ledger.stillEntitled(p, c)),
        params
      ),
    releaseDeleteClaim: params =>
      call1(
        'releaseDeleteClaim',
        (p, c) =>
          c === undefined ? ledger.releaseDeleteClaim(p) : ledger.releaseDeleteClaim(p, c),
        params
      ),
    releaseExecution: params =>
      call1(
        'releaseExecution',
        (p, c) => (c === undefined ? ledger.releaseExecution(p) : ledger.releaseExecution(p, c)),
        params
      ),
    target: params =>
      call1('target', (p, c) => (c === undefined ? ledger.target(p) : ledger.target(p, c)), params),
    markExecuted: params =>
      call1(
        'markExecuted',
        (p, c) => (c === undefined ? ledger.markExecuted(p) : ledger.markExecuted(p, c)),
        params
      ),
    markFailed: params =>
      call1(
        'markFailed',
        (p, c) => (c === undefined ? ledger.markFailed(p) : ledger.markFailed(p, c)),
        params
      ),
    recordAudit: (record, reportRefusal) =>
      bounded('recordAudit', cap =>
        cap === undefined
          ? ledger.recordAudit(record, reportRefusal)
          : ledger.recordAudit(record, reportRefusal, cap)
      ),
    authorizeDev: params =>
      call1(
        'authorizeDev',
        (p, c) => (c === undefined ? ledger.authorizeDev(p) : ledger.authorizeDev(p, c)),
        params
      ),
  };
}

const DEV_ENVIRONMENT_SLUG = 'dev';
/** Settlement attempts for the `executed` transition; only the ledger RPC is ever retried. */
const SETTLE_ATTEMPTS = 3;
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

function settleRetryDelay(attempt: number): number {
  return SECRET_CRUD_SETTLE_RETRY_DELAYS_MS[
    Math.min(attempt, SECRET_CRUD_SETTLE_RETRY_DELAYS_MS.length - 1)
  ];
}

async function sleepBeforeSettleRetry(deps: SecretCrudDeps, attempt: number): Promise<void> {
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  await sleep(settleRetryDelay(attempt));
}

/**
 * Commits the `executed` transition of a claim the Worker already made. A lost reply is not a
 * failure: the object may have committed `executed` before its reply was dropped, so the row
 * is re-read and a terminal execution answers ok. A row still `executing` means the commit did
 * not land, so the ledger RPC — never Infisical, whose write already happened — is attempted
 * again, up to a bounded count and never past the route's deadline. Readback transport errors
 * refresh the stub and retry remaining attempts; live access refusals during readback do not
 * abort settlement because the write already happened and must still be audited. Never calls
 * `markFailed`, which would overwrite the executed state — a row still not executed answers
 * unavailable instead.
 */
async function settleExecuted(
  deps: SecretCrudDeps,
  params: {
    requestId: string;
    requesterSub: string;
    infisicalVersion: number | null;
    now: number;
    /** Absolute end of the route's budget; no settlement retry may outlive it. */
    deadlineMs: number;
  },
  auditCtx: ServeAuditContext
): Promise<
  | { kind: 'executed'; request: SecretChangeRequestView }
  | { kind: 'refused'; reason: SecretCrudRefusalReason }
  | { kind: 'unavailable' }
> {
  const { deadlineMs, ...settleParams } = params;
  const freshLedger = deps.freshLedger ?? (() => deps.ledger);
  const clock = deps.now ?? Date.now;
  // Settling an already-applied mutation must get a bounded window even when upstream work
  // consumed the route budget: never strand an applied change in `executing`.
  const settlementDeadlineMs = Math.max(deadlineMs, clock() + SECRET_CRUD_SETTLEMENT_RESERVE_MS);
  const deadlineExhausted = () => settlementDeadlineMs - clock() <= 0;
  const waitBeforeRetry = async (attempt: number): Promise<boolean> => {
    if (deadlineExhausted()) return false;
    if (clock() + settleRetryDelay(attempt) >= settlementDeadlineMs) return false;
    await sleepBeforeSettleRetry(deps, attempt);
    return !deadlineExhausted();
  };
  let ledger = deps.ledger;
  try {
    for (let attempt = 0; attempt < SETTLE_ATTEMPTS; attempt += 1) {
      if (deadlineExhausted()) {
        console.error('sts: secret-crud executed settlement unavailable', {
          requestId: params.requestId,
          outcome: 'deadline_exhausted',
        });
        return { kind: 'unavailable' };
      }
      try {
        const done = await withDeadline(
          Promise.resolve(ledger.markExecuted(settleParams)),
          settlementDeadlineMs,
          clock
        );
        return done.ok
          ? { kind: 'executed', request: done.request }
          : { kind: 'refused', reason: done.reason };
      } catch (error) {
        console.warn('sts: secret-crud markExecuted retry failed', {
          requestId: settleParams.requestId,
          stage: 'mark_executed',
          attempt: attempt + 1,
          reason: errorName(error),
        });
        // Recreate the stub after a transport exception: the cached one may keep failing.
        ledger = freshLedger();
        auditCtx.ledger = ledger;
        if (!(await waitBeforeRetry(attempt))) {
          console.error('sts: secret-crud executed settlement unavailable', {
            requestId: params.requestId,
            outcome: 'deadline_exhausted',
          });
          return { kind: 'unavailable' };
        }
        let row: Awaited<ReturnType<SecretCrudLedger['target']>>;
        try {
          row = await withDeadline(
            Promise.resolve(
              ledger.target({
                requestId: settleParams.requestId,
                staffSub: settleParams.requesterSub,
                now: settleParams.now,
              })
            ),
            settlementDeadlineMs,
            clock
          );
        } catch (error) {
          console.warn('sts: secret-crud target readback retry failed', {
            requestId: settleParams.requestId,
            stage: 'target_readback',
            attempt: attempt + 1,
            reason: errorName(error),
          });
          // Readback transport failure: refresh the stub, back off, and continue retrying.
          ledger = freshLedger();
          auditCtx.ledger = ledger;
          if (attempt + 1 < SETTLE_ATTEMPTS) {
            if (!(await waitBeforeRetry(attempt + 1))) {
              console.error('sts: secret-crud executed settlement unavailable', {
                requestId: params.requestId,
                outcome: 'deadline_exhausted',
              });
              return { kind: 'unavailable' };
            }
          }
          continue;
        }
        if (row === null) {
          console.error('sts: secret-crud executed settlement unavailable', {
            requestId: params.requestId,
            outcome: 'readback_missing',
          });
          return { kind: 'unavailable' };
        }
        // A live access refusal only blocks readback, not settling an already-applied mutation:
        // retry markExecuted on the remaining attempts.
        if ('reason' in row) continue;
        if (row.status === 'executed') return { kind: 'executed', request: toView(row) };
        // Only `executing` is retryable: another status means this claim cannot be moved to
        // `executed` by repeating the RPC.
        if (row.status !== 'executing') {
          console.error('sts: secret-crud executed settlement unavailable', {
            requestId: params.requestId,
            outcome: 'unexpected_status',
            status: row.status,
          });
          return { kind: 'unavailable' };
        }
      }
    }
  } catch (error) {
    console.error('sts: secret-crud executed settlement unavailable', {
      requestId: params.requestId,
      outcome: 'error',
      reason: errorName(error),
    });
    // Settlement must never throw into the outer route catch, which would call markFailed.
    return { kind: 'unavailable' };
  }
  console.error('sts: secret-crud executed settlement unavailable', {
    requestId: params.requestId,
    outcome: 'attempts_exhausted',
  });
  return { kind: 'unavailable' };
}

class SecretCrudDeadlineError extends Error {
  constructor() {
    super('secret-crud deadline exceeded');
    this.name = 'SecretCrudDeadlineError';
  }
}

/**
 * Races `promise` against a route's shared deadline: an RPC that would outlast the budget
 * rejects instead, so no single hop can stretch the route past it. The underlying call may
 * still settle later; its result is discarded.
 */
async function withDeadline<T>(
  promise: PromiseLike<T>,
  deadlineMs: number,
  now: () => number
): Promise<T> {
  const remainingMs = deadlineMs - now();
  if (remainingMs <= 0) {
    // The caller already dispatched this operation; observe its eventual rejection so an
    // abandoned RPC cannot surface as an unhandled rejection after the deadline answer.
    void Promise.resolve(promise).then(
      () => undefined,
      () => undefined
    );
    throw new SecretCrudDeadlineError();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(promise),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SecretCrudDeadlineError()), remainingMs);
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

/**
 * The one path-keyed route descriptor table: audit naming, target environment,
 * serve-audited/failed actions and the route's own body schema live together, so a
 * request body is parsed exactly once (see `parseRouteBody`) and every later reader
 * (routing, then audit) shares that single validated result.
 */
type RouteDescriptor = {
  attemptedAction: string;
  targetEnvironment: 'dev' | 'production';
  access: 'staff' | 'dev_read';
  requiredScope: StaffScope;
  auditedAction?: SecretCrudAuditRecord['action'];
  failedAction?: SecretCrudAuditRecord['action'];
  schema: { safeParse: (body: unknown) => { success: boolean; data?: unknown } };
};

const STAFF_ROUTE = {
  targetEnvironment: 'production',
  access: 'staff',
  requiredScope: STS_SECRET_CRUD.scope,
} as const;
const DEV_READ_ROUTE = { ...STAFF_ROUTE, targetEnvironment: 'dev', access: 'dev_read' } as const;
const DEV_STAFF_ROUTE = { ...STAFF_ROUTE, targetEnvironment: 'dev' } as const;

const ROUTE_DESCRIPTORS = {
  [STS_SECRET_CRUD_LIST_METADATA_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'list_metadata',
    auditedAction: 'metadata_listed',
    schema: SecretCrudListMetadataRequestSchema,
  },
  [STS_SECRET_CRUD_VALIDATE_CREATE_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'validate_create',
    schema: SecretCrudValidateCreateRequestSchema,
  },
  [STS_SECRET_CRUD_SUBMIT_REQUEST_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'submit_request',
    schema: SecretCrudSubmitRequestSchema,
  },
  [STS_SECRET_CRUD_LIST_REQUESTS_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'list_requests',
    auditedAction: 'requests_listed',
    schema: SecretCrudListRequestsRequestSchema,
  },
  [STS_SECRET_CRUD_APPROVE_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'approve',
    requiredScope: STS_SECRET_CRUD_APPROVE.scope,
    schema: SecretCrudApproveRequestSchema,
  },
  [STS_SECRET_CRUD_REJECT_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'reject',
    requiredScope: STS_SECRET_CRUD_APPROVE.scope,
    schema: SecretCrudRejectRequestSchema,
  },
  [STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'approval_challenge',
    schema: SecretCrudApprovalChallengeRequestSchema,
  },
  [STS_SECRET_CRUD_OPEN_SLOT_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'open_slot',
    schema: SecretCrudOpenSlotRequestSchema,
  },
  [STS_SECRET_CRUD_EXECUTE_WRITE_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'execute_write',
    schema: SecretCrudExecuteWriteRequestSchema,
  },
  [STS_SECRET_CRUD_EXECUTE_DELETE_PATH]: {
    ...STAFF_ROUTE,
    attemptedAction: 'execute_delete',
    schema: SecretCrudExecuteDeleteRequestSchema,
  },
  [STS_SECRET_CRUD_DEV_LIST_PATH]: {
    ...DEV_READ_ROUTE,
    attemptedAction: 'dev_list',
    auditedAction: 'dev_list',
    schema: SecretCrudDevListRequestSchema,
  },
  [STS_SECRET_CRUD_DEV_READ_PATH]: {
    ...DEV_READ_ROUTE,
    attemptedAction: 'dev_read',
    auditedAction: 'dev_read',
    schema: SecretCrudDevReadRequestSchema,
  },
  [STS_SECRET_CRUD_DEV_WRITE_PATH]: {
    ...DEV_STAFF_ROUTE,
    attemptedAction: 'dev_write',
    auditedAction: 'dev_write',
    failedAction: 'dev_write_failed',
    schema: SecretCrudDevWriteRequestSchema,
  },
  [STS_SECRET_CRUD_DEV_DELETE_PATH]: {
    ...DEV_STAFF_ROUTE,
    attemptedAction: 'dev_delete',
    auditedAction: 'dev_delete',
    failedAction: 'dev_delete_failed',
    schema: SecretCrudDevDeleteRequestSchema,
  },
  [STS_SECRET_CRUD_DEV_EXPORT_PATH]: {
    ...DEV_READ_ROUTE,
    attemptedAction: 'dev_export',
    auditedAction: 'dev_export',
    schema: SecretCrudDevExportRequestSchema,
  },
} as const satisfies Record<SecretCrudPath, RouteDescriptor>;

/** The audit name a denied record gives the route it refused (shared with the HTTP boundary). */
export function secretCrudAttemptedAction(path: SecretCrudPath): string {
  return ROUTE_DESCRIPTORS[path].attemptedAction;
}

/** The Infisical environment a route targets: dev routes audit as `dev`, the rest production. */
export function secretCrudTargetEnvironment(path: SecretCrudPath): 'dev' | 'production' {
  return ROUTE_DESCRIPTORS[path].targetEnvironment;
}

export const secretCrudRequiredScope = (path: SecretCrudPath): StaffScope =>
  ROUTE_DESCRIPTORS[path].requiredScope;

/** One request body parsed by its own route schema, keyed by the path that parsed it. */
type ParsedRouteBody = {
  [P in SecretCrudPath]: {
    path: P;
    result:
      | { success: true; data: z.infer<(typeof ROUTE_DESCRIPTORS)[P]['schema']> }
      | { success: false };
  };
}[SecretCrudPath];

/**
 * Parses `body` once with the route's own schema. Routing and audit thread this one
 * result through, so neither reparses: audit reads only this validated data — never
 * unvalidated input and never a secret value, which no audit field names.
 */
function parseRouteBody<P extends SecretCrudPath>(
  path: P,
  body: unknown
): Extract<ParsedRouteBody, { path: P }> {
  const parsed = ROUTE_DESCRIPTORS[path].schema.safeParse(body);
  const result = parsed.success
    ? { success: true as const, data: parsed.data }
    : { success: false as const };
  return { path, result } as Extract<ParsedRouteBody, { path: P }>;
}

/** One allowlisted string field of a schema-validated body; secret values are never read here. */
function bodyField(body: unknown, name: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const value = (body as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : undefined;
}

type ServeAuditContext = { devAttempted: boolean; ledger: SecretCrudLedger };

/**
 * The Worker-side half of the tamper-evident stream: every dev operation and metadata
 * listing, and every refusal this layer or the ledger produced, is submitted to
 * SecretCrudDO's AUDIT_QUEUE stream under the cryptographic staff subject. Success rows
 * are never capped, but SecretCrudDO caps non-success rows per subject and action per
 * minute and silently drops rows past that cap without refusing the caller. Production
 * transitions the ledger commits are audited inside the object with the state change
 * itself, so an ok production result is never double-counted here. When the object
 * refuses an audit record, the call fails closed: no dev value leaves and the caller
 * receives a refusal result.
 */
async function auditServeOutcome(
  path: SecretCrudPath,
  validated: unknown,
  staff: StaffIdentity,
  deps: SecretCrudDeps,
  result: SecretCrudResult,
  auditCtx: ServeAuditContext
): Promise<void | { reason: 'not_configured' | 'not_staff' }> {
  // When this Worker isolate itself is unconfigured, no ledger audit is expected; when a
  // stale isolate reached a frozen ledger and the ledger returned `not_configured`, audit
  // the refusal so the freeze leaves a durable denial trail.
  if (result.status === 'not_configured' && (deps.crud === null || deps.client === null)) return;
  const descriptor: RouteDescriptor = ROUTE_DESCRIPTORS[path];
  const auditedAction = descriptor.auditedAction;
  const authorizationDenied =
    result.status === 'not_configured' ||
    (result.status === 'refused' && result.reason === 'not_staff');
  // A dev mutation that was attempted settles as its failure action, not a plain denied.
  const failedAction =
    auditCtx.devAttempted && result.status !== 'ok' && !authorizationDenied
      ? descriptor.failedAction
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
    attemptedAction: descriptor.attemptedAction,
    targetEnvironment: descriptor.targetEnvironment,
  };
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
  // A cached Durable Object stub may keep failing after a transport error; recreate it once
  // and retry the audit RPC so post-mutation dev audit records are not dropped. If the retry
  // still fails the caller fails closed with 503.
  const withFreshLedgerRetry = async <T>(run: () => PromiseLike<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      if (deps.freshLedger === undefined) throw error;
      auditCtx.ledger = deps.freshLedger();
      return await run();
    }
  };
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
    const requestId = base.requestId;
    if (requestId !== undefined && base.folder === undefined) {
      const target = await withFreshLedgerRetry(() =>
        auditCtx.ledger.target({
          requestId,
          staffSub: staff.sub,
          now: (deps.now ?? Date.now)(),
        })
      );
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
  // Retrying after an ambiguous RPC failure must not append the same audit event twice.
  base.idempotencyKey = crypto.randomUUID();
  return withFreshLedgerRetry(() => auditCtx.ledger.recordAudit(base, true));
}

export async function serveSecretCrud(
  path: SecretCrudPath,
  body: unknown,
  staff: StaffIdentity,
  deps: SecretCrudDeps
): Promise<SecretCrudResult> {
  // The one parse: routing and both audit passes below share this validated result.
  const parsedBody = parseRouteBody(path, body);
  const validated = parsedBody.result.success ? parsedBody.result.data : null;
  const freshLedger = deps.freshLedger;
  const ledgerDeps: SecretCrudDeps = {
    ...deps,
    ledger: disposingLedger(deps.ledger, deps.ledgerCapability, deps.ledgerDeadlineMs),
    ...(freshLedger === undefined
      ? {}
      : {
          freshLedger: () =>
            disposingLedger(freshLedger(), deps.ledgerCapability, deps.ledgerDeadlineMs),
        }),
  };
  const auditCtx: ServeAuditContext = { devAttempted: false, ledger: ledgerDeps.ledger };
  let result: SecretCrudResult;
  try {
    result = await serveSecretCrudRoutes(parsedBody, staff, ledgerDeps, auditCtx);
  } catch (error) {
    console.error('sts: secret-crud route failed', {
      action: secretCrudAttemptedAction(path),
      targetEnvironment: secretCrudTargetEnvironment(path),
      reason: errorName(error),
    });
    // An uncaught ledger Durable Object RPC failure is an availability error, never HTTP 500.
    // Keep flowing through the audit pass so dev attempts still leave their failure record.
    result = UNAVAILABLE;
  }
  let auditRefusal: void | { reason: 'not_configured' | 'not_staff' };
  try {
    auditRefusal = await auditServeOutcome(path, validated, staff, ledgerDeps, result, auditCtx);
  } catch (error) {
    console.error('sts: secret-crud audit failed', {
      action: secretCrudAttemptedAction(path),
      targetEnvironment: secretCrudTargetEnvironment(path),
      reason: errorName(error),
      outcome: result.status,
    });
    return UNAVAILABLE;
  }
  if (auditRefusal === undefined) return result;
  const denied = refused(auditRefusal.reason);
  try {
    await auditServeOutcome(path, validated, staff, ledgerDeps, denied, auditCtx);
  } catch (error) {
    console.error('sts: secret-crud denial audit failed', {
      action: secretCrudAttemptedAction(path),
      targetEnvironment: secretCrudTargetEnvironment(path),
      reason: errorName(error),
      refusalReason: auditRefusal.reason,
    });
    return UNAVAILABLE;
  }
  return denied;
}

async function serveSecretCrudRoutes(
  parsedBody: ParsedRouteBody,
  staff: StaffIdentity,
  deps: SecretCrudDeps,
  auditCtx: ServeAuditContext
): Promise<SecretCrudResult> {
  const path = parsedBody.path;
  if (deps.crud === null || deps.client === null) return { status: 'not_configured' };
  if (ROUTE_DESCRIPTORS[path].targetEnvironment === 'dev' && deps.devClient === null) {
    return { status: 'not_configured' };
  }
  // For production routes and dev mutations (`access: 'staff'`), entitlement rests on STS's own
  // allowlists — an ordinary customer UTS session fails here even through a compromised BFF.
  // For `dev` reads (`access: 'dev_read'`, served exclusively by the `dev`-only Infisical
  // identity), STS admits any BFF-minted `sts:secret-crud` UTS session and relies on the web BFF's
  // `adminProcedure` to restrict access to Kilo admins.
  if (
    ROUTE_DESCRIPTORS[path].access === 'staff' &&
    !deps.staff.includes(staff.sub) &&
    !deps.superAdmins.includes(staff.sub)
  ) {
    return refused('not_staff');
  }
  // Exact scope per route; decision bindings are confined to the routes that verify them.
  const requiredScope = ROUTE_DESCRIPTORS[path].requiredScope;
  const acceptsWriteBinding = path === STS_SECRET_CRUD_EXECUTE_WRITE_PATH;
  if (
    staff.scope !== requiredScope ||
    (!staffScopeRequiresDecisionBinding(requiredScope) &&
      staff.decisionBinding !== undefined &&
      !(acceptsWriteBinding && staff.decisionBinding.action === SECRET_CRUD_EXECUTE_WRITE_ACTION))
  ) {
    return refused('scope_mismatch');
  }
  const now = deps.now ?? Date.now;
  const prodSlug = deps.crud.environmentSlug;
  const client = deps.client;

  switch (parsedBody.path) {
    case STS_SECRET_CRUD_LIST_METADATA_PATH: {
      if (!parsedBody.result.success) return INVALID;
      const deadlineMs = now() + SECRET_CRUD_ROUTE_DEADLINE_MS.listMetadata;
      const auth = await deps.ledger.authorizeDev({ staffSub: staff.sub });
      if (!auth.ok) return refused(auth.reason);
      const read = await client.listMetadataForCrud(prodSlug, deadlineMs);
      if (read.status !== 'fresh') return UNAVAILABLE;
      return { status: 'ok', secrets: sortMetadata(read.secrets) };
    }

    case STS_SECRET_CRUD_VALIDATE_CREATE_PATH: {
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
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
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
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
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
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
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
      // Issuing a five-minute single-use nonce mutates no secret and records no approval,
      // so only the super-admin allowlist gates it. Freshness is enforced on approve and
      // reject, after the browser reaches the UTS confirmation page and runs its live
      // passkey ceremony, which refreshes the token's auth_time and amr; requiring a
      // fresh step-up here would refuse the very navigation that produces it.
      if (!deps.superAdmins.includes(staff.sub)) return refused('not_super_admin');
      const approvalNonce = bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));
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
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
      const expectedAction =
        path === STS_SECRET_CRUD_APPROVE_PATH
          ? SECRET_CRUD_APPROVAL_ACTIONS[0]
          : SECRET_CRUD_APPROVAL_ACTIONS[1];
      if (
        staff.decisionBinding === undefined ||
        staff.decisionBinding.action === SECRET_CRUD_EXECUTE_WRITE_ACTION ||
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
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
      const slotToken = bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));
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
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
      const deadlineMs = now() + SECRET_CRUD_ROUTE_DEADLINE_MS.executeWrite;
      const mutationDeadlineMs = deadlineMs - SECRET_CRUD_SETTLEMENT_RESERVE_MS;
      const attemptId = crypto.randomUUID();
      // Every blind-write token must carry a decision binding to the exact request and secret
      // value digest it authorizes; verify with constant-time comparison before claiming the
      // slot so an unbound or replayed token is refused 403 without burning the approval.
      const writeBinding = staff.decisionBinding;
      if (
        writeBinding === undefined ||
        writeBinding.action !== SECRET_CRUD_EXECUTE_WRITE_ACTION ||
        writeBinding.request_id !== parsed.data.requestId ||
        !SECRET_CRUD_VALUE_SHA256_PATTERN.test(writeBinding.value_sha256)
      ) {
        return refused('decision_binding_mismatch');
      }
      const submittedDigest = Buffer.from(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parsed.data.value))
      );
      const expectedDigest = Buffer.from(writeBinding.value_sha256, 'hex');
      if (
        submittedDigest.byteLength !== expectedDigest.byteLength ||
        !timingSafeEqual(submittedDigest, expectedDigest)
      ) {
        return refused('decision_binding_mismatch');
      }
      // CRUD writes are literals only: a reference value is refused before the slot is
      // claimed, so this route can never create a cross-key dependency (and a refused
      // syntax check never burns the slot or a direct claim).
      if (hasSecretReferenceSyntax(parsed.data.value)) return refused('reference_not_allowed');
      // Authorize and reserve FIRST: requester identity, approval state and (for legacy
      // slot clients) the slot token are all validated by the atomic claim before any
      // production value is compared, so this route can never serve as an unapproved
      // value-equality oracle. The claim returns the approved target, so no separate
      // preview read is needed; not_found/not_staff/operation_mismatch/not_requester
      // surface from the claim itself.
      let consumed: Awaited<ReturnType<typeof deps.ledger.consumeSlot>>;
      try {
        consumed = await withDeadline(
          Promise.resolve(
            deps.ledger.consumeSlot({
              requestId: parsed.data.requestId,
              requesterSub: staff.sub,
              protocolVersion: 2,
              attemptId,
              deadlineMs: mutationDeadlineMs,
              ...(parsed.data.slotToken === undefined
                ? {}
                : { slotTokenHash: await sha256Hex(parsed.data.slotToken) }),
              now: now(),
            })
          ),
          mutationDeadlineMs,
          now
        );
      } catch (error) {
        console.warn('sts: secret-crud consumeSlot failed; attempting cleanup', {
          requestId: parsed.data.requestId,
          stage: 'consume_slot',
          reason: errorName(error),
        });
        // The claim may have committed `executing` after this RPC timed out: mark only this
        // attempt failed through a fresh stub so its per-key lock and quota are released.
        try {
          auditCtx.ledger = deps.freshLedger?.() ?? deps.ledger;
          await withDeadline(
            Promise.resolve(
              auditCtx.ledger.markFailed({
                requestId: parsed.data.requestId,
                requesterSub: staff.sub,
                failureCode: 'execution_error',
                attemptId,
                now: now(),
              })
            ),
            now() + 5_000,
            now
          );
        } catch (error) {
          console.warn('sts: secret-crud claim timeout cleanup failed', {
            requestId: parsed.data.requestId,
            stage: 'consume_slot_mark_failed',
            reason: errorName(error),
          });
          // Best effort: a stuck claim still fails once the executing grace passes.
        }
        return UNAVAILABLE;
      }
      if (!consumed.ok) {
        return 'deadlineExceeded' in consumed ? UNAVAILABLE : refused(consumed.reason);
      }
      const target = consumed.request;
      // The slot is non-renewable: every post-claim refusal settles the request as failed,
      // so one approval can never be reused to probe /shared equality more than once.
      const settlement = {
        ledger: deps.ledger,
        requestId: parsed.data.requestId,
        requesterSub: staff.sub,
        attemptId,
        now,
      };
      let mutationOutcome: 'not_applied' | 'unknown' = 'not_applied';
      const mutationDeadlineExceeded = () => now() >= mutationDeadlineMs;
      try {
        // Re-run every gate at write time: policy may have changed since approval.
        const gate = checkProductionWriteTarget(deps.policies, target.folder, target.key);
        if (!gate.ok) return await settleFailed(settlement, refused(gate.reason));
        if (mutationDeadlineExceeded()) return await settleFailed(settlement, UNAVAILABLE);
        const shared = await client.readFolderForCrud(
          prodSlug,
          SHARED_SECRET_FOLDER_PATH,
          mutationDeadlineMs
        );
        if (shared.status !== 'fresh') return await settleFailed(settlement, UNAVAILABLE);
        if (mutationDeadlineExceeded()) return await settleFailed(settlement, UNAVAILABLE);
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
        if (mutationDeadlineExceeded()) return await settleFailed(settlement, UNAVAILABLE);
        const entitled = await withDeadline(
          Promise.resolve(
            deps.ledger.stillEntitled({
              requestId: parsed.data.requestId,
              requesterSub: staff.sub,
              now: now(),
            })
          ),
          mutationDeadlineMs,
          now
        );
        // A refusal of the live claim already failed the row inside the ledger, so the key is
        // free again; a frozen or foreign claim has nothing this attempt may settle.
        if (!entitled.ok) return refused(entitled.reason);
        if (mutationDeadlineExceeded()) return await settleFailed(settlement, UNAVAILABLE);
        mutationOutcome = 'unknown';
        const written = await client.writeSecretForCrud({
          environmentSlug: prodSlug,
          folder: target.folder,
          key: target.key,
          value: parsed.data.value,
          operation: target.operation === 'create' ? 'create' : 'update',
          deadlineMs: mutationDeadlineMs,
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
        const settled = await settleExecuted(
          deps,
          {
            requestId: parsed.data.requestId,
            requesterSub: staff.sub,
            infisicalVersion: written.version,
            now: now(),
            deadlineMs,
          },
          auditCtx
        );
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
        return await settleFailedFresh(
          deps,
          auditCtx,
          settlement,
          UNAVAILABLE,
          'execution_error',
          mutationOutcome
        );
      }
    }

    case STS_SECRET_CRUD_EXECUTE_DELETE_PATH: {
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
      // One deadline and one settlement boundary for the whole gate: claim, scan,
      // Axiom, every local tail and the DELETE all run inside the reserved pre-mutation
      // budget, leaving settlement a bounded window after the mutation.
      const deadlineMs = now() + SECRET_CRUD_ROUTE_DEADLINE_MS.executeDelete;
      const mutationDeadlineMs = deadlineMs - SECRET_CRUD_SETTLEMENT_RESERVE_MS;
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
              deadlineMs: mutationDeadlineMs,
              now: now(),
            })
          ),
          mutationDeadlineMs,
          now
        );
      } catch (error) {
        console.warn('sts: secret-crud claimDelete failed; attempting cleanup', {
          requestId: parsed.data.requestId,
          stage: 'claim_delete',
          reason: errorName(error),
        });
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
        } catch (error) {
          console.warn('sts: secret-crud claim timeout cleanup failed', {
            requestId: parsed.data.requestId,
            stage: 'claim_delete_release',
            reason: errorName(error),
          });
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
        attemptId,
        now,
      };
      let mutationOutcome: 'not_applied' | 'unknown' = 'not_applied';
      const mutationDeadlineExceeded = () => now() >= mutationDeadlineMs;
      try {
        const target = claimed.request;
        const release = async (result: SecretCrudResult): Promise<SecretCrudResult> => {
          const settled = await deps.ledger.releaseExecution({
            requestId: parsed.data.requestId,
            requesterSub: staff.sub,
            attemptId,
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
        if (!refs.ok) return await release(refused(refs.reason));
        // One streamed pass over every Infisical environment under a single deadline:
        // references and imports pointing at the target can sit outside production.
        const scan = await client.scanForDelete({
          targetEnvironmentSlug: prodSlug,
          targetFolder: target.folder,
          deadlineMs: mutationDeadlineMs,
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
        if (scan.hidden > 0) return await release(refused('incomplete_visibility'));
        if (scan.referenced) return await release(refused('still_referenced_in_policy'));
        // An importing folder refuses on the scan alone: no workload discovery or Axiom query.
        if (scan.imported) return await release(refused('imported_by_folder'));
        // Reader workloads first: the Axiom check also proves each one's sequence coverage.
        // The refresher lives in this same Worker and stamps its workload-index floor
        // once at deploy, so that one timestamp is also the shared silence clock for
        // producers retired before the per-producer stamp existed — read it for every
        // delete, not only `/shared`.
        const known = await withDeadline(deps.knownWorkloads(), mutationDeadlineMs, now);
        if (known === null) return await release(refused('axiom_unavailable'));
        const indexedSinceMs = known.indexedSinceMs > 0 ? known.indexedSinceMs : null;
        let historical: string[] = [];
        if (target.folder === SHARED_SECRET_FOLDER_PATH) {
          // The index only proves removed workloads' tails once it has watched a whole
          // local-tail window: before that, a workload removed earlier may be missing.
          if (now() - known.indexedSinceMs < LOCAL_DELIVERY_TAIL_WINDOW_MS) {
            return await release(refused('historical_index_warming_up'));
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
          ...(target.folder === SHARED_SECRET_FOLDER_PATH
            ? {}
            : { ownerWorkload: tailWorkloads[0] }),
          now: now(),
          deadlineMs: mutationDeadlineMs,
        });
        if (!axiom.ok) return await release(refused(axiom.reason));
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
          if (mutationDeadlineExceeded()) return await release(refused('axiom_unavailable'));
          const wave = tailWorkloads.slice(at, at + DELETE_TAIL_CONCURRENCY);
          const tails = await withDeadline(
            Promise.all(
              wave.map(workload =>
                deps.deliveryTail(
                  workload,
                  target.key,
                  tailSinceMs,
                  target.folder !== SHARED_SECRET_FOLDER_PATH
                )
              )
            ),
            mutationDeadlineMs,
            now
          );
          for (const [index, tail] of tails.entries()) {
            if (tail === null || !tail.scannedAll)
              return await release(refused('axiom_unavailable'));
            if (tail.deliveriesNamingKey > 0)
              return await release(refused('recent_reads_in_axiom'));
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
                if (!covered) return await release(refused('axiom_unavailable'));
              }
            }
          }
        }
        const entitled = await withDeadline(
          Promise.resolve(
            deps.ledger.stillEntitled({
              requestId: parsed.data.requestId,
              requesterSub: staff.sub,
              now: now(),
            })
          ),
          mutationDeadlineMs,
          now
        );
        // As for a write: the ledger failed the claim with the refusal, so no release is owed.
        if (!entitled.ok) return refused(entitled.reason);
        if (mutationDeadlineExceeded()) {
          // No DELETE was dispatched: release the claim so the approved request can be retried.
          return await release(UNAVAILABLE);
        }
        mutationOutcome = 'unknown';
        const deleted = await client.deleteSecretForCrud({
          environmentSlug: prodSlug,
          folder: target.folder,
          key: target.key,
          deadlineMs: mutationDeadlineMs,
        });
        if (deleted.status === 'not_found') {
          mutationOutcome = 'not_applied';
          return await release(refused('not_found'));
        }
        if (deleted.status === 'conflict') {
          mutationOutcome = 'not_applied';
          return await release(refused('already_exists'));
        }
        if (deleted.status === 'unreachable') {
          mutationOutcome = deleted.mutationOutcome ?? 'unknown';
          return await settleFailed(
            settlement,
            UNAVAILABLE,
            'infisical_unavailable',
            mutationOutcome
          );
        }
        const settled = await settleExecuted(
          deps,
          {
            requestId: parsed.data.requestId,
            requesterSub: staff.sub,
            infisicalVersion: null,
            now: now(),
            deadlineMs,
          },
          auditCtx
        );
        if (settled.kind === 'refused') return refused(settled.reason);
        if (settled.kind === 'unavailable') return UNAVAILABLE;
        return { status: 'ok', request: settled.request };
      } catch (error) {
        if (
          mutationOutcome === 'not_applied' &&
          (error instanceof SecretCrudDeadlineError || mutationDeadlineExceeded())
        ) {
          // The pre-mutation budget was spent before any DELETE was dispatched: release the
          // claim so the approved request stays retryable.
          return await releaseFailedFresh(deps, auditCtx, settlement, UNAVAILABLE);
        }
        return await settleFailedFresh(
          deps,
          auditCtx,
          settlement,
          UNAVAILABLE,
          'execution_error',
          mutationOutcome
        );
      }
    }

    case STS_SECRET_CRUD_DEV_LIST_PATH: {
      if (!parsedBody.result.success) return INVALID;
      const deadlineMs = now() + SECRET_CRUD_ROUTE_DEADLINE_MS.listMetadata;
      const auth = await deps.ledger.authorizeDev({ staffSub: staff.sub, access: 'dev_read' });
      if (!auth.ok) return refused(auth.reason);
      if (deps.devClient === null) return { status: 'not_configured' };
      const read = await deps.devClient.listMetadataForCrud(DEV_ENVIRONMENT_SLUG, deadlineMs);
      if (read.status !== 'fresh') return UNAVAILABLE;
      return { status: 'ok', secrets: sortMetadata(read.secrets) };
    }

    case STS_SECRET_CRUD_DEV_READ_PATH: {
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      const devAuth = await deps.ledger.authorizeDev({ staffSub: staff.sub, access: 'dev_read' });
      if (!devAuth.ok) return refused(devAuth.reason);
      if (deps.devClient === null) return { status: 'not_configured' };
      const read = await deps.devClient.readFolderForCrud(DEV_ENVIRONMENT_SLUG, parsed.data.folder);
      if (read.status !== 'fresh') return UNAVAILABLE;
      const entry = read.entries.find(
        candidate => candidate.path === parsed.data.folder && candidate.name === parsed.data.key
      );
      if (entry === undefined) return refused('not_found');
      return { status: 'ok', value: entry.value, version: entry.version };
    }

    case STS_SECRET_CRUD_DEV_EXPORT_PATH: {
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      const devAuth = await deps.ledger.authorizeDev({ staffSub: staff.sub, access: 'dev_read' });
      if (!devAuth.ok) return refused(devAuth.reason);
      if (deps.devClient === null) return { status: 'not_configured' };
      const read = await deps.devClient.readFolderForCrud(DEV_ENVIRONMENT_SLUG, parsed.data.folder);
      if (read.status !== 'fresh') return UNAVAILABLE;
      // A folder export is all-or-nothing: a value the identity cannot see would be silently dropped.
      if (read.hidden > 0) return refused('incomplete_visibility');
      return {
        status: 'ok',
        entries: read.entries
          .filter(entry => entry.path === parsed.data.folder)
          .map(entry => ({ key: entry.name, value: entry.value }))
          .sort((a, b) => a.key.localeCompare(b.key)),
      };
    }

    case STS_SECRET_CRUD_DEV_WRITE_PATH: {
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      if (isReservedSharedFolder(parsed.data.folder)) {
        return refused('folder_not_canonical_owner');
      }
      // Dev values are literals: CRUD never creates a new Infisical reference.
      if (hasSecretReferenceSyntax(parsed.data.value)) return refused('reference_not_allowed');
      // The attempt is durably audited BEFORE the mutation reaches Infisical, so even
      // a Worker crash or a failed settled-outcome audit cannot hide that it was sent.
      const devAuth = await deps.ledger.authorizeDev({ staffSub: staff.sub, access: 'dev_write' });
      if (!devAuth.ok) return refused(devAuth.reason);
      // Dev secrets mirror production: the same folder and key must exist in
      // production first, checked before any attempt is audited or written.
      const inProduction = await client.hasSecretForCrud(
        prodSlug,
        parsed.data.folder,
        parsed.data.key
      );
      if (inProduction.status !== 'fresh') return UNAVAILABLE;
      if (!inProduction.exists) return refused('not_in_production');
      const auditRefusal = await deps.ledger.recordAudit(
        {
          action: 'dev_write_attempted',
          actorSub: staff.sub,
          outcome: 'success',
          attemptedAction: secretCrudAttemptedAction(path),
          targetEnvironment: DEV_ENVIRONMENT_SLUG,
          folder: parsed.data.folder,
          key: parsed.data.key,
          operation: parsed.data.operation,
        },
        true
      );
      if (auditRefusal !== undefined) return refused(auditRefusal.reason);
      auditCtx.devAttempted = true;
      const writeParams = {
        environmentSlug: DEV_ENVIRONMENT_SLUG,
        folder: parsed.data.folder,
        key: parsed.data.key,
        value: parsed.data.value,
        operation: parsed.data.operation,
      };
      if (deps.devClient === null) return { status: 'not_configured' };
      let written = await deps.devClient.writeSecretForCrud(writeParams);
      if (written.status === 'not_found' && parsed.data.operation === 'create') {
        const ensured = await deps.devClient.ensureFolderForCrud(
          DEV_ENVIRONMENT_SLUG,
          parsed.data.folder
        );
        if (ensured.status !== 'ok') return UNAVAILABLE;
        written = await deps.devClient.writeSecretForCrud(writeParams);
      }
      if (written.status === 'conflict') return refused('already_exists');
      if (written.status === 'not_found') return refused('not_found');
      if (written.status !== 'ok') return UNAVAILABLE;
      return { status: 'ok', version: written.version };
    }

    case STS_SECRET_CRUD_DEV_DELETE_PATH: {
      if (!parsedBody.result.success) return INVALID;
      const parsed = parsedBody.result;
      if (isReservedSharedFolder(parsed.data.folder)) {
        return refused('still_referenced_in_policy');
      }
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
      // The attempt audit is the authorization: the ledger refuses it when dev CRUD is
      // disabled or the actor is not staff, before the mutation reaches Infisical.
      const auditRefusal = await deps.ledger.recordAudit(
        {
          action: 'dev_delete_attempted',
          actorSub: staff.sub,
          outcome: 'success',
          attemptedAction: secretCrudAttemptedAction(path),
          targetEnvironment: DEV_ENVIRONMENT_SLUG,
          folder: parsed.data.folder,
          key: parsed.data.key,
          operation: 'delete',
        },
        true
      );
      if (auditRefusal !== undefined) return refused(auditRefusal.reason);
      auditCtx.devAttempted = true;
      if (deps.devClient === null) return { status: 'not_configured' };
      const deleted = await deps.devClient.deleteSecretForCrud({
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

/**
 * Settles a claimed execution as failed after an unexpected post-claim error. The cached ledger
 * stub may be the one that failed, so every attempt refreshes it and a cleanup transport error
 * never escapes into the outer route catch while the row is still `executing`.
 */
async function settleFailedFresh(
  deps: SecretCrudDeps,
  auditCtx: ServeAuditContext,
  settlement: {
    requestId: string;
    requesterSub: string;
    attemptId?: string;
    now: () => number;
  },
  result: SecretCrudResult,
  failureCode?: string,
  mutationOutcome: 'not_applied' | 'unknown' = 'not_applied'
): Promise<SecretCrudResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      auditCtx.ledger = deps.freshLedger?.() ?? auditCtx.ledger;
    } catch (error) {
      console.warn('sts: secret-crud cleanup stub refresh failed', {
        requestId: settlement.requestId,
        stage: 'settle_failed_fresh',
        attempt: attempt + 1,
        reason: errorName(error),
      });
      // Stub refresh failed: still try cleanup through the current stub.
    }
    try {
      return await settleFailed(
        { ...settlement, ledger: auditCtx.ledger },
        result,
        failureCode,
        mutationOutcome
      );
    } catch (error) {
      console.warn('sts: secret-crud failed settlement retry failed', {
        requestId: settlement.requestId,
        stage: 'mark_failed',
        attempt: attempt + 1,
        reason: errorName(error),
      });
      // Retry once on another fresh stub; cleanup must not throw out of the route.
    }
  }
  console.error('sts: secret-crud failed settlement exhausted', {
    requestId: settlement.requestId,
    outcome: 'cleanup_exhausted',
    mutationOutcome,
  });
  return UNAVAILABLE;
}

/**
 * Releases a delete claim whose pre-mutation budget expired while no DELETE was dispatched.
 * The cached ledger stub may be the one that failed, so every attempt refreshes it; a cleanup
 * transport error never escapes into the outer route catch while the row is still `executing`.
 */
async function releaseFailedFresh(
  deps: SecretCrudDeps,
  auditCtx: ServeAuditContext,
  settlement: {
    requestId: string;
    requesterSub: string;
    attemptId: string;
    now: () => number;
  },
  result: SecretCrudResult
): Promise<SecretCrudResult> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      auditCtx.ledger = deps.freshLedger?.() ?? auditCtx.ledger;
    } catch (error) {
      console.warn('sts: secret-crud release stub refresh failed', {
        requestId: settlement.requestId,
        stage: 'release_failed_fresh',
        attempt: attempt + 1,
        reason: errorName(error),
      });
      // Stub refresh failed: still try the release through the current stub.
    }
    try {
      const settled = await auditCtx.ledger.releaseExecution({
        requestId: settlement.requestId,
        requesterSub: settlement.requesterSub,
        attemptId: settlement.attemptId,
        now: settlement.now(),
      });
      if (!settled.ok && (settled.reason === 'not_staff' || settled.reason === 'not_configured')) {
        return refused(settled.reason);
      }
      return result;
    } catch (error) {
      console.warn('sts: secret-crud release retry failed', {
        requestId: settlement.requestId,
        stage: 'release_execution',
        attempt: attempt + 1,
        reason: errorName(error),
      });
      // Retry once on another fresh stub; cleanup must not throw out of the route.
    }
  }
  console.error('sts: secret-crud release cleanup exhausted', {
    requestId: settlement.requestId,
    outcome: 'cleanup_exhausted',
  });
  return UNAVAILABLE;
}

async function settleFailed(
  {
    ledger,
    requestId,
    requesterSub,
    attemptId,
    now,
  }: {
    ledger: SecretCrudLedger;
    requestId: string;
    requesterSub: string;
    attemptId?: string;
    now: () => number;
  },
  result: SecretCrudResult,
  failureCode: string = result.status === 'refused' ? result.reason : result.status,
  mutationOutcome: 'not_applied' | 'unknown' = 'not_applied'
): Promise<SecretCrudResult> {
  const settled = await ledger.markFailed({
    requestId,
    requesterSub,
    ...(attemptId === undefined ? {} : { attemptId }),
    failureCode: mutationOutcome === 'unknown' ? 'mutation_outcome_unknown' : failureCode,
    now: now(),
  });
  return mutationOutcome === 'not_applied' &&
    !settled.ok &&
    (settled.reason === 'not_staff' || settled.reason === 'not_configured')
    ? refused(settled.reason)
    : result;
}

function sortMetadata<T extends { folder: string; key: string }>(secrets: T[]): T[] {
  return [...secrets].sort((a, b) => `${a.folder}/${a.key}`.localeCompare(`${b.folder}/${b.key}`));
}
