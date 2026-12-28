import { BoundedJsonTooLargeError, readBoundedFormData } from '@/lib/auth/bounded-json';
import { enrollBotGrant } from '@/lib/bot-grants';
import { isSameOriginBotConsentPost } from '@/lib/bot/same-origin-consent';
import {
  DISCORD_BOT_CONSENT_PATH,
  readDiscordBotConsent,
} from '@/lib/discord-bot/discord-bot-consent';
import { getInstallationByGuildId } from '@/lib/integrations/discord-service';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Content-Type': 'text/html; charset=utf-8',
};
const expired = 'Return to Discord and mention Kilo to request a fresh link.';
/** The form carries one signed state token. */
const MAX_CONSENT_BODY_BYTES = 16 * 1024;

export async function GET(request: Request) {
  const token = new URL(request.url).searchParams.get('state');
  const state = await readDiscordBotConsent(token);
  if (!state || token === null) return new Response(expired, { status: 400, headers });
  const { user, authFailedResponse } = await getUserFromAuth({ adminOnly: false });
  if (authFailedResponse) {
    const signIn = new URL('/users/sign_in', APP_URL);
    signIn.searchParams.set(
      'callbackPath',
      `${DISCORD_BOT_CONSENT_PATH}?state=${encodeURIComponent(token)}`
    );
    return Response.redirect(signIn);
  }
  if (state?.subject !== user.id)
    return new Response('Sign in to the Kilo account linked to your Discord account.', {
      status: 403,
      headers,
    });
  return new Response(
    `<!doctype html><title>Link Kilo to Discord</title><h1>Link Kilo to this Discord server</h1>
    <p>Allow Kilo to start Cloud Agent sessions with your Kilo account when you ask the bot in this server, until you unlink or lose access.</p>
    <form method="post" action="${DISCORD_BOT_CONSENT_PATH}"><input type="hidden" name="state" value="${token}"><button>Link account</button></form>`,
    { headers }
  );
}

export async function POST(request: Request) {
  if (!isSameOriginBotConsentPost(request)) return new Response(null, { status: 403, headers });

  let form: FormData | undefined;
  try {
    form = await readBoundedFormData(request, MAX_CONSENT_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof BoundedJsonTooLargeError)) throw error;
    return new Response(null, { status: 413, headers });
  }
  const value = form?.get('state');
  const token = typeof value === 'string' ? value : null;
  const state = await readDiscordBotConsent(token);
  if (!state) return new Response(expired, { status: 400, headers });
  const { user, authFailedResponse } = await getUserFromAuth({ adminOnly: false });
  if (authFailedResponse) return authFailedResponse;
  if (user.id !== state.subject) return new Response(null, { status: 403, headers });
  const installation = await getInstallationByGuildId(state.guildId);
  if (
    installation?.id !== state.integrationId ||
    installation.owned_by_organization_id !== state.organizationId
  ) {
    return new Response(expired, { status: 403, headers });
  }
  if (!(await readDiscordBotConsent(token, true)))
    return new Response(expired, { status: 400, headers });
  const result = await enrollBotGrant(request, {
    platform: 'discord',
    integrationId: state.integrationId,
    providerAccountId: state.providerAccountId,
    providerInstallationId: state.guildId,
    organizationId: state.organizationId,
    subject: user.id,
  });
  if (result !== 'linked')
    return new Response(expired, { status: result === 'denied' ? 403 : 503, headers });
  return new Response('Account linked. Return to Discord and ask Kilo again.', { headers });
}
