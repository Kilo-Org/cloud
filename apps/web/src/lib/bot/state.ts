import { createRedisState } from '@chat-adapter/state-redis';
import { createMemoryState } from '@chat-adapter/state-memory';
import type { StateAdapter } from 'chat';
import { memoizeLatest, readOptionalServerSecret } from '@kilocode/web-shared/lib/server-secret';

// The URL is always passed in, so the adapter never falls back to reading REDIS_URL itself.
const redisStateFor = memoizeLatest((url: string) => createRedisState({ url }));

let memoryState: StateAdapter | undefined;

/**
 * The bot's state for this request: one Redis state per REDIS_URL value, so the same instance
 * while the URL stays the same. An unset REDIS_URL has always meant the in-memory state, so it is
 * an optional read: under `sts` a URL STS reports missing does the same, and any other STS failure
 * rejects.
 */
export async function getChatState(): Promise<StateAdapter> {
  const url = await readOptionalServerSecret('REDIS_URL');
  if (url) return redisStateFor(url);
  memoryState ??= createMemoryState();
  return memoryState;
}
