import type { SessionStorage } from './types';
import { createSessionStorage } from './session-storage';

function createMemoryStorage(): SessionStorage {
  return createSessionStorage();
}

export { createMemoryStorage };
