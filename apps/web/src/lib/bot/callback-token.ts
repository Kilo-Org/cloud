import 'server-only';
import { createHmac, timingSafeEqual } from 'crypto';
import { deriveCallbackToken, verifyCallbackToken } from '@kilocode/worker-utils/callback-token';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

async function readCallbackTokenSecret(): Promise<string> {
  const secret = await readServerSecret('CALLBACK_TOKEN_SECRET').catch(() => {
    throw new Error('Bot callback credentials unavailable');
  });
  if (!secret) {
    throw new Error('CALLBACK_TOKEN_SECRET is not configured');
  }
  return secret;
}

export const BOT_CALLBACK_TOKEN_SCOPE = 'bot-session-callback';

const BOT_CALLBACK_PROOF_SCOPE = 'bot-session-callback-proof';

export async function deriveBotCallbackProof(botRequestId: string, callbackStep: number) {
  return deriveCallbackToken({
    secret: await readCallbackTokenSecret(),
    scope: BOT_CALLBACK_PROOF_SCOPE,
    resourceParts: [botRequestId, String(callbackStep)],
  });
}

export async function verifyBotCallbackProof(
  token: string,
  botRequestId: string,
  callbackStep: number
) {
  return verifyCallbackToken({
    token,
    secret: await readCallbackTokenSecret(),
    scope: BOT_CALLBACK_PROOF_SCOPE,
    resourceParts: [botRequestId, String(callbackStep)],
  });
}

/**
 * Compatibility derivation kept for bot sessions that were spawned before the
 * scoped token rolled out: their stored callback target already carries the
 * older token, and nothing else re-mints it. Valid only for bot requests
 * created before this instant, so the branch drains and can then be deleted.
 *
 * The instant must stay comfortably later than any deploy that can still have
 * such a session in flight; a cutoff close to the code freeze makes the branch
 * do nothing for a merge that slips. Both derivations use the same dedicated
 * callback secret, so the window adds no new key exposure, only one more
 * removal step: delete the branch and this constant once it has passed.
 */
export const LEGACY_BOT_CALLBACK_TOKEN_CUTOFF_MS = Date.parse('2027-03-31T00:00:00.000Z');

export type BotCallbackTokenMatch = 'scoped' | 'legacy';

export async function deriveBotCallbackToken(botRequestId: string): Promise<string> {
  return deriveCallbackToken({
    secret: await readCallbackTokenSecret(),
    scope: BOT_CALLBACK_TOKEN_SCOPE,
    resourceParts: [botRequestId],
  });
}

function matchesLegacyBotCallbackToken(
  botRequestId: string,
  token: string,
  secret: string
): boolean {
  const expectedToken = createHmac('sha256', secret)
    .update(`bot-callback:${botRequestId}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expectedToken);
  const tokenBuf = Buffer.from(token);
  return tokenBuf.length === expectedBuf.length && timingSafeEqual(tokenBuf, expectedBuf);
}

/**
 * `scoped` is the current derivation, bound to the callback purpose and the bot
 * request id. `legacy` is the pre-scope derivation, still accepted while a
 * pre-cutover bot request can report back.
 */
export async function matchBotCallbackToken(params: {
  botRequestId: string;
  token: string | null | undefined;
}): Promise<BotCallbackTokenMatch | null> {
  const { botRequestId, token } = params;
  if (!token) {
    return null;
  }

  const secret = await readCallbackTokenSecret();
  const scopedTokenValid = await verifyCallbackToken({
    token,
    secret,
    scope: BOT_CALLBACK_TOKEN_SCOPE,
    resourceParts: [botRequestId],
    observation: { receiver: 'web' },
  });
  if (scopedTokenValid) {
    return 'scoped';
  }

  return matchesLegacyBotCallbackToken(botRequestId, token, secret) ? 'legacy' : null;
}

/** Whether a bot request created at this instant may still use the legacy token. */
export function isLegacyBotCallbackTokenAllowed(createdAt: string | Date): boolean {
  return new Date(createdAt).getTime() < LEGACY_BOT_CALLBACK_TOKEN_CUTOFF_MS;
}
