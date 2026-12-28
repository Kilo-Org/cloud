/**
 * Shared test utilities for mocking environment
 */
import { vi } from 'vitest';
import {
  createGcpKmsEncrypter,
  parseGcpKmsEnvelope,
  type GcpFederatedBinding,
} from '@kilocode/encryption';
import { KILOCLAW_KMS_KEY_NAME } from './kms-envelope';
import type { KiloClawEnv } from './types';

function crc32c(bytes: Uint8Array): string {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
  }
  return String((crc ^ 0xffffffff) >>> 0);
}

/**
 * Fake Cloud KMS behind a `KMS_GCP` federated binding: wraps each DEK under
 * (key, AAD) in memory and refuses an unwrap with any other key or AAD.
 */
export function fakeKmsBinding() {
  const urls: string[] = [];
  const wrapped = new Map<string, { key: string; aad: string; dek: string }>();
  const binding: GcpFederatedBinding = {
    async fetch(input, init) {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      const match = /^https:\/\/cloudkms\.googleapis\.com\/v1\/(.+):(encrypt|decrypt)$/.exec(url);
      if (!match) return new Response('not found', { status: 404 });
      const [, key, operation] = match;
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<
        string,
        string
      >;
      if (operation === 'encrypt') {
        const ciphertext = Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString(
          'base64'
        );
        wrapped.set(ciphertext, {
          key,
          aad: body.additionalAuthenticatedData,
          dek: body.plaintext,
        });
        return Response.json({
          name: `${key}/cryptoKeyVersions/1`,
          ciphertext,
          ciphertextCrc32c: crc32c(Buffer.from(ciphertext, 'base64')),
          verifiedPlaintextCrc32c: true,
          verifiedAdditionalAuthenticatedDataCrc32c: true,
        });
      }
      const entry = wrapped.get(body.ciphertext);
      if (!entry || entry.key !== key || entry.aad !== body.additionalAuthenticatedData) {
        return Response.json(
          { error: { code: 400, message: 'Decryption failed' } },
          { status: 400 }
        );
      }
      return Response.json({
        plaintext: entry.dek,
        plaintextCrc32c: crc32c(Buffer.from(entry.dek, 'base64')),
      });
    },
  };
  return { binding, urls };
}

export async function sealKiloClawTestEnvelope(
  binding: GcpFederatedBinding,
  value: string,
  aad: string
) {
  const encrypter = createGcpKmsEncrypter({
    keyName: KILOCLAW_KMS_KEY_NAME,
    federatedBinding: binding,
  });
  return parseGcpKmsEnvelope(await encrypter.encrypt(value, aad));
}

/**
 * Create a minimal KiloClawEnv object for testing
 */
/** Minimal in-memory KV stub for tests. */
function createMockKV(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: (key: string) => Promise.resolve(store.get(key) ?? null),
    put: (key: string, value: string) => {
      store.set(key, value);
      return Promise.resolve();
    },
    delete: (key: string) => {
      store.delete(key);
      return Promise.resolve();
    },
    list: () => Promise.resolve({ keys: [], list_complete: true, cacheStatus: null }),
    getWithMetadata: () => Promise.resolve({ value: null, metadata: null, cacheStatus: null }),
  } as unknown as KVNamespace;
}

export function createMockEnv(overrides: Partial<KiloClawEnv> = {}): KiloClawEnv {
  return {
    KILOCLAW_INSTANCE: {} as unknown as KiloClawEnv['KILOCLAW_INSTANCE'],
    KILOCLAW_APP: {} as unknown as KiloClawEnv['KILOCLAW_APP'],
    KILOCLAW_REGISTRY: {} as unknown as KiloClawEnv['KILOCLAW_REGISTRY'],
    KILOCLAW_CONTROLLER_AE: {
      writeDataPoint: vi.fn(),
    } as unknown as KiloClawEnv['KILOCLAW_CONTROLLER_AE'],
    HYPERDRIVE: {} as unknown as KiloClawEnv['HYPERDRIVE'],
    KV_CLAW_CACHE: createMockKV(),
    // Per-instance virtual-hosting config defaults. Tests that want to
    // exercise the "missing config" path should explicitly set these to
    // undefined via the overrides.
    KILOCLAW_INSTANCE_HOST_SUFFIX: '.kiloclaw.ai',
    KILOCLAW_INSTANCE_URL_SCHEME: 'https',
    ...overrides,
  };
}

/**
 * Suppress console output during tests
 */
export function suppressConsole() {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
}
