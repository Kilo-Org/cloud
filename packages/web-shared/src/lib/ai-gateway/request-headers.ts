import type { NextRequest } from 'next/server';
import { getFraudDetectionHeaders } from '@kilocode/web-shared/lib/fraud-detection-headers';
import {
  GATEWAY_HEADER_VALUE_MAX_LENGTH,
  limitHeaderValue,
} from '@kilocode/web-shared/lib/ai-gateway/header-limits';
import { normalizeProjectId } from '@kilocode/web-shared/lib/normalizeProjectId';
import { BENCHMARK_PROJECT_PREFIX } from '@kilocode/auto-routing-contracts';
import { getXKiloCodeVersionNumber } from '@kilocode/web-shared/lib/userAgent';

export function extractHeaderAndLimitLength(request: NextRequest, name: string) {
  return limitHeaderValue(request.headers.get(name));
}

/**
 * The Kilo client's parent task (session) id, sent by sub-agent sessions. An id longer than the
 * header bound is unknown: truncating it could merge two parents that share a prefix.
 */
export function extractParentSessionId(request: NextRequest) {
  const value = request.headers.get('x-kilocode-parent-taskid')?.trim();
  if (!value || value.length > GATEWAY_HEADER_VALUE_MAX_LENGTH) return null;
  return value;
}

export function extractFraudAndProjectHeaders(request: NextRequest) {
  return {
    fraudHeaders: getFraudDetectionHeaders(request.headers),
    xKiloCodeVersion: request.headers.get('X-KiloCode-Version'),
    projectId: untrustedProjectId(request.headers.get('X-KiloCode-ProjectId')),
    numericKiloCodeVersion:
      getXKiloCodeVersionNumber(request.headers.get('X-KiloCode-Version')) || 0,
  };
}

/**
 * A project id a public caller may write. The benchmark project namespace is reserved: an
 * ordinary request must never attribute usage to a benchmark pool, so anything under the
 * prefix is dropped here, including a malformed lookalike. Only the authenticated benchmark
 * assignment writes one, from the signed assignment rather than a header.
 */
function untrustedProjectId(header: string | null): string | null {
  const projectId = normalizeProjectId(header);
  if (projectId?.includes('\u0000')) return null;
  if (projectId?.startsWith(`${BENCHMARK_PROJECT_PREFIX} `)) return null;
  return projectId;
}
