import { kilocode_users } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { resourceOriginOf } from '../../packages/uts-contracts/src/oauth';
import { SESSION_SYNC_GRANTS_EXCHANGE_SCOPE } from '../../packages/uts-contracts/src/scopes';
import { exchangeResponseSchema } from '../../services/session-sync/src/protocol';
import { assertLocalSeedDatabase, closeSeedDb, getSeedDb } from '../seed/lib/db';
import { isSyntheticLocalEmail, localUtsAccessToken } from '../seed/lib/local-user-token';

async function seedCredential(email: string) {
  assertLocalSeedDatabase('native-snapshot-blob-cache-e2e');
  try {
    const [account] = await getSeedDb()
      .select({ userId: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.google_user_email, email))
      .limit(1);
    if (!account) throw new Error('No existing synthetic local account matches');
    return await localUtsAccessToken({
      account: { userId: account.userId, email },
      scope: SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
    });
  } finally {
    await closeSeedDb();
  }
}

export async function syncGrant(email: string) {
  if (!isSyntheticLocalEmail(email)) throw new Error('Specify an existing synthetic local account');
  const origin = resourceOriginOf('development', 'session-sync');
  if (origin === null) throw new Error('Local Session Sync is not configured');

  const credential = await seedCredential(email);
  const response = await fetch(`${origin}/v1/auth/exchange`, {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${credential.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1 }),
  });
  if (!response.ok) throw new Error(`Local Session Sync exchange failed (${response.status})`);
  const grant = exchangeResponseSchema.safeParse(await response.json());
  if (
    !grant.success ||
    grant.data.userID !== credential.subject ||
    grant.data.tenant.type !== 'user' ||
    grant.data.tenant.id !== credential.subject ||
    Date.parse(grant.data.expiresAt) <= Date.now()
  ) {
    throw new Error('Local Session Sync returned an invalid personal grant');
  }
  return { origin, token: grant.data.token };
}
