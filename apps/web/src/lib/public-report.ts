import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';
import type { ZodType } from 'zod';

import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';

export const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// The Vercel edge cache and the in-process cache share one short TTL, so a new
// report reaches readers within minutes of the source changing.
const CACHE_TTL_SECONDS = 300;
const IN_MEMORY_CACHE_TTL_MS = CACHE_TTL_SECONDS * 1000;

export type PublicReportLoadContext = {
  /**
   * Shortens this report's in-memory cache to expire at `expiresAt` (epoch ms),
   * e.g. when the report was built from a shared cache entry with less than
   * the default TTL remaining. Deadlines already in the past are ignored so a
   * last-known-good snapshot falls back to the default TTL.
   */
  setFreshUntil: (expiresAt: number) => void;
};

export type PublicReportOptions<Usage> = {
  /** Loads the report from its source. Throws when the source fails. */
  load: (context: PublicReportLoadContext) => Promise<Usage>;
  schema: ZodType<Usage>;
  source: string;
};

export type PublicReportLoader<Usage> = {
  /** Returns the cached report, or `null` when no report has been loaded yet. */
  loadCached: () => Promise<Usage | null>;
};

export type PublicReport<Usage> = {
  errorMessage: string;
  loader: PublicReportLoader<Usage>;
};

function successResponse<Usage>(usage: Usage): NextResponse {
  return NextResponse.json(usage, {
    headers: {
      ...CORS_HEADERS,
      'Cache-Control': `public, s-maxage=${CACHE_TTL_SECONDS}, stale-while-revalidate=${CACHE_TTL_SECONDS}`,
    },
  });
}

/**
 * Load the report. Throws on source failure so the in-process cache keeps
 * serving the last-known-good value (or `null` when nothing has been cached).
 */
async function fetchReport<Usage>(
  options: PublicReportOptions<Usage>,
  context: PublicReportLoadContext
): Promise<Usage> {
  try {
    return options.schema.parse(await options.load(context));
  } catch (error) {
    captureException(error, {
      tags: { source: options.source },
    });
    throw error;
  }
}

/**
 * Builds the cached report loader shared by the public REST handler and the
 * tRPC procedure.
 *
 * Caching cascades through two layers: the Vercel edge cache (`s-maxage`) and
 * an in-process `createCachedFetch`, both expiring after five minutes. A report
 * built from shared data with less freshness left can shorten its in-memory
 * entry to that deadline instead of starting another full TTL.
 * The in-process cache is created once per report (module scope) and stores
 * pure data, so it is safe to share across requests.
 */
export function createPublicReportLoader<Usage>(
  options: PublicReportOptions<Usage>
): PublicReportLoader<Usage> {
  let freshUntil: number | null = null;
  const getCachedReport = createCachedFetch<Usage | null>(
    () => {
      freshUntil = null;
      return fetchReport(options, {
        setFreshUntil: expiresAt => {
          // A last-known-good snapshot served after a failed refresh can carry
          // a deadline that already passed; keeping the default TTL avoids
          // rebuilding the report on every request during the failure backoff.
          freshUntil = expiresAt > Date.now() ? expiresAt : null;
        },
      });
    },
    IN_MEMORY_CACHE_TTL_MS,
    null,
    {
      name: `publicReport[${options.source}]`,
      ttlMsFor: () => {
        if (freshUntil === null) return IN_MEMORY_CACHE_TTL_MS;
        return Math.min(IN_MEMORY_CACHE_TTL_MS, Math.max(0, freshUntil - Date.now()));
      },
    }
  );

  return {
    loadCached: () => getCachedReport(),
  };
}

/**
 * Builds a cached GET handler for a public report from its shared loader.
 */
export function createPublicReportHandler<Usage>(report: PublicReport<Usage>) {
  return async function GET(): Promise<NextResponse> {
    const usage = await report.loader.loadCached();
    if (usage === null) {
      return NextResponse.json(
        { error: report.errorMessage },
        {
          status: 502,
          headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' },
        }
      );
    }

    return successResponse(usage);
  };
}

export function publicReportOptions(): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: CORS_HEADERS,
  });
}
