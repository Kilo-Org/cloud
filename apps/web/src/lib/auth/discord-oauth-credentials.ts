import { z } from 'zod';

const discordOAuthCredentialPairSchema = z.object({
  clientId: z.string().trim().min(1),
  clientSecret: z.string().trim().min(1),
});

export type DiscordOAuthCredentials = { clientId: string; clientSecret: string };

/**
 * `DISCORD_OAUTH_CLIENT_SECRET` holds either the plain client secret, paired with the
 * `DISCORD_OAUTH_CLIENT_ID` env var, or a JSON `{ clientId, clientSecret }` pair so one secret
 * rotation moves both values together. A JSON value that does not parse fails closed. The error
 * never carries the value or a parser message, since both can quote the secret.
 */
export function parseDiscordOAuthCredentials(
  secretValue: string | undefined,
  fallbackClientId: string | undefined
): DiscordOAuthCredentials {
  if (secretValue?.trim().startsWith('{')) {
    let json: unknown;
    try {
      json = JSON.parse(secretValue);
    } catch {
      throw new Error('DISCORD_OAUTH_CLIENT_SECRET is not valid JSON');
    }
    const pair = discordOAuthCredentialPairSchema.safeParse(json);
    if (!pair.success) {
      throw new Error('DISCORD_OAUTH_CLIENT_SECRET JSON must hold a clientId and clientSecret');
    }
    return pair.data;
  }
  return { clientId: fallbackClientId ?? '', clientSecret: secretValue ?? '' };
}
