import { captureMessage } from '@sentry/nextjs';
import { verifyEmail } from '@kilocode/web-shared/lib/email-neverbounce';

jest.mock('@sentry/nextjs', () => ({
  captureMessage: jest.fn(),
}));

const mockCaptureMessage = captureMessage as jest.MockedFunction<typeof captureMessage>;

// Read per call, so each test sets the environment value it needs.
function setApiKey(value: string | undefined): void {
  if (value === undefined) delete process.env.NEVERBOUNCE_API_KEY;
  else process.env.NEVERBOUNCE_API_KEY = value;
}

const mockFetch = jest.fn();
global.fetch = mockFetch;

function mockNeverBounceResponse(result: string, status = 'success') {
  mockFetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      status,
      result,
      flags: ['has_dns', 'has_dns_mx'],
      suggested_correction: '',
      execution_time: 100,
    }),
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  setApiKey('test-api-key');
});

describe('verifyEmail', () => {
  it('returns true when API key is not configured', async () => {
    setApiKey(undefined);
    expect(await verifyEmail('test@example.com')).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('skips NeverBounce and returns true for icloud.com emails', async () => {
    expect(await verifyEmail('user@icloud.com')).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('skips NeverBounce and returns true for me.com emails', async () => {
    expect(await verifyEmail('user@me.com')).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('skips NeverBounce for bypass domains regardless of case', async () => {
    expect(await verifyEmail('user@ICLOUD.COM')).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not skip NeverBounce for non-bypass domains', async () => {
    mockNeverBounceResponse('valid');
    expect(await verifyEmail('user@gmail.com')).toBe(true);
    expect(mockFetch).toHaveBeenCalled();
  });

  it('returns true for valid emails', async () => {
    mockNeverBounceResponse('valid');
    expect(await verifyEmail('good@example.com')).toBe(true);
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });

  it('returns false for invalid emails and reports to Sentry', async () => {
    mockNeverBounceResponse('invalid');
    expect(await verifyEmail('bad@example.com')).toBe(false);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Blocked email send to invalid address',
      expect.objectContaining({
        level: 'info',
        tags: { source: 'neverbounce', result: 'invalid' },
      })
    );
  });

  it('returns false for disposable emails', async () => {
    mockNeverBounceResponse('disposable');
    expect(await verifyEmail('temp@mailinator.com')).toBe(false);
  });

  it('returns true for catchall emails', async () => {
    mockNeverBounceResponse('catchall');
    expect(await verifyEmail('anyone@catchall.com')).toBe(true);
  });

  it('returns true for unknown emails', async () => {
    mockNeverBounceResponse('unknown');
    expect(await verifyEmail('mystery@example.com')).toBe(true);
  });

  it('returns true on HTTP error (fail-open)', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 500 });
    expect(await verifyEmail('test@example.com')).toBe(true);
  });

  it('returns true on network error (fail-open) and reports to Sentry', async () => {
    mockFetch.mockRejectedValue(new Error('fetch failed'));
    expect(await verifyEmail('test@example.com')).toBe(true);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'NeverBounce verification check failed',
      expect.objectContaining({ level: 'warning' })
    );
  });

  it('returns true on non-success API status and reports to Sentry', async () => {
    mockNeverBounceResponse('valid', 'auth_failure');
    expect(await verifyEmail('test@example.com')).toBe(true);
    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'NeverBounce API returned non-success status: auth_failure',
      expect.objectContaining({ level: 'warning' })
    );
  });

  it('passes email and API key as query parameters', async () => {
    mockNeverBounceResponse('valid');
    await verifyEmail('user@test.com');
    const calledUrl = new URL(mockFetch.mock.calls[0][0]);
    expect(calledUrl.origin + calledUrl.pathname).toBe(
      'https://api.neverbounce.com/v4.2/single/check'
    );
    expect(calledUrl.searchParams.get('key')).toBe('test-api-key');
    expect(calledUrl.searchParams.get('email')).toBe('user@test.com');
  });

  it('sets a 5-second timeout on the fetch call', async () => {
    mockNeverBounceResponse('valid');
    await verifyEmail('user@test.com');
    const fetchOptions = mockFetch.mock.calls[0][1];
    expect(fetchOptions.signal).toBeDefined();
  });

  it.each(['http_error', 'non_success', 'blocked', 'network_error'])(
    'preserves verification decisions without recipient diagnostics for %s',
    async failure => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const log = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        if (failure === 'http_error') mockFetch.mockResolvedValue({ ok: false, status: 500 });
        else if (failure === 'non_success') mockNeverBounceResponse('valid', 'auth_failure');
        else if (failure === 'blocked') mockNeverBounceResponse('invalid');
        else mockFetch.mockRejectedValue(new Error('private@example.test request failed'));

        expect(await verifyEmail('private@example.test', { suppressDiagnostics: true })).toBe(
          failure !== 'blocked'
        );
        expect(warn).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
        expect(mockCaptureMessage).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        log.mockRestore();
      }
    }
  );
});
