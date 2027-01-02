import { WorkerEntrypoint } from 'cloudflare:workers';
import { stubRetryForDeadline, withCallScope, withTimeout } from '@kilocode/worker-utils';
import { KILO_SESSION_ID_PREFIX_PATTERN } from '@kilocode/session-ingest-contracts';
import {
  cloudAgentRunnerAuthorizationSchema,
  cloudAgentSyncAuthorizationSchema,
  cloudAgentSyncUploadRetrySchema,
  type CloudAgentRunnerAuthorization,
  type CloudAgentSyncUploadAuthorizationResult,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { getPgDb } from './db/pg.js';
import {
  readPresenceRunnerGrant,
  readRuntimeCredentialProxyGrant,
  readSessionSyncDescendantState,
} from './sandbox-session/session-rpc.js';
import { getSandboxSessionStub } from './sandbox-session/session-stub.js';
import {
  resolveRuntimeHandleIssuer,
  runtimeHandleVerificationMethod,
  verifyRuntimeCredentialProxyHandle,
} from './runtime-credential-proxy.js';
import { parseRuntimeProxyOriginProof } from './runtime-credential-proxy-origin.js';
import {
  checkOwnedHistoryLineage,
  type StoredHistoryLineageState,
} from './control-plane/session/history-lineage.js';
import type { Env } from './types.js';

const requestSchema = z.strictObject({
  handle: z.string().min(1).max(4096),
  originProof: z.string().max(256).optional(),
  sessionID: z
    .string()
    .regex(new RegExp(`^${KILO_SESSION_ID_PREFIX_PATTERN}[A-Za-z0-9_-]+$`))
    .max(256)
    .optional(),
});

const runnerRequestSchema = z.strictObject({
  handle: requestSchema.shape.handle,
  originProof: z.string().max(256),
});

const PRESENCE_RUNNER_GRANT_METHOD = 'resolvePresenceRunnerGrant';

/** workerd rejects a call to a method the RPC receiver's version does not have. */
function isRpcMethodUnavailable(error: unknown, method: string): boolean {
  return (
    error instanceof Error &&
    error.message.includes('does not implement the method') &&
    error.message.includes(method)
  );
}

/** A receiver that predates the method is a rolling-deploy condition, not a fault. */
class PresenceRunnerGrantUnavailableError extends Error {
  constructor() {
    super('Presence runner grant RPC is not available on the receiver');
    this.name = 'PresenceRunnerGrantUnavailableError';
  }
}

/**
 * The step an upload authorization rejected at, or the budget that ended it. The uploader retries
 * the rejection, so one line per rejection names the failing step: the runtime reports a rejected
 * entrypoint RPC as a hung invocation, and that label alone cannot tell a rejection from a hang.
 */
type UploadAuthorizationStep =
  | 'credential_verification'
  | 'grant_resolution'
  | 'ownership_owner_lookup'
  | 'ownership_roots_lookup'
  | 'ownership_lineage'
  | 'ownership_unproven'
  | 'authorization_issue'
  | 'deadline';

/** A logged name or code is code-shaped: an error message may carry a handle or a session ID. */
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,47}$/;
const ERROR_CODE = /^[A-Za-z0-9_]{1,32}$/;

/**
 * How long one upload authorization may wait for the root's own stored ancestry. The runtime
 * forwards a session's creation to that object, and an upload can read before the delivery lands;
 * the caller's alternative is a 503 and a retry after `Retry-After: 3`. The authorization keeps
 * its 4 s budget: this wait never consumes the reserve the rest of the path needs.
 */
const OWNERSHIP_SETTLE_MS = 1_000;
const OWNERSHIP_SETTLE_RESERVE_MS = 1_500;

/** How many candidate Session Durable Objects one upload probes at once. */
const OWNERSHIP_PROBE_CONCURRENCY = 4;

/** A driver code sits on the error or on the cause a query wrapper keeps. */
function errorCode(error: unknown): string | undefined {
  const own = (error as { code?: unknown } | undefined)?.code;
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  for (const candidate of [own, (cause as { code?: unknown } | undefined)?.code]) {
    if (typeof candidate === 'string' && ERROR_CODE.test(candidate)) return candidate;
  }
  return undefined;
}

/**
 * One diagnostic line per caller-visible rejection. The first outcome reports: a step that
 * rejects reports its own error, and a deadline that fires first keeps the losing step's later
 * rejection from adding a second line for the same request. A deadline names the step it
 * interrupted only while that step is still in flight; a deadline that arrives between steps has
 * no interrupted step to name.
 */
function uploadAuthorizationTrace() {
  let reported = false;
  let inFlight: UploadAuthorizationStep | undefined;

  function report(step: UploadAuthorizationStep, error?: unknown): void {
    if (reported) return;
    reported = true;
    const errorName =
      error instanceof Error && ERROR_NAME.test(error.name) ? error.name : undefined;
    const code = errorCode(error);
    console.warn({
      event: 'session_sync_upload_authorization_failed',
      step,
      ...(step === 'deadline' && inFlight !== undefined ? { pendingStep: inFlight } : {}),
      ...(errorName === undefined ? {} : { errorName }),
      ...(code === undefined ? {} : { code }),
    });
  }

  /** Runs one step under the budget and records whether it is the step in flight. */
  async function run<T>(
    step: UploadAuthorizationStep,
    operation: () => PromiseLike<T>
  ): Promise<T> {
    inFlight = step;
    try {
      return await operation();
    } catch (error) {
      report(step, error);
      throw error;
    } finally {
      // A timer callback cannot run between a step settling and this line, so a deadline that
      // fires later sees no interrupted step.
      inFlight = undefined;
    }
  }

  /** Ends the authorization when its budget is spent before the next step starts. */
  function expire(): never {
    const error = new Error('Native session ownership lookup timed out');
    report('deadline', error);
    throw error;
  }

  return { report, run, expire };
}

type UploadAuthorizationTrace = ReturnType<typeof uploadAuthorizationTrace>;

/** Binding-only authorization. No human credential or general service secret enters the sandbox. */
export class SessionSyncAuthorization extends WorkerEntrypoint<Env> {
  async authorizePresenceRunner(input: unknown): Promise<CloudAgentRunnerAuthorization | null> {
    const deny = (reason: string) => {
      console.warn({ event: 'session_sync_runner_authorization_denied', reason });
      return null;
    };
    const parsed = runnerRequestSchema.safeParse(input);
    if (!parsed.success) return deny('invalid_request');
    const { handle } = parsed.data;
    const originProof = parseRuntimeProxyOriginProof(parsed.data.originProof);
    if (!originProof) return deny('invalid_proof');
    try {
      return await withTimeout(
        (async () => {
          const issuer = resolveRuntimeHandleIssuer(this.env.RUNTIME_HANDLE_ISSUER);
          const claims =
            runtimeHandleVerificationMethod(issuer, handle) === null
              ? null
              : await verifyRuntimeCredentialProxyHandle(this.env, handle, this.ctx);
          if (!claims) return deny('invalid_handle');
          const deadlineAt = Date.now() + 4_000;
          const credential = await withCallScope({ deadlineAt }, () =>
            readPresenceRunnerGrant(
              getSandboxSessionStub(this.env, claims.userId, claims.sessionId, {
                retry: stubRetryForDeadline(deadlineAt),
              }),
              handle,
              originProof
            )
          );
          if (
            !credential ||
            !credential.verifiedAllocationId ||
            credential.userId !== claims.userId
          )
            return deny('grant_not_verified');
          if (claims.exp * 1000 <= Date.now()) return deny('credential_expired');
          return cloudAgentRunnerAuthorizationSchema.parse({
            userID: claims.userId,
            ...(credential.organizationId ? { organizationID: credential.organizationId } : {}),
            expiresAt: claims.exp * 1000,
            instanceID: `hosted-${credential.verifiedAllocationId}`,
          });
        })(),
        4_500,
        'Cloud Agent runner authorization timed out'
      );
    } catch (error) {
      if (isRpcMethodUnavailable(error, PRESENCE_RUNNER_GRANT_METHOD)) {
        // The caller answers 503 and retries, so a receiver that updates during the deploy
        // recovers without a permanent denial. Count the skew apart from real dependency faults.
        console.warn({
          event: 'session_sync_runner_authorization_skew',
          code: 'presence_runner_grant_rpc_unimplemented',
        });
        throw new PresenceRunnerGrantUnavailableError();
      }
      console.warn({
        event: 'session_sync_runner_authorization_failed',
        reason: 'dependency_failure',
      });
      throw error;
    }
  }

  async authorizeUpload(input: unknown): Promise<CloudAgentSyncUploadAuthorizationResult | null> {
    const trace = uploadAuthorizationTrace();
    return withTimeout(
      this.#resolveUpload(input, trace),
      4_500,
      'Cloud Agent upload authorization timed out',
      () => trace.report('deadline')
    );
  }

  async #resolveUpload(
    input: unknown,
    trace: UploadAuthorizationTrace
  ): Promise<CloudAgentSyncUploadAuthorizationResult | null> {
    const deadlineAt = Date.now() + 4_000;
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) return null;
    const { handle, sessionID } = parsed.data;
    const originProof = parseRuntimeProxyOriginProof(parsed.data.originProof);
    const issuer = resolveRuntimeHandleIssuer(this.env.RUNTIME_HANDLE_ISSUER);
    const claims = await trace.run('credential_verification', async () =>
      runtimeHandleVerificationMethod(issuer, handle) === null
        ? null
        : await verifyRuntimeCredentialProxyHandle(this.env, handle, this.ctx)
    );
    if (!claims) return null;
    const credential = await trace.run('grant_resolution', async () => {
      const resolution = await withCallScope({ deadlineAt }, () =>
        // The token is not forwarded: this reads only the grant's identity.
        readRuntimeCredentialProxyGrant(
          getSandboxSessionStub(this.env, claims.userId, claims.sessionId, {
            retry: stubRetryForDeadline(deadlineAt),
          }),
          handle,
          originProof,
          'ingest-binding',
          false,
          // The uploaded session may be a sibling root of the handle's own chat; the Session DO
          // reads that session's own lease for the verified incarnation. Only a named upload
          // carries the upload intent: an identity exchange has no transcript to write and must
          // not depend on the lease, just as legacy ingest and root export do not.
          sessionID,
          ...(sessionID === undefined ? [] : (['session-sync'] as const))
        )
      );
      if (resolution && 'type' in resolution && resolution.type === 'unavailable') {
        throw new Error('Runtime credential proxy unavailable');
      }
      return resolution;
    });
    if (
      !credential ||
      'type' in credential ||
      credential.runtimeAuthorization.userId !== claims.userId
    ) {
      return null;
    }
    // The handle signature binds its own root; scope members only add roots.
    const roots = [
      ...new Set([
        claims.kiloSessionId,
        ...(credential.scopeView?.memberRoots ?? []).map(root => root.kiloSessionId),
      ]),
    ];
    if (sessionID !== undefined && !roots.includes(sessionID)) {
      const db = getPgDb(this.env);
      // Foreign-owner proof: only the retired session row carries ownership evidence. A workspace
      // manifest entry's runtime id is client-supplied when its chat is created, so another
      // owner's entry is a claim, not proof, and must not deny this caller's upload; the row's
      // owner does.
      const [owner] = await trace.run('ownership_owner_lookup', () =>
        db
          .select({
            userId: cli_sessions_v2.kilo_user_id,
            organizationId: cli_sessions_v2.organization_id,
            parentSessionId: cli_sessions_v2.parent_session_id,
            cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
            cloudAgentSessionScopeId: cli_sessions_v2.cloud_agent_session_scope_id,
          })
          .from(cli_sessions_v2)
          .where(eq(cli_sessions_v2.session_id, sessionID))
          .orderBy(desc(eq(cli_sessions_v2.kilo_user_id, claims.userId)))
          .limit(1)
      );

      // Every verified root of this credential: the handle's own root first, then each active
      // scope member with the Cloud Agent session that owns its native lineage. One root may be a
      // standalone session with no workspace manifest, and a sibling chat may hold the ancestry,
      // so all of them are tried under the same deadline.
      const rootPairs = [
        ...new Map(
          [
            { kiloSessionId: claims.kiloSessionId, cloudAgentSessionId: claims.sessionId },
            ...(credential.scopeView?.memberRoots ?? []),
          ].map(root => [`${root.kiloSessionId}\u0000${root.cloudAgentSessionId}`, root])
        ).values(),
      ];
      const authorizedCloudSessionIds = new Set(rootPairs.map(root => root.cloudAgentSessionId));
      const credentialOrganizationId = credential.organizationId ?? null;
      // Scope members whose root pair is absent from the scope view are still authorized by their
      // own user/org-scoped root rows. Resolve them here so a registered child is verified from
      // Postgres ancestry instead of rejected for a missing view entry.
      const lookupOwnedRoots = () =>
        trace.run('ownership_roots_lookup', () =>
          db
            .select({
              sessionId: cli_sessions_v2.cloud_agent_session_id,
              rootId: cli_sessions_v2.session_id,
            })
            .from(cli_sessions_v2)
            .where(
              and(
                eq(cli_sessions_v2.kilo_user_id, claims.userId),
                inArray(cli_sessions_v2.session_id, roots),
                credential.organizationId
                  ? eq(cli_sessions_v2.organization_id, credential.organizationId)
                  : isNull(cli_sessions_v2.organization_id)
              )
            )
        );
      const addAuthorizedRootPairs = (rows: { sessionId: string | null; rootId: string }[]) => {
        for (const row of rows) {
          const cloudSessionId = row.sessionId;
          if (!cloudSessionId) continue;
          if (
            rootPairs.some(
              root =>
                root.kiloSessionId === row.rootId && root.cloudAgentSessionId === cloudSessionId
            )
          ) {
            continue;
          }
          rootPairs.push({ kiloSessionId: row.rootId, cloudAgentSessionId: cloudSessionId });
          authorizedCloudSessionIds.add(cloudSessionId);
        }
      };

      if (owner) {
        const scopeId = owner.cloudAgentSessionScopeId;
        if (
          owner.userId !== claims.userId ||
          (owner.organizationId ?? null) !== credentialOrganizationId ||
          owner.cloudAgentSessionId !== null ||
          owner.parentSessionId === null ||
          scopeId === null
        ) {
          return null;
        }
        if (!authorizedCloudSessionIds.has(scopeId)) {
          addAuthorizedRootPairs(await lookupOwnedRoots());
        }
        if (!authorizedCloudSessionIds.has(scopeId)) return null;
        // The row exists, so its recursive Postgres ancestry is authoritative; sandbox-supplied
        // SQLite lineage must never override a row outside an authorized root's scope.
        let postgresOwned = false;
        for (const root of rootPairs) {
          if (root.cloudAgentSessionId !== scopeId) continue;
          if (Date.now() >= deadlineAt) trace.expire();
          const checked = await trace.run('ownership_lineage', () =>
            withCallScope({ deadlineAt }, () =>
              checkOwnedHistoryLineage({
                env: this.env,
                userId: claims.userId,
                organizationId: credentialOrganizationId,
                sessionId: scopeId,
                rootKiloSessionId: root.kiloSessionId,
                kiloSessionId: sessionID,
              })
            )
          );
          if (checked.status === 'owned') {
            postgresOwned = true;
            break;
          }
        }
        if (!postgresOwned) return null;
      } else {
        const checkedRootStates = new Map<string, StoredHistoryLineageState['state']>();
        const rootKey = (root: { kiloSessionId: string; cloudAgentSessionId: string }) =>
          `${root.kiloSessionId}\u0000${root.cloudAgentSessionId}`;
        type ProbeTarget = {
          kiloSessionId: string;
          cloudAgentSessionId: string;
          settleMs?: number;
        };
        const probeBatch = (targets: readonly ProbeTarget[]): Promise<boolean> => {
          if (targets.length === 0) return Promise.resolve(false);
          if (Date.now() >= deadlineAt) trace.expire();
          return trace.run('ownership_lineage', async () => {
            const controller = new AbortController();
            let owned = false;
            let failure: { error: unknown } | undefined;
            let next = 0;
            // A sibling fault stops new probes but lets probes already in flight finish: one of
            // them may still prove ownership, which wins over the fault. Only a spent deadline
            // aborts them, since no candidate can produce a usable answer after it.
            const recordFailure = (error: unknown, abortInFlight: boolean) => {
              if (owned || failure !== undefined) return;
              failure = { error };
              if (abortInFlight) controller.abort(error);
            };
            const worker = async (): Promise<void> => {
              for (;;) {
                if (owned || failure !== undefined) return;
                const target = targets[next];
                next += 1;
                if (target === undefined) return;
                if (Date.now() >= deadlineAt) {
                  try {
                    trace.expire();
                  } catch (error) {
                    recordFailure(error, true);
                    return;
                  }
                }
                try {
                  const state = await withCallScope({ deadlineAt, signal: controller.signal }, () =>
                    readSessionSyncDescendantState(
                      getSandboxSessionStub(this.env, claims.userId, target.cloudAgentSessionId, {
                        retry: stubRetryForDeadline(deadlineAt),
                      }),
                      target.kiloSessionId,
                      sessionID,
                      target.settleMs ?? 0
                    )
                  );
                  if (owned) return;
                  if (state === 'owned') {
                    owned = true;
                    controller.abort();
                    return;
                  }
                  if (failure === undefined) {
                    checkedRootStates.set(rootKey(target), state);
                  } else {
                    return;
                  }
                } catch (error) {
                  if (owned) return;
                  recordFailure(error, Date.now() >= deadlineAt);
                  return;
                }
              }
            };
            await Promise.all(
              Array.from({ length: Math.min(OWNERSHIP_PROBE_CONCURRENCY, targets.length) }, () =>
                worker()
              )
            );
            if (failure !== undefined && !owned) throw failure.error;
            return owned;
          });
        };

        let owned = await probeBatch(rootPairs);

        // A child session is not a manifest member: its retired row is the only record of the
        // lineage, so it is the last source of ancestry for a scope member without a scope view.
        if (!owned) {
          const rows = await lookupOwnedRoots();
          const seenRootKeys = new Set(checkedRootStates.keys());
          const storedTargets: ProbeTarget[] = [];
          for (const row of rows) {
            const cloudSessionId = row.sessionId;
            if (!cloudSessionId) continue;
            const root = { kiloSessionId: row.rootId, cloudAgentSessionId: cloudSessionId };
            const key = rootKey(root);
            if (seenRootKeys.has(key)) continue;
            seenRootKeys.add(key);
            storedTargets.push(root);
          }
          owned = await probeBatch(storedTargets);
        }
        // Every root answered that the lineage is not stored, but the uploading runtime forwards a
        // session's creation to the handle's own root after the session exists locally, so a first
        // upload of a new descendant can read before that delivery lands. Give that one object the
        // rest of the budget to store its row before the caller is told to retry. The rejection below
        // is unchanged: a session the root still cannot prove is rejected when the budget is spent.
        if (!owned) {
          const handleRoot = rootPairs[0];
          const handleKey = rootKey(handleRoot);
          if (checkedRootStates.get(handleKey) === 'missing') {
            const settleMs = Math.min(
              OWNERSHIP_SETTLE_MS,
              deadlineAt - Date.now() - OWNERSHIP_SETTLE_RESERVE_MS
            );
            if (settleMs > 0) {
              owned = await probeBatch([{ ...handleRoot, settleMs }]);
            }
          }
        }
        if (!owned) {
          const hasMissing = [...checkedRootStates.values()].some(state => state === 'missing');
          if (!hasMissing && checkedRootStates.size > 0) return null;
          // Native capture can arrive before the wrapper's ancestry event. Do not discard pending uploads.
          trace.report('ownership_unproven');
          return cloudAgentSyncUploadRetrySchema.parse({ retryable: 'ownership_unproven' });
        }
      }
    }
    // A hosted session accepts no write without both the authenticated allocation and the
    // producer epoch committed for exactly this runtime incarnation. The epoch fences writes that
    // were already admitted when a wrapper restarts inside the same allocation.
    const hostedProducer = credential.hostedProducer;
    return trace.run('authorization_issue', async () =>
      cloudAgentSyncAuthorizationSchema.parse({
        userID: claims.userId,
        ...(credential.organizationId ? { organizationID: credential.organizationId } : {}),
        expiresAt: claims.exp * 1000,
        ...(hostedProducer === undefined
          ? {}
          : {
              allocationID: hostedProducer.allocationID,
              producerEpoch: hostedProducer.producerEpoch,
            }),
      })
    );
  }
}
