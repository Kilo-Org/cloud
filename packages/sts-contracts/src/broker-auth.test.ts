import { describe, expect, it, vi } from 'vitest';
import { BundleRequestSchema } from './bundle';
import {
  BROKER_CALLER_BUCKET_MS,
  BROKER_PROOF_CONFIG_ERROR_MESSAGES,
  BrokerCallerKeySchema,
  BrokerCallerProofSchema,
  BrokerProofConfigError,
  brokerProofFromEnv,
  matchBrokerCallerProof,
  mintBrokerCallerProof,
  validateBrokerProofOptions,
  verifyBrokerCallerProof,
} from './broker-auth';
import type { BROKER_PROOF_CONFIG_ERROR_CODES, BrokerMethod } from './broker-auth';
import { SecretCrudChallengeLookupRequestSchema } from './secret-crud';
import { MintRequestSchema } from './token';

const KEY = 'broker-test-key-that-is-long-enough-0123456789';
const PREVIOUS_KEY = 'broker-previous-key-that-is-long-enough-98765';
const NOW = BROKER_CALLER_BUCKET_MS * 1000;

function toBase64url(bytes: Uint8Array): string {
  const binString = Array.from(bytes, byte => String.fromCodePoint(byte)).join('');
  return btoa(binString).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unboundedCanonicalArgument(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${Array.from(value, unboundedCanonicalArgument).join(',')}]`;
  }
  if (typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      const members = Object.entries(value)
        .filter(([, member]) => member !== undefined)
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, member]) => `${JSON.stringify(key)}:${unboundedCanonicalArgument(member)}`);
      return `{${members.join(',')}}`;
    }
  }
  throw new TypeError('a broker RPC argument is not plain data');
}

async function mintUnboundedProof(
  method: BrokerMethod,
  caller: string,
  args: readonly unknown[]
): Promise<string> {
  const encoder = new TextEncoder();
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(unboundedCanonicalArgument(args)))
  );
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(KEY),
    { name: 'HMAC', hash: 'SHA-384' },
    false,
    ['sign']
  );
  const bucket = Math.floor(NOW / BROKER_CALLER_BUCKET_MS);
  const message = `v3\nSecretsBroker\n${method}\nproduction\n${caller}\n${bucket}\n${toBase64url(digest)}`;
  const tag = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message)));
  return `v3.${toBase64url(tag)}`;
}

function nestedValue(containers: number): unknown {
  let value: unknown = 'leaf';
  for (let index = 0; index < containers; index += 1) value = { next: value };
  return value;
}

describe('broker caller proof', () => {
  it('accepts v2 proofs during rotation and rejects legacy v1 and malformed tags', async () => {
    const args = ['getBundle', 'production', 'o11y'] as const;
    const encoder = new TextEncoder();
    const v1Key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(KEY),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const v1 = toBase64url(
      new Uint8Array(
        await crypto.subtle.sign(
          'HMAC',
          v1Key,
          encoder.encode('v1\nSecretsBroker\ngetBundle\nproduction\no11y\n1000')
        )
      )
    );
    const v2 = await mintBrokerCallerProof(KEY, ...args, NOW);
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(KEY),
      { name: 'HMAC', hash: 'SHA-384' },
      false,
      ['sign']
    );
    const message = encoder.encode('v2\nSecretsBroker\ngetBundle\nproduction\no11y\n1000');
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
    const tag = btoa(String.fromCharCode(...mac))
      .replaceAll('+', '-')
      .replaceAll('/', '_');
    expect(v2).toBe(`v2.${tag}`);
    expect(await matchBrokerCallerProof([PREVIOUS_KEY, KEY], ...args, v2, NOW)).toBe('previous');
    expect(await verifyBrokerCallerProof(PREVIOUS_KEY, ...args, v2, NOW)).toBe(false);
    expect(await verifyBrokerCallerProof(KEY, 'getBundle', 'production', 'uts', v2, NOW)).toBe(
      false
    );
    for (const proof of [
      v1,
      v1.slice(1),
      `v2.${v1}`,
      v2.slice(3),
      v2.slice(0, -1),
      `v1.${v2.slice(3)}`,
    ]) {
      expect(BrokerCallerProofSchema.safeParse(proof).success).toBe(false);
      expect(await verifyBrokerCallerProof(KEY, ...args, proof, NOW)).toBe(false);
    }
  });

  it('matches the known-answer canonical v2 HMAC-SHA-384 message', async () => {
    const proof = await mintBrokerCallerProof(KEY, 'getBundle', 'production', 'o11y', NOW);
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(KEY),
      { name: 'HMAC', hash: 'SHA-384' },
      false,
      ['sign']
    );
    const expected = new Uint8Array(
      await crypto.subtle.sign(
        'HMAC',
        cryptoKey,
        new TextEncoder().encode('v2\nSecretsBroker\ngetBundle\nproduction\no11y\n1000')
      )
    );
    expect(proof).toBe(`v2.${toBase64url(expected)}`);
    expect(BrokerCallerProofSchema.safeParse(proof).success).toBe(true);
  });

  it('binds a v3 proof to its arguments while v2 proofs keep verifying', async () => {
    const call = ['secretCrudChallenge', 'production', 'uts'] as const;
    const args = [{ requestId: 'r-1', nonceHash: 'n-1' }, undefined];
    const v3 = await mintBrokerCallerProof(KEY, ...call, NOW, args);
    expect(v3).toMatch(/^v3\./);
    const verify = (proof: string, received?: readonly unknown[]) =>
      verifyBrokerCallerProof(KEY, ...call, proof, NOW, received);

    // Key order and an undefined member do not change the arguments.
    const same = [{ nonceHash: 'n-1', extra: undefined, requestId: 'r-1' }, undefined];
    expect(await verify(v3, same)).toBe(true);
    for (const received of [
      undefined,
      [],
      [{ requestId: 'r-2', nonceHash: 'n-1' }, undefined],
      [{ requestId: 'r-1', nonceHash: 'n-1' }, { includeContext: true }],
      [new Map(), undefined],
      [1n, undefined],
    ]) {
      expect(await verify(v3, received)).toBe(false);
    }
    // The version is part of the signed message, so a v3 tag cannot be replayed as v2.
    expect(await verify(`v2.${v3.slice(3)}`, args)).toBe(false);
    expect(await verify(await mintBrokerCallerProof(KEY, ...call, NOW), args)).toBe(true);
  });

  it('mints and verifies v3 proofs for maximum-size valid requests and legacy options', async () => {
    const audience = (index: number) => `a${index}${'a'.repeat(252)}`;
    const mintRequest = {
      tokens: Array.from({ length: 8 }, (_, index) => {
        const value = audience(index);
        return { audience: value, scope: `${value}:x` };
      }),
      dpopJkt: 'A'.repeat(43),
    };
    const bundleRequest = { ifNoneMatch: `"${'e'.repeat(96)}"` };
    const challengeRequest = {
      requestId: '00000000-0000-4000-8000-000000000001',
      nonceHash: 'a'.repeat(64),
    };
    expect(BundleRequestSchema.safeParse(bundleRequest).success).toBe(true);
    expect(MintRequestSchema.safeParse(mintRequest).success).toBe(true);
    expect(SecretCrudChallengeLookupRequestSchema.safeParse(challengeRequest).success).toBe(true);

    const cases: ReadonlyArray<{
      method: BrokerMethod;
      caller: string;
      args: readonly unknown[];
    }> = [
      { method: 'getBundle', caller: 'o11y', args: [bundleRequest] },
      { method: 'mintTokens', caller: 'usage-ingest', args: [mintRequest] },
      {
        method: 'secretCrudChallenge',
        caller: 'uts',
        args: [challengeRequest, { includeContext: true }],
      },
      {
        method: 'secretCrudChallenge',
        caller: 'uts',
        args: [challengeRequest, { includeContext: 'yes' }],
      },
    ];
    for (const { method, caller, args } of cases) {
      const proof = await mintBrokerCallerProof(KEY, method, 'production', caller, NOW, args);
      expect(proof).toMatch(/^v3\./);
      await expect(
        verifyBrokerCallerProof(KEY, method, 'production', caller, proof, NOW, args)
      ).resolves.toBe(true);
    }
  });

  it('refuses v3 proof arguments outside canonicalization bounds even with an unbounded proof', async () => {
    const call = ['mintTokens', 'production', 'uts'] as const;
    const placeholder = `v3.${'A'.repeat(64)}`;
    let deeplyNested: unknown = 'leaf';
    for (let depth = 0; depth < 12; depth += 1) deeplyNested = { next: deeplyNested };
    const cyclicObject: Record<string, unknown> = {};
    cyclicObject.self = cyclicObject;
    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);
    let shared: unknown = { leaf: 'x' };
    for (let level = 0; level < 5; level += 1) {
      shared = { a: shared, b: shared, c: shared };
    }
    const wide: Record<string, undefined> = {};
    for (let index = 0; index < 257; index += 1) wide[`key-${index}`] = undefined;
    const oversizedKey: Record<string, number> = { ['k'.repeat(20_000)]: 1 };

    const cases: unknown[][] = [
      [deeplyNested],
      [shared],
      [new Array(257)],
      [wide],
      ['x'.repeat(20_000)],
      [oversizedKey],
      ['\n'.repeat(8192)],
    ];
    for (const args of cases) {
      await expect(mintBrokerCallerProof(KEY, ...call, NOW, args)).rejects.toBeInstanceOf(
        RangeError
      );
      const proof = await mintUnboundedProof(call[0], call[2], args);
      await expect(verifyBrokerCallerProof(KEY, ...call, proof, NOW, args)).resolves.toBe(false);
    }
    for (const cyclic of [cyclicObject, cyclicArray]) {
      const args = [cyclic];
      await expect(mintBrokerCallerProof(KEY, ...call, NOW, args)).rejects.toBeInstanceOf(
        RangeError
      );
      await expect(verifyBrokerCallerProof(KEY, ...call, placeholder, NOW, args)).resolves.toBe(
        false
      );
    }
  });

  it.each([
    {
      boundary: 'nesting depth',
      accepted: [nestedValue(7)],
      rejected: [nestedValue(8)],
    },
    {
      boundary: 'node count',
      accepted: [new Array<number>(254).fill(0)],
      rejected: [new Array<number>(255).fill(0)],
    },
    {
      boundary: 'object member count',
      accepted: [
        Object.fromEntries(Array.from({ length: 254 }, (_, index) => [`k${index}`, index])),
      ],
      rejected: [
        Object.fromEntries(Array.from({ length: 255 }, (_, index) => [`k${index}`, index])),
      ],
    },
    {
      boundary: 'canonical character count',
      accepted: ['a'.repeat(16 * 1024 - 4)],
      rejected: ['a'.repeat(16 * 1024 - 3)],
    },
  ])(
    'mints and verifies v3 proofs at the $boundary limit and refuses one past it',
    async ({ accepted, rejected }) => {
      const call = ['mintTokens', 'production', 'uts'] as const;
      const proof = await mintBrokerCallerProof(KEY, ...call, NOW, accepted);
      expect(proof).toMatch(/^v3\./);
      await expect(verifyBrokerCallerProof(KEY, ...call, proof, NOW, accepted)).resolves.toBe(true);

      await expect(mintBrokerCallerProof(KEY, ...call, NOW, rejected)).rejects.toBeInstanceOf(
        RangeError
      );
      const unboundedProof = await mintUnboundedProof(call[0], call[2], rejected);
      await expect(
        verifyBrokerCallerProof(KEY, ...call, unboundedProof, NOW, rejected)
      ).resolves.toBe(false);
    }
  );

  it('bounds canonicalization of deep, cyclic, oversized and dense arguments', async () => {
    const call = ['secretCrudChallenge', 'production', 'uts'] as const;
    const presented = `v3.${'A'.repeat(64)}`;

    let deepArray: unknown = 'leaf';
    let deepObject: unknown = 'leaf';
    for (let depth = 0; depth < 20; depth += 1) {
      deepArray = [deepArray];
      deepObject = { child: deepObject };
    }

    let expandingDag: unknown = 'leaf';
    for (let depth = 0; depth < 12; depth += 1) {
      expandingDag = [expandingDag, expandingDag];
    }

    const cyclicArray: unknown[] = [];
    cyclicArray.push(cyclicArray);
    const cyclicObject: Record<string, unknown> = {};
    cyclicObject.self = cyclicObject;

    const tooManyDefinedKeys = Object.fromEntries(
      Array.from({ length: 1024 }, (_, index) => [`k${index}`, index])
    );
    const tooManyUndefinedKeys = Object.fromEntries(
      Array.from({ length: 1024 }, (_, index) => [`k${index}`, undefined])
    );
    const oversizedKeys = Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [`${index}-${'k'.repeat(2000)}`, index])
    );

    const rejected: unknown[] = [
      deepArray,
      deepObject,
      expandingDag,
      cyclicArray,
      cyclicObject,
      Array.from({ length: 1024 }, () => 0),
      new Array(1_000_000),
      tooManyDefinedKeys,
      tooManyUndefinedKeys,
      'a'.repeat(16 * 1024),
      '\0'.repeat(4000),
      oversizedKeys,
    ];

    for (const argument of rejected) {
      await expect(mintBrokerCallerProof(KEY, ...call, NOW, [argument])).rejects.toThrow();
      await expect(verifyBrokerCallerProof(KEY, ...call, presented, NOW, [argument])).resolves.toBe(
        false
      );
    }
  });

  it('keeps canonical equivalence for valid shared, sparse, null-prototype and maxed requests', async () => {
    const call = ['mintTokens', 'production', 'uts'] as const;
    const shared = { b: 2, a: 1 };
    const sharedArgs = [[shared, shared], shared];
    const sharedProof = await mintBrokerCallerProof(KEY, ...call, NOW, sharedArgs);
    await expect(
      verifyBrokerCallerProof(KEY, ...call, sharedProof, NOW, [
        [
          { a: 1, b: 2 },
          { a: 1, b: 2 },
        ],
        { a: 1, b: 2 },
      ])
    ).resolves.toBe(true);

    const sparse: unknown[] = new Array(3);
    sparse[0] = 1;
    sparse[2] = 3;
    const sparseProof = await mintBrokerCallerProof(KEY, ...call, NOW, [sparse]);
    await expect(
      verifyBrokerCallerProof(KEY, ...call, sparseProof, NOW, [[1, undefined, 3]])
    ).resolves.toBe(true);

    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      b: 2,
      a: 1,
    });
    const nullProtoProof = await mintBrokerCallerProof(KEY, ...call, NOW, [nullProto]);
    await expect(
      verifyBrokerCallerProof(KEY, ...call, nullProtoProof, NOW, [{ a: 1, b: 2 }])
    ).resolves.toBe(true);

    const longKey = 'k'.repeat(9000);
    const longKeyProof = await mintBrokerCallerProof(KEY, ...call, NOW, [{ [longKey]: 1 }]);
    await expect(
      verifyBrokerCallerProof(KEY, ...call, longKeyProof, NOW, [{ [longKey]: 1 }])
    ).resolves.toBe(true);

    const tokens = Array.from({ length: 8 }, (_, index) => {
      const audience = `audience-${index}`.padEnd(254, 'a');
      return { audience, scope: `${audience}:x` };
    });
    const dpopJkt = `${'j'.repeat(42)}I`;
    const maxedRequest = { tokens, dpopJkt };
    expect(MintRequestSchema.parse(maxedRequest)).toEqual(maxedRequest);
    const maxedProof = await mintBrokerCallerProof(KEY, ...call, NOW, [maxedRequest]);
    const reordered = tokens.map(token => ({ scope: token.scope, audience: token.audience }));
    await expect(
      verifyBrokerCallerProof(KEY, ...call, maxedProof, NOW, [{ tokens: reordered, dpopJkt }])
    ).resolves.toBe(true);
  });

  it('verifies in the same and adjacent buckets, and refuses two buckets away', async () => {
    const proof = await mintBrokerCallerProof(KEY, 'mintTokens', 'development', 'uts', NOW);
    await expect(
      verifyBrokerCallerProof(KEY, 'mintTokens', 'development', 'uts', proof, NOW)
    ).resolves.toBe(true);
    await expect(
      verifyBrokerCallerProof(
        KEY,
        'mintTokens',
        'development',
        'uts',
        proof,
        NOW - BROKER_CALLER_BUCKET_MS
      )
    ).resolves.toBe(true);
    await expect(
      verifyBrokerCallerProof(
        KEY,
        'mintTokens',
        'development',
        'uts',
        proof,
        NOW + BROKER_CALLER_BUCKET_MS
      )
    ).resolves.toBe(true);
    await expect(
      verifyBrokerCallerProof(
        KEY,
        'mintTokens',
        'development',
        'uts',
        proof,
        NOW - 2 * BROKER_CALLER_BUCKET_MS
      )
    ).resolves.toBe(false);
    await expect(
      verifyBrokerCallerProof(
        KEY,
        'mintTokens',
        'development',
        'uts',
        proof,
        NOW + 2 * BROKER_CALLER_BUCKET_MS
      )
    ).resolves.toBe(false);
  });

  it('refuses a proof minted for another method, environment or caller', async () => {
    const proof = await mintBrokerCallerProof(KEY, 'getBundle', 'production', 'o11y', NOW);
    await expect(
      verifyBrokerCallerProof(KEY, 'mintTokens', 'production', 'o11y', proof, NOW)
    ).resolves.toBe(false);
    await expect(
      verifyBrokerCallerProof(KEY, 'getBundle', 'development', 'o11y', proof, NOW)
    ).resolves.toBe(false);
    await expect(
      verifyBrokerCallerProof(KEY, 'getBundle', 'production', 'uts', proof, NOW)
    ).resolves.toBe(false);
  });

  it('verifies under the previous key during a rotation', async () => {
    const proof = await mintBrokerCallerProof(
      PREVIOUS_KEY,
      'secretCrudChallenge',
      'production',
      'uts',
      NOW
    );
    await expect(
      verifyBrokerCallerProof(
        [KEY, PREVIOUS_KEY],
        'secretCrudChallenge',
        'production',
        'uts',
        proof,
        NOW
      )
    ).resolves.toBe(true);
    await expect(
      verifyBrokerCallerProof([KEY], 'secretCrudChallenge', 'production', 'uts', proof, NOW)
    ).resolves.toBe(false);
  });

  it('reports the configured key slot that matched', async () => {
    const currentProof = await mintBrokerCallerProof(KEY, 'getBundle', 'production', 'o11y', NOW);
    const previousProof = await mintBrokerCallerProof(
      PREVIOUS_KEY,
      'getBundle',
      'production',
      'o11y',
      NOW
    );
    const wrongProof = await mintBrokerCallerProof(
      'attacker-held-key-that-is-long-enough-0123456',
      'getBundle',
      'production',
      'o11y',
      NOW
    );
    await expect(
      matchBrokerCallerProof(
        [KEY, PREVIOUS_KEY],
        'getBundle',
        'production',
        'o11y',
        currentProof,
        NOW
      )
    ).resolves.toBe('current');
    await expect(
      matchBrokerCallerProof(
        [KEY, PREVIOUS_KEY],
        'getBundle',
        'production',
        'o11y',
        previousProof,
        NOW
      )
    ).resolves.toBe('previous');
    await expect(
      matchBrokerCallerProof(
        [KEY, PREVIOUS_KEY],
        'getBundle',
        'production',
        'o11y',
        wrongProof,
        NOW
      )
    ).resolves.toBeNull();
    await expect(
      matchBrokerCallerProof(KEY, 'getBundle', 'production', 'o11y', currentProof, NOW)
    ).resolves.toBe('current');
    await expect(
      matchBrokerCallerProof([KEY], 'getBundle', 'production', 'o11y', previousProof, NOW)
    ).resolves.toBeNull();
  });

  it.each([undefined, null, 42, '', 'short', 'A'.repeat(43), `${'A'.repeat(42)}=`])(
    'refuses malformed proof %s',
    async presented => {
      await expect(
        verifyBrokerCallerProof(KEY, 'getBundle', 'production', 'o11y', presented, NOW)
      ).resolves.toBe(false);
    }
  );

  it('refuses a well-formed proof under the wrong key', async () => {
    const proof = await mintBrokerCallerProof(
      'attacker-held-key-that-is-long-enough-0123456',
      'getBundle',
      'production',
      'o11y',
      NOW
    );
    await expect(
      verifyBrokerCallerProof(KEY, 'getBundle', 'production', 'o11y', proof, NOW)
    ).resolves.toBe(false);
  });

  it('throws when minting under a malformed key', async () => {
    expect(BrokerCallerKeySchema.safeParse('too-short').success).toBe(false);
    expect(BrokerCallerKeySchema.safeParse(`${'a'.repeat(40)} has space`).success).toBe(false);
    await expect(
      mintBrokerCallerProof('too-short', 'getBundle', 'production', 'o11y', NOW)
    ).rejects.toThrow();
  });

  it('caches imported HMAC keys across all active workloads and rotation slots without thrashing', async () => {
    const keys = Array.from(
      { length: 70 },
      (_, index) => `broker-cache-workload-key-${String(index).padStart(3, '0')}-0123456789`
    );
    const proofs = await Promise.all(
      keys.map((key, index) =>
        mintBrokerCallerProof(key, 'getBundle', 'production', `workload-${index}`, NOW)
      )
    );
    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    try {
      for (let index = 0; index < keys.length; index += 1) {
        const key = keys[index];
        const proof = proofs[index];
        expect(key).toBeDefined();
        await expect(
          verifyBrokerCallerProof(
            key ?? '',
            'getBundle',
            'production',
            `workload-${index}`,
            proof,
            NOW
          )
        ).resolves.toBe(true);
      }
      expect(importSpy).not.toHaveBeenCalled();
    } finally {
      importSpy.mockRestore();
    }
  });

  it('evicts the least-recently-used HMAC key once the 128-key cap is exceeded', async () => {
    const keys = Array.from(
      { length: 129 },
      (_, index) => `broker-lru-eviction-key-${String(index).padStart(3, '0')}-01234567890`
    );
    const firstKey = keys[0];
    const secondKey = keys[1];
    const overflowKey = keys[128];
    expect(firstKey).toBeDefined();
    expect(secondKey).toBeDefined();
    expect(overflowKey).toBeDefined();

    for (let index = 0; index < 128; index += 1) {
      await mintBrokerCallerProof(keys[index] ?? '', 'getBundle', 'production', 'o11y', NOW);
    }
    // Touch key 0 so key 1 becomes the least-recently-used entry before inserting key 128.
    await mintBrokerCallerProof(firstKey ?? '', 'getBundle', 'production', 'o11y', NOW);
    await mintBrokerCallerProof(overflowKey ?? '', 'getBundle', 'production', 'o11y', NOW);

    const importSpy = vi.spyOn(crypto.subtle, 'importKey');
    try {
      await mintBrokerCallerProof(firstKey ?? '', 'getBundle', 'production', 'o11y', NOW);
      expect(importSpy).not.toHaveBeenCalled();

      await mintBrokerCallerProof(secondKey ?? '', 'getBundle', 'production', 'o11y', NOW);
      expect(importSpy).toHaveBeenCalledTimes(1);
    } finally {
      importSpy.mockRestore();
    }
  });
});

describe('brokerProofFromEnv', () => {
  it('throws on an absent or empty key', () => {
    expect(() => brokerProofFromEnv({}, 'o11y', 'production')).toThrow(
      /STS_BROKER_CALLER_HMAC_KEY is missing/
    );
    expect(() =>
      brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: '' }, 'o11y', 'production')
    ).toThrow(/STS_BROKER_CALLER_HMAC_KEY is missing/);
  });

  it('throws on a present-but-malformed key without naming it', () => {
    expect(() =>
      brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: 'short-secret' }, 'o11y', 'production')
    ).toThrow(/STS_BROKER_CALLER_HMAC_KEY is malformed/);
    expect(() =>
      brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: 'short-secret' }, 'o11y', 'production')
    ).not.toThrow(/short-secret/);
  });

  it('returns validated settings for a provisioned key', () => {
    expect(brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: KEY }, 'o11y', 'production')).toEqual({
      key: KEY,
      caller: 'o11y',
      environment: 'production',
    });
  });

  it('throws structured configuration errors with exact messages and bounded codes', () => {
    const cases: Array<{
      code: (typeof BROKER_PROOF_CONFIG_ERROR_CODES)[number];
      run: () => unknown;
    }> = [
      { code: 'BROKER_PROOF_KEY_MISSING', run: () => brokerProofFromEnv({}, 'o11y', 'production') },
      {
        code: 'BROKER_PROOF_KEY_MALFORMED',
        run: () =>
          brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: 'short' }, 'o11y', 'production'),
      },
      {
        code: 'BROKER_PROOF_CALLER_INVALID',
        run: () =>
          validateBrokerProofOptions({
            key: KEY,
            caller: 'invalid caller',
            environment: 'production',
          }),
      },
      {
        code: 'BROKER_PROOF_ENVIRONMENT_INVALID',
        run: () =>
          validateBrokerProofOptions({
            key: KEY,
            caller: 'o11y',
            environment: 'staging' as never,
          }),
      },
    ];
    for (const { code, run } of cases) {
      let caught: unknown;
      try {
        run();
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).toBeInstanceOf(BrokerProofConfigError);
      expect((caught as BrokerProofConfigError).name).toBe('BrokerProofConfigError');
      expect((caught as BrokerProofConfigError).code).toBe(code);
      expect((caught as BrokerProofConfigError).message).toBe(
        BROKER_PROOF_CONFIG_ERROR_MESSAGES[code]
      );
      expect(code).toMatch(/^[A-Z][A-Z0-9_]{1,31}$/);
    }
    const foreign = Object.assign(new Error('foreign'), {
      [Symbol.for('kilocode.sts.BrokerProofConfigError')]: true,
    });
    expect(foreign).toBeInstanceOf(BrokerProofConfigError);
  });
});
