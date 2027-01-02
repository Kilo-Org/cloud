import { device_sessions } from '@kilocode/db/schema';
import { db as cloudDb } from '@kilocode/web-shared/lib/drizzle';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import type { KFactoryBlobStore } from '@/lib/kfactory/blob-store';

type MemoryStoreOptions = {
  failPutText?: string;
  failDeleteText?: string;
  beforePut?: (text: string) => Promise<void>;
  beforeGet?: (key: string, call: number) => Promise<void> | void;
  overrides?: Partial<KFactoryBlobStore>;
};

export function memoryStore(options: MemoryStoreOptions = {}) {
  const objects = new Map<string, string>();
  const stats = { gets: 0, puts: 0, inFlight: 0, maxInFlight: 0 };
  const failDeletes = { current: false };
  const store: KFactoryBlobStore = {
    put: async (key, text) => {
      stats.puts += 1;
      await options.beforePut?.(text);
      objects.set(key, text);
      if (options.failPutText === text) throw new Error('Blob write confirmation failed');
    },
    get: async key => {
      stats.gets += 1;
      stats.inFlight += 1;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      try {
        await options.beforeGet?.(key, stats.gets);
        const text = objects.get(key);
        return text === undefined ? null : new Response(text).body;
      } finally {
        stats.inFlight -= 1;
      }
    },
    delete: async key => {
      if (failDeletes.current) throw new Error('Synthetic blob delete failure');
      if (options.failDeleteText !== undefined && options.failDeleteText === objects.get(key)) {
        throw new Error('Blob delete failed');
      }
      objects.delete(key);
    },
    ...options.overrides,
  };
  return {
    objects,
    store,
    stats,
    failDeletes,
    puts: () => stats.puts,
    gets: () => stats.gets,
    maxInFlight: () => stats.maxInFlight,
  };
}

export async function createDeviceToken(
  user: Parameters<typeof generateApiToken>[0],
  organizationId?: string
) {
  const [session] = await cloudDb
    .insert(device_sessions)
    .values({ kilo_user_id: user.id })
    .returning({ id: device_sessions.id });
  if (!session) throw new Error('Expected a device session');
  return generateApiToken(
    user,
    {
      deviceSessionId: session.id,
      ...(organizationId ? { organizationId } : {}),
    },
    { expiresIn: 3600 }
  );
}
