import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { CustomLlmCredentials, CustomLlmCredentialsEnvelope } from '@kilocode/db/schema-types';
import {
  CUSTOM_LLM_CREDENTIALS_CACHE_MAX_ENTRIES,
  CUSTOM_LLM_CREDENTIALS_CACHE_TTL_MS,
  decryptCustomLlmCredentials,
  encryptCustomLlmCredentials,
  invalidateCustomLlmCredentialsCache,
  readCustomLlmCredentials,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/credentials-encryption';
import { KILO_ORGANIZATION_ID } from '@kilocode/web-shared/lib/organizations/constants';
import { useFakeByokKms } from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { testCustomLlmCredentialsEnvelope } from '@kilocode/web-shared/tests/helpers/custom-llm.helper';

const credentials: CustomLlmCredentials = { type: 'api_key', api_key: 'sk-upstream-secret' };
const actorUserId = 'admin-user-id';

const kms = useFakeByokKms();

function decryptRequestCount(): number {
  return kms.requests.filter(request => request.path === '/decrypt').length;
}

beforeEach(() => {
  invalidateCustomLlmCredentialsCache();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('custom LLM credentials encryption', () => {
  test('round-trips credentials', async () => {
    const envelope = await encryptCustomLlmCredentials({ credentials, actorUserId });

    expect(JSON.stringify(envelope)).not.toContain('sk-upstream-secret');
    await expect(decryptCustomLlmCredentials(envelope)).resolves.toEqual(credentials);
  });

  test('binds the data key to the Kilo organization and the envelope key id', async () => {
    const envelope = await encryptCustomLlmCredentials({ credentials, actorUserId });
    const context = {
      key_id: envelope.key_id,
      owner_type: 'organization',
      owner_id: KILO_ORGANIZATION_ID,
      provider_id: 'custom-llm',
    };

    expect(kms.requests.map(request => request.path)).toEqual(['/data-key']);
    expect(kms.requests[0].body).toEqual({ ...context, actor_user_id: actorUserId });

    await decryptCustomLlmCredentials(envelope);

    const decryptRequests = kms.requests.filter(request => request.path === '/decrypt');
    expect(decryptRequests).toHaveLength(1);
    expect(decryptRequests[0].body).toMatchObject(context);
  });

  test('uses a different key id for every encryption', async () => {
    const first = await encryptCustomLlmCredentials({ credentials, actorUserId });
    const second = await encryptCustomLlmCredentials({ credentials, actorUserId });

    expect(first.key_id).not.toBe(second.key_id);
  });

  test('throws when the KMS service refuses the decrypt', async () => {
    const envelope = await encryptCustomLlmCredentials({ credentials, actorUserId });
    kms.fail('/decrypt');

    await expect(decryptCustomLlmCredentials(envelope)).rejects.toThrow('/decrypt');
  });

  test('returns null when the decrypted payload is not JSON', async () => {
    await expect(
      decryptCustomLlmCredentials(testCustomLlmCredentialsEnvelope('not json'))
    ).resolves.toBeNull();
  });

  test('returns null when the decrypted JSON is not valid credentials', async () => {
    await expect(
      decryptCustomLlmCredentials(testCustomLlmCredentialsEnvelope('{"type":"api_key"}'))
    ).resolves.toBeNull();
    await expect(
      decryptCustomLlmCredentials(testCustomLlmCredentialsEnvelope('{"type":"unknown"}'))
    ).resolves.toBeNull();
  });
});

describe('readCustomLlmCredentials', () => {
  test('reads stored credentials', async () => {
    const envelope = await encryptCustomLlmCredentials({ credentials, actorUserId });

    await expect(readCustomLlmCredentials(envelope)).resolves.toEqual({
      kind: 'credentials',
      credentials,
    });
  });

  test('reports a row without an envelope as invalid', async () => {
    await expect(readCustomLlmCredentials(null)).resolves.toEqual({ kind: 'invalid' });
    expect(kms.requests).toEqual([]);
  });

  test('reports a payload that is not valid credentials as invalid', async () => {
    await expect(
      readCustomLlmCredentials(testCustomLlmCredentialsEnvelope('{"type":"api_key"}'))
    ).resolves.toEqual({ kind: 'invalid' });
  });

  test('reports a KMS failure as unreadable instead of throwing', async () => {
    const envelope = await encryptCustomLlmCredentials({ credentials, actorUserId });
    kms.fail('/decrypt');

    const read = await readCustomLlmCredentials(envelope);

    expect(read.kind).toBe('unreadable');
    expect(JSON.stringify(read)).not.toContain('sk-upstream-secret');
  });

  test('reports malformed envelopes as unreadable instead of throwing', async () => {
    const valid = testCustomLlmCredentialsEnvelope(credentials);
    const malformed: unknown[] = [
      {},
      { ...valid, encrypted_data: undefined },
      { ...valid, encrypted_data: null },
      'not-an-envelope',
    ];

    for (const envelope of malformed) {
      await expect(
        readCustomLlmCredentials(envelope as CustomLlmCredentialsEnvelope)
      ).resolves.toMatchObject({ kind: 'unreadable' });
      expect(() =>
        invalidateCustomLlmCredentialsCache(envelope as CustomLlmCredentialsEnvelope)
      ).not.toThrow();
    }
  });
});

describe('readCustomLlmCredentials cache', () => {
  test('reuses parsed credentials without another KMS decrypt', async () => {
    const envelope = await encryptCustomLlmCredentials({ credentials, actorUserId });

    await expect(readCustomLlmCredentials(envelope)).resolves.toEqual({
      kind: 'credentials',
      credentials,
    });
    await expect(readCustomLlmCredentials(envelope)).resolves.toEqual({
      kind: 'credentials',
      credentials,
    });

    expect(decryptRequestCount()).toBe(1);
  });

  test('coalesces concurrent reads of the same envelope', async () => {
    const envelope = testCustomLlmCredentialsEnvelope(credentials);

    const results = await Promise.all([
      readCustomLlmCredentials(envelope),
      readCustomLlmCredentials(envelope),
      readCustomLlmCredentials(envelope),
    ]);

    for (const result of results) {
      expect(result).toEqual({ kind: 'credentials', credentials });
    }
    expect(decryptRequestCount()).toBe(1);
  });

  test('keeps distinct envelope identities apart', async () => {
    const envelope = await encryptCustomLlmCredentials({ credentials, actorUserId });
    await readCustomLlmCredentials(envelope);
    expect(decryptRequestCount()).toBe(1);

    const variants: CustomLlmCredentialsEnvelope[] = [
      { ...envelope, key_id: 'other-key-id' },
      { ...envelope, kms_key_id: 'alias/other' },
      { ...envelope, kms_key_version: '2' },
      { ...envelope, wrapped_dek: 'other-wrapped-dek' },
      { ...envelope, algorithm: 'aes-256-cbc' as CustomLlmCredentialsEnvelope['algorithm'] },
      { ...envelope, envelope_version: 2 as CustomLlmCredentialsEnvelope['envelope_version'] },
      {
        ...envelope,
        encrypted_data: { ...envelope.encrypted_data, authTag: envelope.encrypted_data.iv },
      },
    ];

    for (const variant of variants) {
      await readCustomLlmCredentials(variant);
    }

    expect(decryptRequestCount()).toBe(1 + variants.length);
  });

  test('expires cached credentials after the TTL', async () => {
    let now = Date.now();
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const envelope = testCustomLlmCredentialsEnvelope(credentials);

    await readCustomLlmCredentials(envelope);
    await readCustomLlmCredentials(envelope);
    expect(decryptRequestCount()).toBe(1);

    now += CUSTOM_LLM_CREDENTIALS_CACHE_TTL_MS - 1;
    await readCustomLlmCredentials(envelope);
    expect(decryptRequestCount()).toBe(1);

    now += 1;
    await readCustomLlmCredentials(envelope);
    expect(decryptRequestCount()).toBe(2);

    nowSpy.mockRestore();
  });

  test('evicts the least recently used entry when the cache is full', async () => {
    const count = CUSTOM_LLM_CREDENTIALS_CACHE_MAX_ENTRIES;
    const envelopes = Array.from({ length: count + 1 }, () =>
      testCustomLlmCredentialsEnvelope(credentials)
    );

    for (const envelope of envelopes.slice(0, count)) {
      await readCustomLlmCredentials(envelope);
    }
    expect(decryptRequestCount()).toBe(count);

    // Touch the oldest entry so the next entry evicts the second one instead.
    await readCustomLlmCredentials(envelopes[0]);
    expect(decryptRequestCount()).toBe(count);

    await readCustomLlmCredentials(envelopes[count]);
    expect(decryptRequestCount()).toBe(count + 1);

    await readCustomLlmCredentials(envelopes[0]);
    expect(decryptRequestCount()).toBe(count + 1);

    await readCustomLlmCredentials(envelopes[1]);
    expect(decryptRequestCount()).toBe(count + 2);
  });

  test('does not cache unreadable KMS failures', async () => {
    const envelope = await encryptCustomLlmCredentials({ credentials, actorUserId });
    kms.fail('/decrypt');

    await expect(readCustomLlmCredentials(envelope)).resolves.toMatchObject({ kind: 'unreadable' });
    await expect(readCustomLlmCredentials(envelope)).resolves.toMatchObject({ kind: 'unreadable' });

    expect(decryptRequestCount()).toBe(2);
  });

  test('does not cache invalid credential payloads', async () => {
    const envelope = testCustomLlmCredentialsEnvelope('{"type":"api_key"}');

    await expect(readCustomLlmCredentials(envelope)).resolves.toEqual({ kind: 'invalid' });
    await expect(readCustomLlmCredentials(envelope)).resolves.toEqual({ kind: 'invalid' });

    expect(decryptRequestCount()).toBe(2);
  });

  test('invalidates a single cached envelope or the whole cache', async () => {
    const first = testCustomLlmCredentialsEnvelope(credentials);
    const second = testCustomLlmCredentialsEnvelope(credentials);
    await readCustomLlmCredentials(first);
    await readCustomLlmCredentials(second);
    expect(decryptRequestCount()).toBe(2);

    invalidateCustomLlmCredentialsCache(first);
    await readCustomLlmCredentials(second);
    expect(decryptRequestCount()).toBe(2);
    await readCustomLlmCredentials(first);
    expect(decryptRequestCount()).toBe(3);

    invalidateCustomLlmCredentialsCache();
    await readCustomLlmCredentials(first);
    await readCustomLlmCredentials(second);
    expect(decryptRequestCount()).toBe(5);
  });

  test('does not cache a decrypt that started before invalidation', async () => {
    const envelope = testCustomLlmCredentialsEnvelope(credentials);
    const defaultFetch = global.fetch;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let held = false;

    global.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!held && url.endsWith('/decrypt')) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return defaultFetch(input, init);
    };

    try {
      const firstRead = readCustomLlmCredentials(envelope);
      await entered.promise;
      invalidateCustomLlmCredentialsCache();
      release.resolve();

      await expect(firstRead).resolves.toEqual({ kind: 'credentials', credentials });
      expect(decryptRequestCount()).toBe(1);

      await expect(readCustomLlmCredentials(envelope)).resolves.toEqual({
        kind: 'credentials',
        credentials,
      });
      expect(decryptRequestCount()).toBe(2);
    } finally {
      release.resolve();
      global.fetch = defaultFetch;
    }
  });
});
