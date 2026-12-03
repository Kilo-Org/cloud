import { createRedisState } from '@chat-adapter/state-redis';
import { createMemoryState } from '@chat-adapter/state-memory';
import type { Logger, StateAdapter } from 'chat';
import {
  readServerSecret,
  serverSecretFromSts,
  serverSecretReadInstalled,
} from '@kilocode/web-shared/lib/server-secret';

type RedisState = ReturnType<typeof createRedisState>;
type RedisClient = ReturnType<RedisState['getClient']>;
type ChatState = StateAdapter & {
  getClient?: () => RedisClient | Promise<RedisClient | undefined>;
};

let chatState: StateAdapter | undefined;

export function getBotState(): StateAdapter {
  return (chatState ??= createChatState());
}

// The adapter can log a Redis protocol error before its connect promise settles.
// Never pass on SDK messages or error fields, which can contain an echoed credential.
const redisLogger: Logger = {
  child: () => redisLogger,
  debug: () => console.debug('Bot Redis adapter diagnostic'),
  error(_message, detail) {
    const error = detail && typeof detail === 'object' && 'error' in detail ? detail.error : null;
    console.error('Bot Redis adapter error', {
      errorClass:
        error instanceof TypeError ? 'TypeError' : error instanceof Error ? 'Error' : 'Unknown',
    });
  },
  info: () => console.info('Bot Redis adapter event'),
  warn: () => console.warn('Bot Redis adapter warning'),
};

function createSafeRedisState(url?: string): RedisState {
  const unavailable = 'Bot Redis state is unavailable';
  try {
    const adapter = createRedisState({ url, logger: redisLogger });
    const connect = adapter.connect.bind(adapter);
    adapter.connect = async () => {
      try {
        await connect();
      } catch {
        throw new Error(unavailable);
      }
    };
    return adapter;
  } catch {
    // Redis and URL errors may include the authentication URL in their properties.
    throw new Error(unavailable);
  }
}

export function createChatState(): ChatState {
  const source = process.env.SECRETS_SOURCE;
  if (source === undefined || source === 'env') {
    return process.env.REDIS_URL ? createSafeRedisState() : createMemoryState();
  }

  // Chat holds one state for its lifetime. Do not swap Redis connections between operations
  // such as acquiring and releasing the same lock.
  let state: Promise<ChatState> | undefined;
  async function createState(): Promise<ChatState> {
    if (!serverSecretReadInstalled()) throw new Error('The server secret read is not installed');
    const url = await readServerSecret('REDIS_URL');
    if (url) return createSafeRedisState(url);
    if (serverSecretFromSts('REDIS_URL')) throw new Error('REDIS_URL is not configured');
    return createMemoryState();
  }

  function use<T>(operation: (adapter: ChatState) => Promise<T>): Promise<T> {
    state ??= createState().catch((error: unknown) => {
      state = undefined;
      throw error;
    });
    return state.then(operation);
  }

  return {
    acquireLock: (...args) => use(adapter => adapter.acquireLock(...args)),
    appendToList: (...args) => use(adapter => adapter.appendToList(...args)),
    connect: () => use(adapter => adapter.connect()),
    delete: (...args) => use(adapter => adapter.delete(...args)),
    dequeue: (...args) => use(adapter => adapter.dequeue(...args)),
    disconnect: async () => (await state)?.disconnect(),
    enqueue: (...args) => use(adapter => adapter.enqueue(...args)),
    extendLock: (...args) => use(adapter => adapter.extendLock(...args)),
    forceReleaseLock: (...args) => use(adapter => adapter.forceReleaseLock(...args)),
    get: <T>(key: string) => use(adapter => adapter.get<T>(key)),
    getClient: () =>
      use(async adapter => {
        if (!adapter.getClient) return undefined;
        await adapter.connect();
        return adapter.getClient();
      }),
    getList: <T>(key: string) => use(adapter => adapter.getList<T>(key)),
    isSubscribed: (...args) => use(adapter => adapter.isSubscribed(...args)),
    queueDepth: (...args) => use(adapter => adapter.queueDepth(...args)),
    releaseLock: (...args) => use(adapter => adapter.releaseLock(...args)),
    set: (...args) => use(adapter => adapter.set(...args)),
    setIfNotExists: (...args) => use(adapter => adapter.setIfNotExists(...args)),
    subscribe: (...args) => use(adapter => adapter.subscribe(...args)),
    unsubscribe: (...args) => use(adapter => adapter.unsubscribe(...args)),
  };
}
