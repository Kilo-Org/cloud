/* eslint-disable drizzle/enforce-update-with-where */
/* eslint-disable drizzle/enforce-delete-with-where */
jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
}));

jest.mock('@vercel/firewall', () => ({
  checkRateLimit: jest.fn(),
}));

jest.mock('./native-admission-apple', () => ({
  verifyAppleAttestation: jest.fn(),
  verifyAppleAssertion: jest.fn(),
  // The digest is handed straight to the mocked verifyAppleAssertion, so its
  // value is irrelevant here. native-admission-apple.test.ts pins the actual
  // clientDataHash convention.
  appAttestClientDataHash: jest.fn(() => Buffer.alloc(32)),
}));

jest.mock('./native-admission-google', () => ({
  verifyPlayIntegrity: jest.fn(),
}));

const mockRedisCounters = new Map<string, number>();
const mockRedisTtls = new Map<string, number>();
const mockRedisMulti = jest.fn(() => {
  const ops: Array<() => number> = [];
  const pipeline = {
    incr: (key: string) => {
      ops.push(() => {
        const next = (mockRedisCounters.get(key) ?? 0) + 1;
        mockRedisCounters.set(key, next);
        return next;
      });
      return pipeline;
    },
    expire: (key: string, seconds: number) => {
      ops.push(() => {
        mockRedisTtls.set(key, seconds);
        return 1;
      });
      return pipeline;
    },
    exec: async (): Promise<unknown[]> => ops.map(op => op()),
  };
  return pipeline;
});
const mockGetRedisClient = jest.fn(async () => ({ multi: mockRedisMulti }));

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () => mockGetRedisClient(),
}));

import { describe, test, expect, beforeEach, afterEach, jest as jestGlobal } from '@jest/globals';
import {
  requireAdmissionPayload,
  countAdmissionCondition,
  resetAdmissionCountersForTests,
  canonicalAttestedKeyId,
  attestedKeyIdAliases,
  classifyAdmissionPayload,
  issueAdmissionChallenge,
  verifyAdmissionAsync,
  persistAttestedKey,
  reportAttestedKeyCollision,
  PLAY_INTEGRITY_CALLER_DECODE_CAP,
  PLAY_INTEGRITY_CALLER_DECODE_WINDOW_SECONDS,
  PLAY_INTEGRITY_DECODE_BUDGET_CAP,
  PlayIntegrityCallerRateLimitError,
  PlayIntegrityDecodeBudgetExhaustedError,
  DEV_SENTINEL_PAYLOAD,
  MAX_ADMISSION_PAYLOAD_CHARS,
  ChallengeRateLimitError,
  KeyCollisionError,
  ADMISSION_CHALLENGE_CLEANUP_BATCH_SIZE,
  ADMISSION_CHALLENGE_CLEANUP_MAX_BATCHES,
  cleanupExpiredAdmissionChallenges,
  type AdmissionPayload,
} from './native-admission';
import {
  nativeAdmissionRefusalResponse,
  persistVerifiedNativeAdmission,
  verifyNativeAdmissionOrRefuse,
} from './native-admission-gate';

/** One 32-byte key in its canonical (unpadded base64url) and legacy padded spellings. */
const KEY_BYTES = Buffer.alloc(32, 0xfb);
const CANONICAL_KEY_ID = KEY_BYTES.toString('base64url');
const PADDED_KEY_ID = KEY_BYTES.toString('base64');
const PADDED_URL_KEY_ID = `${CANONICAL_KEY_ID}=`;
const UNPADDED_STANDARD_KEY_ID = PADDED_KEY_ID.replace(/=+$/, '');
const ANDROID_JWE =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccccccc.dddddddddddddddddddddddddddddd.eeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
import { captureMessage } from '@sentry/nextjs';
import { checkRateLimit } from '@vercel/firewall';
import { __test__ as rateLimitTest } from './firewall-rate-limit';
import { verifyAppleAttestation, verifyAppleAssertion } from './native-admission-apple';
import { verifyPlayIntegrity } from './native-admission-google';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { native_attested_keys, play_integrity_decode_budget } from '@kilocode/db/schema';
import { PLAY_INTEGRITY_DAILY_DECODE_BUDGETS } from '@kilocode/uts-contracts';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core/dialect';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    insert: jest.fn().mockReturnValue({
      values: jest.fn().mockReturnValue({
        onConflictDoNothing: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([]),
        }),
        onConflictDoUpdate: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([{ decodes: 1 }]),
        }),
      }),
    }),
    execute: jest.fn().mockResolvedValue({ rows: [{ seconds: 3600 }] }),
    select: jest.fn().mockReturnValue({ from: jest.fn().mockReturnValue({ where: jest.fn() }) }),
    update: jest.fn().mockReturnValue({
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([]),
        }),
      }),
    }),
    delete: jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({ returning: jest.fn().mockResolvedValue([]) }),
    }),
    query: {
      native_attested_keys: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
      },
    },
  },
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: jest.fn(),
}));

const mockCaptureMessage = jest.mocked(captureMessage);
const mockCheckRateLimit = jest.mocked(checkRateLimit);
const mockVerifyAppleAttestation = jest.mocked(verifyAppleAttestation);
const mockVerifyAppleAssertion = jest.mocked(verifyAppleAssertion);
const mockVerifyPlayIntegrity = jest.mocked(verifyPlayIntegrity);
const mockWarnExceptInTest = jest.mocked(warnExceptInTest);

/** The aggregate telemetry line the module writes once per closed window. */
type AggregateLine = {
  event: 'native_admission_aggregate';
  metric: string;
  count: number;
  intervalMs: number;
  windowStart: string;
  at: string;
};

/** Aggregate lines written to the warn sink so far, in emission order. */
function aggregateLines(): AggregateLine[] {
  return mockWarnExceptInTest.mock.calls.flatMap(([message]: unknown[]) => {
    const parsed = JSON.parse(String(message)) as { event?: string };
    return parsed.event === 'native_admission_aggregate' ? [parsed as AggregateLine] : [];
  });
}

// Helper to create a minimal NextRequest-like object for issueAdmissionChallenge
function makeRequest(): any {
  return {
    headers: new Map(),
    nextUrl: { pathname: '/api/auth/native/admission-challenge' },
  };
}

/**
 * Mock `db.update` so the challenge-consume update
 * (`native_admission_challenges`) resolves with `challengeRows` and the
 * attested-key update (`native_attested_keys`) resolves with `keyRows`.
 * Assertion tests exercise both updates, so the two must be distinguished.
 */
function mockDualUpdate(
  keyRows: unknown[],
  challengeRows: unknown[] = [{ challenge: 'ch123' }]
): void {
  jest.mocked(db.update).mockImplementation((table: unknown) => {
    if (table === native_attested_keys) {
      return {
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            returning: jest.fn().mockResolvedValue(keyRows),
          }),
        }),
      } as any;
    }
    return {
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue(challengeRows),
        }),
      }),
    } as any;
  });
}

/**
 * Mock `db.update` with a stateful atomic sign-count gate: the attested-key
 * update is accepted only while `sign_count` strictly increases, mirroring the
 * DB predicate. Returns the update mock and a getter for the stored count so
 * tests can prove a stale assertion never regresses the counter.
 */
function mockAtomicSignCountGate(initialCount: number): {
  setMock: jest.Mock;
  getStored: () => number;
} {
  let stored = initialCount;
  const setMock = jest.fn().mockImplementation((setValues: { sign_count: number }) => {
    const accepted = setValues.sign_count > stored;
    if (accepted) stored = setValues.sign_count;
    return {
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue(accepted ? [{ key_id: 'key1' }] : []),
      }),
    };
  });
  jest.mocked(db.update).mockImplementation((table: unknown) => {
    if (table === native_attested_keys) {
      return { set: setMock } as any;
    }
    return {
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
        }),
      }),
    } as any;
  });
  return { setMock, getStored: () => stored };
}

/**
 * Mock `db.update` and capture the real conditional UPDATE that production
 * sends for the attested-key table: the `set` values and the `where`
 * predicate. The predicate is the actual Drizzle SQL object built by
 * `verifyAppleAdmission`, so tests can render it and prove the strict
 * `sign_count < asserted` clause reaches the database.
 */
function mockSignCountPredicateUpdate(keyRows: unknown[]): {
  getSet: () => Record<string, unknown> | undefined;
  getWhere: () => SQL | undefined;
} {
  let setValues: Record<string, unknown> | undefined;
  let whereCond: SQL | undefined;
  jest.mocked(db.update).mockImplementation((table: unknown) => {
    if (table === native_attested_keys) {
      return {
        set: jest.fn().mockImplementation((values: Record<string, unknown>) => {
          setValues = values;
          return {
            where: jest.fn().mockImplementation((cond: SQL) => {
              whereCond = cond;
              return { returning: jest.fn().mockResolvedValue(keyRows) };
            }),
          };
        }),
      } as any;
    }
    return {
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
        }),
      }),
    } as any;
  });
  return { getSet: () => setValues, getWhere: () => whereCond };
}

// ── Wire contract validation ───────────────────────────────────────────────

describe('classifyAdmissionPayload wire contract', () => {
  test.each([
    ['null', null],
    ['a non-object', 'hello'],
    ['an empty object', {}],
    ['a missing challenge', { platform: 'ios', kind: 'attestation', payload: 'abc', keyId: 'k1' }],
    [
      'a wrong kind',
      { platform: 'ios', challenge: 'abc', kind: 'wrong', payload: 'abc', keyId: 'k1' },
    ],
    [
      'an unknown platform',
      { platform: 'windows', challenge: 'abc', kind: 'attestation', payload: 'abc' },
    ],
    ['a missing payload', { platform: 'ios', kind: 'attestation', challenge: 'abc', keyId: 'k1' }],
    [
      'an empty payload string',
      { platform: 'ios', kind: 'attestation', challenge: 'abc', payload: '', keyId: 'k1' },
    ],
    ['ios without keyId', { platform: 'ios', kind: 'attestation', challenge: 'abc', payload: 'd' }],
    [
      'ios with an empty keyId',
      { platform: 'ios', kind: 'attestation', challenge: 'abc', payload: 'd', keyId: '' },
    ],
  ] as const)('rejects %s', (_label, raw) => {
    expect(classifyAdmissionPayload(raw).ok).toBe(false);
  });

  test('accepts valid ios attestation', () => {
    expect(
      classifyAdmissionPayload({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'abc123',
        payload: 'base64data',
        keyId: CANONICAL_KEY_ID,
      })
    ).toEqual({
      ok: true,
      payload: {
        platform: 'ios',
        kind: 'attestation',
        challenge: 'abc123',
        payload: 'base64data',
        keyId: CANONICAL_KEY_ID,
      },
    });
  });

  test('accepts valid ios assertion', () => {
    expect(
      classifyAdmissionPayload({
        platform: 'ios',
        kind: 'assertion',
        challenge: 'abc123',
        payload: 'base64assertion',
        keyId: CANONICAL_KEY_ID,
      })
    ).toMatchObject({ ok: true, payload: { kind: 'assertion', keyId: CANONICAL_KEY_ID } });
  });

  test('canonicalizes a padded standard-base64 key id to unpadded base64url', () => {
    expect(PADDED_KEY_ID.endsWith('=')).toBe(true);
    expect(canonicalAttestedKeyId(PADDED_KEY_ID)).toBe(CANONICAL_KEY_ID);
    expect(canonicalAttestedKeyId(CANONICAL_KEY_ID)).toBe(CANONICAL_KEY_ID);
    expect(
      classifyAdmissionPayload({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'abc123',
        payload: 'base64data',
        keyId: PADDED_KEY_ID,
      })
    ).toMatchObject({ ok: true, payload: { keyId: CANONICAL_KEY_ID } });
  });

  test('canonicalizes an unpadded standard-base64 key id to unpadded base64url', () => {
    expect(UNPADDED_STANDARD_KEY_ID).not.toBe(CANONICAL_KEY_ID);
    expect(PADDED_URL_KEY_ID.endsWith('=')).toBe(true);
    expect(canonicalAttestedKeyId(UNPADDED_STANDARD_KEY_ID)).toBe(CANONICAL_KEY_ID);
    expect(canonicalAttestedKeyId(PADDED_URL_KEY_ID)).toBe(CANONICAL_KEY_ID);
    expect(
      classifyAdmissionPayload({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'abc123',
        payload: 'base64data',
        keyId: UNPADDED_STANDARD_KEY_ID,
      })
    ).toMatchObject({ ok: true, payload: { keyId: CANONICAL_KEY_ID } });
  });

  test('lists every spelling of a key id, deduplicated', () => {
    expect(attestedKeyIdAliases(CANONICAL_KEY_ID)).toEqual([
      CANONICAL_KEY_ID,
      PADDED_URL_KEY_ID,
      PADDED_KEY_ID,
      UNPADDED_STANDARD_KEY_ID,
    ]);
    // Any presented spelling resolves to the same alias set.
    expect(attestedKeyIdAliases(PADDED_KEY_ID)).toEqual(attestedKeyIdAliases(CANONICAL_KEY_ID));
    expect(attestedKeyIdAliases(UNPADDED_STANDARD_KEY_ID)).toEqual(
      attestedKeyIdAliases(CANONICAL_KEY_ID)
    );
    // When both alphabets spell the bytes identically, spellings collapse.
    const plain = Buffer.alloc(32, 0).toString('base64url');
    expect(attestedKeyIdAliases(plain)).toEqual([plain, `${plain}=`]);
    // A key id with no canonical form keeps only its raw spelling.
    expect(attestedKeyIdAliases('key1')).toEqual(['key1']);
  });

  test('refuses an ios key id that is not exactly 32 canonical bytes', () => {
    expect(canonicalAttestedKeyId('key123')).toBeNull();
    expect(
      classifyAdmissionPayload({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'abc123',
        payload: 'base64data',
        keyId: 'key123',
      })
    ).toEqual({ ok: false, reason: 'key_id_invalid' });
  });

  test('accepts valid android attestation (no keyId needed)', () => {
    expect(
      classifyAdmissionPayload({
        platform: 'android',
        kind: 'attestation',
        challenge: 'abc123',
        payload:
          'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccccccc.dddddddddddddddddddddddddddddd.eeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      })
    ).toMatchObject({ ok: true, payload: { platform: 'android', keyId: undefined } });
  });

  test('accepts a payload at MAX_ADMISSION_PAYLOAD_CHARS', () => {
    const payload = 'A'.repeat(MAX_ADMISSION_PAYLOAD_CHARS);
    expect(
      classifyAdmissionPayload({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'abc123',
        payload,
        keyId: CANONICAL_KEY_ID,
      })
    ).toMatchObject({ ok: true, payload: { payload } });
  });

  test('refuses a payload longer than MAX_ADMISSION_PAYLOAD_CHARS on both platforms', () => {
    const overlong = 'A'.repeat(MAX_ADMISSION_PAYLOAD_CHARS + 1);
    expect(
      classifyAdmissionPayload({
        platform: 'ios',
        kind: 'attestation',
        challenge: 'abc123',
        payload: overlong,
        keyId: 'key123',
      })
    ).toEqual({ ok: false, reason: 'payload_oversized' });
    expect(
      classifyAdmissionPayload({
        platform: 'android',
        kind: 'assertion',
        challenge: 'abc123',
        payload: overlong,
      })
    ).toEqual({ ok: false, reason: 'payload_oversized' });
  });
});

describe('classifyAdmissionPayload', () => {
  test.each([
    [undefined, 'absent'],
    [null, 'not_an_object'],
    ['garbage', 'not_an_object'],
    [{}, 'platform_invalid'],
    [{ platform: 'windows', kind: 'assertion', challenge: 'c', payload: 'p' }, 'platform_invalid'],
    [{ platform: 'android', kind: 'wrong', challenge: 'c', payload: 'p' }, 'kind_invalid'],
    [{ platform: 'android', kind: 'assertion', payload: 'p' }, 'challenge_missing'],
    [{ platform: 'android', kind: 'assertion', challenge: '', payload: 'p' }, 'challenge_missing'],
    [{ platform: 'android', kind: 'assertion', challenge: 'c' }, 'payload_missing'],
    [
      {
        platform: 'android',
        kind: 'assertion',
        challenge: 'c',
        payload: 'A'.repeat(MAX_ADMISSION_PAYLOAD_CHARS + 1),
      },
      'payload_oversized',
    ],
    [{ platform: 'ios', kind: 'attestation', challenge: 'c', payload: 'p' }, 'key_id_missing'],
  ] as const)('names the shape rule that refused %j', (raw, expected) => {
    const result = classifyAdmissionPayload(raw);
    expect(result).toEqual({ ok: false, reason: expected });
  });

  test.each([
    ['a Standard Integrity opaque token', 'A'.repeat(120)],
    ['a dotted Standard Integrity token', `${'A'.repeat(60)}.${'B'.repeat(60)}`],
    ['a classic five-segment JWE', ['a', 'b', 'c', 'd', 'e'].map(s => s.repeat(30)).join('.')],
  ])('admits %s for the Play Integrity decode', (_label, payload) => {
    expect(
      classifyAdmissionPayload({
        platform: 'android',
        kind: 'assertion',
        challenge: 'ch1',
        payload,
      })
    ).toMatchObject({ ok: true });
  });

  test.each([
    ['too short', 'A'.repeat(99)],
    ['whitespace', `${'A'.repeat(60)} ${'B'.repeat(60)}`],
    ['a control character', `${'A'.repeat(60)}\n${'B'.repeat(60)}`],
    ['a non-base64url character', `${'A'.repeat(60)}+${'B'.repeat(60)}`],
    ['an empty segment', `${'A'.repeat(60)}..${'B'.repeat(60)}`],
    ['a leading dot', `.${'A'.repeat(120)}`],
    ['a trailing dot', `${'A'.repeat(120)}.`],
  ])('refuses an Android payload with %s without a decode', (_label, payload) => {
    expect(
      classifyAdmissionPayload({
        platform: 'android',
        kind: 'assertion',
        challenge: 'ch1',
        payload,
      })
    ).toEqual({ ok: false, reason: 'payload_invalid' });
  });

  test('refuses an Android payload that cannot be a Play Integrity token without a decode', () => {
    expect(
      classifyAdmissionPayload({
        platform: 'android',
        kind: 'assertion',
        challenge: 'ch123',
        payload: 'garbage-not-a-jwe',
      })
    ).toEqual({ ok: false, reason: 'payload_invalid' });
    expect(
      classifyAdmissionPayload({
        platform: 'android',
        kind: 'assertion',
        challenge: 'ch123',
        payload: 'only.three.segments',
      })
    ).toEqual({ ok: false, reason: 'payload_invalid' });
  });

  test('separates an absent field from a supplied explicit null', () => {
    expect(classifyAdmissionPayload(undefined)).toEqual({ ok: false, reason: 'absent' });
    expect(classifyAdmissionPayload(null)).toEqual({ ok: false, reason: 'not_an_object' });
  });

  test('returns the sanitized payload for a well-formed proof', () => {
    const result = classifyAdmissionPayload({
      platform: 'android',
      kind: 'assertion',
      challenge: 'ch123',
      payload:
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccccccc.dddddddddddddddddddddddddddddd.eeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    });
    expect(result).toEqual({
      ok: true,
      payload: {
        platform: 'android',
        kind: 'assertion',
        challenge: 'ch123',
        payload:
          'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccccccc.dddddddddddddddddddddddddddddd.eeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        keyId: undefined,
      },
    });
  });

  test('never carries a supplied value in the refusal', () => {
    // Every rule that can refuse with a supplied field present is exercised
    // with a distinctive value: none may appear in the classification.
    const refusals = [
      classifyAdmissionPayload({ platform: 'sensitive-platform' }),
      classifyAdmissionPayload({ platform: 'android', kind: 'sensitive-kind' }),
      classifyAdmissionPayload({ platform: 'android', kind: 'assertion', payload: 'sensitive' }),
      classifyAdmissionPayload({
        platform: 'ios',
        kind: 'assertion',
        challenge: 'sensitive-challenge',
        payload: 'sensitive-payload',
      }),
    ];

    for (const refusal of refusals) {
      expect(refusal.ok).toBe(false);
      expect(JSON.stringify(refusal)).not.toContain('sensitive');
    }
  });
});

// ── Proof requirement ──────────────────────────────────────────────────────

describe('requireAdmissionPayload', () => {
  test('returns the sanitized payload for a well-formed ios attestation', () => {
    expect(
      requireAdmissionPayload({
        admission: {
          platform: 'ios',
          kind: 'attestation',
          challenge: 'ch123',
          payload: 'base64data',
          keyId: CANONICAL_KEY_ID,
        },
      })
    ).toEqual({
      platform: 'ios',
      kind: 'attestation',
      challenge: 'ch123',
      payload: 'base64data',
      keyId: CANONICAL_KEY_ID,
    });
  });

  test('returns the sanitized payload for a well-formed android assertion', () => {
    expect(
      requireAdmissionPayload({
        admission: {
          platform: 'android',
          kind: 'assertion',
          challenge: 'ch123',
          payload:
            'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccccccc.dddddddddddddddddddddddddddddd.eeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
        },
      })
    ).toEqual({
      platform: 'android',
      kind: 'assertion',
      challenge: 'ch123',
      payload:
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccccccc.dddddddddddddddddddddddddddddd.eeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      keyId: undefined,
    });
  });

  test('returns undefined when the field is absent', () => {
    expect(requireAdmissionPayload({ provider: 'google', idToken: 'abc' })).toBeUndefined();
  });

  test('returns undefined for a malformed payload', () => {
    expect(requireAdmissionPayload({ admission: 'garbage' })).toBeUndefined();
    expect(requireAdmissionPayload({ admission: { some: 'data' } })).toBeUndefined();
    expect(
      requireAdmissionPayload({ admission: { platform: 'ios', kind: 'assertion' } })
    ).toBeUndefined();
  });

  test('reports a payload longer than the limit on its own metric', () => {
    const now = jestGlobal.spyOn(Date, 'now');
    now.mockReturnValue(4_000_000);
    mockWarnExceptInTest.mockClear();
    resetAdmissionCountersForTests();

    expect(
      requireAdmissionPayload({
        admission: {
          platform: 'android',
          kind: 'assertion',
          challenge: 'ch123',
          payload: 'A'.repeat(MAX_ADMISSION_PAYLOAD_CHARS + 1),
        },
      })
    ).toBeUndefined();

    // Nothing is written while the window is open.
    expect(aggregateLines()).toEqual([]);

    // Any later counted condition closes the window the oversized payload was
    // counted in.
    now.mockReturnValue(4_061_000);
    countAdmissionCondition('native_admission_missing');

    const oversizedLines = aggregateLines().filter(
      line => line.metric === 'native_admission_oversized'
    );
    expect(oversizedLines).toStrictEqual([
      {
        event: 'native_admission_aggregate',
        metric: 'native_admission_oversized',
        count: 1,
        intervalMs: 60_000,
        windowStart: new Date(4_000_000).toISOString(),
        at: new Date(4_061_000).toISOString(),
      },
    ]);

    jestGlobal.restoreAllMocks();
  });

  test('reports nothing for a payload at the limit', () => {
    const now = jestGlobal.spyOn(Date, 'now');
    now.mockReturnValue(5_000_000);
    mockWarnExceptInTest.mockClear();
    resetAdmissionCountersForTests();

    expect(
      requireAdmissionPayload({
        admission: {
          platform: 'android',
          kind: 'assertion',
          challenge: 'ch123',
          // A five-segment JWE spelling at exactly the payload limit.
          payload: `${'A'.repeat(4000)}.${'B'.repeat(4000)}.${'C'.repeat(4000)}.${'D'.repeat(4000)}.${'E'.repeat(MAX_ADMISSION_PAYLOAD_CHARS - 16_004)}`,
        },
      })
    ).toBeDefined();

    // One counted condition in the same window, then one past the interval to
    // force the flush. Counts are added after the roll, so the condition that
    // closes a window is not the one that flushes it.
    now.mockReturnValue(5_030_000);
    countAdmissionCondition('native_admission_missing');
    now.mockReturnValue(5_061_000);
    countAdmissionCondition('native_admission_missing');

    // The forced flush emitted the counted metric only: the at-limit payload
    // was never counted, so no oversized line exists in any window.
    expect(aggregateLines()).toStrictEqual([
      {
        event: 'native_admission_aggregate',
        metric: 'native_admission_missing',
        count: 1,
        intervalMs: 60_000,
        windowStart: new Date(5_000_000).toISOString(),
        at: new Date(5_061_000).toISOString(),
      },
    ]);

    jestGlobal.restoreAllMocks();
  });
});

// ── Challenge issuance ─────────────────────────────────────────────────────

describe('issueAdmissionChallenge', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    rateLimitTest.resetReportThrottle();
  });

  test('returns challenge and expiresIn in seconds', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
    const mockValues = jest.fn().mockResolvedValue(undefined);
    jest.mocked(db.insert).mockReturnValue({ values: mockValues } as any);

    const result = await issueAdmissionChallenge(makeRequest(), '127.0.0.1');
    expect(result.challenge).toEqual(expect.any(String));
    expect(result.challenge.length).toBeGreaterThan(0);
    expect(result.expiresIn).toBe(120); // 2 minutes in seconds
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      'native-admission-challenge',
      expect.objectContaining({ rateLimitKey: 'native-challenge:127.0.0.1' })
    );
  });

  test('issues a challenge when the request URL is missing or invalid', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false });
    const mockValues = jest.fn().mockResolvedValue(undefined);
    jest.mocked(db.insert).mockReturnValue({ values: mockValues } as never);

    // Regression: the stripped-header extraction parsed `request.url`
    // unguarded, so a relative/missing URL threw `TypeError: Invalid URL`
    // instead of reaching the limiter.
    const result = await issueAdmissionChallenge(
      { headers: new Map(), url: 'not a url' } as unknown as Request,
      '127.0.0.1'
    );
    expect(result.challenge).toEqual(expect.any(String));
    expect(mockCheckRateLimit).toHaveBeenCalledWith(
      'native-admission-challenge',
      expect.objectContaining({
        headers: { host: '', 'x-forwarded-for': '', 'x-real-ip': '' },
        rateLimitKey: 'native-challenge:127.0.0.1',
      })
    );
  });

  test('throws ChallengeRateLimitError when rate limited', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true });

    await expect(issueAdmissionChallenge(makeRequest(), '127.0.0.1')).rejects.toThrow(
      ChallengeRateLimitError
    );
  });

  test('refuses a challenge when the rule is not configured and reports it once per interval', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'not-found' });

    await expect(issueAdmissionChallenge(makeRequest(), '127.0.0.1')).rejects.toThrow(
      ChallengeRateLimitError
    );
    await expect(issueAdmissionChallenge(makeRequest(), '127.0.0.1')).rejects.toThrow(
      ChallengeRateLimitError
    );

    expect(mockCheckRateLimit).toHaveBeenCalledTimes(2);
    expect(db.insert).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'native-admission-challenge' is not configured",
      { level: 'error', tags: { source: 'native_admission_challenge' } }
    );
  });

  test('refuses a request whose limiter answer is a block and reports it', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: true, error: 'blocked' });

    await expect(issueAdmissionChallenge(makeRequest(), '127.0.0.1')).rejects.toThrow(
      ChallengeRateLimitError
    );
    expect(db.insert).not.toHaveBeenCalled();
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      "Firewall rate limit 'native-admission-challenge' could not be evaluated",
      { level: 'error', tags: { source: 'native_admission_challenge' } }
    );
  });

  test('refuses any limiter answer that does not permit the caller', async () => {
    mockCheckRateLimit.mockResolvedValue({ rateLimited: false, error: 'blocked' });

    await expect(issueAdmissionChallenge(makeRequest(), '127.0.0.1')).rejects.toThrow(
      ChallengeRateLimitError
    );
    expect(db.insert).not.toHaveBeenCalled();
  });

  test('propagates a limiter failure instead of issuing a challenge', async () => {
    mockCheckRateLimit.mockRejectedValue(
      new Error("Unexpected rate-limit API response status 'native-admission-challenge': 500")
    );

    await expect(issueAdmissionChallenge(makeRequest(), '127.0.0.1')).rejects.toThrow(
      'Unexpected rate-limit API response status'
    );
    expect(db.insert).not.toHaveBeenCalled();
  });
});

// ── Async admission verification ───────────────────────────────────────────

describe('verifyAdmissionAsync', () => {
  // Refusal tests force flushes at fixed 6.x million-ms instants, so each test
  // pins the clock itself; the aggregate refresh spy would otherwise be wiped
  // by restoreAllMocks in sibling describes.
  let now: jest.Spied<() => number>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRedisCounters.clear();
    mockRedisTtls.clear();
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([] as any);
    now = jestGlobal.spyOn(Date, 'now');
    now.mockReturnValue(6_000_000);
    resetAdmissionCountersForTests();
    jest.mocked(db.insert).mockReturnValue({
      values: jest.fn().mockReturnValue({
        onConflictDoNothing: jest.fn().mockResolvedValue(undefined),
        onConflictDoUpdate: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([{ decodes: 1 }]),
        }),
      }),
    } as unknown as ReturnType<typeof db.insert>);
  });

  test('returns error when challenge is already consumed', async () => {
    // Simulate consumed_at already set (no rows returned from atomic update)
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    const admission: AdmissionPayload = {
      platform: 'ios',
      kind: 'attestation',
      challenge: 'ch123',
      payload: 'base64data',
      keyId: 'key1',
    };
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'challenge_unknown_or_expired',
        source: 'challenge',
        proofPlatform: 'ios',
      },
    });
  });

  test('returns error when challenge is expired', async () => {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    const admission: AdmissionPayload = {
      platform: 'ios',
      kind: 'attestation',
      challenge: 'ch123',
      payload: 'base64data',
      keyId: 'key1',
    };
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'challenge_unknown_or_expired',
        source: 'challenge',
        proofPlatform: 'ios',
      },
    });
  });

  // ── iOS attestation ────────────────────────────────────────────────────

  test('ios attestation succeeds and returns public key', async () => {
    // Simulate successful atomic consume
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    mockVerifyAppleAttestation.mockResolvedValue({
      ok: true,
      credentialId: Buffer.from('cred'),
      publicKeySpkiBase64: 'base64pubkey',
    });

    const admission: AdmissionPayload = {
      platform: 'ios',
      kind: 'attestation',
      challenge: 'ch123',
      payload: 'base64attest',
      keyId: 'key1',
    };
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: true,
      platform: 'ios',
      keyId: 'key1',
      publicKey: 'base64pubkey',
    });
  });

  test('starts the ownership query during attestation and returns the bound user', async () => {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    const verification = Promise.withResolvers<{
      ok: true;
      credentialId: Buffer;
      publicKeySpkiBase64: string;
    }>();
    const started = Promise.withResolvers<void>();
    mockVerifyAppleAttestation.mockImplementationOnce(() => {
      started.resolve();
      return verification.promise;
    });

    // KeyId already exists for a different user. Mimic Drizzle's lazy QueryPromise
    // (whose .then/.catch execute the query on every call) so we prove the query executes
    // once before attestation finishes rather than twice across .catch() and await.
    const row = {
      key_id: 'key1',
      kilo_user_id: 'existingUser',
      platform: 'ios' as const,
      public_key: 'base64pubkey',
      sign_count: 0,
      attested_at: '2026-01-01T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
    };
    let executions = 0;
    const rows = [row];
    const lazyQuery = {
      then<TResult1 = typeof rows, TResult2 = never>(
        onfulfilled?: ((value: typeof rows) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ) {
        executions += 1;
        return Promise.resolve(rows).then(onfulfilled, onrejected);
      },
      catch<TResult = never>(
        onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null
      ) {
        return this.then(undefined, onrejected);
      },
    };
    const lookup = jest.mocked(db.query.native_attested_keys.findMany);
    lookup.mockImplementationOnce(
      () => lazyQuery as unknown as ReturnType<typeof db.query.native_attested_keys.findMany>
    );

    const admission: AdmissionPayload = {
      platform: 'ios',
      kind: 'attestation',
      challenge: 'ch123',
      payload: 'base64attest',
      keyId: 'key1',
    };
    const pending = verifyAdmissionAsync(admission);
    await started.promise;
    try {
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(executions).toBe(1);
    } finally {
      verification.resolve({
        ok: true,
        credentialId: Buffer.from('cred'),
        publicKeySpkiBase64: 'base64pubkey',
      });
    }
    const result = await pending;
    expect(executions).toBe(1);
    expect(result).toEqual({
      ok: true,
      platform: 'ios',
      keyId: 'key1',
      publicKey: 'base64pubkey',
      existingKeyUserId: 'existingUser',
    });
  });

  test('ios attestation fails with provider error', async () => {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    mockVerifyAppleAttestation.mockResolvedValue({
      ok: false,
      error: 'CERT_CHAIN_INVALID',
    });
    jest
      .mocked(db.query.native_attested_keys.findMany)
      .mockRejectedValueOnce(new Error('ownership lookup unavailable'));

    const admission: AdmissionPayload = {
      platform: 'ios',
      kind: 'attestation',
      challenge: 'ch123',
      payload: 'base64attest',
      keyId: 'key1',
    };
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'attestation_cert_chain_invalid',
        source: 'apple',
        proofPlatform: 'ios',
        proofKind: 'attestation',
      },
    });
    expect(db.query.native_attested_keys.findMany).toHaveBeenCalledTimes(1);
    // A client-shaped refusal is counted, never reported per event.
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    now.mockReturnValue(6_061_000);
    countAdmissionCondition('native_admission_missing');
    // The verifier's fixed enum value lands in the metric name, so the cause
    // is one bounded metric like the Play Integrity counters.
    const lines = aggregateLines().filter(
      line => line.metric === 'apple_attestation_failed:CERT_CHAIN_INVALID'
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 1 });
  });

  // ── iOS assertion ──────────────────────────────────────────────────────

  test('ios assertion fails when key is unknown', async () => {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    // No existing key found
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([] as any);

    const admission: AdmissionPayload = {
      platform: 'ios',
      kind: 'assertion',
      challenge: 'ch123',
      payload: 'base64assertion',
      keyId: 'unknownKey',
    };
    const result = await verifyAdmissionAsync(admission);
    // The only refusal that names a client-side recovery: this device asserted
    // with a key id this database has never stored.
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      recovery: 'IOS_ASSERTION_UNKNOWN_KEY',
      detail: {
        reason: 'assertion_key_unknown',
        source: 'apple',
        proofPlatform: 'ios',
        proofKind: 'assertion',
      },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    now.mockReturnValue(6_121_000);
    countAdmissionCondition('native_admission_missing');
    const lines = aggregateLines().filter(line => line.metric === 'apple_assertion_unknown_key');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 1 });
  });

  test('names no recovery for an invalid assertion against a stored key', async () => {
    const existingKey = {
      key_id: 'key1',
      kilo_user_id: 'user1',
      platform: 'ios',
      public_key: 'base64pubkey',
      sign_count: 0,
      attested_at: '2026-01-01T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
    };
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([existingKey] as any);
    jest.mocked(db.update).mockReturnValue({
      set: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
        }),
      }),
    } as any);
    mockVerifyAppleAssertion.mockResolvedValue({ ok: false, error: 'INVALID_ASSERTION' });

    const result = await verifyAdmissionAsync({
      platform: 'ios',
      kind: 'assertion',
      challenge: 'ch123',
      payload: 'base64assertion',
      keyId: 'key1',
    });

    // A key this database knows, refused on its merits, gets no recovery: a
    // new key would not repair an invalid assertion.
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'assertion_invalid',
        source: 'apple',
        proofPlatform: 'ios',
        proofKind: 'assertion',
      },
    });
    // A client-shaped refusal is counted, never reported per event.
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    now.mockReturnValue(6_303_000);
    countAdmissionCondition('native_admission_missing');
    const lines = aggregateLines().filter(
      line => line.metric === 'apple_assertion_failed:INVALID_ASSERTION'
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 1 });
  });

  test('ios assertion fails when sign count is not increasing', async () => {
    // Atomic key-counter update matches zero rows: stored 10 >= asserted 5.
    mockDualUpdate([]);

    const existingKey = {
      key_id: 'key1',
      kilo_user_id: 'user1',
      platform: 'ios',
      public_key: 'base64pubkey',
      sign_count: 10,
      attested_at: '2026-01-01T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
    };
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([existingKey] as any);

    mockVerifyAppleAssertion.mockResolvedValue({
      ok: true,
      signCount: 5, // not greater than stored 10
    });

    const admission: AdmissionPayload = {
      platform: 'ios',
      kind: 'assertion',
      challenge: 'ch123',
      payload: 'base64assertion',
      keyId: 'key1',
    };
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'assertion_stale_or_replayed',
        source: 'apple',
        proofPlatform: 'ios',
        proofKind: 'assertion',
      },
    });
    // A client-shaped refusal is counted, never reported per event.
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    now.mockReturnValue(6_181_000);
    countAdmissionCondition('native_admission_missing');
    const lines = aggregateLines().filter(
      line => line.metric === 'apple_assertion_stale_or_replayed'
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 1 });
  });

  test('ios assertion succeeds and proves the database sign_count < asserted predicate', async () => {
    // Capture the real conditional UPDATE production sends to the database:
    // stored 10 < asserted 11 matches the row. The predicate is rendered SQL,
    // not a JavaScript model, so this test fails if the strict `<` clause is
    // removed or weakened (for example to `<=`).
    const { getSet, getWhere } = mockSignCountPredicateUpdate([{ key_id: 'key1' }]);

    const existingKey = {
      key_id: 'key1',
      kilo_user_id: 'user1',
      platform: 'ios',
      public_key: 'base64pubkey',
      sign_count: 10,
      attested_at: '2026-01-01T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
    };
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([existingKey] as any);

    mockVerifyAppleAssertion.mockResolvedValue({
      ok: true,
      signCount: 11,
    });

    const admission: AdmissionPayload = {
      platform: 'ios',
      kind: 'assertion',
      challenge: 'ch123',
      payload: 'base64assertion',
      keyId: 'key1',
    };
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: true,
      platform: 'ios',
      keyId: 'key1',
      signCount: 11,
      existingKeyUserId: 'user1',
      assertionPersisted: true,
    });

    // Verification advances the counter and last_used_at in the same
    // conditional update.
    expect(getSet()).toEqual({ sign_count: 11, last_used_at: expect.any(String) });

    // The strict `<` clause must reach the database: the rendered predicate
    // contains `"sign_count" < $N` bound to the asserted count.
    const { sql, params } = new PgDialect().sqlToQuery(getWhere()!);
    const signCountPredicate = /"sign_count"\s*<\s*\$(\d+)/.exec(sql);
    expect(signCountPredicate).not.toBeNull();
    expect(params[Number(signCountPredicate![1]) - 1]).toBe(11);
  });

  // ── iOS assertion: concurrency and monotonicity ─────────────────────────

  test('two concurrent assertions for the same sign count cannot both be accepted', async () => {
    const { setMock, getStored } = mockAtomicSignCountGate(10);

    const existingKey = {
      key_id: 'key1',
      kilo_user_id: 'user1',
      platform: 'ios',
      public_key: 'base64pubkey',
      sign_count: 10,
      attested_at: '2026-01-01T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
    };
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([existingKey] as any);
    mockVerifyAppleAssertion.mockResolvedValue({ ok: true, signCount: 11 });

    const admission: AdmissionPayload = {
      platform: 'ios',
      kind: 'assertion',
      challenge: 'ch123',
      payload: 'base64assertion',
      keyId: 'key1',
    };

    // Both assertions verify the same authenticator and race for the same
    // counter. The DB gate admits exactly one; the loser sees zero rows.
    const [first, second] = await Promise.all([
      verifyAdmissionAsync(admission),
      verifyAdmissionAsync(admission),
    ]);

    expect([first, second].filter(r => r.ok)).toHaveLength(1);
    expect(setMock).toHaveBeenCalledTimes(2);
    expect(getStored()).toBe(11);
  });

  test('a lower or equal sign count cannot overwrite a higher stored count', async () => {
    // A concurrent assertion already advanced the counter to 12.
    const { setMock, getStored } = mockAtomicSignCountGate(12);

    const existingKey = {
      key_id: 'key1',
      kilo_user_id: 'user1',
      platform: 'ios',
      public_key: 'base64pubkey',
      sign_count: 12,
      attested_at: '2026-01-01T00:00:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z',
      last_used_at: null,
    };
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([existingKey] as any);

    for (const staleCount of [11, 12]) {
      mockVerifyAppleAssertion.mockResolvedValue({ ok: true, signCount: staleCount });

      const admission: AdmissionPayload = {
        platform: 'ios',
        kind: 'assertion',
        challenge: 'ch123',
        payload: 'base64assertion',
        keyId: 'key1',
      };
      const result = await verifyAdmissionAsync(admission);
      expect(result).toEqual({
        ok: false,
        errorCode: 'ADMISSION_REQUIRED',
        detail: {
          reason: 'assertion_stale_or_replayed',
          source: 'apple',
          proofPlatform: 'ios',
          proofKind: 'assertion',
        },
      });
      // The higher stored count is never overwritten.
      expect(getStored()).toBe(12);
    }
    expect(setMock).toHaveBeenCalledTimes(2);

    expect(mockCaptureMessage).not.toHaveBeenCalled();
    now.mockReturnValue(6_241_000);
    countAdmissionCondition('native_admission_missing');
    const lines = aggregateLines().filter(
      line => line.metric === 'apple_assertion_stale_or_replayed'
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 2 });
  });

  test('a legacy padded key row self-migrates to the canonical spelling on assertion', async () => {
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([
      {
        key_id: PADDED_KEY_ID,
        kilo_user_id: 'user1',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 1,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      } as any,
    ]);
    mockVerifyAppleAssertion.mockResolvedValue({ ok: true, signCount: 5 });
    const { getSet } = mockSignCountPredicateUpdate([{ key_id: CANONICAL_KEY_ID }]);

    const result = await verifyAdmissionAsync({
      platform: 'ios',
      kind: 'assertion',
      challenge: 'ch123',
      payload: 'base64assertion',
      keyId: CANONICAL_KEY_ID,
    });

    expect(result).toEqual({
      ok: true,
      platform: 'ios',
      keyId: CANONICAL_KEY_ID,
      signCount: 5,
      existingKeyUserId: 'user1',
      assertionPersisted: true,
    });
    expect(getSet()).toEqual({
      key_id: CANONICAL_KEY_ID,
      sign_count: 5,
      last_used_at: expect.any(String),
    });
  });

  // ── iOS assertion: duplicate spellings of one key id ───────────────────

  const attestedRow = (keyId: string, userId: string, signCount: number) => ({
    key_id: keyId,
    kilo_user_id: userId,
    platform: 'ios',
    public_key: 'base64pubkey',
    sign_count: signCount,
    attested_at: '2026-01-01T00:00:00.000Z',
    created_at: '2026-01-01T00:00:00.000Z',
    last_used_at: null,
  });

  test('ios assertion throws KeyCollisionError when spellings belong to different users', async () => {
    mockDualUpdate([]);
    jest
      .mocked(db.query.native_attested_keys.findMany)
      .mockResolvedValue([
        attestedRow(CANONICAL_KEY_ID, 'user1', 1),
        attestedRow(PADDED_KEY_ID, 'user2', 2),
      ] as any);
    mockVerifyAppleAssertion.mockResolvedValue({ ok: true, signCount: 5 });

    await expect(
      verifyAdmissionAsync({
        platform: 'ios',
        kind: 'assertion',
        challenge: 'ch123',
        payload: 'base64assertion',
        keyId: CANONICAL_KEY_ID,
      })
    ).rejects.toThrow(KeyCollisionError);
    expect(mockVerifyAppleAssertion).not.toHaveBeenCalled();
  });

  test('ios assertion refuses a count at or below the cross-spelling max sign count', async () => {
    mockDualUpdate([{ key_id: CANONICAL_KEY_ID }]);
    const deleteWhere = jest.fn().mockResolvedValue(undefined);
    jest.mocked(db.delete).mockReturnValue({ where: deleteWhere } as any);
    // Canonical row spent 10, its padded duplicate spent 3: asserted 5 beats
    // the canonical row alone but not the watermark across spellings.
    jest
      .mocked(db.query.native_attested_keys.findMany)
      .mockResolvedValue([
        attestedRow(CANONICAL_KEY_ID, 'user1', 10),
        attestedRow(PADDED_KEY_ID, 'user1', 3),
      ] as any);
    mockVerifyAppleAssertion.mockResolvedValue({ ok: true, signCount: 5 });

    const result = await verifyAdmissionAsync({
      platform: 'ios',
      kind: 'assertion',
      challenge: 'ch123',
      payload: 'base64assertion',
      keyId: CANONICAL_KEY_ID,
    });

    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'assertion_stale_or_replayed',
        source: 'apple',
        proofPlatform: 'ios',
        proofKind: 'assertion',
      },
    });
    expect(db.delete).not.toHaveBeenCalled();
  });

  test('ios assertion on duplicate spellings advances the canonical row and deletes the duplicate', async () => {
    const { getSet } = mockSignCountPredicateUpdate([{ key_id: CANONICAL_KEY_ID }]);
    const deleteWhere = jest.fn().mockResolvedValue(undefined);
    jest.mocked(db.delete).mockReturnValue({ where: deleteWhere } as any);
    jest
      .mocked(db.query.native_attested_keys.findMany)
      .mockResolvedValue([
        attestedRow(UNPADDED_STANDARD_KEY_ID, 'user1', 3),
        attestedRow(CANONICAL_KEY_ID, 'user1', 10),
      ] as any);
    mockVerifyAppleAssertion.mockResolvedValue({ ok: true, signCount: 11 });

    const result = await verifyAdmissionAsync({
      platform: 'ios',
      kind: 'assertion',
      challenge: 'ch123',
      payload: 'base64assertion',
      keyId: CANONICAL_KEY_ID,
    });

    expect(result).toEqual({
      ok: true,
      platform: 'ios',
      keyId: CANONICAL_KEY_ID,
      signCount: 11,
      existingKeyUserId: 'user1',
      assertionPersisted: true,
    });
    expect(getSet()).toEqual({ sign_count: 11, last_used_at: expect.any(String) });
    expect(deleteWhere).toHaveBeenCalledTimes(1);
    const { params } = new PgDialect().sqlToQuery(deleteWhere.mock.calls[0][0]);
    expect(params).toContain(UNPADDED_STANDARD_KEY_ID);
  });

  test('ios assertion without a canonical row renames the first sorted spelling and deletes the rest', async () => {
    const { getSet, getWhere } = mockSignCountPredicateUpdate([{ key_id: CANONICAL_KEY_ID }]);
    const deleteWhere = jest.fn().mockResolvedValue(undefined);
    jest.mocked(db.delete).mockReturnValue({ where: deleteWhere } as any);
    // No canonical row: the first spelling sorted by key_id (the unpadded
    // standard spelling, a prefix of the padded one) survives and renames.
    jest
      .mocked(db.query.native_attested_keys.findMany)
      .mockResolvedValue([
        attestedRow(PADDED_KEY_ID, 'user1', 7),
        attestedRow(UNPADDED_STANDARD_KEY_ID, 'user1', 10),
      ] as any);
    mockVerifyAppleAssertion.mockResolvedValue({ ok: true, signCount: 11 });

    const result = await verifyAdmissionAsync({
      platform: 'ios',
      kind: 'assertion',
      challenge: 'ch123',
      payload: 'base64assertion',
      keyId: PADDED_KEY_ID,
    });

    expect(result).toMatchObject({ ok: true, signCount: 11, existingKeyUserId: 'user1' });
    expect(getSet()).toEqual({
      key_id: CANONICAL_KEY_ID,
      sign_count: 11,
      last_used_at: expect.any(String),
    });
    const { params: updateParams } = new PgDialect().sqlToQuery(getWhere()!);
    expect(updateParams).toContain(UNPADDED_STANDARD_KEY_ID);
    expect(deleteWhere).toHaveBeenCalledTimes(1);
    const { params: deleteParams } = new PgDialect().sqlToQuery(deleteWhere.mock.calls[0][0]);
    expect(deleteParams).toContain(PADDED_KEY_ID);
  });

  // ── Android ─────────────────────────────────────────────────────────────

  test('android assertion succeeds', async () => {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    mockVerifyPlayIntegrity.mockResolvedValue({
      ok: true,
      packageName: 'com.kilocode.app',
    });

    const admission: AdmissionPayload = {
      platform: 'android',
      kind: 'assertion',
      challenge: 'ch123',
      payload:
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccccccc.dddddddddddddddddddddddddddddd.eeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    };
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: true,
      platform: 'android',
    });
  });

  test('android fails with provider error', async () => {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    mockVerifyPlayIntegrity.mockResolvedValue({
      ok: false,
      error: 'DEVICE_NOT_RECOGNIZED',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: false,
        deviceIntegrity: 'empty',
      },
    });

    const admission: AdmissionPayload = {
      platform: 'android',
      kind: 'assertion',
      challenge: 'ch123',
      payload:
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccccccc.dddddddddddddddddddddddddddddd.eeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    };
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'integrity_device_not_recognized',
        source: 'play_integrity',
        proofPlatform: 'android',
        proofKind: 'assertion',
        android: {
          appRecognition: 'play_recognized',
          certificatePresent: false,
          deviceIntegrity: 'empty',
        },
      },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    // The verifier counts its own reason metric (pinned against the real
    // verifyPlayIntegrity in native-admission-google.test.ts); the admission
    // layer adds no coarse play_integrity_failed count, so one refusal is
    // reported exactly once. The mocked verifier emits nothing here, so the
    // forced flush must carry no Play Integrity metric at all.
    now.mockReturnValue(6_301_000);
    countAdmissionCondition('native_admission_missing');
    now.mockReturnValue(6_361_000);
    countAdmissionCondition('native_admission_missing');

    expect(aggregateLines().filter(line => line.metric.startsWith('play_integrity_'))).toHaveLength(
      0
    );
  });

  test('android attestation kind is refused', async () => {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    const admission: AdmissionPayload = {
      platform: 'android',
      kind: 'attestation',
      challenge: 'ch123',
      payload:
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.cccccccccccccccccccccccccccccc.dddddddddddddddddddddddddddddd.eeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    };
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'integrity_kind_unsupported',
        source: 'play_integrity',
        proofPlatform: 'android',
        proofKind: 'attestation',
      },
    });
  });
});

// ── Play Integrity decode budget ─────────────────────────────────────────

describe('play integrity decode budget', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRedisCounters.clear();
    mockRedisTtls.clear();
    resetAdmissionCountersForTests();
  });

  function mockChallengeConsumed() {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
      }),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);
  }

  function mockBudgetInsert(rows: unknown[]) {
    const onConflictDoUpdate = jest
      .fn()
      .mockReturnValue({ returning: jest.fn().mockResolvedValue(rows) });
    const values = jest.fn().mockReturnValue({ onConflictDoUpdate });
    jest.mocked(db.insert).mockReturnValue({ values } as any);
    return values;
  }

  const androidAdmission: AdmissionPayload = {
    platform: 'android',
    kind: 'assertion',
    challenge: 'ch123',
    payload: ANDROID_JWE,
  };

  test('the daily decode cap is the web admission budget and is enforced by a strict SQL predicate', async () => {
    expect(PLAY_INTEGRITY_DECODE_BUDGET_CAP).toBe(PLAY_INTEGRITY_DAILY_DECODE_BUDGETS.webAdmission);

    mockChallengeConsumed();
    const returning = jest.fn().mockResolvedValue([{ decodes: 1 }]);
    const onConflictDoUpdate = jest.fn().mockReturnValue({ returning });
    const values = jest.fn().mockReturnValue({ onConflictDoUpdate });
    jest.mocked(db.insert).mockReturnValue({ values } as unknown as ReturnType<typeof db.insert>);
    mockVerifyPlayIntegrity.mockResolvedValue({ ok: true, packageName: 'com.kilocode.app' });

    await expect(verifyAdmissionAsync(androidAdmission)).resolves.toEqual({
      ok: true,
      platform: 'android',
    });

    expect(db.insert).toHaveBeenCalledWith(play_integrity_decode_budget);
    expect(values).toHaveBeenCalledTimes(1);
    const insertValues = values.mock.calls[0][0] as { budget_day: SQL; decodes: number };
    expect(insertValues.decodes).toBe(1);
    expect(new PgDialect().sqlToQuery(insertValues.budget_day).sql).toContain(
      'America/Los_Angeles'
    );

    expect(onConflictDoUpdate).toHaveBeenCalledTimes(1);
    const conflict = onConflictDoUpdate.mock.calls[0][0] as {
      target: unknown;
      set: { decodes: SQL };
      setWhere: SQL;
    };
    expect(conflict.target).toBe(play_integrity_decode_budget.budget_day);
    expect(new PgDialect().sqlToQuery(conflict.set.decodes).sql).toBe(
      '"play_integrity_decode_budget"."decodes" + 1'
    );

    const predicate = new PgDialect().sqlToQuery(conflict.setWhere);
    expect(predicate.sql).toMatch(/^"play_integrity_decode_budget"\."decodes" < \$\d+$/);
    expect(predicate.params).toEqual([PLAY_INTEGRITY_DAILY_DECODE_BUDGETS.webAdmission]);
  });

  test('a spent budget refuses before Google is called, as a typed retryable error', async () => {
    mockChallengeConsumed();
    mockBudgetInsert([]);
    jest.mocked(db.execute).mockResolvedValue({ rows: [{ seconds: 1234 }] } as any);

    await expect(verifyAdmissionAsync(androidAdmission)).rejects.toMatchObject({
      name: 'PlayIntegrityDecodeBudgetExhaustedError',
      retryAfterSeconds: 1234,
    });
    await expect(verifyAdmissionAsync(androidAdmission)).rejects.toBeInstanceOf(
      PlayIntegrityDecodeBudgetExhaustedError
    );
    expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();
  });

  test('the gate maps a spent budget to 503 with Retry-After, never ADMISSION_REQUIRED', async () => {
    mockChallengeConsumed();
    mockBudgetInsert([]);
    jest.mocked(db.execute).mockResolvedValue({ rows: [{ seconds: 4321 }] } as any);

    const outcome = await verifyNativeAdmissionOrRefuse({ admission: androidAdmission });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a refusal');
    expect(outcome.response.status).toBe(503);
    expect(outcome.response.headers.get('Retry-After')).toBe('4321');
    expect(await outcome.response.json()).toEqual({
      error: 'PLAY_INTEGRITY_DECODE_BUDGET_SPENT',
      retryable: true,
    });
    expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();
  });

  test('the gate maps a KeyCollisionError from verification to 403 ADMISSION_REQUIRED, not 500', async () => {
    mockChallengeConsumed();
    mockVerifyAppleAttestation.mockResolvedValue({
      ok: true,
      credentialId: Buffer.from('cred'),
      publicKeySpkiBase64: 'base64pubkey',
    });
    // Two spellings of the same key bytes owned by different accounts: the
    // attested-key resolution inside verification throws KeyCollisionError.
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValueOnce([
      {
        key_id: CANONICAL_KEY_ID,
        kilo_user_id: 'user1',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 0,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      },
      {
        key_id: PADDED_KEY_ID,
        kilo_user_id: 'user2',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 0,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      },
    ] as any);

    const outcome = await verifyNativeAdmissionOrRefuse({
      admission: {
        platform: 'ios',
        kind: 'attestation',
        challenge: 'ch123',
        payload: 'attestation-payload',
        keyId: CANONICAL_KEY_ID,
      },
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a refusal');
    expect(outcome.response.status).toBe(403);
    await expect(outcome.response.json()).resolves.toEqual({ error: 'ADMISSION_REQUIRED' });
    expect(mockCaptureMessage).not.toHaveBeenCalledWith('native_admission_unavailable');
  });

  test('the last charge of the day proceeds and is kept even on a refused verdict', async () => {
    mockChallengeConsumed();
    const values = mockBudgetInsert([{ decodes: 2000 }]);
    mockVerifyPlayIntegrity.mockResolvedValue({
      ok: false,
      error: 'DEVICE_NOT_RECOGNIZED',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: false,
        deviceIntegrity: 'empty',
      },
    });

    const result = await verifyAdmissionAsync(androidAdmission);

    expect(values).toHaveBeenCalled();
    expect(mockVerifyPlayIntegrity).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, errorCode: 'ADMISSION_REQUIRED' });
  });

  test('one caller hitting its per-caller cap does not consume the global decode budget for another legitimate caller', async () => {
    mockChallengeConsumed();
    let globalDecodes = 0;
    const values = jest.fn().mockImplementation(() => ({
      onConflictDoUpdate: jest.fn().mockImplementation(() => ({
        returning: jest.fn().mockImplementation(async () => {
          globalDecodes += 1;
          return [{ decodes: globalDecodes }];
        }),
      })),
    }));
    jest.mocked(db.insert).mockReturnValue({ values } as unknown as ReturnType<typeof db.insert>);
    mockVerifyPlayIntegrity.mockResolvedValue({
      ok: true,
      packageName: 'com.kilocode.app',
    });

    const attackerIp = '198.51.100.10';
    const legitimateIp = '203.0.113.42';
    const ipv6Caller = '2001:db8::1';

    // Attacker uses up its entire per-caller allowance.
    for (let i = 0; i < PLAY_INTEGRITY_CALLER_DECODE_CAP; i += 1) {
      const outcome = await verifyAdmissionAsync(androidAdmission, { callerAddress: attackerIp });
      expect(outcome).toEqual({ ok: true, platform: 'android' });
    }
    expect(globalDecodes).toBe(PLAY_INTEGRITY_CALLER_DECODE_CAP);
    expect(mockVerifyPlayIntegrity).toHaveBeenCalledTimes(PLAY_INTEGRITY_CALLER_DECODE_CAP);

    // Subsequent attempts from the attacker are refused BEFORE charging the
    // global decode budget or calling Google.
    for (let i = 0; i < 5; i += 1) {
      let caught: unknown;
      try {
        await verifyAdmissionAsync(androidAdmission, { callerAddress: attackerIp });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PlayIntegrityCallerRateLimitError);
      const rateLimitErr = caught as PlayIntegrityCallerRateLimitError;
      expect(rateLimitErr.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(rateLimitErr.retryAfterSeconds).toBeLessThanOrEqual(
        PLAY_INTEGRITY_CALLER_DECODE_WINDOW_SECONDS
      );
    }
    expect(globalDecodes).toBe(PLAY_INTEGRITY_CALLER_DECODE_CAP);
    expect(mockVerifyPlayIntegrity).toHaveBeenCalledTimes(PLAY_INTEGRITY_CALLER_DECODE_CAP);

    // Another legitimate caller (IPv4 and IPv6) still succeeds and charges the
    // global decode budget normally.
    await expect(
      verifyAdmissionAsync(androidAdmission, { callerAddress: legitimateIp })
    ).resolves.toEqual({ ok: true, platform: 'android' });
    await expect(
      verifyAdmissionAsync(androidAdmission, { callerAddress: ipv6Caller })
    ).resolves.toEqual({ ok: true, platform: 'android' });
    expect(globalDecodes).toBe(PLAY_INTEGRITY_CALLER_DECODE_CAP + 2);
    expect(mockVerifyPlayIntegrity).toHaveBeenCalledTimes(PLAY_INTEGRITY_CALLER_DECODE_CAP + 2);

    // Raw caller IPs are hashed before hitting Redis, and every bucket carries a TTL.
    for (const key of mockRedisCounters.keys()) {
      expect(key).not.toContain(attackerIp);
      expect(key).not.toContain(legitimateIp);
      expect(key).not.toContain(ipv6Caller);
      expect(mockRedisTtls.get(key)).toBe(PLAY_INTEGRITY_CALLER_DECODE_WINDOW_SECONDS * 2);
    }
  });

  test('the gate maps a per-caller Play Integrity cap breach to 429 RATE_LIMITED with Retry-After', async () => {
    mockChallengeConsumed();
    const values = mockBudgetInsert([{ decodes: 1 }]);
    mockVerifyPlayIntegrity.mockResolvedValue({
      ok: true,
      packageName: 'com.kilocode.app',
    });

    const attackerIp = '198.51.100.99';
    for (let i = 0; i < PLAY_INTEGRITY_CALLER_DECODE_CAP; i += 1) {
      await verifyAdmissionAsync(androidAdmission, { callerAddress: attackerIp });
    }
    values.mockClear();
    mockVerifyPlayIntegrity.mockClear();

    const telemetry = {
      addressRateLimited: jest.fn(),
      admissionCallerRateLimited: jest.fn(),
      admissionMissing: jest.fn(),
      admissionRefused: jest.fn(),
      admissionPassed: jest.fn(),
      admissionProviderFault: jest.fn(),
    };
    const outcome = await verifyNativeAdmissionOrRefuse(
      { admission: androidAdmission },
      { callerAddress: attackerIp, telemetry }
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a 429 refusal');
    expect(outcome.response.status).toBe(429);
    const retryAfter = Number(outcome.response.headers.get('Retry-After'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(PLAY_INTEGRITY_CALLER_DECODE_WINDOW_SECONDS);
    await expect(outcome.response.json()).resolves.toEqual({ error: 'RATE_LIMITED' });
    expect(telemetry.admissionCallerRateLimited).toHaveBeenCalledTimes(1);
    expect(telemetry.addressRateLimited).not.toHaveBeenCalled();
    expect(telemetry.admissionProviderFault).not.toHaveBeenCalled();
    expect(mockCaptureMessage).not.toHaveBeenCalled();
    expect(values).not.toHaveBeenCalled();
    expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();
  });

  test.each([
    ['too short', 'short-token'],
    ['non-base64url character', `${'A'.repeat(60)}+${'B'.repeat(60)}`],
    ['empty dot segment', `${'A'.repeat(60)}..${'B'.repeat(60)}`],
    ['oversized payload', 'A'.repeat(MAX_ADMISSION_PAYLOAD_CHARS + 1)],
  ])(
    'structurally invalid Android token (%s) fails before charging either per-caller or global decode budget',
    async (_label, badPayload) => {
      mockChallengeConsumed();
      const values = mockBudgetInsert([{ decodes: 1 }]);

      const result = await verifyAdmissionAsync(
        {
          platform: 'android',
          kind: 'assertion',
          challenge: 'ch123',
          payload: badPayload,
        },
        { callerAddress: '203.0.113.55' }
      );

      expect(result).toEqual({
        ok: false,
        errorCode: 'ADMISSION_REQUIRED',
        detail: {
          reason: 'integrity_token_invalid',
          source: 'play_integrity',
          proofPlatform: 'android',
          proofKind: 'assertion',
        },
      });
      expect(mockGetRedisClient).not.toHaveBeenCalled();
      expect(mockRedisCounters.size).toBe(0);
      expect(values).not.toHaveBeenCalled();
      expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();
    }
  );

  test('fails closed before charging the global budget when Redis is unavailable or replies invalidly', async () => {
    mockChallengeConsumed();
    const values = mockBudgetInsert([{ decodes: 1 }]);

    mockGetRedisClient.mockRejectedValueOnce(new Error('redis down'));
    await expect(
      verifyAdmissionAsync(androidAdmission, { callerAddress: '203.0.113.60' })
    ).rejects.toThrow('redis down');
    expect(values).not.toHaveBeenCalled();
    expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();

    const invalidReplyPipeline = {
      incr: () => invalidReplyPipeline,
      expire: () => invalidReplyPipeline,
      exec: async (): Promise<unknown[]> => [null, 1],
    };
    mockRedisMulti.mockReturnValueOnce(invalidReplyPipeline);
    await expect(
      verifyAdmissionAsync(androidAdmission, { callerAddress: '203.0.113.60' })
    ).rejects.toThrow('invalid Redis reply');
    expect(values).not.toHaveBeenCalled();
    expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();
  });

  test('omitting callerAddress still enforces the per-caller cap under the shared unknown bucket', async () => {
    mockChallengeConsumed();
    const values = mockBudgetInsert([{ decodes: 1 }]);
    mockVerifyPlayIntegrity.mockResolvedValue({
      ok: true,
      packageName: 'com.kilocode.app',
    });

    for (let i = 0; i < PLAY_INTEGRITY_CALLER_DECODE_CAP; i += 1) {
      await verifyAdmissionAsync(androidAdmission);
    }
    values.mockClear();
    mockVerifyPlayIntegrity.mockClear();

    await expect(verifyAdmissionAsync(androidAdmission)).rejects.toBeInstanceOf(
      PlayIntegrityCallerRateLimitError
    );
    expect(values).not.toHaveBeenCalled();
    expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();

    await expect(
      verifyAdmissionAsync(androidAdmission, { callerAddress: '203.0.113.77' })
    ).resolves.toEqual({ ok: true, platform: 'android' });
    expect(values).toHaveBeenCalledTimes(1);
  });
});

// ── Key persistence ────────────────────────────────────────────────────────

describe('persistAttestedKey', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([] as any);
  });

  test('inserts new key on attestation', async () => {
    const mockOnConflict = jest
      .fn()
      .mockReturnValue({ returning: jest.fn().mockResolvedValue([{ kilo_user_id: 'user1' }]) });
    const mockValues = jest.fn().mockReturnValue({ onConflictDoNothing: mockOnConflict });
    jest.mocked(db.insert).mockReturnValue({ values: mockValues } as any);

    await persistAttestedKey('user1', {
      ok: true,
      platform: 'ios',
      keyId: 'key1',
      publicKey: 'base64pubkey',
    });

    // The pre-insert ownership read found nothing, so the insert ran.
    expect(mockValues).toHaveBeenCalledWith(expect.objectContaining({ key_id: 'key1' }));
  });

  test('attestation inserts only the canonical spelling of a padded key id', async () => {
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([] as any);
    const mockOnConflict = jest
      .fn()
      .mockReturnValue({ returning: jest.fn().mockResolvedValue([{ kilo_user_id: 'user1' }]) });
    const mockValues = jest.fn().mockReturnValue({ onConflictDoNothing: mockOnConflict });
    jest.mocked(db.insert).mockReturnValue({ values: mockValues } as any);

    await persistAttestedKey('user1', {
      ok: true,
      platform: 'ios',
      keyId: PADDED_KEY_ID,
      publicKey: 'base64pubkey',
    });

    expect(mockValues).toHaveBeenCalledWith(expect.objectContaining({ key_id: CANONICAL_KEY_ID }));
  });

  test('a base64url alias of another user padded key collides instead of inserting a duplicate', async () => {
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([
      {
        key_id: PADDED_KEY_ID,
        kilo_user_id: 'otherUser',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 0,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01',
        last_used_at: null,
      } as any,
    ]);
    const mockValues = jest.fn().mockReturnValue({
      onConflictDoNothing: jest
        .fn()
        .mockReturnValue({ returning: jest.fn().mockResolvedValue([{ kilo_user_id: 'user1' }]) }),
    });
    jest.mocked(db.insert).mockReturnValue({ values: mockValues } as any);

    await expect(
      persistAttestedKey('user1', {
        ok: true,
        platform: 'ios',
        keyId: CANONICAL_KEY_ID,
        publicKey: 'base64pubkey',
      })
    ).rejects.toThrow(KeyCollisionError);
    expect(mockValues).not.toHaveBeenCalled();
  });

  test('throws on cross-user key collision', async () => {
    // An empty RETURNING means the insert conflicted with an existing row.
    const mockOnConflict = jest
      .fn()
      .mockReturnValue({ returning: jest.fn().mockResolvedValue([]) });
    const mockValues = jest.fn().mockReturnValue({ onConflictDoNothing: mockOnConflict });
    jest.mocked(db.insert).mockReturnValue({ values: mockValues } as any);

    // Key exists but for a different user
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([
      {
        key_id: 'key1',
        kilo_user_id: 'otherUser',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 0,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      } as any,
    ]);

    await expect(
      persistAttestedKey('user1', {
        ok: true,
        platform: 'ios',
        keyId: 'key1',
        publicKey: 'base64pubkey',
      })
    ).rejects.toThrow(KeyCollisionError);
    // The caller that catches the collision is the single reporting point.
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  test('throws when duplicate spellings belong to different users', async () => {
    const mockValues = jest.fn();
    jest.mocked(db.insert).mockReturnValue({ values: mockValues } as any);
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([
      {
        key_id: CANONICAL_KEY_ID,
        kilo_user_id: 'user1',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 1,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      },
      {
        key_id: PADDED_KEY_ID,
        kilo_user_id: 'otherUser',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 9,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      },
    ] as any);

    await expect(
      persistAttestedKey('user1', {
        ok: true,
        platform: 'ios',
        keyId: CANONICAL_KEY_ID,
        publicKey: 'base64pubkey',
      })
    ).rejects.toThrow(KeyCollisionError);
    expect(mockValues).not.toHaveBeenCalled();
  });

  test('consolidates same-user duplicate spellings to the canonical row at the max sign count', async () => {
    const mockValues = jest.fn();
    jest.mocked(db.insert).mockReturnValue({ values: mockValues } as any);
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockResolvedValue(undefined),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);
    const deleteWhere = jest.fn().mockResolvedValue(undefined);
    jest.mocked(db.delete).mockReturnValue({ where: deleteWhere } as any);
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([
      {
        key_id: PADDED_KEY_ID,
        kilo_user_id: 'user1',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 9,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      },
      {
        key_id: CANONICAL_KEY_ID,
        kilo_user_id: 'user1',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 1,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      },
    ] as any);

    await persistAttestedKey('user1', {
      ok: true,
      platform: 'ios',
      keyId: CANONICAL_KEY_ID,
      publicKey: 'base64pubkey',
    });

    // The canonical row takes the cross-spelling max (9) monotonically, the
    // padded duplicate is deleted, and nothing is inserted.
    const consolidationSet = new PgDialect().sqlToQuery(setMock.mock.calls[0][0].sign_count);
    expect(consolidationSet.sql).toMatch(/GREATEST\(.*sign_count.*\$1\)/);
    expect(consolidationSet.params).toEqual([9]);
    expect(deleteWhere).toHaveBeenCalledTimes(1);
    const { params } = new PgDialect().sqlToQuery(deleteWhere.mock.calls[0][0]);
    expect(params).toContain(PADDED_KEY_ID);
    expect(mockValues).not.toHaveBeenCalled();
  });

  test('consolidation never regresses sign_count below a concurrently advanced value', async () => {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockResolvedValue(undefined),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);
    jest.mocked(db.delete).mockReturnValue({
      where: jest.fn().mockResolvedValue(undefined),
    } as any);
    jest.mocked(db.query.native_attested_keys.findMany).mockResolvedValue([
      {
        key_id: PADDED_KEY_ID,
        kilo_user_id: 'user1',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 9,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      },
      {
        key_id: CANONICAL_KEY_ID,
        kilo_user_id: 'user1',
        platform: 'ios',
        public_key: 'base64pubkey',
        sign_count: 1,
        attested_at: '2026-01-01T00:00:00.000Z',
        created_at: '2026-01-01T00:00:00.000Z',
        last_used_at: null,
      },
    ] as any);

    await persistAttestedKey('user1', {
      ok: true,
      platform: 'ios',
      keyId: CANONICAL_KEY_ID,
      publicKey: 'base64pubkey',
    });

    // A concurrent assertion can advance the stored count past the resolved
    // max (9) between resolution and this update. The SET must compute
    // GREATEST(stored, 9) in the database, never assign 9 unconditionally.
    const setValues = setMock.mock.calls[0][0];
    expect(setValues.sign_count).not.toBe(9);
    const rendered = new PgDialect().sqlToQuery(setValues.sign_count);
    expect(rendered.sql).toMatch(/GREATEST\("native_attested_keys"\."sign_count", \$1\)/);
    expect(rendered.params).toEqual([9]);
  });

  test('refreshes last_used_at on assertion without rewriting the sign count', async () => {
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockResolvedValue(undefined),
    });
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    await persistAttestedKey('user1', {
      ok: true,
      platform: 'ios',
      keyId: 'key1',
      signCount: 15,
    });

    // The counter was bumped atomically during verification; persistence must
    // only touch last_used_at so a stale assertion cannot regress it.
    expect(setMock).toHaveBeenCalledWith({ last_used_at: expect.any(String) });
    expect(setMock.mock.calls[0]?.[0]).not.toHaveProperty('sign_count');
  });

  test('an already-persisted assertion skips redundant resolution and last_used_at writes', async () => {
    const setMock = jest.fn();
    jest.mocked(db.update).mockReturnValue({ set: setMock } as any);

    await persistAttestedKey('user1', {
      ok: true,
      platform: 'ios',
      keyId: CANONICAL_KEY_ID,
      signCount: 15,
      existingKeyUserId: 'user1',
      assertionPersisted: true,
    });

    expect(db.query.native_attested_keys.findMany).not.toHaveBeenCalled();
    expect(setMock).not.toHaveBeenCalled();
  });

  test('an already-persisted assertion still rejects a cross-user owner', async () => {
    await expect(
      persistAttestedKey('user1', {
        ok: true,
        platform: 'ios',
        keyId: CANONICAL_KEY_ID,
        signCount: 15,
        existingKeyUserId: 'otherUser',
        assertionPersisted: true,
      })
    ).rejects.toThrow(KeyCollisionError);
    expect(db.query.native_attested_keys.findMany).not.toHaveBeenCalled();
  });

  test('persistVerifiedNativeAdmission skips persistence for an already-persisted assertion', async () => {
    const verification = {
      ok: true as const,
      platform: 'ios' as const,
      keyId: CANONICAL_KEY_ID,
      signCount: 15,
      existingKeyUserId: 'user1',
      assertionPersisted: true,
    };

    const outcome = await persistVerifiedNativeAdmission('user1', verification);

    expect(outcome).toEqual({ ok: true, verification });
    expect(db.query.native_attested_keys.findMany).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  test('persistVerifiedNativeAdmission refuses an already-persisted assertion owned by another user', async () => {
    const outcome = await persistVerifiedNativeAdmission('user1', {
      ok: true,
      platform: 'ios',
      keyId: CANONICAL_KEY_ID,
      signCount: 15,
      existingKeyUserId: 'otherUser',
      assertionPersisted: true,
    });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('expected a refusal');
    expect(outcome.response.status).toBe(403);
    expect(db.query.native_attested_keys.findMany).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  test('skips persistence for Android (no key tracking)', async () => {
    const mockOnConflict = jest.fn();
    const mockValues = jest.fn().mockReturnValue({ onConflictDoNothing: mockOnConflict });
    jest.mocked(db.insert).mockReturnValue({ values: mockValues } as any);

    await persistAttestedKey('user1', {
      ok: true,
      platform: 'android',
    });

    // Should not attempt insert or update
    expect(mockValues).not.toHaveBeenCalled();
  });
});

// ── Expected-condition telemetry ───────────────────────────────────────────

describe('countAdmissionCondition', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Earlier tests in this file call the gate at real wall-clock time, which
    // opens a window far in the future of this test's mocked clock, so the
    // module-global window has to be reset for the mocked clock to start one.
    resetAdmissionCountersForTests();
  });

  afterEach(() => {
    resetAdmissionCountersForTests();
    jestGlobal.restoreAllMocks();
  });

  test('folds counts into one window line instead of one line per count', () => {
    const now = jestGlobal.spyOn(Date, 'now');
    now.mockReturnValue(1_000_000);

    countAdmissionCondition('native_admission_refused');
    countAdmissionCondition('native_admission_refused');

    // The window is still open, so no line has been written and no refusal
    // became an event of its own.
    expect(aggregateLines()).toStrictEqual([]);
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    // The next interval closes the window and starts a fresh count.
    now.mockReturnValue(1_061_000);
    countAdmissionCondition('native_admission_refused');

    const flushed = aggregateLines();
    expect(flushed).toHaveLength(1);
    expect(flushed[0]).toStrictEqual({
      event: 'native_admission_aggregate',
      metric: 'native_admission_refused',
      count: 2,
      intervalMs: 60_000,
      windowStart: new Date(1_000_000).toISOString(),
      at: new Date(1_061_000).toISOString(),
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    // The count that closed the window opened the next one.
    now.mockReturnValue(1_121_000);
    countAdmissionCondition('native_admission_refused');

    const both = aggregateLines();
    expect(both).toHaveLength(2);
    expect(both[1]).toStrictEqual({
      event: 'native_admission_aggregate',
      metric: 'native_admission_refused',
      count: 1,
      intervalMs: 60_000,
      windowStart: new Date(1_061_000).toISOString(),
      at: new Date(1_121_000).toISOString(),
    });
  });

  test('emits one line per metric in the same window', () => {
    const now = jestGlobal.spyOn(Date, 'now');
    now.mockReturnValue(2_000_000);

    countAdmissionCondition('native_admission_missing');
    countAdmissionCondition('native_admission_missing');
    countAdmissionCondition('native_admission_refused');

    expect(aggregateLines()).toStrictEqual([]);

    now.mockReturnValue(2_061_000);
    countAdmissionCondition('native_admission_refused');

    const lines = aggregateLines().sort((a, b) => a.metric.localeCompare(b.metric));

    expect(lines).toStrictEqual([
      {
        event: 'native_admission_aggregate',
        metric: 'native_admission_missing',
        count: 2,
        intervalMs: 60_000,
        windowStart: new Date(2_000_000).toISOString(),
        at: new Date(2_061_000).toISOString(),
      },
      {
        event: 'native_admission_aggregate',
        metric: 'native_admission_refused',
        count: 1,
        intervalMs: 60_000,
        windowStart: new Date(2_000_000).toISOString(),
        at: new Date(2_061_000).toISOString(),
      },
    ]);
  });
});

// ── Cross-user collision reporting ─────────────────────────────────────────

describe('reportAttestedKeyCollision', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetAdmissionCountersForTests();
  });

  afterEach(() => {
    resetAdmissionCountersForTests();
    jestGlobal.restoreAllMocks();
  });

  test('emits one message and counts the refusal in the open window', () => {
    const now = jestGlobal.spyOn(Date, 'now');
    now.mockReturnValue(7_000_000);

    reportAttestedKeyCollision();

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);
    expect(mockCaptureMessage).toHaveBeenCalledWith('native_attested_key_cross_user_collision');
    // Counts stay in the window until later traffic closes it.
    expect(aggregateLines()).toStrictEqual([]);

    now.mockReturnValue(7_061_000);
    countAdmissionCondition('native_admission_missing');

    const lines = aggregateLines();
    expect(
      lines.filter(line => line.metric === 'native_attested_key_cross_user_collision')
    ).toStrictEqual([
      {
        event: 'native_admission_aggregate',
        metric: 'native_attested_key_cross_user_collision',
        count: 1,
        intervalMs: 60_000,
        windowStart: new Date(7_000_000).toISOString(),
        at: new Date(7_061_000).toISOString(),
      },
    ]);
    expect(lines.filter(line => line.metric === 'native_admission_refused')).toStrictEqual([
      {
        event: 'native_admission_aggregate',
        metric: 'native_admission_refused',
        count: 1,
        intervalMs: 60_000,
        windowStart: new Date(7_000_000).toISOString(),
        at: new Date(7_061_000).toISOString(),
      },
    ]);
  });

  test('stays silent for a repeat inside the interval but still counts it', () => {
    const now = jestGlobal.spyOn(Date, 'now');
    now.mockReturnValue(8_000_000);

    reportAttestedKeyCollision();
    now.mockReturnValue(8_030_000);
    reportAttestedKeyCollision();

    expect(mockCaptureMessage).toHaveBeenCalledTimes(1);

    now.mockReturnValue(8_061_000);
    countAdmissionCondition('native_admission_missing');

    const lines = aggregateLines().filter(
      line => line.metric === 'native_attested_key_cross_user_collision'
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 2 });
  });

  test('reports again once the interval has elapsed', () => {
    const now = jestGlobal.spyOn(Date, 'now');
    now.mockReturnValue(9_000_000);

    reportAttestedKeyCollision();
    now.mockReturnValue(9_060_000);
    reportAttestedKeyCollision();

    expect(mockCaptureMessage).toHaveBeenCalledTimes(2);
    expect(mockCaptureMessage).toHaveBeenNthCalledWith(
      2,
      'native_attested_key_cross_user_collision'
    );
  });
});

// ── Non-production sentinel ────────────────────────────────────────────────

describe('dev sentinel', () => {
  const admission: AdmissionPayload = {
    platform: 'android',
    kind: 'assertion',
    challenge: 'ch123',
    payload: DEV_SENTINEL_PAYLOAD,
  };
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    mockRedisCounters.clear();
    mockRedisTtls.clear();
    mockVerifyPlayIntegrity.mockResolvedValue({ ok: true, packageName: 'com.kilocode.app' });
    const setMock = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ challenge: 'ch123' }]),
      }),
    });
    jest
      .mocked(db.update)
      .mockReturnValue({ set: setMock } as unknown as ReturnType<typeof db.update>);
    jest.mocked(db.insert).mockReturnValue({
      values: jest.fn().mockReturnValue({
        onConflictDoNothing: jest.fn().mockResolvedValue(undefined),
        onConflictDoUpdate: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue([{ decodes: 1 }]),
        }),
      }),
    } as unknown as ReturnType<typeof db.insert>);
  });

  afterEach(() => {
    Object.defineProperty(process.env, 'NODE_ENV', {
      value: originalNodeEnv,
      writable: true,
      configurable: true,
    });
    delete process.env.NATIVE_ADMISSION_DEV_SENTINEL;
  });

  const setNodeEnv = (value: string) => {
    Object.defineProperty(process.env, 'NODE_ENV', {
      value,
      writable: true,
      configurable: true,
    });
  };

  test('accepts the sentinel outside production when the switch is on', async () => {
    setNodeEnv('development');
    process.env.NATIVE_ADMISSION_DEV_SENTINEL = 'true';

    expect(await verifyAdmissionAsync(admission)).toEqual({
      ok: true,
      platform: 'android',
    });
    expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();
  });

  test('ignores the sentinel in production', async () => {
    setNodeEnv('production');
    process.env.NATIVE_ADMISSION_DEV_SENTINEL = 'true';

    // The sentinel is not honored in production, and its non-token spelling
    // fails structural validation before a decode is charged or Google is called.
    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'integrity_token_invalid',
        source: 'play_integrity',
        proofPlatform: 'android',
        proofKind: 'assertion',
      },
    });
    expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();
  });

  test('ignores the sentinel when the switch is off', async () => {
    setNodeEnv('development');

    const result = await verifyAdmissionAsync(admission);
    expect(result).toEqual({
      ok: false,
      errorCode: 'ADMISSION_REQUIRED',
      detail: {
        reason: 'integrity_token_invalid',
        source: 'play_integrity',
        proofPlatform: 'android',
        proofKind: 'assertion',
      },
    });
    expect(mockVerifyPlayIntegrity).not.toHaveBeenCalled();
  });

  test('sends no other payload to the sentinel branch', async () => {
    setNodeEnv('development');
    process.env.NATIVE_ADMISSION_DEV_SENTINEL = 'true';

    await verifyAdmissionAsync({ ...admission, payload: ANDROID_JWE });
    expect(mockVerifyPlayIntegrity).toHaveBeenCalledTimes(1);
    expect(mockVerifyPlayIntegrity).toHaveBeenCalledWith(ANDROID_JWE, 'ch123');
  });
});

// ── Refusal response contract ──────────────────────────────────────────────

describe('nativeAdmissionRefusalResponse', () => {
  test('builds the bare 403 refusal body with no extra keys', async () => {
    const response = nativeAdmissionRefusalResponse();

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
  });

  test('uses a custom error code while keeping the 403 status', async () => {
    const response = nativeAdmissionRefusalResponse({ errorCode: 'IOS_ASSERTION_UNKNOWN_KEY' });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'IOS_ASSERTION_UNKNOWN_KEY' });
  });

  test('includes a recovery hint only when one is provided', async () => {
    const withRecovery = nativeAdmissionRefusalResponse({
      recovery: 'IOS_ASSERTION_UNKNOWN_KEY',
    });
    const withoutRecovery = nativeAdmissionRefusalResponse({ recovery: undefined });

    expect(await withRecovery.json()).toEqual({
      error: 'ADMISSION_REQUIRED',
      recovery: 'IOS_ASSERTION_UNKNOWN_KEY',
    });
    expect(await withoutRecovery.json()).toEqual({ error: 'ADMISSION_REQUIRED' });
  });

  test('builds the OTP success:false envelope when requested', async () => {
    const response = nativeAdmissionRefusalResponse({
      errorCode: 'ADMISSION_REQUIRED',
      includeSuccess: true,
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ success: false, error: 'ADMISSION_REQUIRED' });
  });
});

// ── Cleanup ────────────────────────────────────────────────────────────────

describe('cleanupExpiredAdmissionChallenges', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function lastExecutedQuery() {
    const query = jest.mocked(db.execute).mock.calls.at(-1)?.[0] as unknown as SQL;
    return new PgDialect().sqlToQuery(query);
  }

  test('deletes expired challenges in indexed bounded batches without RETURNING', async () => {
    jest.mocked(db.execute).mockResolvedValueOnce({ rowCount: 2 } as never);

    const count = await cleanupExpiredAdmissionChallenges();

    expect(count).toBe(2);
    expect(db.execute).toHaveBeenCalledTimes(1);
    expect(db.delete).not.toHaveBeenCalled();
    const { sql, params } = lastExecutedQuery();
    expect(sql).toContain('DELETE FROM "native_admission_challenges"');
    expect(sql).toContain('challenge = ANY (ARRAY(');
    expect(sql).toContain('expires_at <');
    expect(sql).toContain('ORDER BY expires_at ASC');
    expect(sql).toContain('LIMIT');
    expect(sql).toContain('FOR UPDATE SKIP LOCKED');
    expect(sql).not.toContain('RETURNING');
    expect(params).toContain(ADMISSION_CHALLENGE_CLEANUP_BATCH_SIZE);
  });

  test('accumulates rowCount and stops after a partial batch', async () => {
    jest
      .mocked(db.execute)
      .mockResolvedValueOnce({ rowCount: ADMISSION_CHALLENGE_CLEANUP_BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 1 } as never);

    const count = await cleanupExpiredAdmissionChallenges();

    expect(count).toBe(ADMISSION_CHALLENGE_CLEANUP_BATCH_SIZE + 1);
    expect(db.execute).toHaveBeenCalledTimes(2);
  });

  test('stops at the maximum batch count when batches stay full', async () => {
    jest
      .mocked(db.execute)
      .mockResolvedValue({ rowCount: ADMISSION_CHALLENGE_CLEANUP_BATCH_SIZE } as never);

    const count = await cleanupExpiredAdmissionChallenges();

    expect(count).toBe(
      ADMISSION_CHALLENGE_CLEANUP_BATCH_SIZE * ADMISSION_CHALLENGE_CLEANUP_MAX_BATCHES
    );
    expect(db.execute).toHaveBeenCalledTimes(ADMISSION_CHALLENGE_CLEANUP_MAX_BATCHES);
  });
});
