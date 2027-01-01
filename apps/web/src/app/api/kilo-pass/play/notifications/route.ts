import { captureException } from '@sentry/nextjs';
import * as z from 'zod';
import { OAuth2Client } from 'google-auth-library';

import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { processGooglePlayKiloPassNotification } from '@/lib/kilo-pass/google-play-notifications';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';

const ROUTE = '/api/kilo-pass/play/notifications';
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const ERROR_CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

type PlayRtdnAuthFailureReason =
  | 'config_missing_audience'
  | 'config_missing_service_account_email'
  | 'email_unverified'
  | 'email_mismatch'
  | 'token_verification_failed';

class PlayRtdnAuthError extends Error {
  constructor(readonly reason: PlayRtdnAuthFailureReason) {
    super(reason);
    this.name = 'PlayRtdnAuthError';
  }
}

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

function rawErrorCode(error: unknown): unknown {
  if (typeof error !== 'object' || error === null) return undefined;
  if ('code' in error && error.code !== undefined) return error.code;
  const cause = 'cause' in error ? error.cause : undefined;
  if (typeof cause === 'object' && cause !== null && 'code' in cause) return cause.code;
  return undefined;
}

function sanitizedErrorCode(error: unknown): string | undefined {
  const code = rawErrorCode(error);
  if (code === undefined || code === null) return undefined;
  return typeof code === 'string' && ERROR_CODE_PATTERN.test(code) ? code : 'Unknown';
}

function logAuthFailure(error: unknown): void {
  if (error instanceof PlayRtdnAuthError) {
    console.warn(
      JSON.stringify({
        event: 'google_play_kilo_pass_notification.auth_failed',
        route: ROUTE,
        reason: error.reason,
      })
    );
    return;
  }
  const errorCode = sanitizedErrorCode(error);
  console.warn(
    JSON.stringify({
      event: 'google_play_kilo_pass_notification.auth_failed',
      route: ROUTE,
      reason: 'token_verification_failed',
      errorName: sanitizedErrorName(error),
      ...(errorCode !== undefined && { errorCode }),
    })
  );
}

const GooglePlayNotificationBodySchema = z.object({
  message: z.object({
    data: z.string().min(1),
    messageId: z.string().optional(),
  }),
});

// Lazily constructed so module import order doesn't matter for tests mocking OAuth2Client,
// and so the client's built-in OIDC certificate cache is reused across requests.
let oauth2Client: OAuth2Client | undefined;
function getOAuth2Client(): OAuth2Client {
  oauth2Client ??= new OAuth2Client();
  return oauth2Client;
}

async function verifyGooglePlayRtdnToken(idToken: string): Promise<void> {
  const audience = getEnvVariable('GOOGLE_PLAY_RTDN_PUSH_AUDIENCE');
  if (!audience) {
    throw new PlayRtdnAuthError('config_missing_audience');
  }
  const expectedEmail = getEnvVariable('GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL');
  if (!expectedEmail) {
    throw new PlayRtdnAuthError('config_missing_service_account_email');
  }
  const ticket = await getOAuth2Client().verifyIdToken({ idToken, audience });
  const payload = ticket.getPayload();
  if (!payload?.email || payload.email_verified !== true) {
    throw new PlayRtdnAuthError('email_unverified');
  }
  if (payload.email !== expectedEmail) {
    throw new PlayRtdnAuthError('email_mismatch');
  }
}

export async function POST(request: Request) {
  try {
    const bearerToken = extractBearerToken(request.headers.get('authorization'));
    if (!bearerToken) {
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    try {
      await verifyGooglePlayRtdnToken(bearerToken);
    } catch (error) {
      logAuthFailure(error);
      return Response.json({ error: 'Unauthorized' }, { status: 401 });
    }

    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      // A body that is not JSON can never become valid, so answer 400 and stop
      // Pub/Sub from redelivering it.
      return Response.json({ error: 'Missing Pub/Sub message data' }, { status: 400 });
    }

    const body = GooglePlayNotificationBodySchema.safeParse(rawBody);
    if (!body.success) {
      return Response.json({ error: 'Missing Pub/Sub message data' }, { status: 400 });
    }

    const result = await processGooglePlayKiloPassNotification({
      pubsubMessage: {
        data: body.data.message.data,
        messageId: body.data.message.messageId,
      },
    });
    if ('status' in result && result.status === 'in_flight') {
      return Response.json(result, { status: 503 });
    }
    return Response.json(result);
  } catch (error) {
    // The failure may be a database error that quotes the bound parameters of a
    // purchase-token lookup, so it is sanitized before it is reported.
    captureException(sanitizeErrorForTelemetry(error), {
      tags: { source: 'google_play_kilo_pass_notification' },
    });
    return Response.json({ error: 'Failed to process notification' }, { status: 500 });
  }
}
