import { describe, expect, it } from '@jest/globals';
import { forgetOperationId, readOrMintOperationId } from './uts-recovery-operation-id';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('readOrMintOperationId', () => {
  it('reuses the same id for an account until a clear succeeds', () => {
    const storage = memoryStorage();
    const first = readOrMintOperationId(storage, 'user-a');

    expect(first).toMatch(UUID);
    expect(readOrMintOperationId(storage, 'user-a')).toBe(first);
    expect(readOrMintOperationId(storage, 'user-b')).not.toBe(first);

    forgetOperationId(storage, 'user-a');
    expect(readOrMintOperationId(storage, 'user-a')).not.toBe(first);
  });

  it('replaces a stored value that is not a uuid', () => {
    const storage = memoryStorage();
    readOrMintOperationId(storage, 'user-a');
    const [key] = [...storage.values.keys()];
    storage.values.set(key, 'not-a-uuid');

    const id = readOrMintOperationId(storage, 'user-a');

    expect(id).toMatch(UUID);
    expect(storage.values.get(key)).toBe(id);
  });
});
