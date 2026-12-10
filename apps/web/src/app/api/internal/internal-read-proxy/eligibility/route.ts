import {
  InternalReadProxyEligibilityRequestSchema,
  type InternalReadProxyEligibilityResponse,
} from '@kilocode/sts-contracts';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { eq } from 'drizzle-orm';
import { NextResponse, type NextRequest } from 'next/server';
import { authorizeInternalStsOnlyRequest } from '@/lib/internal-api-auth';

const NO_STORE = { 'cache-control': 'no-store' };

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

  const rawBody: unknown = await request.json().catch(() => null);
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
      blocked_reason: true,
      internal_read_proxy_generation: true,
    },
  });

  if (!user) {
    return jsonResponse({ status: 'ineligible', reason: 'not_found' });
  }
  if (isBlockedAccount(user)) {
    return jsonResponse({ status: 'ineligible', reason: 'blocked' });
  }
  if (!user.is_admin) {
    return jsonResponse({ status: 'ineligible', reason: 'not_admin' });
  }
  if (!user.can_use_internal_read_proxy) {
    return jsonResponse({ status: 'ineligible', reason: 'permission_revoked' });
  }
  return jsonResponse({
    status: 'eligible',
    permissionGeneration: user.internal_read_proxy_generation,
  });
}
