import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { drainWebAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { webAuthorityHoldEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-events';
import { renewWebAuthorityReadiness } from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';
import { webAuthorityEnabled } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { webAuthorityEnvironment } from '@kilocode/web-shared/lib/uts-bff/web-authority-transport';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { softDeleteUser } from '@/lib/user';

export const maxDuration = 120;
const DRAIN_BUDGET_MS = 45_000;
const MAX_HOLD_ITERATIONS = 32;

type OutboxBatch = Awaited<ReturnType<typeof drainWebAuthority>>;
type HoldOutcome = Awaited<ReturnType<typeof drainWebAuthorityHold>>;

const PROGRESSING_HOLD_OUTCOMES: ReadonlySet<HoldOutcome> = new Set<HoldOutcome>([
  'committed',
  'aborted',
  'pending',
]);

async function drainOutboxWithinBudget(deadline: number, signal: AbortSignal) {
  const totals = { enabled: true, claimed: 0, done: 0, dead: 0, retry: 0, expired: 0 };
  if (signal.aborted) return totals;
  let batches = 0;
  while (!signal.aborted && (batches === 0 || Date.now() < deadline)) {
    const batch: OutboxBatch = await drainWebAuthority();
    if (!batch.enabled) return batch;
    totals.claimed += batch.claimed;
    totals.done += batch.done;
    totals.dead += batch.dead;
    totals.retry += batch.retry;
    totals.expired += batch.expired;
    batches++;
    if (batch.claimed === 0 || (batch.done === 0 && batch.dead === 0)) break;
  }
  return totals;
}

async function drainHoldsWithinBudget(deadline: number, signal: AbortSignal): Promise<HoldOutcome> {
  let attempts = 0;
  let lastProgressing: HoldOutcome | undefined;
  while (
    !signal.aborted &&
    attempts < MAX_HOLD_ITERATIONS &&
    (attempts === 0 || Date.now() < deadline)
  ) {
    const outcome = await drainWebAuthorityHold(undefined, softDeleteUser);
    attempts++;
    if (PROGRESSING_HOLD_OUTCOMES.has(outcome)) {
      lastProgressing = outcome;
      continue;
    }
    if (outcome === 'idle') return lastProgressing ?? 'idle';
    return outcome;
  }
  return lastProgressing ?? 'idle';
}

export async function GET(request: Request) {
  if (!webAuthorityEnabled() || webAuthorityEnvironment() === null) {
    return NextResponse.json({ enabled: false });
  }
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  try {
    const deadline = Date.now() + DRAIN_BUDGET_MS;
    const [counts, holds] = await Promise.all([
      drainOutboxWithinBudget(deadline, request.signal),
      drainHoldsWithinBudget(deadline, request.signal),
    ]);
    // withWebAuthorityReadiness is the single source of truth for global
    // outbox and hold-intent settlement.
    const ready =
      webAuthorityHoldEnabled() &&
      counts.enabled &&
      (await renewWebAuthorityReadiness(request.signal));
    const result = {
      ...counts,
      holds,
      ready,
    };
    console.info('[cron/uts-web-authority] completed', result);
    return NextResponse.json(result, {
      status: !ready ? 503 : 200,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (error) {
    console.error('[cron/uts-web-authority] failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    captureException(error, {
      tags: { endpoint: 'cron/uts-web-authority' },
    });
    return NextResponse.json({ error: 'Authority dispatch failed' }, { status: 500 });
  }
}
