import { createGateway, generateText } from 'ai';
import { createAiSdkProvider } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';

import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { listBytePlusSeatsByUsername } from '@/lib/coding-plans/byteplus-control-plane';
import { validateCodingPlanCredential } from '@/lib/coding-plans/inventory-validation';

const mockDirectModel = jest.fn((modelId: string) => ({ directModelId: modelId }));

jest.mock('@/lib/coding-plans/byteplus-control-plane', () => ({
  ...jest.requireActual('@/lib/coding-plans/byteplus-control-plane'),
  BytePlusControlPlaneError: class BytePlusControlPlaneError extends Error {
    code = 'application';
  },
  listBytePlusSeatsByUsername: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  createAiSdkProvider: jest.fn(() => mockDirectModel),
}));

jest.mock('ai', () => ({
  createGateway: jest.fn(() => jest.fn((modelId: string) => ({ modelId }))),
  generateText: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => jest.fn()),
}));

const mockedGenerateText = jest.mocked(generateText);
const mockedListBytePlusSeatsByUsername = jest.mocked(listBytePlusSeatsByUsername);
const mockedSentryLogger = jest.mocked(
  jest.requireMock('@kilocode/web-shared/lib/utils.server').sentryLogger as () => jest.Mock
);
const mockLogWarning = mockedSentryLogger.mock.results[0]?.value as jest.Mock;

const gatewayEnvName = 'VERCEL_AI_GATEWAY_API_KEY';
const gatewayKey = 'synthetic-legacy-gateway-key';

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    [gatewayEnvName]: gatewayKey,
    BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID: 'test-byteplus-access',
    BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY: 'test-byteplus-secret',
  });
  mockedListBytePlusSeatsByUsername.mockResolvedValue([
    {
      seatId: 'seat-lite',
      bizInfo: 'Lite',
      seatStatus: 2,
      billingStatus: 2,
      apiKey: 'byteplus-inventory-key',
    },
  ]);
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('validateCodingPlanCredential', () => {
  it.each(['', ' \t ', 'prefix\nsynthetic-gateway-header-marker'])(
    'rejects an unusable selected Gateway key before calling the SDK (%#)',
    async value => {
      const name = 'AI_GATEWAY_PROVIDER_API_KEY';
      const previousReader = globalThis.__kilocodeServerSecretRead;
      const read = jest.fn(async () => value);
      installServerSecretRead(Object.assign(read, { fromSts: (key: string) => key === name }));
      try {
        await expect(
          validateCodingPlanCredential({
            apiKey: 'synthetic-minimax-key',
            planId: 'minimax-token-plan-plus',
            providerId: 'minimax',
            upstreamPlanId: 'minimax-plan-fixture',
          })
        ).resolves.toEqual({ valid: false });
        expect(read).toHaveBeenCalledWith(name, '');
        expect(createGateway).not.toHaveBeenCalled();
        expect(generateText).not.toHaveBeenCalled();
      } finally {
        globalThis.__kilocodeServerSecretRead = previousReader;
      }
    }
  );

  it('rejects a malformed BytePlus key before dispatching the SDK or looking up seats', async () => {
    await expect(
      validateCodingPlanCredential({
        apiKey: 'prefix\nsynthetic-byteplus-header-marker',
        planId: 'byteplus-coding-plan-team-lite',
        providerId: 'byteplus-coding',
        upstreamPlanId: 'synthetic-byteplus-username',
      })
    ).resolves.toEqual({ valid: false });
    expect(createAiSdkProvider).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
    expect(listBytePlusSeatsByUsername).not.toHaveBeenCalled();
  });

  it('tests MiniMax inventory credentials through ordinary BYOK routing with a minimal request', async () => {
    const read = jest.fn(async () => 'bundle-provider-key');
    installServerSecretRead(read);
    mockedGenerateText.mockResolvedValueOnce({ finishReason: 'stop' } as never);

    await expect(
      validateCodingPlanCredential({
        apiKey: 'minimax-inventory-key',
        planId: 'minimax-token-plan-plus',
        providerId: 'minimax',
        upstreamPlanId: 'minimax-token-plan-plus-123',
      })
    ).resolves.toEqual({ valid: true });

    expect(read).toHaveBeenCalledWith('AI_GATEWAY_PROVIDER_API_KEY', gatewayKey);
    expect(createGateway).toHaveBeenCalledWith({ apiKey: 'bundle-provider-key' });
    expect(mockedGenerateText).toHaveBeenCalledWith({
      model: { modelId: 'minimax/minimax-m3.1-flash' },
      prompt: 'Say hi',
      maxOutputTokens: 1,
      providerOptions: {
        gateway: {
          only: ['minimax'],
          byok: { minimax: [{ apiKey: 'minimax-inventory-key' }] },
        },
      },
    });
  });

  it('accepts a token-limited response after successful MiniMax routing', async () => {
    mockedGenerateText.mockResolvedValueOnce({ finishReason: 'length' } as never);

    await expect(
      validateCodingPlanCredential({
        apiKey: 'limited-key',
        planId: 'minimax-token-plan-max',
        providerId: 'minimax',
        upstreamPlanId: 'provider-issued-plan-123',
      })
    ).resolves.toEqual({ valid: true });
  });

  it('rejects unsuccessful model completions', async () => {
    mockedGenerateText.mockResolvedValueOnce({ finishReason: 'error' } as never);

    await expect(
      validateCodingPlanCredential({
        apiKey: 'failed-key',
        planId: 'minimax-token-plan-ultra',
        providerId: 'minimax',
        upstreamPlanId: 'minimax-token-plan-ultra-123',
      })
    ).resolves.toEqual({ valid: false });
  });

  it('rejects provider request failures without throwing', async () => {
    mockedGenerateText.mockRejectedValueOnce(new Error('credential rejected'));

    await expect(
      validateCodingPlanCredential({
        apiKey: 'invalid-key',
        planId: 'minimax-token-plan-plus',
        providerId: 'minimax',
        upstreamPlanId: 'minimax-token-plan-plus-123',
      })
    ).resolves.toEqual({ valid: false });
  });

  it('treats upstream plan IDs as opaque operational metadata', async () => {
    mockedGenerateText.mockResolvedValueOnce({ finishReason: 'stop' } as never);

    await expect(
      validateCodingPlanCredential({
        apiKey: 'opaque-plan-key',
        planId: 'minimax-token-plan-ultra',
        providerId: 'minimax',
        upstreamPlanId: 'provider-plan-without-tier-marker',
      })
    ).resolves.toEqual({ valid: true });

    expect(mockedGenerateText).toHaveBeenCalled();
  });

  it('starts BytePlus inference and seat lookup before awaiting either', async () => {
    let resolveInference!: (output: { finishReason: string }) => void;
    let resolveSeatLookup!: (
      seats: Array<{
        seatId: string;
        bizInfo: 'Lite';
        seatStatus: 2;
        billingStatus: 2;
        apiKey: string;
      }>
    ) => void;
    mockedGenerateText.mockReturnValueOnce(
      new Promise(resolve => {
        resolveInference = resolve;
      }) as never
    );
    mockedListBytePlusSeatsByUsername.mockReturnValueOnce(
      new Promise(resolve => {
        resolveSeatLookup = resolve;
      }) as never
    );

    const validation = validateCodingPlanCredential({
      apiKey: 'byteplus-inventory-key',
      planId: 'byteplus-coding-plan-team-lite',
      providerId: 'byteplus-coding',
      upstreamPlanId: 'byteplus-plan-123',
    });

    await Promise.resolve();
    expect(mockedGenerateText).toHaveBeenCalledTimes(1);
    expect(mockedListBytePlusSeatsByUsername).toHaveBeenCalledTimes(1);

    resolveSeatLookup([
      {
        seatId: 'seat-lite',
        bizInfo: 'Lite',
        seatStatus: 2,
        billingStatus: 2,
        apiKey: 'byteplus-inventory-key',
      },
    ]);
    resolveInference({ finishReason: 'stop' });

    await expect(validation).resolves.toEqual({ valid: true, upstreamUsageId: 'seat-lite' });
  });

  it('does not surface a late seat lookup rejection when inference fails first', async () => {
    let rejectInference!: (error: Error) => void;
    let rejectSeatLookup!: (error: Error) => void;
    mockedGenerateText.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectInference = reject;
      }) as never
    );
    mockedListBytePlusSeatsByUsername.mockReturnValueOnce(
      new Promise((_, reject) => {
        rejectSeatLookup = reject;
      }) as never
    );

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    try {
      const validation = validateCodingPlanCredential({
        apiKey: 'byteplus-inventory-key',
        planId: 'byteplus-coding-plan-team-lite',
        providerId: 'byteplus-coding',
        upstreamPlanId: 'byteplus-plan-123',
      });

      await Promise.resolve();
      rejectInference(new Error('inference failed'));
      await expect(validation).resolves.toEqual({ valid: false });

      rejectSeatLookup(new Error('seat lookup failed'));
      await new Promise(resolve => setImmediate(resolve));
      expect(unhandledRejections).toEqual([]);
      expect(mockLogWarning).toHaveBeenCalledWith(
        'BytePlus coding plan inventory validation failed',
        {
          providerId: 'byteplus-coding',
          stage: 'inference',
          reason: 'inference_request_failed',
        }
      );
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('tests BytePlus credentials with its direct provider and validation model', async () => {
    mockedGenerateText.mockResolvedValueOnce({ finishReason: 'stop' } as never);

    await expect(
      validateCodingPlanCredential({
        apiKey: 'byteplus-inventory-key',
        planId: 'byteplus-coding-plan-team-lite',
        providerId: 'byteplus-coding',
        upstreamPlanId: 'byteplus-plan-123',
      })
    ).resolves.toEqual({ valid: true, upstreamUsageId: 'seat-lite' });

    expect(mockDirectModel).toHaveBeenCalledWith('dola-seed-2.0-lite');
    expect(mockedGenerateText).toHaveBeenCalledWith({
      model: { directModelId: 'dola-seed-2.0-lite' },
      prompt: 'Say hi',
      maxOutputTokens: 1,
    });
    expect(mockedListBytePlusSeatsByUsername).toHaveBeenCalledWith({
      username: 'byteplus-plan-123',
      bizInfo: 'Lite',
    });
  });

  it.each([
    ['access key id', 'BYTEPLUS_CODING_PLAN_ACCESS_KEY_ID'],
    ['secret access key', 'BYTEPLUS_CODING_PLAN_SECRET_ACCESS_KEY'],
  ])('rejects BytePlus validation when the %s is blank', async (_, name) => {
    process.env[name] = ' \t';

    await expect(
      validateCodingPlanCredential({
        apiKey: 'byteplus-inventory-key',
        planId: 'byteplus-coding-plan-team-lite',
        providerId: 'byteplus-coding',
        upstreamPlanId: 'byteplus-plan-123',
      })
    ).resolves.toEqual({ valid: false });

    expect(generateText).not.toHaveBeenCalled();
    expect(listBytePlusSeatsByUsername).not.toHaveBeenCalled();
    expect(mockLogWarning).toHaveBeenCalledWith(
      'BytePlus coding plan inventory validation failed',
      {
        providerId: 'byteplus-coding',
        stage: 'configuration',
        reason: 'missing_management_credentials',
        code: 'configuration',
      }
    );
  });

  it('accepts BytePlus Pro credentials through the same direct provider validation', async () => {
    mockedGenerateText.mockResolvedValueOnce({ finishReason: 'stop' } as never);
    mockedListBytePlusSeatsByUsername.mockResolvedValueOnce([
      {
        seatId: 'seat-pro',
        bizInfo: 'Pro',
        seatStatus: 2,
        billingStatus: 2,
        apiKey: 'byteplus-pro-inventory-key',
      },
    ]);

    await expect(
      validateCodingPlanCredential({
        apiKey: 'byteplus-pro-inventory-key',
        planId: 'byteplus-coding-plan-team-pro',
        providerId: 'byteplus-coding',
        upstreamPlanId: 'byteplus-pro-plan-123',
      })
    ).resolves.toEqual({ valid: true, upstreamUsageId: 'seat-pro' });

    expect(mockDirectModel).toHaveBeenCalledWith('dola-seed-2.0-lite');
    expect(mockedListBytePlusSeatsByUsername).toHaveBeenCalledWith({
      username: 'byteplus-pro-plan-123',
      bizInfo: 'Pro',
    });
  });

  it.each([
    [[], 'no_matching_seat', 0],
    [
      [
        {
          seatId: 'seat-one',
          bizInfo: 'Lite' as const,
          seatStatus: 2 as const,
          billingStatus: 2 as const,
          apiKey: 'byteplus-inventory-key',
        },
        {
          seatId: 'seat-two',
          bizInfo: 'Lite' as const,
          seatStatus: 2 as const,
          billingStatus: 2 as const,
          apiKey: 'byteplus-inventory-key',
        },
      ],
      'multiple_matching_seats',
      2,
    ],
  ])('logs a safe %s seat-count diagnostic', async (seats, reason, returnedSeatCount) => {
    mockedGenerateText.mockResolvedValueOnce({ finishReason: 'stop' } as never);
    mockedListBytePlusSeatsByUsername.mockResolvedValueOnce(seats);

    await expect(
      validateCodingPlanCredential({
        apiKey: 'byteplus-inventory-key',
        planId: 'byteplus-coding-plan-team-lite',
        providerId: 'byteplus-coding',
        upstreamPlanId: 'byteplus-plan-123',
      })
    ).resolves.toEqual({ valid: false });

    expect(mockLogWarning).toHaveBeenCalledWith(
      'BytePlus coding plan inventory validation failed',
      {
        providerId: 'byteplus-coding',
        stage: 'seat_match',
        reason,
        expectedTier: 'Lite',
        returnedSeatCount,
      }
    );
    const serializedLog = JSON.stringify(mockLogWarning.mock.calls);
    expect(serializedLog).not.toContain('byteplus-inventory-key');
    expect(serializedLog).not.toContain('byteplus-plan-123');
    expect(serializedLog).not.toContain('seat-one');
    expect(serializedLog).not.toContain('seat-two');
  });

  it('rejects a BytePlus seat without a verifiable matching inference key', async () => {
    mockedGenerateText.mockResolvedValueOnce({ finishReason: 'stop' } as never);
    mockedListBytePlusSeatsByUsername.mockResolvedValueOnce([
      {
        seatId: 'seat-mismatch',
        bizInfo: 'Lite',
        seatStatus: 2,
        billingStatus: 2,
        apiKey: 'different-key',
      },
    ]);

    await expect(
      validateCodingPlanCredential({
        apiKey: 'byteplus-inventory-key',
        planId: 'byteplus-coding-plan-team-lite',
        providerId: 'byteplus-coding',
        upstreamPlanId: 'byteplus-plan-123',
      })
    ).resolves.toEqual({ valid: false });

    expect(mockLogWarning).toHaveBeenCalledWith(
      'BytePlus coding plan inventory validation failed',
      {
        providerId: 'byteplus-coding',
        stage: 'seat_match',
        reason: 'seat_api_key_mismatch',
      }
    );
    const serializedLog = JSON.stringify(mockLogWarning.mock.calls);
    expect(serializedLog).not.toContain('byteplus-inventory-key');
    expect(serializedLog).not.toContain('different-key');
    expect(serializedLog).not.toContain('seat-mismatch');
    expect(serializedLog).not.toContain('byteplus-plan-123');
  });
});
