import 'server-only';
import crypto from 'node:crypto';
import type { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { IS_DEVELOPMENT } from '@kilocode/web-shared/lib/constants';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';
import { OAUTH_STATE_TTL_SECONDS } from '@/lib/integrations/oauth-state';

// Signed `state` parameter for the Linear-bot account-link OAuth flow.
//
// The Linear callback route is shared between the workspace-install flow
// (which uses `verifyOAuthState` over a different payload shape) and this
// bot-link flow. The `kind: 'linear-bot-link'` discriminator is what lets
// the callback distinguish them — `verifyLinearBotLinkState` actively
// rejects payloads that lack that literal so an install-flow state cannot
// be misinterpreted as a bot-link state, and vice versa.

const KIND = 'linear-bot-link';

export const LINEAR_BOT_LINK_COOKIE = 'kilo_linear_bot_link';
export const LINEAR_BOT_LINK_COOKIE_PATH = '/api/integrations/linear/callback';
const LINEAR_BOT_LINK_BROWSER_PURPOSE = 'linear-bot-link-browser';
const LINEAR_BOT_LINK_STATE_KEY_PREFIX = 'linear-bot-link-state:';

const linearBotLinkStatePayloadSchema = z.object({
  kind: z.literal(KIND),
  userId: z.string().min(1),
  platformIntegrationId: z.string().min(1),
  organizationId: z.string().min(1),
  callbackPath: z.string().startsWith('/'),
});

export type VerifiedLinearBotLinkState = {
  userId: string;
  platformIntegrationId: string;
  organizationId: string;
  callbackPath: string;
};

export type LinearBotLinkStateRecord = {
  userId: string;
  platformIntegrationId: string;
  organizationId: string;
};

const linearBotLinkStateRecordSchema = z.strictObject({
  userId: z.string().min(1),
  platformIntegrationId: z.string().min(1),
  organizationId: z.string().min(1),
});

function stateHash(state: string): string {
  return crypto.createHash('sha256').update(state).digest('hex');
}

function linearBotLinkStateKey(state: string): string {
  return `${LINEAR_BOT_LINK_STATE_KEY_PREFIX}${stateHash(state)}`;
}

function parseLinearBotLinkStateRecord(raw: unknown): LinearBotLinkStateRecord | null {
  if (typeof raw !== 'string') return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  return linearBotLinkStateRecordSchema.safeParse(decoded).data ?? null;
}

export async function createLinearBotLinkState(params: {
  userId: string;
  platformIntegrationId: string;
  organizationId: string;
  callbackPath?: string;
}): Promise<string> {
  return await createSignedToken({
    kind: KIND,
    userId: params.userId,
    platformIntegrationId: params.platformIntegrationId,
    organizationId: params.organizationId,
    callbackPath: params.callbackPath ?? '/linear/link',
  });
}

export async function verifyLinearBotLinkState(
  state: string | null
): Promise<VerifiedLinearBotLinkState | null> {
  return await verifySignedToken(state, {
    ttlSeconds: OAUTH_STATE_TTL_SECONDS,
    parse: payload => {
      const result = linearBotLinkStatePayloadSchema.safeParse(payload);
      if (!result.success) return null;
      return {
        userId: result.data.userId,
        platformIntegrationId: result.data.platformIntegrationId,
        organizationId: result.data.organizationId,
        callbackPath: result.data.callbackPath,
      };
    },
  });
}

export async function rememberLinearBotLinkState(
  state: string,
  record: LinearBotLinkStateRecord
): Promise<void> {
  const validated = linearBotLinkStateRecordSchema.parse(record);
  const redis = await getRedisClient();
  await redis.set(linearBotLinkStateKey(state), JSON.stringify(validated), {
    ex: OAUTH_STATE_TTL_SECONDS,
  });
}

export async function consumeLinearBotLinkState(
  state: string,
  expected: LinearBotLinkStateRecord
): Promise<boolean> {
  const redis = await getRedisClient();
  const raw = await redis.getdel<string>(linearBotLinkStateKey(state));
  const stored = parseLinearBotLinkStateRecord(raw);
  return (
    stored !== null &&
    stored.userId === expected.userId &&
    stored.platformIntegrationId === expected.platformIntegrationId &&
    stored.organizationId === expected.organizationId
  );
}

function serializeLinearBotLinkCookie(value: string, maxAge: number): string {
  return [
    `${LINEAR_BOT_LINK_COOKIE}=${value}`,
    `Path=${LINEAR_BOT_LINK_COOKIE_PATH}`,
    `Max-Age=${maxAge}`,
    'HttpOnly',
    'SameSite=Lax',
    ...(IS_DEVELOPMENT ? [] : ['Secure']),
  ].join('; ');
}

export async function attachLinearBotLinkCookie(
  response: NextResponse,
  input: { userId: string; state: string }
): Promise<void> {
  const token = await createSignedToken({
    purpose: LINEAR_BOT_LINK_BROWSER_PURPOSE,
    userId: input.userId,
    stateHash: stateHash(input.state),
  });
  response.headers.append(
    'Set-Cookie',
    serializeLinearBotLinkCookie(token, OAUTH_STATE_TTL_SECONDS)
  );
}

export async function verifyLinearBotLinkCookie(
  request: NextRequest,
  input: { userId: string; state: string }
): Promise<boolean> {
  const token = request.cookies.get(LINEAR_BOT_LINK_COOKIE)?.value ?? null;
  const expectedHash = Buffer.from(stateHash(input.state), 'hex');
  const verified = await verifySignedToken(token, {
    ttlSeconds: OAUTH_STATE_TTL_SECONDS,
    parse: payload => {
      if (payload.purpose !== LINEAR_BOT_LINK_BROWSER_PURPOSE) return null;
      if (payload.userId !== input.userId) return null;
      if (typeof payload.stateHash !== 'string' || !/^[0-9a-f]{64}$/.test(payload.stateHash)) {
        return null;
      }
      const providedHash = Buffer.from(payload.stateHash, 'hex');
      if (
        providedHash.length !== expectedHash.length ||
        !crypto.timingSafeEqual(providedHash, expectedHash)
      ) {
        return null;
      }
      return { verified: true };
    },
  });
  return verified !== null;
}

export function clearLinearBotLinkCookie(response: Response): void {
  response.headers.append('Set-Cookie', serializeLinearBotLinkCookie('', 0));
}
