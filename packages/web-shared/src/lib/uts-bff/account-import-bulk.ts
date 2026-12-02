import 'server-only';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS,
  ACCOUNT_IMPORT_BATCH_MAX_BYTES,
  accountImportSnapshotDigest,
  AccountImportRequestSchema,
} from '@kilocode/uts-contracts';
import type { UtsBulkImportRun } from './account-import-config';
import { loadUtsAccountSnapshots } from './account-snapshot';
import { isDeferredUtsImportSource } from './account-import-source';
import { createUtsImportContinuityReader } from './account-import-provider-registration';
import {
  importAuthorityGap,
  oldestUtsImportSeconds,
  type UtsImportSettlement,
} from './account-import-outbox';
import { readUtsBulkProgress, scanUtsBulkPartitionPage } from './account-import-bulk-scan';
import {
  acquireUtsBulkPartition,
  claimUtsBulkAccounts,
  listUtsBulkPartitions,
  pauseUtsBulkDispatch,
  readUtsBulkRun,
  releaseUtsBulkPartition,
  reserveUtsBulkDispatch,
  settleUtsBulkAccounts,
  type UtsBulkClaim,
  type UtsBulkOwner,
  type UtsBulkSettlement,
} from './account-import-bulk-state';
import type { UtsBulkAdmission, UtsBulkSend } from './account-import-bulk-transport';
import type { ImportAuthorityFence } from './web-authority-admission';

const ENVELOPE_BYTES = '{"accounts":[]}'.length;
const MIN_RETRY_MS = 30_000;
const MAX_SENDER_BACKOFF_MS = 60_000;
const SENDER_JITTER_MS = 15_000;
const WORK_WINDOW_MS = 45_000;
const PREPARED_MAX_AGE_MS = 5_000;
const MAX_PERMIT_RTT_MS = 500;
const MAX_PACING_WAIT_MS = 1_100;
const workBudget: UtsImportSettlement = { status: 'pending', reason: 'work_budget', retryMs: 0 };
const needsReconciliation: UtsImportSettlement = {
  status: 'conflict',
  reason: 'needs_reconciliation',
};

function backoff(claim: UtsBulkClaim): number {
  return MIN_RETRY_MS * 2 ** Math.min(claim.attempts - 1, 5);
}

/** One bounded tick. The caller has already checked authenticated receiver readiness for `all`. */
export async function runUtsBulkImport(
  request: UtsBulkImportRun,
  send: UtsBulkSend,
  budget: AbortSignal,
  makeContinuityReader = createUtsImportContinuityReader
) {
  const counts = {
    claimed_count: 0,
    completed_count: 0,
    authority_reconciliation_count: 0,
    retry_count: 0,
    throttled_count: 0,
    sender_failure_count: 0,
    invariant_failure_count: 0,
    conflict_count: 0,
    readmitted_count: 0,
    cleared_claim_count: 0,
    dispatch_request_count: 0,
    dispatch_bytes: 0,
    scan_pages: 0,
  };
  const drainRefusals: Record<string, number> = {};
  const deliveryCounts: Record<string, number> = {};
  const abort = new AbortController();
  const deadline = AbortSignal.any([budget, abort.signal, AbortSignal.timeout(WORK_WINDOW_MS)]);
  const activeRun = deadline.aborted ? null : await readUtsBulkRun(request);
  if (activeRun === null) return { active: false as const };
  const run = activeRun;
  const readRegistration = makeContinuityReader(deadline);
  const readContinuity = createUtsImportContinuityReader(deadline, async () => {
    const result = await readRegistration();
    if (result.status === 'unavailable' && result.retryAfterMs > 0) {
      await pauseUtsBulkDispatch(result.retryAfterMs);
    }
    return result;
  });
  let registrationRetryAfterMs: number | null = null;
  const partitions = await listUtsBulkPartitions();
  const lanes = new Map<number, (typeof partitions)[number][]>();
  for (const partition of partitions) {
    const lane = lanes.get(partition.lane);
    if (lane) lane.push(partition);
    else lanes.set(partition.lane, [partition]);
  }

  // One local waiter polls the global permit at a time. Independent instances still coordinate
  // in PostgreSQL. A committed stop leaves at most one granted/in-flight batch per lane;
  // a grant round trip over 500ms is discarded even after a process pause.
  let permitQueue = Promise.resolve();
  function permit(
    owner: UtsBulkOwner,
    claims: readonly UtsBulkClaim[],
    versions: readonly (ImportAuthorityFence | undefined)[],
    admissions: readonly UtsBulkAdmission[],
    preparedAt: number,
    signal: AbortSignal
  ) {
    const turn = permitQueue.then(async () => {
      while (!signal.aborted && performance.now() - preparedAt < PREPARED_MAX_AGE_MS) {
        const start = performance.now();
        const result = await reserveUtsBulkDispatch(owner, run, claims, versions, admissions);
        if (result.kind === 'granted') {
          return Math.min(start + MAX_PERMIT_RTT_MS, preparedAt + PREPARED_MAX_AGE_MS);
        }
        if (result.kind === 'fence') return 'fence';
        if (result.kind === 'stopped' || result.ms > MAX_PACING_WAIT_MS) return null;
        await sleep(result.ms, undefined, { signal }).catch(() => undefined);
      }
      return null;
    });
    permitQueue = turn.then(
      () => undefined,
      () => undefined
    );
    return turn;
  }

  async function settle(owner: UtsBulkOwner, decisions: readonly UtsBulkSettlement[]) {
    const settled = await settleUtsBulkAccounts(owner, decisions);
    counts.cleared_claim_count += decisions.length - settled.length;
    for (const row of settled) {
      if (row.status === 'completed') {
        counts.completed_count++;
        if (row.reason === importAuthorityGap.reason) counts.authority_reconciliation_count++;
      } else if (row.status === 'pending') {
        if (row.readmitted) counts.readmitted_count++;
        else if (row.reason !== 'work_budget') counts.retry_count++;
      } else if (row.status === 'conflict') counts.conflict_count++;
      if (row.status !== 'completed' && row.reason !== 'work_budget')
        drainRefusals[row.reason] = (drainRefusals[row.reason] ?? 0) + 1;
    }
  }

  async function deliver(owner: UtsBulkOwner, claims: UtsBulkClaim[]) {
    const { rows: sourceById, preparedAt } = await loadUtsAccountSnapshots(
      claims.map(claim => claim.userId),
      'bulk',
      readContinuity
    );
    if (deadline.aborted) {
      await settle(
        owner,
        claims.map(claim => ({ claim, settlement: workBudget }))
      );
      return false;
    }
    const decisions: UtsBulkSettlement[] = [];
    const wire: {
      claim: UtsBulkClaim;
      encoded: string;
      bytes: number;
      version: number;
      fence?: ImportAuthorityFence;
      admission?: UtsBulkAdmission;
    }[] = [];
    for (const claim of claims) {
      const source = sourceById.get(claim.userId);
      if (!source) throw new Error('Incomplete Web UTS bulk snapshot read');
      if (source.outcome === 'temporarily_unavailable') {
        registrationRetryAfterMs = Math.max(registrationRetryAfterMs ?? 0, source.retryAfterMs);
        decisions.push({
          claim,
          settlement: {
            status: 'pending',
            reason: source.reason,
            retryMs: Math.max(backoff(claim), source.retryAfterMs),
          },
        });
        continue;
      }
      if (source.outcome !== 'snapshot') {
        const { reason } = source;
        const settlement: UtsImportSettlement =
          reason === 'account_missing' || reason === 'account_deleted'
            ? { status: 'deleted', reason }
            : reason === 'account_deletion_in_progress' || isDeferredUtsImportSource(reason)
              ? { status: 'pending', reason, retryMs: backoff(claim) }
              : { status: 'refused', reason };
        decisions.push({ claim, settlement });
        continue;
      }
      const parsed = AccountImportRequestSchema.safeParse(source.snapshot);
      if (parsed.success && parsed.data.app_user_id === claim.userId) {
        const { fence } = source;
        const admission = fence && {
          epoch: fence.epoch,
          subject: fence.subject,
          sourceVersion: fence.version,
          snapshotDigest: await accountImportSnapshotDigest(parsed.data),
        };
        const encoded = JSON.stringify(
          admission
            ? {
                ...parsed.data,
                enrollment: { epoch: admission.epoch, snapshotDigest: admission.snapshotDigest },
              }
            : parsed.data
        );
        const bytes = Buffer.byteLength(encoded);
        if (bytes + ENVELOPE_BYTES <= ACCOUNT_IMPORT_BATCH_MAX_BYTES) {
          wire.push({
            claim,
            encoded,
            bytes,
            version: parsed.data.source_version,
            fence,
            admission,
          });
          continue;
        }
      }
      counts.invariant_failure_count++;
      decisions.push({
        claim,
        settlement: { status: 'refused', reason: 'invalid_snapshot_contract' },
      });
    }

    let continueWork = true;
    let chunkLimit = ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS;
    for (let offset = 0; offset < wire.length;) {
      let end = offset;
      let bytes = ENVELOPE_BYTES;
      while (end < wire.length && end - offset < chunkLimit) {
        const addition = wire[end].bytes + Number(offset !== end);
        if (bytes + addition > ACCOUNT_IMPORT_BATCH_MAX_BYTES) break;
        bytes += addition;
        end++;
      }
      const chunk = wire.slice(offset, end);
      let selected = chunk;
      const delivery = await send(
        {
          accounts: chunk.map(({ claim, encoded }) => ({ app_user_id: claim.userId, encoded })),
          admissions: chunk.flatMap(item => item.admission ?? []),
          preparedUntil: preparedAt + PREPARED_MAX_AGE_MS,
        },
        (signal, admitted) => {
          if (admitted) selected = admitted.map(index => chunk[index]);
          return permit(
            owner,
            selected.map(item => item.claim),
            selected.map(item => item.fence),
            selected.flatMap(item => item.admission ?? []),
            preparedAt,
            signal
          );
        },
        deadline,
        async () => {
          const result = await reserveUtsBulkDispatch(
            owner,
            run,
            chunk.map(item => item.claim),
            chunk.map(item => item.fence),
            null
          );
          return result.kind === 'fence' ? 'fence' : result.kind === 'granted';
        }
      );
      if (delivery.kind === 'admission_refused') selected = [];
      // A fence miss on a multi-account chunk retries it one account at a time, so only the
      // failing account defers. A single-account miss is handled below.
      if (delivery.kind === 'fenced' && chunk.length > 1) {
        chunkLimit = 1;
        continue;
      }
      offset = end;
      if (
        delivery.kind === 'answered' ||
        (delivery.kind === 'unavailable' && delivery.credentialStarted)
      ) {
        counts.dispatch_request_count++;
        counts.dispatch_bytes +=
          selected === chunk
            ? bytes
            : selected.reduce(
                (sum, item, index) => sum + item.bytes + Number(index > 0),
                ENVELOPE_BYTES
              );
      }
      const deliveryKey =
        delivery.kind === 'unavailable'
          ? `${delivery.reason}_${delivery.status ?? 'no_status'}`
          : delivery.kind;
      deliveryCounts[deliveryKey] = (deliveryCounts[deliveryKey] ?? 0) + 1;
      if (selected !== chunk) {
        const admitted = new Set(selected);
        for (const item of chunk) {
          if (admitted.has(item)) continue;
          decisions.push({
            claim: item.claim,
            settlement: {
              status: 'pending',
              reason: 'authority_work_pending',
              retryMs: backoff(item.claim),
            },
          });
        }
      }
      if (delivery.kind === 'admission_refused') continue;
      // The authority fence moved after preparation. Defer only this chunk and keep draining
      // independent work, so a repeatedly contended account cannot hold the lane.
      if (delivery.kind === 'fenced') {
        for (const { claim } of selected) {
          decisions.push({
            claim,
            settlement: {
              status: 'pending',
              reason: 'authority_work_pending',
              retryMs: backoff(claim),
            },
          });
        }
        continue;
      }
      const senderFailed = delivery.kind === 'unavailable' && delivery.reason !== 'work_budget';
      // Receiver pacing is independent of claims, owner survival, deletion and the pending
      // settlement transaction. A SQL failure after this write cannot erase the cooldown.
      if (delivery.kind !== 'not_started' && (senderFailed || delivery.retryAfterMs > 0)) {
        await pauseUtsBulkDispatch(
          Math.max(senderFailed ? MIN_RETRY_MS : 0, delivery.retryAfterMs)
        );
        continueWork = false;
      }
      if (delivery.kind === 'answered') {
        const answers = new Map(delivery.answer.results.map(row => [row.app_user_id, row]));
        for (const { claim, version, admission } of selected) {
          const answer = answers.get(claim.userId);
          if (!answer) throw new Error('Incomplete Web UTS bulk receipt');
          let settlement: UtsImportSettlement;
          switch (answer.outcome) {
            case 'imported':
            case 'already_imported':
              settlement = { status: 'completed', reason: answer.outcome, sourceVersion: version };
              break;
            case 'retry_later':
              settlement =
                answer.error === 'item_unavailable' && admission
                  ? needsReconciliation
                  : {
                      status: 'pending',
                      reason:
                        answer.error === 'item_rolled_back' || answer.error === 'item_not_started'
                          ? 'item_unavailable'
                          : answer.error,
                      retryMs: Math.max(backoff(claim), delivery.retryAfterMs),
                    };
              break;
            case 'refused': {
              const { error } = answer;
              if (error === 'stale' && admission) settlement = needsReconciliation;
              else if (error === 'enrollment_not_admitted' || error === 'stale')
                settlement = {
                  status: 'pending',
                  reason: error === 'stale' ? error : 'authority_work_pending',
                  retryMs: Math.max(backoff(claim), delivery.retryAfterMs),
                };
              else if (error === 'deleted') settlement = { status: 'deleted', reason: error };
              else settlement = { status: 'conflict', reason: error };
              break;
            }
          }
          decisions.push({ claim, settlement });
        }
      } else if (delivery.kind === 'unavailable') {
        const throttled = delivery.status === 429;
        const invariant =
          delivery.reason === 'invalid_receipt' ||
          (delivery.reason === 'http_status' &&
            delivery.status !== null &&
            !throttled &&
            delivery.status < 500);
        if (throttled) counts.throttled_count++;
        else if (senderFailed) counts.sender_failure_count++;
        if (invariant) counts.invariant_failure_count++;
        continueWork = false;
        const ambiguous =
          delivery.credentialStarted &&
          (delivery.reason !== 'http_status' || (delivery.status ?? 0) >= 500);
        for (const { claim, admission } of selected)
          decisions.push({
            claim,
            settlement:
              ambiguous && admission
                ? needsReconciliation
                : {
                    status: 'pending',
                    reason: throttled
                      ? 'throttled'
                      : invariant
                        ? 'unexpected_reply'
                        : 'sender_unavailable',
                    retryMs:
                      Math.max(
                        invariant
                          ? backoff(claim)
                          : Math.min(backoff(claim), MAX_SENDER_BACKOFF_MS),
                        delivery.retryAfterMs
                      ) + (invariant ? 0 : Math.floor(Math.random() * SENDER_JITTER_MS)),
                  },
          });
      } else {
        for (const { claim } of selected) decisions.push({ claim, settlement: workBudget });
        continueWork = false;
      }
      if (!continueWork || deadline.aborted) {
        for (; offset < wire.length; offset++)
          decisions.push({ claim: wire[offset].claim, settlement: workBudget });
      }
    }
    await settle(owner, decisions);
    return continueWork;
  }

  const workers = await Promise.allSettled(
    Array.from(lanes.values(), async lane => {
      if (deadline.aborted) return;
      const lease = await acquireUtsBulkPartition(lane[0], run);
      if (lease === null) return;
      const ranges = lane.map(range => ({ ...range, ownerId: lease.ownerId }));
      try {
        let index = 0;
        while (!deadline.aborted && ranges.length > 0) {
          const owner = ranges[index];
          if (run.mode === 'all') {
            const claims = await claimUtsBulkAccounts(
              owner,
              run,
              Math.min(run.rate, ACCOUNT_IMPORT_BATCH_MAX_ACCOUNTS)
            );
            counts.claimed_count += claims.length;
            if (claims.length > 0) {
              if (!(await deliver(owner, claims))) return;
              index = (index + 1) % ranges.length;
              continue;
            }
          }
          const page = await scanUtsBulkPartitionPage(owner, run, deadline, readContinuity);
          if ('candidates' in page && (page.candidates ?? 0) > 0) counts.scan_pages++;
          if (page.state === 'stopped') return;
          if (page.state === 'registration_unavailable') {
            registrationRetryAfterMs = Math.max(registrationRetryAfterMs ?? 0, page.retryAfterMs);
          }
          // The last partial page can admit work; revisit it before leaving this range.
          if (page.state === 'advanced' || (page.state === 'finished' && (page.queued ?? 0) > 0)) {
            index = (index + 1) % ranges.length;
          } else {
            ranges.splice(index, 1);
            if (index === ranges.length) index = 0;
          }
        }
      } catch (error) {
        abort.abort();
        throw error;
      } finally {
        await releaseUtsBulkPartition(lease);
      }
    })
  );
  if (workers.some(worker => worker.status === 'rejected'))
    throw new Error('UTS partition work failed');
  return {
    active: true as const,
    partition_count: partitions.length,
    owner_lane_count: lanes.size,
    ...counts,
    registration_unavailable: registrationRetryAfterMs !== null,
    registration_retry_after_ms: registrationRetryAfterMs ?? 0,
    ...(await readUtsBulkProgress(run)),
    oldest_pending_seconds: run.mode === 'all' ? await oldestUtsImportSeconds({ mode: 'all' }) : 0,
    drainRefusals,
    deliveryCounts,
  };
}
