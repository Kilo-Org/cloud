import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { drainPendingReadProxyRevocations } from '@/lib/internal-read-proxy/revocation-outbox';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => jest.fn()),
}));
jest.mock('@/lib/internal-read-proxy/revocation-outbox', () => ({
  drainPendingReadProxyRevocations: jest.fn(),
}));

const summary = {
  attempted: 1,
  delivered: 0,
  failed: 1,
  stalled: 0,
  purged: 3,
  selectMs: 1,
  deliverMs: 1,
  totalMs: 2,
};

function request(authorization?: string) {
  return new Request('http://localhost/api/cron/drain-read-proxy-revocations', {
    headers: authorization ? { authorization } : {},
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(readServerSecret).mockResolvedValue('fixture-secret');
  jest.mocked(drainPendingReadProxyRevocations).mockResolvedValue(summary);
  jest.mocked(sentryLogger).mockReturnValue(jest.fn());
});

test.each([undefined, 'Token fixture', 'Bearer', 'Bearer '])(
  'refuses absent/malformed authorization (%s) before any secret read, quietly',
  async authorization => {
    const response = await GET(request(authorization));
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(await response.json()).toEqual({ error: 'Unauthorized' });
    expect(readServerSecret).not.toHaveBeenCalled();
    expect(drainPendingReadProxyRevocations).not.toHaveBeenCalled();
    expect(sentryLogger).not.toHaveBeenCalled();
  }
);

test('a well-formed but wrong bearer is a quiet 401 with no Sentry warning spam', async () => {
  const response = await GET(request('Bearer wrong-secret'));
  expect(response.status).toBe(401);
  expect(response.headers.get('WWW-Authenticate')).toBe('Bearer');
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(response.headers.get('Content-Type')).toContain('application/json');
  expect(await response.json()).toEqual({ error: 'Unauthorized' });
  expect(readServerSecret).toHaveBeenCalledTimes(1);
  expect(drainPendingReadProxyRevocations).not.toHaveBeenCalled();
  expect(sentryLogger).not.toHaveBeenCalled();
});

test('an authorized drain failure keeps its error alert', async () => {
  const response = await GET(request('Bearer fixture-secret'));
  expect(response.status).toBe(500);
  expect(sentryLogger).toHaveBeenCalledWith('cron', 'error');
  expect(await response.json()).toMatchObject({
    success: false,
    summary: { purged: 3 },
  });
});

test('forwards the purged count on a clean drain response', async () => {
  jest.mocked(drainPendingReadProxyRevocations).mockResolvedValue({
    ...summary,
    attempted: 0,
    failed: 0,
    purged: 12,
  });
  const response = await GET(request('Bearer fixture-secret'));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    success: true,
    summary: { purged: 12 },
  });
});
