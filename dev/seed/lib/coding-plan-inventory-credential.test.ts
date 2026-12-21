import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test as nodeTest } from 'node:test';

import {
  codingPlanInventoryCredentialFingerprint,
  inventoryKmsContext,
  requireCodingPlanInventoryEncryptionKey,
} from './coding-plan-inventory-credential';

type TestBody = () => void | Promise<void>;

// `tsx --test` runs this file with node:test. apps/web Jest can also select it
// through the shared Jest config, so dispatch to whichever runner is active.
const jestTest = Reflect.get(globalThis, 'test');

function test(name: string, body: TestBody): void {
  if (typeof jestTest === 'function') {
    Reflect.apply(jestTest, undefined, [name, body]);
    return;
  }
  nodeTest(name, body);
}

test('binds the data key to the lowercase inventory row id and the Kilo organization', () => {
  assert.deepEqual(inventoryKmsContext('0A1B2C3D-0000-4000-8000-000000000001'), {
    key_id: '0a1b2c3d-0000-4000-8000-000000000001',
    owner_type: 'organization',
    owner_id: '9d278969-5453-4ae3-a51f-a8d2274a7b56',
    provider_id: 'coding-plan-inventory',
  });
});

test('fingerprints with the raw key string, matching application credential fingerprints', () => {
  const decodedKey = Buffer.alloc(32, 7);
  const fingerprintKey = decodedKey.toString('base64');
  const plaintext = 'dev-seed:coding-plans:scenario:1';

  assert.notEqual(
    codingPlanInventoryCredentialFingerprint(fingerprintKey, plaintext),
    createHmac('sha256', decodedKey).update(plaintext).digest('hex')
  );
  assert.equal(
    codingPlanInventoryCredentialFingerprint(fingerprintKey, plaintext),
    createHmac('sha256', fingerprintKey).update(plaintext).digest('hex')
  );
});

test('validates BYOK_ENCRYPTION_KEY as 32 bytes of base64 without changing the HMAC key', () => {
  const previous = process.env.BYOK_ENCRYPTION_KEY;
  try {
    const fingerprintKey = Buffer.alloc(32, 9).toString('base64');
    process.env.BYOK_ENCRYPTION_KEY = fingerprintKey;
    assert.equal(requireCodingPlanInventoryEncryptionKey(), fingerprintKey);

    process.env.BYOK_ENCRYPTION_KEY = Buffer.alloc(16, 9).toString('base64');
    assert.throws(() => requireCodingPlanInventoryEncryptionKey(), /must decode to 32 bytes/);
  } finally {
    if (previous === undefined) {
      delete process.env.BYOK_ENCRYPTION_KEY;
    } else {
      process.env.BYOK_ENCRYPTION_KEY = previous;
    }
  }
});
