import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { STS_KILOCLAW_GMAIL_PUSH } from '@kilocode/sts-contracts';
import { readStsToken, senderAuth } from '@kilocode/worker-utils/sts-sender';
import { readGmailPushSecret } from './secrets';
import type { AppEnv } from './types';

export type KiloClawAuth = {
  mode: 'legacy' | 'sts';
  init: { headers: Record<string, string>; redirect: 'follow' | 'manual' };
};

export async function kiloclawAuth(
  env: AppEnv,
  ctx?: SecretsExecutionContext
): Promise<KiloClawAuth | null> {
  switch (senderAuth(env.KILOCLAW_SENDER_AUTH)) {
    case 'legacy':
      return {
        mode: 'legacy',
        init: {
          headers: {
            'x-internal-api-key': await readGmailPushSecret(env, 'INTERNAL_API_SECRET', ctx),
            'x-kilo-caller': 'cloudflare-gmail-push',
          },
          redirect: 'follow',
        },
      };
    case 'sts': {
      const result = await readStsToken(env.STS, STS_KILOCLAW_GMAIL_PUSH, ctx);
      if (result.kind !== 'token') return null;
      return {
        mode: 'sts',
        init: { headers: { authorization: `Bearer ${result.token}` }, redirect: 'manual' },
      };
    }
    case null:
      return null;
  }
}
