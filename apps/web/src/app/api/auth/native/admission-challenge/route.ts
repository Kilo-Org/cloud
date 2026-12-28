import { NextResponse } from 'next/server';
import { AdmissionChallengeRequestSchema } from '@kilocode/app-shared/auth';
import { callerAddressFromHeaders } from '@/lib/auth/caller-address';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { isDeclaredCrossOriginSubmission } from '@/lib/auth/same-origin';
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
 *   403 a browser submitted it from another origin
 *   413 body exceeds the byte limit
 *   429 rate limited
 *   503 a server secret could not be read; Retry-After
 */
export const POST = withRestTiming(
  '/api/auth/native/admission-challenge',
  async (request: Request) => {
    // The challenge quota is per address, so another site must not spend a visitor's allowance.
    if (isDeclaredCrossOriginSubmission(request)) {
      return NextResponse.json({ error: 'INVALID_ORIGIN' }, { status: 403 });
    }

    let body: unknown;
    try {
      body = await readBoundedJson(request, 1024);
    } catch (error) {
      if (error instanceof BoundedJsonTooLargeError) {
        return NextResponse.json({ error: 'PAYLOAD_TOO_LARGE' }, { status: 413 });
      }
      throw error;
    }
    const validation = AdmissionChallengeRequestSchema.safeParse(body);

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
