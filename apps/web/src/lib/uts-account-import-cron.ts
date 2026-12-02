import 'server-only';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import {
  UTS_WEB_HEARTBEAT_MAX_WINDOW_MS,
  UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS,
} from '@kilocode/uts-contracts';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type { UtsImportConfig } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { runUtsBulkImport } from '@kilocode/web-shared/lib/uts-bff/account-import-bulk';
import { readUtsBulkRun } from '@kilocode/web-shared/lib/uts-bff/account-import-bulk-state';
import type { UtsBulkSend } from '@kilocode/web-shared/lib/uts-bff/account-import-bulk-transport';
import {
  drainUtsAccounts,
  type SendUtsImport,
} from '@kilocode/web-shared/lib/uts-bff/account-import-drain';
import { scanUtsAccountPages } from '@kilocode/web-shared/lib/uts-bff/account-import-scan';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
  type ScheduledJobMetadata,
} from '@kilocode/worker-utils/scheduled-job-observability';

export function createUtsAccountImportCron({
  config,
  send,
  sendBulk,
  authorityReady,
}: {
  config: () => UtsImportConfig;
  send: SendUtsImport;
  sendBulk: UtsBulkSend;
  authorityReady: (deadline: AbortSignal) => Promise<boolean>;
}) {
  return async (request: Request) => {
    const { scan, drain, bulk } = config();
    if (scan === null && drain === null && bulk === undefined) {
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }
    const secret = await readServerSecret('CRON_SECRET').catch(() => '');
    if (!isCronAuthorizationValid(request.headers.get('authorization'), secret)) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const run = createScheduledJobRun({
      jobName: 'web.uts_account_import',
      environment: process.env.VERCEL_ENV,
    });
    const metadata: ScheduledJobMetadata = {
      backfill_mode: bulk?.mode ?? scan?.mode ?? 'off',
      drain_enabled: drain !== null || bulk?.mode === 'all',
    };
    const deadline = AbortSignal.timeout(45_000);

    async function readyDeadline() {
      const started = performance.now();
      if (!(await authorityReady(deadline))) return null;
      const remaining = Math.floor(
        started +
          UTS_WEB_HEARTBEAT_MAX_WINDOW_MS -
          UTS_WEB_HEARTBEAT_CLOCK_SKEW_MS -
          performance.now()
      );
      return remaining > 0 ? AbortSignal.any([deadline, AbortSignal.timeout(remaining)]) : null;
    }
    try {
      if (bulk !== undefined) {
        const active = !deadline.aborted && (await readUtsBulkRun(bulk)) !== null;
        metadata.batch_active = active;
        const ready = !active ? null : bulk.mode === 'dry-run' ? deadline : await readyDeadline();
        if (bulk.mode === 'all' && active) metadata.drain_authority_ready = ready !== null;
        if (ready) {
          const result = await runUtsBulkImport(bulk, sendBulk, ready);
          metadata.batch_active = result.active;
          if (result.active) {
            const { refusals, drainRefusals, deliveryCounts, active: _, ...counts } = result;
            Object.assign(metadata, counts);
            for (const [reason, count] of Object.entries(refusals))
              metadata[`scan_refusal_${reason}`] = count;
            for (const [reason, count] of Object.entries(drainRefusals))
              metadata[`drain_refusal_${reason}`] = count;
            for (const [kind, count] of Object.entries(deliveryCounts))
              metadata[`batch_delivery_${kind}`] = count;
          }
        }
      }
      if (scan !== null) {
        const page = await scanUtsAccountPages(scan, AbortSignal.timeout(20_000));
        Object.assign(metadata, {
          scan_state: page.state,
          scan_pages: page.pages,
          candidate_count: page.candidates,
          eligible_count: page.eligible,
          queued_count: page.queued,
        });
        for (const [reason, count] of Object.entries(page.refusals))
          metadata[`scan_refusal_${reason}`] = count;
      }
      if (drain !== null) {
        const ready = drain.mode === 'canary' ? deadline : await readyDeadline();
        if (drain.mode === 'all') metadata.drain_authority_ready = ready !== null;
        if (ready) {
          const { refusals, ...counts } = await drainUtsAccounts(drain, send, ready);
          Object.assign(metadata, counts);
          for (const [reason, count] of Object.entries(refusals))
            metadata[`drain_refusal_${reason}`] = count;
        }
      }
      emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, metadata));
      return Response.json(metadata, { headers: { 'Cache-Control': 'no-store' } });
    } catch {
      metadata.invariant_failure_count = 1;
      emitScheduledJobEvent(
        buildScheduledJobFailureEvent({
          context: run,
          jobName: run.jobName,
          environment: run.environment,
          metadata,
          error: new Error('UTS account import cron did not settle'),
        })
      );
      return Response.json({ error: 'UTS account import cron failed' }, { status: 500 });
    }
  };
}
