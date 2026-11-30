import 'server-only';

import { createHmac } from 'node:crypto';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';

export async function computeChurnkeyAuthHash(stripeCustomerId: string): Promise<string> {
  const secret = await readServerSecret(
    'CHURNKEY_API_SECRET',
    process.env.CHURNKEY_API_SECRET ?? ''
  );
  if (!secret) {
    throw new Error('CHURNKEY_API_SECRET is not configured');
  }
  return createHmac('sha256', secret).update(stripeCustomerId).digest('hex');
}
