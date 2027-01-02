/**
 * Tests for findings #9 (cert digest enforcement), the Play Integrity decode
 * endpoint fix (the resource path must carry the configured package name, not
 * the project number), and the cached access token with bounded provider calls.
 */
import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
  jest as jestGlobal,
} from '@jest/globals';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { resetAccessTokenCacheForTests, verifyPlayIntegrity } from './native-admission-google';

import { captureMessage } from '@sentry/nextjs';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  countAdmissionCondition,
  resetAdmissionCountersForTests,
} from './native-admission-counters';

const GCP_ACCOUNT_TYPE = 'service_account';
const testHexId = (byte: number) => Buffer.alloc(20, byte).toString('hex');
const VALID_CERT_DIGEST = 'ab'.repeat(32);
const OTHER_CERT_DIGEST = 'cd'.repeat(32);
const freshTimestamp = () => String(Date.now());

// Values are read lazily (via getters) so tests can vary the configuration.
const mockConfig = {
  GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME: 'com.kilocode.kiloapp',
  GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: '',
  GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS: VALID_CERT_DIGEST,
};

const mockGetEnvVariable = jestGlobal.fn((name: string) =>
  name === 'GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY'
    ? mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY
    : (process.env[name] ?? '')
);
jest.mock('@kilocode/web-shared/lib/dotenvx', () => ({
  getEnvVariable: (name: string) => mockGetEnvVariable(name),
}));

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  get GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME() {
    return mockConfig.GOOGLE_PLAY_INTEGRITY_PACKAGE_NAME;
  },
  get GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS() {
    return mockConfig.GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS;
  },
  isConfirmedProductionRuntime: () =>
    process.env.VERCEL_ENV === 'production' && process.env.VERCEL_TARGET_ENV === 'production',
}));
jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  warnExceptInTest: jest.fn(),
}));

const mockMintVercelWifAccessToken = jestGlobal.fn<
  (options: { serviceAccountEmail: string; scopes: string[] }) => Promise<{
    accessToken: string;
    expiresAt: number;
  }>
>();
const mockInvalidateVercelWifAccessToken =
  jestGlobal.fn<
    (options: { serviceAccountEmail: string; scopes: string[] }, rejectedToken: string) => void
  >();
jest.mock('../gcp/vercel-wif-auth', () => ({
  mintVercelWifAccessToken: (options: { serviceAccountEmail: string; scopes: string[] }) =>
    mockMintVercelWifAccessToken(options),
  invalidateVercelWifAccessToken: (
    options: { serviceAccountEmail: string; scopes: string[] },
    rejectedToken: string
  ) => mockInvalidateVercelWifAccessToken(options, rejectedToken),
}));

const mockCaptureMessage = jest.mocked(captureMessage);
const mockWarnExceptInTest = jest.mocked(warnExceptInTest);

// The admission aggregate flushes on wall-clock window boundaries, so the
// clock is pinned and refusal tests force flushes at fixed 6.x million-ms
// instants.
const now = jestGlobal.spyOn(Date, 'now');
now.mockReturnValue(6_000_000);

/** The aggregate telemetry line the admission module writes once per window. */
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

/** Aggregate lines carrying one metric, in emission order. */
function metricLines(metric: string): AggregateLine[] {
  return aggregateLines().filter(line => line.metric === metric);
}

// ── Missing credentials fail closed ───────────────────────────────────────

describe('verifyPlayIntegrity without credentials', () => {
  const configured: typeof mockConfig = { ...mockConfig };

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
    Object.assign(mockConfig, configured);
  });

  test('throws so the route surfaces a retryable 5xx', async () => {
    // Missing credentials mean the verdict cannot be checked. Throwing keeps
    // this an infrastructure fault instead of a refusal of the device.
    mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = '';
    await expect(verifyPlayIntegrity('fake-token', 'fake-challenge')).rejects.toThrow(
      'Google Play Integrity credentials not configured'
    );
    expect(mockCaptureMessage).toHaveBeenCalledWith('google_play_integrity_missing_credentials');
    expect(aggregateLines()).toStrictEqual([]);
  });

  test.each([undefined, '', ' , , '])(
    'reports and throws on a %s certificate-digest allowlist',
    async allowlist => {
      Object.assign(mockConfig, configured);
      // The reordered fault branch reports the credential inputs first, so the
      // allowlist cases need their credential inputs present. The value never
      // reaches the access-token flow: a null config throws before it runs.
      mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = 'unused-in-config-check';
      if (allowlist === undefined) {
        delete (mockConfig as Record<string, unknown>).GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS;
      } else {
        mockConfig.GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS = allowlist;
      }

      await expect(verifyPlayIntegrity('fake-token', 'fake-challenge')).rejects.toThrow(
        'Google Play Integrity certificate allowlist not configured'
      );
      expect(mockCaptureMessage).toHaveBeenCalledWith(
        'play_integrity_cert_digest_allowlist_missing'
      );
      expect(aggregateLines()).toStrictEqual([]);
    }
  );

  test('names the credential gap when it coincides with an allowlist gap', async () => {
    Object.assign(mockConfig, configured);
    mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = '';
    mockConfig.GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS = '';
    mockCaptureMessage.mockClear();

    await expect(verifyPlayIntegrity('fake-token', 'fake-challenge')).rejects.toThrow(
      'Google Play Integrity credentials not configured'
    );
    expect(mockCaptureMessage).toHaveBeenCalledWith('google_play_integrity_missing_credentials');
    expect(mockCaptureMessage).not.toHaveBeenCalledWith(
      'play_integrity_cert_digest_allowlist_missing'
    );
  });
});

// ── Keyless production ────────────────────────────────────────────────────

describe('verifyPlayIntegrity keyless production', () => {
  const originalFetch = global.fetch;
  const mockFetch = jest.fn();
  const configured: typeof mockConfig = { ...mockConfig };

  beforeAll(() => {
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  beforeEach(() => {
    Object.assign(mockConfig, configured);
    process.env.VERCEL_ENV = 'production';
    process.env.VERCEL_TARGET_ENV = 'production';
    mockFetch.mockReset();
    mockMintVercelWifAccessToken.mockReset();
    mockInvalidateVercelWifAccessToken.mockReset();
    mockMintVercelWifAccessToken.mockResolvedValue({
      accessToken: 'wif-access-token',
      expiresAt: Date.now() + 3_600_000,
    });
    resetAccessTokenCacheForTests();
    resetAdmissionCountersForTests();
    mockCaptureMessage.mockClear();
    mockGetEnvVariable.mockClear();
  });

  afterEach(() => {
    Object.assign(mockConfig, configured);
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_TARGET_ENV;
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  test('mints through Vercel OIDC and reads no static key', async () => {
    // Production holds no static key: a read would throw and fail the verify.
    const staticRead = jest.fn(async () => {
      throw new Error('static key read');
    });
    globalThis.__kilocodeServerSecretRead = Object.assign(staticRead, { fromSts: () => true });
    mockFetch.mockResolvedValueOnce(verdictWithAppVerdict('PLAY_RECOGNIZED'));

    const result = await verifyPlayIntegrity('integrity-token', 'challenge-value');

    expect(result).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
    expect(mockMintVercelWifAccessToken).toHaveBeenCalledWith({
      serviceAccountEmail: 'play-integrity-server@kilo-app-integrity.iam.gserviceaccount.com',
      scopes: ['https://www.googleapis.com/auth/playintegrity'],
    });
    expect(staticRead).not.toHaveBeenCalled();
    expect(mockGetEnvVariable).not.toHaveBeenCalledWith(
      'GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY'
    );
    // The keyless path makes no token call of its own: only the decode call.
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://playintegrity.googleapis.com/v1/com.kilocode.kiloapp:decodeIntegrityToken',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer wif-access-token' }),
      })
    );
  });

  test('drops a refused keyless token so the next admission mints a new one', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403 });

    await expect(verifyPlayIntegrity('integrity-token', 'challenge-value')).rejects.toThrow(
      'Play Integrity API returned 403'
    );
    expect(mockInvalidateVercelWifAccessToken).toHaveBeenCalledWith(
      {
        serviceAccountEmail: 'play-integrity-server@kilo-app-integrity.iam.gserviceaccount.com',
        scopes: ['https://www.googleapis.com/auth/playintegrity'],
      },
      'wif-access-token'
    );

    mockFetch.mockResolvedValueOnce(verdictWithAppVerdict('PLAY_RECOGNIZED'));
    await expect(verifyPlayIntegrity('integrity-token', 'challenge-value')).resolves.toEqual({
      ok: true,
      packageName: 'com.kilocode.kiloapp',
    });
    expect(mockMintVercelWifAccessToken).toHaveBeenCalledTimes(2);
  });

  test('surfaces a failed mint as an infrastructure fault', async () => {
    mockMintVercelWifAccessToken.mockRejectedValue(new Error('WIF refused'));

    await expect(verifyPlayIntegrity('integrity-token', 'challenge-value')).rejects.toThrow(
      'Failed to obtain Play Integrity access token'
    );
    expect(mockCaptureMessage).toHaveBeenCalledWith('google_play_integrity_auth_failure');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  test('still requires the certificate allowlist', async () => {
    mockConfig.GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS = '';

    await expect(verifyPlayIntegrity('integrity-token', 'challenge-value')).rejects.toThrow(
      'Google Play Integrity certificate allowlist not configured'
    );
    expect(mockMintVercelWifAccessToken).not.toHaveBeenCalled();
  });
});

// ── Decode endpoint resource path ─────────────────────────────────────────

describe('verifyPlayIntegrity decode endpoint', () => {
  const originalFetch = global.fetch;
  const mockFetch = jest.fn();

  beforeAll(() => {
    // getAccessToken signs a real JWT, so the service account key needs a
    // valid RSA private key.
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = JSON.stringify({
      type: GCP_ACCOUNT_TYPE,
      client_email: 'play-integrity@example.iam.gserviceaccount.com',
      private_key_id: testHexId(0xaa),
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      token_uri: 'https://oauth2.googleapis.com/token',
    });
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  beforeEach(() => {
    mockFetch.mockReset();
    resetAccessTokenCacheForTests();
    resetAdmissionCountersForTests();
    // A preceding test pins the clock at a flush instant; this describe's
    // refusal tests count from 6_000_000, so repin before every test.
    now.mockReturnValue(6_000_000);
    mockWarnExceptInTest.mockClear();
    mockCaptureMessage.mockClear();
  });

  test('calls decodeIntegrityToken with the configured package name in the resource path', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'test-access-token' }),
    });
    const expectedNonce = createHash('sha256').update('challenge-value').digest('base64');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            nonce: expectedNonce,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            certificateSha256Digest: [VALID_CERT_DIGEST],
            packageName: 'com.kilocode.kiloapp',
          },
          deviceIntegrity: {
            deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'],
          },
        },
      }),
    });

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
    // Google rejects the project-number-only path, so the exact URL must carry
    // the configured package name.
    expect(mockFetch).toHaveBeenNthCalledWith(
      2,
      'https://playintegrity.googleapis.com/v1/com.kilocode.kiloapp:decodeIntegrityToken',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer test-access-token',
          'Content-Type': 'application/json',
        }),
        body: JSON.stringify({ integrityToken: 'test-integrity-token' }),
      })
    );
  });

  test('accepts a standard request bound through requestHash', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'test-access-token' }),
    });
    const expectedHash = createHash('sha256').update('challenge-value', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tokenPayloadExternal: {
          // Standard requests return requestHash verbatim and carry no nonce.
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash: expectedHash,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            certificateSha256Digest: [VALID_CERT_DIGEST],
            packageName: 'com.kilocode.kiloapp',
          },
          deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
        },
      }),
    });

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
  });

  test.each([
    ['over five minutes old', Date.now() - 6 * 60_000],
    ['more than a minute in the future', Date.now() + 2 * 60_000],
  ])('refuses a verdict %s as an invalid token', async (_name, timestampMillis) => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'test-access-token' }),
    });
    const requestHash = createHash('sha256').update('challenge-value').digest('base64');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash,
            timestampMillis: String(timestampMillis),
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            certificateSha256Digest: [VALID_CERT_DIGEST],
            packageName: 'com.kilocode.kiloapp',
          },
          deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
        },
      }),
    });

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({
      ok: false,
      error: 'INVALID_TOKEN',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: true,
        deviceIntegrity: 'meets_device_integrity',
      },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  test('matches certificate digests canonically across encodings', async () => {
    const configured = mockConfig.GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS;
    try {
      mockConfig.GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS = VALID_CERT_DIGEST.toUpperCase()
        .match(/../g)!
        .join(':');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'test-access-token' }),
      });
      const requestHash = createHash('sha256').update('challenge-value').digest('base64');
      const base64urlDigest = Buffer.from(VALID_CERT_DIGEST, 'hex').toString('base64url');
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          tokenPayloadExternal: {
            requestDetails: {
              requestPackageName: 'com.kilocode.kiloapp',
              requestHash,
              timestampMillis: freshTimestamp(),
            },
            appIntegrity: {
              appRecognitionVerdict: 'PLAY_RECOGNIZED',
              certificateSha256Digest: [base64urlDigest],
              packageName: 'com.kilocode.kiloapp',
            },
            deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
          },
        }),
      });

      const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');
      expect(result).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
    } finally {
      mockConfig.GOOGLE_PLAY_INTEGRITY_CERT_DIGESTS = configured;
    }
  });

  test('counts a standard request whose requestHash binds another challenge', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'test-access-token' }),
    });
    const otherHash = createHash('sha256').update('other-challenge', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash: otherHash,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            certificateSha256Digest: [VALID_CERT_DIGEST],
            packageName: 'com.kilocode.kiloapp',
          },
          deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
        },
      }),
    });

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({
      ok: false,
      error: 'NONCE_MISMATCH',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: true,
        deviceIntegrity: 'meets_device_integrity',
      },
    });
    // A client-shaped refusal is counted, never reported per event.
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    now.mockReturnValue(6_061_000);
    countAdmissionCondition('native_admission_missing');
    const mismatchLines = metricLines('play_integrity_request_hash_mismatch');
    expect(mismatchLines).toHaveLength(1);
    expect(mismatchLines[0]).toMatchObject({ count: 1 });
  });

  test('counts a verdict that carries no request binding', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'test-access-token' }),
    });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            certificateSha256Digest: [VALID_CERT_DIGEST],
            packageName: 'com.kilocode.kiloapp',
          },
          deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
        },
      }),
    });

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({
      ok: false,
      error: 'NONCE_MISMATCH',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: true,
        deviceIntegrity: 'meets_device_integrity',
      },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    now.mockReturnValue(6_061_000);
    countAdmissionCondition('native_admission_missing');
    const missing = metricLines('play_integrity_missing_request_hash');
    expect(missing).toHaveLength(1);
    expect(missing[0]).toMatchObject({ count: 1 });
  });

  test('classifies an unevaluated app without a certificate as unrecognized', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ access_token: 'test-access-token' }));
    const requestHash = createHash('sha256').update('challenge-value').digest('base64');
    mockFetch.mockResolvedValueOnce(
      Response.json({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: { appRecognitionVerdict: 'UNEVALUATED' },
        },
      })
    );

    await expect(verifyPlayIntegrity('test-integrity-token', 'challenge-value')).resolves.toEqual({
      ok: false,
      error: 'APP_NOT_RECOGNIZED',
      diagnostics: {
        appRecognition: 'unevaluated',
        certificatePresent: false,
        deviceIntegrity: 'missing',
      },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  test('refuses a PLAY_RECOGNIZED verdict with a mismatched appIntegrity.packageName', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ access_token: 'test-access-token' }));
    const requestHash = createHash('sha256').update('challenge-value').digest('base64');
    mockFetch.mockResolvedValueOnce(
      Response.json({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            certificateSha256Digest: [VALID_CERT_DIGEST],
            packageName: 'com.other.app',
          },
          deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
        },
      })
    );

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({
      ok: false,
      error: 'PACKAGE_MISMATCH',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: true,
        deviceIntegrity: 'meets_device_integrity',
      },
    });
    expect(JSON.stringify(result)).not.toContain('com.other.app');
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    now.mockReturnValue(6_061_000);
    countAdmissionCondition('native_admission_missing');
    const lines = metricLines('play_integrity_package_mismatch');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 1 });
  });

  test('refuses a PLAY_RECOGNIZED verdict with an omitted appIntegrity.packageName', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ access_token: 'test-access-token' }));
    const requestHash = createHash('sha256').update('challenge-value').digest('base64');
    mockFetch.mockResolvedValueOnce(
      Response.json({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            certificateSha256Digest: [VALID_CERT_DIGEST],
          },
          deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
        },
      })
    );

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({
      ok: false,
      error: 'PACKAGE_MISMATCH',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: true,
        deviceIntegrity: 'meets_device_integrity',
      },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  test('surfaces an API status error without exposing the configured package name', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'test-access-token' }),
    });
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });

    try {
      await verifyPlayIntegrity('test-integrity-token', 'challenge-value');
      throw new Error('verifyPlayIntegrity should have thrown');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).toBe('Play Integrity API returned 500');
      expect(message).not.toContain('com.kilocode.kiloapp');
    }
    // The provider status fault keeps its per-event report.
    expect(mockCaptureMessage).toHaveBeenCalledWith('play_integrity_api_status: 500');
  });

  test('counts each verdict refusal on its own aggregate metric', async () => {
    // Unrecognized app verdict.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'test-access-token' }),
    });
    mockFetch.mockResolvedValueOnce(verdictWithAppVerdict('UNRECOGNIZED'));

    // Insufficient device verdict.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'test-access-token' }),
    });
    mockFetch.mockResolvedValueOnce(verdictWithDeviceVerdicts(['MEETS_BASIC_INTEGRITY']));

    await verifyPlayIntegrity('test-integrity-token', 'challenge-value');
    resetAccessTokenCacheForTests();
    await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(mockCaptureMessage).not.toHaveBeenCalled();

    now.mockReturnValue(6_121_000);
    countAdmissionCondition('native_admission_missing');

    const appLines = metricLines('play_integrity_app_unrecognized');
    expect(appLines).toHaveLength(1);
    expect(appLines[0]).toMatchObject({ count: 1 });

    const deviceLines = metricLines('play_integrity_device_verdict_insufficient');
    expect(deviceLines).toHaveLength(1);
    expect(deviceLines[0]).toMatchObject({ count: 1 });

    expect(aggregateLines().filter(line => line.metric.startsWith('play_integrity'))).toHaveLength(
      2
    );
  });

  test('counts a verdict whose device-integrity array is absent or empty', async () => {
    // Empty deviceRecognitionVerdict array: refused before the label lookup.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'test-access-token' }),
    });
    mockFetch.mockResolvedValueOnce(verdictWithDeviceVerdicts([]));

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');
    expect(result).toEqual({
      ok: false,
      error: 'DEVICE_NOT_RECOGNIZED',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: true,
        deviceIntegrity: 'empty',
      },
    });
    expect(mockCaptureMessage).not.toHaveBeenCalled();

    now.mockReturnValue(6_061_000);
    countAdmissionCondition('native_admission_missing');
    const lines = metricLines('play_integrity_device_verdict_insufficient');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ count: 1 });
  });

  test('reports a certificate on a signer refusal as present, without the digest', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ access_token: 'test-access-token' }));
    const requestHash = createHash('sha256').update('challenge-value').digest('base64');
    mockFetch.mockResolvedValueOnce(
      Response.json({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            certificateSha256Digest: [OTHER_CERT_DIGEST],
            packageName: 'com.kilocode.kiloapp',
          },
          deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
        },
      })
    );

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({
      ok: false,
      error: 'CERT_DIGEST_MISMATCH',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: true,
        deviceIntegrity: 'meets_device_integrity',
      },
    });
    // The digest Google returned never leaves the verifier.
    expect(JSON.stringify(result)).not.toContain(OTHER_CERT_DIGEST);
  });

  test('reports an unevaluated app with no certificate that also failed device integrity', async () => {
    // The observed production shape: Google did not evaluate the app, so it
    // returned no digest and no device verdict at all.
    mockFetch.mockResolvedValueOnce(Response.json({ access_token: 'test-access-token' }));
    const requestHash = createHash('sha256').update('challenge-value').digest('base64');
    mockFetch.mockResolvedValueOnce(
      Response.json({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: { appRecognitionVerdict: 'UNEVALUATED' },
          deviceIntegrity: { deviceRecognitionVerdict: [] },
        },
      })
    );

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({
      ok: false,
      error: 'APP_NOT_RECOGNIZED',
      diagnostics: {
        appRecognition: 'unevaluated',
        certificatePresent: false,
        deviceIntegrity: 'empty',
      },
    });
  });

  test('classifies an unrecognized app version and a below-threshold device label', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ access_token: 'test-access-token' }));
    const requestHash = createHash('sha256').update('challenge-value').digest('base64');
    mockFetch.mockResolvedValueOnce(
      Response.json({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: {
            appRecognitionVerdict: 'UNRECOGNIZED_VERSION',
            certificateSha256Digest: [VALID_CERT_DIGEST],
            packageName: 'com.kilocode.kiloapp',
          },
          deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_VIRTUAL_INTEGRITY'] },
        },
      })
    );

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({
      ok: false,
      error: 'APP_NOT_RECOGNIZED',
      diagnostics: {
        appRecognition: 'unrecognized_version',
        certificatePresent: true,
        deviceIntegrity: 'other_integrity_label',
      },
    });
  });

  test('marks an unknown device label as outside the known buckets', async () => {
    mockFetch.mockResolvedValueOnce(Response.json({ access_token: 'test-access-token' }));
    const requestHash = createHash('sha256').update('challenge-value').digest('base64');
    mockFetch.mockResolvedValueOnce(
      Response.json({
        tokenPayloadExternal: {
          requestDetails: {
            requestPackageName: 'com.kilocode.kiloapp',
            requestHash,
            timestampMillis: freshTimestamp(),
          },
          appIntegrity: {
            appRecognitionVerdict: 'PLAY_RECOGNIZED',
            certificateSha256Digest: [VALID_CERT_DIGEST],
            packageName: 'com.kilocode.kiloapp',
          },
          deviceIntegrity: { deviceRecognitionVerdict: ['SOME_FUTURE_LABEL'] },
        },
      })
    );

    const result = await verifyPlayIntegrity('test-integrity-token', 'challenge-value');

    expect(result).toEqual({
      ok: false,
      error: 'DEVICE_NOT_RECOGNIZED',
      diagnostics: {
        appRecognition: 'play_recognized',
        certificatePresent: true,
        deviceIntegrity: 'no_known_label',
      },
    });
    expect(JSON.stringify(result)).not.toContain('SOME_FUTURE_LABEL');
  });
});

/**
 * Verdict payload with a mutable appRecognitionVerdict, so tests can drive the
 * app-recognition refusal branch without duplicating the full body.
 */
function verdictWithAppVerdict(appRecognitionVerdict: string) {
  return {
    ok: true,
    json: async () => ({
      tokenPayloadExternal: {
        requestDetails: {
          requestPackageName: 'com.kilocode.kiloapp',
          requestHash: createHash('sha256').update('challenge-value', 'utf8').digest('base64'),
          timestampMillis: freshTimestamp(),
        },
        appIntegrity: {
          appRecognitionVerdict,
          certificateSha256Digest: [VALID_CERT_DIGEST],
          packageName: 'com.kilocode.kiloapp',
        },
        deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
      },
    }),
  };
}

/**
 * Verdict payload with mutable deviceRecognitionVerdicts, so tests can drive
 * the device-refusal branch without duplicating the full body.
 */
function verdictWithDeviceVerdicts(deviceRecognitionVerdict: string[]) {
  return {
    ok: true,
    json: async () => ({
      tokenPayloadExternal: {
        requestDetails: {
          requestPackageName: 'com.kilocode.kiloapp',
          requestHash: createHash('sha256').update('challenge-value', 'utf8').digest('base64'),
          timestampMillis: freshTimestamp(),
        },
        appIntegrity: {
          appRecognitionVerdict: 'PLAY_RECOGNIZED',
          certificateSha256Digest: [VALID_CERT_DIGEST],
          packageName: 'com.kilocode.kiloapp',
        },
        deviceIntegrity: { deviceRecognitionVerdict },
      },
    }),
  };
}

// ── Access token cache and request timeouts ──────────────────────────────

describe('verifyPlayIntegrity access token cache', () => {
  const originalFetch = global.fetch;
  const mockFetch = jest.fn();

  beforeAll(() => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = JSON.stringify({
      type: GCP_ACCOUNT_TYPE,
      client_email: 'cache-test@example.iam.gserviceaccount.com',
      private_key_id: testHexId(0xbb),
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      token_uri: 'https://oauth2.googleapis.com/token',
    });
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  beforeEach(() => {
    mockFetch.mockReset();
    resetAccessTokenCacheForTests();
  });

  const validVerdict = (hash: string) => ({
    ok: true,
    json: async () => ({
      tokenPayloadExternal: {
        requestDetails: {
          requestPackageName: 'com.kilocode.kiloapp',
          requestHash: hash,
          timestampMillis: freshTimestamp(),
        },
        appIntegrity: {
          appRecognitionVerdict: 'PLAY_RECOGNIZED',
          certificateSha256Digest: [VALID_CERT_DIGEST],
          packageName: 'com.kilocode.kiloapp',
        },
        deviceIntegrity: { deviceRecognitionVerdict: ['MEETS_DEVICE_INTEGRITY'] },
      },
    }),
  });

  test('reuses the cached token so a second verification makes no token call', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'token-one', expires_in: 3600 }),
    });
    const hash1 = createHash('sha256').update('challenge-1', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hash1));

    const first = await verifyPlayIntegrity('integrity-1', 'challenge-1');
    expect(first).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const hash2 = createHash('sha256').update('challenge-2', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hash2));

    const second = await verifyPlayIntegrity('integrity-2', 'challenge-2');
    expect(second).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
    // Only the decode call ran again; the token call hit the cache.
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(mockFetch).toHaveBeenLastCalledWith(
      'https://playintegrity.googleapis.com/v1/com.kilocode.kiloapp:decodeIntegrityToken',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer token-one' }),
      })
    );
  });

  test('refreshes once the cached token enters the expiry margin', async () => {
    // expires_in = 240 s keeps the token inside the 5-minute margin
    // immediately, so the next verification must mint a fresh token.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'token-one', expires_in: 240 }),
    });
    const hash1 = createHash('sha256').update('challenge-1', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hash1));
    await verifyPlayIntegrity('integrity-1', 'challenge-1');

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'token-two', expires_in: 3600 }),
    });
    const hash2 = createHash('sha256').update('challenge-2', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hash2));
    await verifyPlayIntegrity('integrity-2', 'challenge-2');

    const tokenCalls = mockFetch.mock.calls.filter(
      ([url]) => url === 'https://oauth2.googleapis.com/token'
    );
    expect(tokenCalls).toHaveLength(2);
    expect(mockFetch).toHaveBeenLastCalledWith(
      'https://playintegrity.googleapis.com/v1/com.kilocode.kiloapp:decodeIntegrityToken',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer token-two' }),
      })
    );
  });

  test('concurrent verifications share one token refresh', async () => {
    const { promise: tokenPromise, resolve: resolveToken } = Promise.withResolvers<unknown>();
    mockFetch.mockImplementationOnce(() => tokenPromise);
    const hash = createHash('sha256').update('challenge-1', 'utf8').digest('base64');

    const first = verifyPlayIntegrity('integrity-1', 'challenge-1');
    const second = verifyPlayIntegrity('integrity-2', 'challenge-1');

    resolveToken({
      ok: true,
      json: async () => ({ access_token: 'shared-token', expires_in: 3600 }),
    });
    mockFetch.mockResolvedValue(validVerdict(hash));

    await Promise.all([first, second]);
    const tokenCalls = mockFetch.mock.calls.filter(
      ([url]) => url === 'https://oauth2.googleapis.com/token'
    );
    expect(tokenCalls).toHaveLength(1);
  });

  test('both Google calls carry the 10s abort timeout signal', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    try {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'token-one', expires_in: 3600 }),
      });
      const hash = createHash('sha256').update('challenge-1', 'utf8').digest('base64');
      mockFetch.mockResolvedValueOnce(validVerdict(hash));

      await verifyPlayIntegrity('integrity-1', 'challenge-1');

      expect(timeoutSpy).toHaveBeenCalledTimes(2);
      for (const call of timeoutSpy.mock.calls) {
        expect(call[0]).toBe(10_000);
      }
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  test('a failed token refresh clears the cache so the next caller retries', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
    await expect(verifyPlayIntegrity('integrity-1', 'challenge-1')).rejects.toThrow(
      'Failed to obtain Play Integrity access token'
    );

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'token-after-failure', expires_in: 3600 }),
    });
    const hash = createHash('sha256').update('challenge-1', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hash));

    const result = await verifyPlayIntegrity('integrity-1', 'challenge-1');
    expect(result).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
  });

  test('a credential the decode endpoint refuses is dropped, so the next admission mints a new token', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'token-one', expires_in: 3600 }),
    });
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });

    await expect(verifyPlayIntegrity('integrity-1', 'challenge-1')).rejects.toThrow(
      'Play Integrity API returned 401'
    );

    // A 401 is a credential refusal, so the next admission must not replay the
    // rejected token: it mints a new one instead.
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'token-two', expires_in: 3600 }),
    });
    const hash = createHash('sha256').update('challenge-2', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hash));

    const second = await verifyPlayIntegrity('integrity-2', 'challenge-2');
    expect(second).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
    expect(mockFetch).toHaveBeenLastCalledWith(
      'https://playintegrity.googleapis.com/v1/com.kilocode.kiloapp:decodeIntegrityToken',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer token-two' }),
      })
    );

    const tokenCalls = mockFetch.mock.calls.filter(
      ([url]) => url === 'https://oauth2.googleapis.com/token'
    );
    expect(tokenCalls).toHaveLength(2);
  });

  test('a credential the decode endpoint forbids is dropped, so the next admission mints a new token', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'token-one', expires_in: 3600 }),
    });
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403 });

    await expect(verifyPlayIntegrity('integrity-1', 'challenge-1')).rejects.toThrow(
      'Play Integrity API returned 403'
    );

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'token-two', expires_in: 3600 }),
    });
    const hash = createHash('sha256').update('challenge-2', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hash));

    const second = await verifyPlayIntegrity('integrity-2', 'challenge-2');
    expect(second).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
    expect(mockFetch).toHaveBeenLastCalledWith(
      'https://playintegrity.googleapis.com/v1/com.kilocode.kiloapp:decodeIntegrityToken',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer token-two' }),
      })
    );

    const tokenCalls = mockFetch.mock.calls.filter(
      ([url]) => url === 'https://oauth2.googleapis.com/token'
    );
    expect(tokenCalls).toHaveLength(2);
  });

  test('a decode answer that is not a credential refusal keeps the cached token', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'token-one', expires_in: 3600 }),
    });
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });

    await expect(verifyPlayIntegrity('integrity-1', 'challenge-1')).rejects.toThrow(
      'Play Integrity API returned 500'
    );

    // A 500 is a provider condition, not a refused credential, so the cached
    // token stays usable.
    const hash = createHash('sha256').update('challenge-2', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hash));

    const second = await verifyPlayIntegrity('integrity-2', 'challenge-2');
    expect(second).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
    expect(mockFetch).toHaveBeenLastCalledWith(
      'https://playintegrity.googleapis.com/v1/com.kilocode.kiloapp:decodeIntegrityToken',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer token-one' }),
      })
    );

    const tokenCalls = mockFetch.mock.calls.filter(
      ([url]) => url === 'https://oauth2.googleapis.com/token'
    );
    expect(tokenCalls).toHaveLength(1);
  });

  test('a decode 401 does not evict a token a concurrent refresh already replaced', async () => {
    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 32; i += 1) {
        await Promise.resolve();
      }
    };

    // Token 1 is minted with expires_in 240, inside the 5-minute margin, so its
    // cached refreshAt is already in the past and the next admission refreshes.
    const token1 = Promise.withResolvers<unknown>();
    mockFetch.mockImplementationOnce(() => token1.promise);

    // Admission A starts and takes token 1; hold its decode call unresolved.
    const admissionA = verifyPlayIntegrity('integrity-1', 'challenge-1');
    await flushMicrotasks();

    const decodeA = Promise.withResolvers<unknown>();
    mockFetch.mockImplementationOnce(() => decodeA.promise);

    token1.resolve({
      ok: true,
      json: async () => ({ access_token: 'token-1', expires_in: 240 }),
    });
    // A now hangs on the held decode while still owning token 1.
    await flushMicrotasks();

    // Admission B starts while A's decode is pending: the margin-passed token 1
    // forces B to mint token 2 and replace the cache entry.
    const token2 = Promise.withResolvers<unknown>();
    mockFetch.mockImplementationOnce(() => token2.promise);
    const admissionB = verifyPlayIntegrity('integrity-2', 'challenge-2');
    const hashB = createHash('sha256').update('challenge-2', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hashB));

    token2.resolve({
      ok: true,
      json: async () => ({ access_token: 'token-2', expires_in: 3600 }),
    });
    await flushMicrotasks();
    expect(await admissionB).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });

    // A's decode finally resolves 401. The cache now holds token 2, so the
    // rejected-token eviction must be a no-op and token 2 must survive.
    decodeA.resolve({ ok: false, status: 401 });
    await expect(admissionA).rejects.toThrow('Play Integrity API returned 401');

    // Admission C must reuse token 2 with no new token call.
    const hashC = createHash('sha256').update('challenge-3', 'utf8').digest('base64');
    mockFetch.mockResolvedValueOnce(validVerdict(hashC));
    const admissionC = await verifyPlayIntegrity('integrity-3', 'challenge-3');
    expect(admissionC).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });

    // The token endpoint was POSTed exactly twice: token 1, then token 2.
    const tokenCalls = mockFetch.mock.calls.filter(
      ([url]) => url === 'https://oauth2.googleapis.com/token'
    );
    expect(tokenCalls).toHaveLength(2);

    const decodeCalls = mockFetch.mock.calls.filter(
      ([url]) =>
        url === 'https://playintegrity.googleapis.com/v1/com.kilocode.kiloapp:decodeIntegrityToken'
    );
    expect(decodeCalls).toHaveLength(3);
    expect(decodeCalls[decodeCalls.length - 1][1]).toEqual(
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer token-2' }),
      })
    );
  });

  test('a rotated credential string takes effect on the next verification', async () => {
    const originalKey = mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY;
    const rotatedEmail = 'rotated@example.iam.gserviceaccount.com';
    try {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'token-one', expires_in: 3600 }),
      });
      const hash1 = createHash('sha256').update('challenge-1', 'utf8').digest('base64');
      mockFetch.mockResolvedValueOnce(validVerdict(hash1));

      const first = await verifyPlayIntegrity('integrity-1', 'challenge-1');
      expect(first).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });

      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = JSON.stringify({
        type: GCP_ACCOUNT_TYPE,
        client_email: rotatedEmail,
        private_key_id: testHexId(0xcc),
        private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
        token_uri: 'https://oauth2.googleapis.com/token',
      });

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'token-two', expires_in: 3600 }),
      });
      const hash2 = createHash('sha256').update('challenge-2', 'utf8').digest('base64');
      mockFetch.mockResolvedValueOnce(validVerdict(hash2));

      const second = await verifyPlayIntegrity('integrity-2', 'challenge-2');
      expect(second).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });

      const tokenCalls = mockFetch.mock.calls.filter(
        ([url]) => url === 'https://oauth2.googleapis.com/token'
      );
      expect(tokenCalls).toHaveLength(2);
      // The new raw string is a cache miss, so the second token request is the
      // rotated identity's, not a replay of the first document's.
      const body = tokenCalls[1][1].body as URLSearchParams;
      const assertion = String(body.get('assertion'));
      const claimSet = JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url').toString()) as {
        iss?: string;
      };
      expect(claimSet.iss).toBe(rotatedEmail);
    } finally {
      mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = originalKey;
    }
  });

  test('a malformed credential is not cached, so a later valid credential works', async () => {
    const originalKey = mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY;
    try {
      mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = '{not json';
      mockCaptureMessage.mockClear();

      await expect(verifyPlayIntegrity('integrity-1', 'challenge-1')).rejects.toThrow(
        'Failed to obtain Play Integrity access token'
      );
      expect(mockCaptureMessage).toHaveBeenCalledWith('google_play_integrity_auth_failure');

      await expect(verifyPlayIntegrity('integrity-1', 'challenge-1')).rejects.toThrow(
        'Failed to obtain Play Integrity access token'
      );

      mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = originalKey;
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: 'token-after-malformed', expires_in: 3600 }),
      });
      const hash = createHash('sha256').update('challenge-1', 'utf8').digest('base64');
      mockFetch.mockResolvedValueOnce(validVerdict(hash));

      const result = await verifyPlayIntegrity('integrity-1', 'challenge-1');
      expect(result).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
    } finally {
      mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = originalKey;
    }
  });

  test('falls back to the canonical token endpoint when token_uri is omitted', async () => {
    const originalKey = mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY;
    try {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const minted = 'fallback-value';
      mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = JSON.stringify({
        type: GCP_ACCOUNT_TYPE,
        client_email: 'fallback@example.iam.gserviceaccount.com',
        private_key_id: testHexId(0xdd),
        private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      });
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ access_token: minted, expires_in: 3600 }),
      });
      const hash = createHash('sha256').update('challenge-fallback', 'utf8').digest('base64');
      mockFetch.mockResolvedValueOnce(validVerdict(hash));

      const result = await verifyPlayIntegrity('integrity-fallback', 'challenge-fallback');
      expect(result).toEqual({ ok: true, packageName: 'com.kilocode.kiloapp' });
      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        new URL('/token', 'https://oauth2.googleapis.com').href,
        expect.objectContaining({ method: 'POST' })
      );
    } finally {
      mockConfig.GOOGLE_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY = originalKey;
    }
  });
});
