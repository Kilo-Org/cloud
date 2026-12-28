import {
  InternalReadProxyEligibilityRequestSchema,
  type InternalReadProxyEligibilityResponse,
} from '@kilocode/sts-contracts';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { evaluateInternalReadProxyEligibility } from '@/lib/admin/admin-permissions';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { authorizeInternalStsOnlyRequest } from '@/lib/internal-api-auth';

// This callback reads the Frankfurt primary DB so live demotions take effect immediately,
// and its caller is the EU internal-read-proxy Worker, so it must run in `fra1` beside both.
export const preferredRegion = 'fra1';

const NO_STORE = { 'cache-control': 'no-store' };
const MAX_BODY_BYTES = 4096;

function jsonResponse(body: InternalReadProxyEligibilityResponse, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/**
 * Live reverse eligibility callback for `services/internal-read-proxy`.
 * Reads from the primary database so demotions, blocks, and generation bumps take effect
 * immediately on the next query.
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await authorizeInternalStsOnlyRequest(
    request,
    'internal_read_proxy_eligibility',
    'internal_read_proxy_eligibility'
  );
  if (auth instanceof Response) return auth;

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    rawBody = null;
  }
  const parsed = InternalReadProxyEligibilityRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400, headers: NO_STORE });
  }

  const user = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, parsed.data.subject),
    columns: {
      id: true,
      is_admin: true,
      can_use_internal_read_proxy: true,
      blocked_at: true,
      blocked_reason: true,
      internal_read_proxy_generation: true,
    },
  });

  return jsonResponse(evaluateInternalReadProxyEligibility(user ?? null));
}
