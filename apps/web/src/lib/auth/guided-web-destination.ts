import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { guidedMigrationEnvironment, MOVE_ACCOUNT_PATH } from './guided-migration-config';

const lifetimeSeconds = 600;
const browserToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const handoff = z.object({ userId: z.string().min(1), destination: z.string().max(4096) });

export function safeGuidedWebDestination(path: string): string | null {
  const base = 'https://web.invalid';
  if (!path.startsWith('/') || path.length > 4096) return null;
  const target = URL.parse(path, base);
  if (
    !target ||
    target.origin !== base ||
    target.pathname.startsWith('//') ||
    target.pathname.startsWith(MOVE_ACCOUNT_PATH)
  )
    return null;
  return `${target.pathname}${target.search}${target.hash}`;
}

function destinationKey(token: string) {
  return `auth:uts-guided-web-destination:${createHash('sha256').update(token).digest('hex')}`;
}

export async function storeGuidedWebDestination(
  userId: string,
  destination: string
): Promise<void> {
  const environment = guidedMigrationEnvironment();
  if (environment === null) return;
  const secure = environment !== 'development';
  const name = secure ? '__Host-kilo-guided-web-destination' : 'kilo-guided-web-destination';
  const token = randomBytes(32).toString('base64url');
  const redis = await getRedisClient();
  await redis.set(destinationKey(token), JSON.stringify({ userId, destination }), {
    ex: lifetimeSeconds,
  });
  (await cookies()).set(name, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure,
    maxAge: lifetimeSeconds,
  });
}

export async function readGuidedWebDestination(userId: string): Promise<string | undefined> {
  const environment = guidedMigrationEnvironment();
  if (environment === null) return undefined;
  const name =
    environment === 'development'
      ? 'kilo-guided-web-destination'
      : '__Host-kilo-guided-web-destination';
  const token = browserToken.safeParse((await cookies()).get(name)?.value).data;
  if (!token) return undefined;
  const redis = await getRedisClient();
  const raw = await redis.get<string>(destinationKey(token));
  if (raw === null) return undefined;
  const stored = handoff.safeParse(JSON.parse(raw)).data;
  return stored?.userId === userId
    ? (safeGuidedWebDestination(stored.destination) ?? undefined)
    : undefined;
}
