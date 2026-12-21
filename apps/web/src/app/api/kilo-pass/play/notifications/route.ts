import { captureException } from '@sentry/nextjs';
import * as z from 'zod';
import { OAuth2Client } from 'google-auth-library';

import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { processGooglePlayKiloPassNotification } from '@/lib/kilo-pass/google-play-notifications';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';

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
    throw new Error('GOOGLE_PLAY_RTDN_PUSH_AUDIENCE is not set');
  }
  const expectedEmail = getEnvVariable('GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL');
  if (!expectedEmail) {
    throw new Error('GOOGLE_PLAY_RTDN_PUSH_SERVICE_ACCOUNT_EMAIL is not set');
  }
  const ticket = await getOAuth2Client().verifyIdToken({ idToken, audience });
  const payload = ticket.getPayload();
  if (!payload?.email || payload.email_verified !== true) {
    throw new Error('Play RTDN push token email is not verified');
  }
  if (payload.email !== expectedEmail) {
    throw new Error('Play RTDN push token email does not match the configured service account');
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
    } catch {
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
