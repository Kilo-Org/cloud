import { NextResponse, type NextRequest } from 'next/server';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { isAppOriginRequest } from '@kilocode/web-shared/lib/admin/admin-guard';
import { isCurrentUserAdmin } from '@/lib/admin/admin-permissions';
import { parseOssSponsorshipListFilters } from '@/lib/oss-sponsorship/constants';
import {
  decodeOssSponsorshipKeysetCursor,
  fetchOssSponsorshipKeysetPage,
  isValidOssSponsorshipKeysetCursor,
  type OssSponsorshipItem,
  type OssSponsorshipKeysetCursor,
} from '@/lib/oss-sponsorship/list-query';
import {
  sponsorshipCsvHeader,
  sponsorshipCsvRow,
  type SponsorshipExportRow,
} from '@/app/admin/oss/export-csv';

const EXPORT_BATCH_SIZE = 200;

// Streaming exports can outlive the default 30s function timeout, which would
// truncate the CSV mid-stream. Match the sibling admin streaming exports.
export const maxDuration = 1800;

function jsonError(error: string, status: number): NextResponse<{ error: string }> {
  return NextResponse.json({ error }, { status });
}

function toExportRow(item: OssSponsorshipItem): SponsorshipExportRow {
  return {
    organizationName: item.organizationName,
    organizationId: item.organizationId,
    email: item.email,
    kiloUserId: item.kiloUserId,
    hasKiloAccount: item.hasKiloAccount,
    hasGitHubIntegration: item.hasGitHubIntegration,
    hasCodeReviewsEnabled: item.hasCodeReviewsEnabled,
    isOnboardingComplete: item.isOnboardingComplete,
    hasCompletedCodeReview: item.hasCompletedCodeReview,
    hasKiloClawInstance: item.hasKiloClawInstance,
    lastCodeReviewDate: item.lastCodeReviewDate,
    tier: item.tier,
    monthlyCreditsUsd: item.monthlyCreditsUsd,
    currentBalanceUsd: item.currentBalanceUsd,
    createdAt: item.createdAt,
  };
}

export async function GET(request: NextRequest): Promise<Response> {
  if (!isAppOriginRequest(request.headers)) {
    return jsonError('Cross-origin request refused', 403);
  }
  const { user, authFailedResponse, webSessionPepper } = await getUserFromAuth({
    adminOnly: true,
  });
  if (authFailedResponse) return authFailedResponse;

  const searchParams = request.nextUrl.searchParams;

  const parsedFilters = parseOssSponsorshipListFilters(searchParams);
  if (!parsedFilters.ok) {
    return jsonError(parsedFilters.error, 400);
  }
  const filters = parsedFilters.filters;
  const sortField = filters.sortField;

  let cursor: OssSponsorshipKeysetCursor | null = null;
  const rawCursor = searchParams.get('cursor');
  if (rawCursor) {
    cursor = decodeOssSponsorshipKeysetCursor(rawCursor);
    if (!cursor || !isValidOssSponsorshipKeysetCursor(cursor, sortField)) {
      return jsonError('Invalid cursor', 400);
    }
  }

  const encoder = new TextEncoder();
  let cancelled = false;
  let headerSent = false;
  let nextCursor: OssSponsorshipKeysetCursor | null = cursor;
  let finished = false;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished || cancelled) return;
      try {
        if (request.signal.aborted) {
          finished = true;
          controller.close();
          return;
        }
        if (!(await isCurrentUserAdmin(user.id, { webSessionPepper }))) {
          finished = true;
          controller.error(new Error('Admin access required'));
          return;
        }
        if (!headerSent) {
          controller.enqueue(encoder.encode(sponsorshipCsvHeader()));
          headerSent = true;
        }
        const page = await fetchOssSponsorshipKeysetPage({
          limit: EXPORT_BATCH_SIZE,
          cursor: nextCursor,
          filters,
        });
        if (cancelled) return;
        if (request.signal.aborted) {
          finished = true;
          controller.close();
          return;
        }
        for (const item of page.items) {
          controller.enqueue(encoder.encode(`\n${sponsorshipCsvRow(toExportRow(item))}`));
        }
        if (page.hasMore && page.nextCursor) {
          nextCursor = page.nextCursor;
        } else {
          finished = true;
          controller.close();
        }
      } catch (error) {
        finished = true;
        controller.error(error);
      }
    },
    cancel() {
      cancelled = true;
      finished = true;
    },
  });

  const filename = `oss-sponsorships-${new Date().toISOString().split('T')[0]}.csv`;
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}
