import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import {
  readServerSecret,
  secretUnavailableResponse,
} from '@kilocode/web-shared/lib/server-secret';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { captureException } from '@sentry/nextjs';
import { parseDatabaseMetrics, type DatabaseMetrics } from '@/lib/supabase-pool-metrics';
import { readBoundedResponseText } from '@/lib/bounded-response-body';
import {
  databaseLabelFromRef,
  KNOWN_DATABASE_TARGETS,
} from '@kilocode/web-shared/lib/read-replicas';

/**
 * Supabase project refs to scrape. The canonical read-replica inventory supplies the
 * default targets; an explicitly set SUPABASE_DATABASE_REFS override is still honored
 * during rollout.
 */
const MAX_METRICS_RESPONSE_BYTES = 4 * 1024 * 1024;

function getDatabaseRefs(): string[] {
  const fallback = KNOWN_DATABASE_TARGETS.map(target => target.ref);
  const raw = getEnvVariable('SUPABASE_DATABASE_REFS');
  if (!raw) return fallback;
  const refs = raw
    .split(',')
    .map(ref => ref.trim())
    .filter(Boolean);
  return refs.length > 0 ? refs : fallback;
}

type PoolMetrics = DatabaseMetrics & {
  type: 'db_pool_metrics';
  database: string;
  ref: string;
};

async function scrapeDatabase(
  ref: string,
  serviceRoleKey: string
): Promise<{ metrics: PoolMetrics | null; error: string | null }> {
  const label = databaseLabelFromRef(ref);
  const url = `https://${ref}.supabase.co/customer/v1/privileged/metrics`;
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${btoa(`service_role:${serviceRoleKey}`)}`,
    },
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const error = `HTTP ${response.status} from ${label} (${ref})`;
    captureException(new Error(error));
    return { metrics: null, error };
  }

  const text = await readBoundedResponseText(response, MAX_METRICS_RESPONSE_BYTES);
  const parsed = parseDatabaseMetrics(text);

  return {
    metrics: { type: 'db_pool_metrics', database: label, ref, ...parsed },
    error: null,
  };
}

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  let serviceRoleKey: string;
  try {
    serviceRoleKey = await readServerSecret('SUPABASE_SERVICE_ROLE_KEY');
  } catch (error) {
    const reason = stsSecretReadFailureReason(error);
    console.error(JSON.stringify({ type: 'db_pool_metrics_secret_read_failed', reason }));
    captureException(error, {
      tags: {
        route: '/api/cron/db-pool-metrics',
        operation: 'read_supabase_service_role_key',
        reason,
      },
    });
    return secretUnavailableResponse();
  }
  if (!serviceRoleKey) {
    return NextResponse.json(
      { error: 'SUPABASE_SERVICE_ROLE_KEY not configured' },
      { status: 500 }
    );
  }

  const refs = getDatabaseRefs();
  const results = await Promise.allSettled(refs.map(ref => scrapeDatabase(ref, serviceRoleKey)));

  const errors: string[] = [];

  for (const result of results) {
    if (result.status === 'rejected') {
      const message =
        result.reason instanceof Error ? result.reason.message : String(result.reason);
      errors.push(message);
      captureException(result.reason);
      continue;
    }

    const { metrics, error } = result.value;
    if (error) {
      errors.push(error);
      continue;
    }

    // Emitted as structured JSON → picked up by Vercel log drain → Axiom.
    console.log(JSON.stringify(metrics));
  }

  if (errors.length > 0) {
    console.error(JSON.stringify({ type: 'db_pool_metrics_errors', errors }));
  }

  return NextResponse.json({
    success: errors.length === 0,
    scraped: refs.length - errors.length,
    errors,
    timestamp: new Date().toISOString(),
  });
}
