import { describe, expect, it } from 'vitest';
import {
  RuntimeHandleBindingSchema,
  RuntimeHandleClaimsSchema,
  RuntimeHandleControlFenceSchema,
  RuntimeHandleFenceSchema,
  runtimeHandleClaimsMatchControlFence,
  UTS_RUNTIME_HANDLE_ALG,
  UTS_RUNTIME_HANDLE_AUDIENCE,
  UTS_RUNTIME_HANDLE_TYP,
} from './runtime-handle';

describe('runtime-handle protected header identifiers', () => {
  it('pins the wire-format typ and alg values', () => {
    expect(UTS_RUNTIME_HANDLE_TYP).toBe('uts-runtime-handle');
    expect(UTS_RUNTIME_HANDLE_ALG).toBe('UTS-opaque');
  });
});

const validControlFence = {
  plane: 'control' as const,
  providerInstanceId: 'provider-1',
  wrapperInstanceId: 'wrapper-1',
  connectionId: 'connection-1',
  connectionOrdinal: 0,
};

const validClaims = {
  allocationId: 'allocation-1',
  fence: validControlFence,
};

const expectedFence = {
  allocationId: 'allocation-1',
  providerInstanceId: 'provider-1',
  wrapperInstanceId: 'wrapper-1',
  connectionId: 'connection-1',
  connectionOrdinal: 0,
};

describe('RuntimeHandleControlFenceSchema', () => {
  it('accepts valid control fences including ordinal 0 and bounded identifiers', () => {
    expect(RuntimeHandleControlFenceSchema.safeParse(validControlFence).success).toBe(true);
    expect(
      RuntimeHandleControlFenceSchema.safeParse({ ...validControlFence, connectionOrdinal: 1 })
        .success
    ).toBe(true);
    expect(
      RuntimeHandleControlFenceSchema.safeParse({
        plane: 'control',
        providerInstanceId: 'p',
        wrapperInstanceId: 'w',
        connectionId: 'c',
        connectionOrdinal: 42,
      }).success
    ).toBe(true);
    const maxLengthId = 'x'.repeat(256);
    expect(
      RuntimeHandleControlFenceSchema.safeParse({
        plane: 'control',
        providerInstanceId: maxLengthId,
        wrapperInstanceId: maxLengthId,
        connectionId: maxLengthId,
        connectionOrdinal: 0,
      }).success
    ).toBe(true);
  });

  it('rejects missing required fields and non-control planes', () => {
    for (const key of [
      'plane',
      'providerInstanceId',
      'wrapperInstanceId',
      'connectionId',
      'connectionOrdinal',
    ] as const) {
      const withoutKey = { ...validControlFence } as Record<string, unknown>;
      delete withoutKey[key];
      expect(RuntimeHandleControlFenceSchema.safeParse(withoutKey).success).toBe(false);
    }
    expect(
      RuntimeHandleControlFenceSchema.safeParse({ ...validControlFence, plane: 'legacy' }).success
    ).toBe(false);
    expect(
      RuntimeHandleControlFenceSchema.safeParse({ ...validControlFence, plane: 'other' }).success
    ).toBe(false);
    expect(RuntimeHandleControlFenceSchema.safeParse(null).success).toBe(false);
  });

  it('rejects empty or over-length identifiers', () => {
    for (const key of ['providerInstanceId', 'wrapperInstanceId', 'connectionId'] as const) {
      expect(
        RuntimeHandleControlFenceSchema.safeParse({ ...validControlFence, [key]: '' }).success
      ).toBe(false);
      expect(
        RuntimeHandleControlFenceSchema.safeParse({ ...validControlFence, [key]: 'x'.repeat(257) })
          .success
      ).toBe(false);
    }
  });

  it('rejects negative, fractional, and non-finite connection ordinals', () => {
    for (const connectionOrdinal of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '0',
      null,
    ]) {
      expect(
        RuntimeHandleControlFenceSchema.safeParse({ ...validControlFence, connectionOrdinal })
          .success
      ).toBe(false);
    }
  });

  it('rejects unknown extra properties', () => {
    expect(
      RuntimeHandleControlFenceSchema.safeParse({ ...validControlFence, extra: true }).success
    ).toBe(false);
  });
});

describe('RuntimeHandleFenceSchema', () => {
  it('accepts valid legacy and control fences', () => {
    expect(
      RuntimeHandleFenceSchema.safeParse({ plane: 'legacy', instanceGeneration: 0 }).success
    ).toBe(true);
    expect(RuntimeHandleFenceSchema.safeParse(validControlFence).success).toBe(true);
  });

  it('enforces control-fence constraints on the control branch', () => {
    const missingOrdinal: Partial<typeof validControlFence> = { ...validControlFence };
    delete missingOrdinal.connectionOrdinal;
    expect(RuntimeHandleFenceSchema.safeParse(missingOrdinal).success).toBe(false);
    expect(
      RuntimeHandleFenceSchema.safeParse({ ...validControlFence, connectionOrdinal: -1 }).success
    ).toBe(false);
    expect(
      RuntimeHandleFenceSchema.safeParse({ ...validControlFence, connectionId: '' }).success
    ).toBe(false);
    expect(
      RuntimeHandleFenceSchema.safeParse({ ...validControlFence, connectionId: 'x'.repeat(257) })
        .success
    ).toBe(false);
    expect(RuntimeHandleFenceSchema.safeParse({ ...validControlFence, extra: true }).success).toBe(
      false
    );
    expect(
      RuntimeHandleFenceSchema.safeParse({ plane: 'legacy', instanceGeneration: -1 }).success
    ).toBe(false);
  });
});

describe('runtimeHandleClaimsMatchControlFence', () => {
  it('matches when allocation and every control-fence identity field match', () => {
    expect(runtimeHandleClaimsMatchControlFence(validClaims, expectedFence)).toBe(true);
  });

  it('rejects claims on the legacy plane even with a matching allocation id', () => {
    const legacyClaims = {
      allocationId: 'allocation-1',
      fence: { plane: 'legacy' as const, instanceGeneration: 0 },
    };
    expect(runtimeHandleClaimsMatchControlFence(legacyClaims, expectedFence)).toBe(false);
  });

  it('rejects each single-field identity mismatch', () => {
    expect(
      runtimeHandleClaimsMatchControlFence(
        { ...validClaims, allocationId: 'allocation-2' },
        expectedFence
      )
    ).toBe(false);
    expect(
      runtimeHandleClaimsMatchControlFence(
        {
          ...validClaims,
          fence: { ...validControlFence, providerInstanceId: 'provider-2' },
        },
        expectedFence
      )
    ).toBe(false);
    expect(
      runtimeHandleClaimsMatchControlFence(
        {
          ...validClaims,
          fence: { ...validControlFence, wrapperInstanceId: 'wrapper-2' },
        },
        expectedFence
      )
    ).toBe(false);
    expect(
      runtimeHandleClaimsMatchControlFence(
        {
          ...validClaims,
          fence: { ...validControlFence, connectionId: 'connection-2' },
        },
        expectedFence
      )
    ).toBe(false);
  });

  it('ignores connection ordinal only when omitted by the expected fence', () => {
    const expectedWithoutOrdinal = {
      allocationId: expectedFence.allocationId,
      providerInstanceId: expectedFence.providerInstanceId,
      wrapperInstanceId: expectedFence.wrapperInstanceId,
      connectionId: expectedFence.connectionId,
    };
    expect(
      runtimeHandleClaimsMatchControlFence(
        { ...validClaims, fence: { ...validControlFence, connectionOrdinal: 7 } },
        expectedWithoutOrdinal
      )
    ).toBe(true);
    expect(
      runtimeHandleClaimsMatchControlFence(
        { ...validClaims, fence: { ...validControlFence, connectionOrdinal: 0 } },
        expectedWithoutOrdinal
      )
    ).toBe(true);
  });

  it('requires exact connection ordinal matching when supplied, including distinguishing 0', () => {
    expect(
      runtimeHandleClaimsMatchControlFence(
        { ...validClaims, fence: { ...validControlFence, connectionOrdinal: 0 } },
        { ...expectedFence, connectionOrdinal: 1 }
      )
    ).toBe(false);
    expect(
      runtimeHandleClaimsMatchControlFence(
        { ...validClaims, fence: { ...validControlFence, connectionOrdinal: 1 } },
        { ...expectedFence, connectionOrdinal: 0 }
      )
    ).toBe(false);
    expect(
      runtimeHandleClaimsMatchControlFence(
        { ...validClaims, fence: { ...validControlFence, connectionOrdinal: 1 } },
        { ...expectedFence, connectionOrdinal: 1 }
      )
    ).toBe(true);
  });

  it('accepts claims parsed by the public claims contract', () => {
    const parsed = RuntimeHandleClaimsSchema.parse({
      grantId: '00000000-0000-4000-8000-000000000001',
      sessionId: 'session-1',
      authorizationId: '00000000-0000-4000-8000-000000000002',
      allocationId: 'allocation-1',
      kiloSessionId: 'kilo-session-1',
      nonce: 'A'.repeat(43),
      mode: 'contained',
      fence: validControlFence,
      iat: 1,
      exp: 2,
      aud: UTS_RUNTIME_HANDLE_AUDIENCE,
      userId: 'user-1',
    });
    expect(runtimeHandleClaimsMatchControlFence(parsed, expectedFence)).toBe(true);
  });
});

describe('RuntimeHandleBindingSchema', () => {
  const binding = {
    grantId: '00000000-0000-4000-8000-000000000001',
    sessionId: 'session-1',
    authorizationId: '00000000-0000-4000-8000-000000000002',
    allocationId: 'allocation-1',
    kiloSessionId: 'kilo-session-1',
    nonce: 'A'.repeat(43),
    mode: 'contained' as const,
    fence: validControlFence,
    iat: 1,
    exp: 2,
  };
  const astralId = '😀'.repeat(256);
  const astralSessionKey = '😀'.repeat(254) + ':0';

  it('accepts 256-code-point non-BMP identifiers and session keys', () => {
    expect(
      RuntimeHandleBindingSchema.safeParse({
        ...binding,
        sessionId: astralId,
        authorizationId: astralId,
        allocationId: astralId,
        sandboxSessionKey: astralSessionKey,
      }).success
    ).toBe(true);
  });

  it('rejects 257-code-point non-BMP identifiers', () => {
    const tooLong = '😀'.repeat(257);
    for (const field of ['sessionId', 'authorizationId', 'allocationId'] as const) {
      expect(RuntimeHandleBindingSchema.safeParse({ ...binding, [field]: tooLong }).success).toBe(
        false
      );
    }
  });
});
