import { NextResponse } from 'next/server';

import type { DomainSignInEligibility } from '@/lib/auth/email-signin-eligibility';

/**
 * Maps a refused domain sign-in eligibility result to the JSON error response
 * shared by the auth routes. Kept separate from `email-signin-eligibility.ts`
 * so that module stays free of `next/server`.
 */
export function domainSignInEligibilityResponse(
  eligibility: Exclude<DomainSignInEligibility, { ok: true }>
) {
  return NextResponse.json(
    {
      error: eligibility.errorCode,
      ...(eligibility.ssoOrganizationId
        ? { ssoOrganizationId: eligibility.ssoOrganizationId }
        : {}),
    },
    { status: eligibility.status }
  );
}
