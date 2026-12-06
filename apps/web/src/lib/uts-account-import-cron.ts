import 'server-only';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import type { UtsImportScope } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { webAccountCopyEnabled } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import {
  drainUtsAccounts,
  type SendUtsImport,
} from '@kilocode/web-shared/lib/uts-bff/account-import-drain';
import { legacyWebAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-events';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
  type ScheduledJobMetadata,
} from '@kilocode/worker-utils/scheduled-job-observability';

/** A tick's work budget. The route's 300 s max duration leaves a minute for the response. */
export const WORK_BUDGET_MS = 240_000;

export function createUtsAccountImportCron({
  config,
  send,
  authorityReady,
}: {
  config: () => UtsImportScope | null;
  send: SendUtsImport;
  authorityReady: (deadline: AbortSignal) => Promise<boolean>;
}) {
  return async (request: Request) => {
    const drain = config();
    if (drain === null) {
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
    const metadata: ScheduledJobMetadata = { drain_enabled: true };
    // A tick renews its 75 s drain lease at every wave, so one invocation can use four minutes;
    // the route's 300 s max duration leaves a minute for the final settlements and the release.
    const deadline = AbortSignal.timeout(WORK_BUDGET_MS);
    try {
      const allowed =
        drain.mode === 'canary' ||
        (webAccountCopyEnabled() && !legacyWebAuthorityEnabled()) ||
        (await authorityReady(deadline));
      if (drain.mode === 'all') metadata.drain_authority_ready = allowed;
      if (allowed) {
        const { refusals, ...counts } = await drainUtsAccounts(drain, send, deadline);
        Object.assign(metadata, counts);
        for (const [reason, count] of Object.entries(refusals))
          metadata[`drain_refusal_${reason}`] = count;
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
