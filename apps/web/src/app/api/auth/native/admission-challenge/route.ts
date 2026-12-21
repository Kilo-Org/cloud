import { NextResponse } from 'next/server';
import * as z from 'zod';
import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { issueAdmissionChallenge, ChallengeRateLimitError } from '@/lib/auth/native-admission';
import { withRestTiming } from '@kilocode/web-shared/lib/observability/request-timing';
import {
  isSecretUnavailableError,
  secretUnavailableResponse,
} from '@kilocode/web-shared/lib/server-secret';

/**
 * POST /api/auth/native/admission-challenge
 *
 * Issues a server-side attestation challenge for the mobile client.
 *
 * Request body:
 *   { platform: 'ios' | 'android' }
 *
 * Response:
 *   200 { challenge: string, expiresIn: number }
 *   400 invalid request
 *   429 rate limited
 *   503 a server secret could not be read; Retry-After
 */
export const POST = withRestTiming(
  '/api/auth/native/admission-challenge',
  async (request: Request) => {
    const body = await request.json().catch(() => undefined);
    const validation = z.object({ platform: z.enum(['ios', 'android']) }).safeParse(body);

    if (!validation.success) {
      return NextResponse.json({ error: 'INVALID_REQUEST' }, { status: 400 });
    }

    // Extract client IP for rate limiting
    const ipAddress = callerAddressFromHeaders(request.headers);

    try {
      const result = await issueAdmissionChallenge(request, ipAddress);
      return NextResponse.json(result, { status: 200 });
    } catch (error) {
      if (error instanceof ChallengeRateLimitError) {
        return NextResponse.json({ error: 'TOO_MANY_CHALLENGES' }, { status: 429 });
      }
      if (isSecretUnavailableError(error)) return secretUnavailableResponse();
      throw error;
    }
  }
);
