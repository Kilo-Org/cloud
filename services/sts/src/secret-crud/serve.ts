import {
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
  type SecretCrudPath,
  type SecretCrudRefusalReason,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import type { SecretCrudDO } from '../dos/SecretCrudDO';
import type { ManagerConfig } from '../env';
import type { InfisicalClient } from '../infisical/client';
import type { Policy } from '../policy/schema';
import { checkAxiomZeroReads } from './axiom';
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
  | 'releaseExecution'
  | 'acquireWriteClaim'
  | 'releaseWriteClaim'
  | 'recordUnresolvedWrite'
  | 'listUnresolvedWrites'
  | 'clearUnresolvedWrite'
  | 'acquireDeleteFence'
  | 'releaseDeleteFence'
  | 'target'
  | 'markExecuted'
  | 'markFailed'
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
   * The local STS delivery tail for one workload's BundleDO audit stream: deliveries
   * naming the key among rows Axiom may not hold yet. Null refuses the delete.
   */
  deliveryTail: (
    workload: string,
    key: string,
    sinceMs: number
  ) => Promise<{
    deliveriesNamingKey: number;
    unrelayed: number;
    scannedAll: boolean;
    producerHighSeq: number;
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
  /** This STS deployment's environment, for the audit-stream watermark's producer source. */
  stsEnvironment: string;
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
const UNAVAILABLE: SecretCrudResult = { status: 'unavailable', retryAfterSeconds: 30 };
const INVALID: SecretCrudResult = { status: 'invalid_request' };

/**
 * Races `promise` against the delete gate's shared deadline: an RPC that would outlast
 * the budget rejects instead, so no single hop can stretch the gate past 28 s. The
 * underlying call may still settle later; its result is discarded.
 */
async function withDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
  now: () => number
): Promise<T> {
  const remainingMs = deadlineMs - now();
  if (remainingMs <= 0) throw new Error('delete gate deadline exceeded');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('delete gate deadline exceeded')), remainingMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function refused(reason: SecretCrudRefusalReason): SecretCrudResult {
  return { status: 'refused', reason };
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export async function serveSecretCrud(
  path: SecretCrudPath,
  body: unknown,
  staff: StaffIdentity,
  deps: SecretCrudDeps
): Promise<SecretCrudResult> {
  if (deps.crud === null || deps.client === null) return { status: 'not_configured' };
  // Entitlement rests on STS's own allowlists, never on the caller's staff admission: an
  // ordinary customer UTS session must fail here even through a compromised BFF.
  if (!deps.staff.includes(staff.sub) && !deps.superAdmins.includes(staff.sub)) {
    return refused('not_staff');
  }
  const now = deps.now ?? Date.now;
  const prodSlug = deps.crud.environmentSlug;
  const client = deps.client;

  switch (path) {
    case STS_SECRET_CRUD_LIST_METADATA_PATH: {
      if (!SecretCrudListMetadataRequestSchema.safeParse(body).success) return INVALID;
      const read = await client.listMetadataForCrud(prodSlug);
      if (read.status !== 'fresh') return UNAVAILABLE;
      return { status: 'ok', secrets: sortMetadata(read.secrets) };
    }

    case STS_SECRET_CRUD_VALIDATE_CREATE_PATH: {
      const parsed = SecretCrudValidateCreateRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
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
      if (!gate.ok) return refused(gate.reason);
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
        now: now(),
        limit: 200,
        ...(parsed.data.activeCursor === undefined
          ? {}
          : { activeCursor: parsed.data.activeCursor }),
      });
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
      // The challenge itself may ride the base staff scope: the bound approve-scope token
      // can only be minted once this nonce exists. Super-admin + freshness still apply.
      const refusal = approverRefusal(staff, deps.superAdmins, Math.floor(now() / 1000));
      if (refusal !== null) return refused(refusal);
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
      if (staff.scope !== STS_SECRET_CRUD_APPROVE.scope) return refused('step_up_stale');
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
          : await deps.ledger.reject(decision);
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
      const target = await deps.ledger.target({ requestId: parsed.data.requestId, now: now() });
      if (target === null) return refused('not_found');
      if (target.operation === 'delete') return refused('operation_mismatch');
      // A delete is scanning for references right now: no write may land behind its back.
      // The write claim is taken before the slot claim (a fenced write never burns the
      // slot) and held until the Infisical call settles, so a delete fence can never be
      // acquired around a write that was already admitted.
      const writeId = crypto.randomUUID();
      if (!(await deps.ledger.acquireWriteClaim({ writeId, now: now() }))) {
        return refused('delete_in_progress');
      }
      // Released when Infisical confirms an outcome; an uncertain transport outcome
      // (the write may still commit) holds the claim until its TTL expires instead.
      let holdWriteClaim = false;
      try {
        // Authorize and reserve FIRST: requester identity, approval state and the slot token
        // are all validated by the atomic claim before any production value is compared, so
        // this route can never serve as an unapproved value-equality oracle.
        const consumed = await deps.ledger.consumeSlot({
          requestId: parsed.data.requestId,
          requesterSub: staff.sub,
          slotTokenHash: await sha256Hex(parsed.data.slotToken),
          now: now(),
        });
        if (!consumed.ok) return refused(consumed.reason);
        // The slot is non-renewable: every post-claim refusal settles the request as failed,
        // so one approval can never be reused to probe /shared equality more than once.
        const fail = async (result: SecretCrudResult): Promise<SecretCrudResult> => {
          await deps.ledger.markFailed({
            requestId: parsed.data.requestId,
            failureCode: result.status === 'refused' ? result.reason : result.status,
            now: now(),
          });
          return result;
        };
        try {
          // Re-run every gate at write time: policy may have changed since approval.
          const gate = checkProductionWriteTarget(deps.policies, target.folder, target.key);
          if (!gate.ok) return fail(refused(gate.reason));
          const shared = await client.readFolderForCrud(prodSlug, '/shared');
          if (shared.status !== 'fresh') return fail(UNAVAILABLE);
          const valueCheck = checkProductionValue(deps.policies, shared.entries, {
            folder: target.folder,
            key: target.key,
            value: parsed.data.value,
            environmentSlug: prodSlug,
          });
          if (!valueCheck.ok) return fail(refused(valueCheck.reason));
          if (shared.hidden > 0 && !parsed.data.acknowledgeDuplicateOfShared) {
            return fail(refused('incomplete_visibility'));
          }
          const duplicate = await duplicateOfShared(shared.entries, parsed.data.value);
          if (duplicate !== null && !parsed.data.acknowledgeDuplicateOfShared) {
            // Boolean only: the matching key's name never leaves STS.
            return fail({
              status: 'refused',
              reason: 'duplicate_of_shared',
              duplicateOfShared: true,
            });
          }
          const before = await client.readFolderForCrud(prodSlug, target.folder);
          if (before.status !== 'fresh') return fail(UNAVAILABLE);
          const versionBefore =
            before.entries.find(entry => entry.path === target.folder && entry.name === target.key)
              ?.version ?? null;
          const written = await client.writeSecretForCrud({
            environmentSlug: prodSlug,
            folder: target.folder,
            key: target.key,
            value: parsed.data.value,
            operation: target.operation === 'create' ? 'create' : 'update',
          });
          if (written.status === 'conflict' || written.status === 'not_found') {
            // Nothing was written, but the slot stays burned: a fresh request is the retry.
            return fail(refused(written.status === 'conflict' ? 'already_exists' : 'not_found'));
          }
          if (written.status !== 'ok') {
            if (written.uncertain === true) {
              holdWriteClaim = true;
              await deps.ledger.recordUnresolvedWrite({
                writeId,
                environment: prodSlug,
                folder: target.folder,
                key: target.key,
                versionBefore,
                now: now(),
              });
            }
            // Outcome unknown: never retry blindly. The requester files a fresh request.
            await deps.ledger.markFailed({
              requestId: parsed.data.requestId,
              failureCode: 'infisical_unavailable',
              now: now(),
            });
            return UNAVAILABLE;
          }
          const done = await deps.ledger.markExecuted({
            requestId: parsed.data.requestId,
            infisicalVersion: written.version,
            now: now(),
          });
          if (!done.ok) return refused(done.reason);
          return {
            status: 'ok',
            request: done.request,
            version: written.version,
            duplicateOfShared: duplicate !== null,
          };
        } catch {
          // Every post-claim error settles the row: uncertain outcomes fail, never hang.
          await deps.ledger.markFailed({
            requestId: parsed.data.requestId,
            failureCode: 'execution_error',
            now: now(),
          });
          return UNAVAILABLE;
        }
      } finally {
        if (!holdWriteClaim) await deps.ledger.releaseWriteClaim({ writeId });
      }
    }

    case STS_SECRET_CRUD_EXECUTE_DELETE_PATH: {
      const parsed = SecretCrudExecuteDeleteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      // Requester-bound atomic claim first: no cross-caller or concurrent execution.
      const claimed = await deps.ledger.claimDelete({
        requestId: parsed.data.requestId,
        requesterSub: staff.sub,
        now: now(),
      });
      if (!claimed.ok) return refused(claimed.reason);
      // One deadline for the whole gate: scan, Axiom, every local tail and the DELETE.
      const deadlineMs = now() + DELETE_GATE_DEADLINE_MS;
      // Reconcile uncertain writes against live Infisical metadata (no plaintext): a
      // version advance proves the write landed and clears it; anything unproven keeps
      // every delete refused, however old — unresolved writes never auto-expire.
      const unresolved = await withDeadline(deps.ledger.listUnresolvedWrites(), deadlineMs, now);
      if (unresolved.length > 0) {
        const environments = [...new Set(unresolved.map(row => row.environment))];
        let remaining = unresolved.length;
        for (const environment of environments) {
          const metadata = await client.listMetadataForCrud(environment);
          if (metadata.status !== 'fresh') break;
          for (const row of unresolved) {
            if (row.environment !== environment) continue;
            const current = metadata.secrets.find(
              secret => secret.folder === row.folder && secret.key === row.key
            );
            if (current !== undefined && current.version > (row.versionBefore ?? 0)) {
              await deps.ledger.clearUnresolvedWrite({ writeId: row.writeId });
              remaining -= 1;
            }
          }
        }
        if (remaining > 0) {
          await deps.ledger.releaseExecution({ requestId: parsed.data.requestId, now: now() });
          return refused('unresolved_write_pending');
        }
      }
      // Fence out reference-creating writes for the whole scan+mutation window: a write
      // landing mid-scan could create the very reference the scan just cleared.
      const fenced = await deps.ledger.acquireDeleteFence({
        requestId: parsed.data.requestId,
        now: now(),
      });
      if (fenced !== 'acquired') {
        await deps.ledger.releaseExecution({ requestId: parsed.data.requestId, now: now() });
        return refused(fenced);
      }
      try {
        const target = await deps.ledger.target({ requestId: parsed.data.requestId, now: now() });
        if (target === null) return refused('not_found');
        const release = async (result: SecretCrudResult): Promise<SecretCrudResult> => {
          await deps.ledger.releaseExecution({ requestId: parsed.data.requestId, now: now() });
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
        });
        if (scan.status !== 'fresh') {
          await deps.ledger.markFailed({
            requestId: parsed.data.requestId,
            failureCode: 'infisical_unavailable',
            now: now(),
          });
          return UNAVAILABLE;
        }
        if (scan.hidden > 0) return release(refused('incomplete_visibility'));
        if (scan.referenced) return release(refused('still_referenced_in_policy'));
        // Reader workloads first: the Axiom check also proves each one's sequence coverage.
        let historical: string[] = [];
        if (target.folder === '/shared') {
          const known = await withDeadline(deps.knownWorkloads(), deadlineMs, now);
          if (known === null) return release(refused('axiom_unavailable'));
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
          workloads: tailWorkloads,
          now: now(),
          deadlineMs,
        });
        if (!axiom.ok) return release(refused(axiom.reason));
        if (scan.imported) return release(refused('imported_by_folder'));
        // Per-workload local tail: Axiom proves the relayed 720 h history; each reader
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
            Promise.all(wave.map(workload => deps.deliveryTail(workload, target.key, tailSinceMs))),
            deadlineMs,
            now
          );
          for (const [index, tail] of tails.entries()) {
            if (tail === null || !tail.scannedAll) return release(refused('axiom_unavailable'));
            if (tail.deliveriesNamingKey > 0) return release(refused('recent_reads_in_axiom'));
            if (tail.producerHighSeq > 0) {
              const axiomMaxSeq = axiom.axiomMaxSeqByWorkload[wave[index]] ?? 0;
              const covered =
                axiomMaxSeq >= tail.scannedFromSeq - 1 &&
                Math.max(axiomMaxSeq, tail.scannedMaxSeq) >= tail.producerHighSeq;
              if (!covered) return release(refused('axiom_unavailable'));
            }
          }
        }
        const deleted = await client.deleteSecretForCrud({
          environmentSlug: prodSlug,
          folder: target.folder,
          key: target.key,
          deadlineMs,
        });
        if (deleted.status === 'not_found') return release(refused('not_found'));
        if (deleted.status === 'conflict') return release(refused('already_exists'));
        if (deleted.status !== 'ok') {
          await deps.ledger.markFailed({
            requestId: parsed.data.requestId,
            failureCode: 'infisical_unavailable',
            now: now(),
          });
          return UNAVAILABLE;
        }
        const done = await deps.ledger.markExecuted({
          requestId: parsed.data.requestId,
          infisicalVersion: null,
          now: now(),
        });
        if (!done.ok) return refused(done.reason);
        return { status: 'ok', request: done.request };
      } catch {
        await deps.ledger.markFailed({
          requestId: parsed.data.requestId,
          failureCode: 'execution_error',
          now: now(),
        });
        return UNAVAILABLE;
      } finally {
        await deps.ledger.releaseDeleteFence({ requestId: parsed.data.requestId });
      }
    }

    case STS_SECRET_CRUD_DEV_LIST_PATH: {
      if (!SecretCrudDevListRequestSchema.safeParse(body).success) return INVALID;
      const read = await client.listMetadataForCrud(DEV_ENVIRONMENT_SLUG);
      if (read.status !== 'fresh') return UNAVAILABLE;
      return { status: 'ok', secrets: sortMetadata(read.secrets) };
    }

    case STS_SECRET_CRUD_DEV_READ_PATH: {
      const parsed = SecretCrudDevReadRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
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
      const writeId = crypto.randomUUID();
      if (!(await deps.ledger.acquireWriteClaim({ writeId, now: now() }))) {
        return refused('delete_in_progress');
      }
      let holdWriteClaim = false;
      try {
        const before = await client.readFolderForCrud(DEV_ENVIRONMENT_SLUG, parsed.data.folder);
        if (before.status !== 'fresh') return UNAVAILABLE;
        const versionBefore =
          before.entries.find(
            entry => entry.path === parsed.data.folder && entry.name === parsed.data.key
          )?.version ?? null;
        const written = await client.writeSecretForCrud({
          environmentSlug: DEV_ENVIRONMENT_SLUG,
          folder: parsed.data.folder,
          key: parsed.data.key,
          value: parsed.data.value,
          operation: parsed.data.operation,
        });
        if (written.status === 'conflict') return refused('already_exists');
        if (written.status === 'not_found') return refused('not_found');
        if (written.status !== 'ok') {
          if (written.uncertain === true) {
            holdWriteClaim = true;
            await deps.ledger.recordUnresolvedWrite({
              writeId,
              environment: DEV_ENVIRONMENT_SLUG,
              folder: parsed.data.folder,
              key: parsed.data.key,
              versionBefore,
              now: now(),
            });
          }
          return UNAVAILABLE;
        }
        return { status: 'ok', version: written.version };
      } finally {
        if (!holdWriteClaim) await deps.ledger.releaseWriteClaim({ writeId });
      }
    }

    case STS_SECRET_CRUD_DEV_DELETE_PATH: {
      const parsed = SecretCrudDevDeleteRequestSchema.safeParse(body);
      if (!parsed.success) return INVALID;
      if (isMintingFolder(parsed.data.folder)) return refused('minting_folder_blocked');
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

function sortMetadata<T extends { folder: string; key: string }>(secrets: T[]): T[] {
  return [...secrets].sort((a, b) => `${a.folder}/${a.key}`.localeCompare(`${b.folder}/${b.key}`));
}
