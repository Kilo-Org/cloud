import {
  UTS_ENDPOINTS,
  UTS_GRANTS_LIVE_PATH,
  UTS_GRANTS_LIVE_SCOPE,
  UTS_INTERNAL_AUDIENCE,
} from '@kilocode/uts-contracts';
import { utsGrantLiveness } from './grant-liveness';

const mockStsServiceToken = jest.fn();
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: (...args: unknown[]) => mockStsServiceToken(...args),
  stsServiceTokenFrom: jest.fn(),
}));

const PAIR = { user_id: 'user-a', sid: '0b0e7c1e-4a5c-4f43-9a51-5b3c8f6f0a11' };

type Deployment = {
  NODE_ENV: NodeJS.ProcessEnv['NODE_ENV'];
  VERCEL?: '1';
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
};

function deployAs(deployment: Deployment) {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL: undefined,
    VERCEL_ENV: undefined,
    VERCEL_TARGET_ENV: undefined,
    ...deployment,
  });
}

afterEach(() => {
  mockStsServiceToken.mockReset();
  jest.restoreAllMocks();
});

describe('UTS grant liveness on the web app', () => {
  test.each<[string, Deployment]>([
    [
      'staging',
      { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' },
    ],
    ['development', { NODE_ENV: 'development' }],
    [
      'an unknown deployment',
      { NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' },
    ],
  ])('gives no answer in %s, without minting or fetching', async (_label, deployment) => {
    deployAs(deployment);
    const fetchSpy = jest.spyOn(globalThis, 'fetch');

    await expect(utsGrantLiveness([PAIR], new AbortController().signal)).resolves.toBeNull();

    expect(mockStsServiceToken).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('asks the production UTS with a production token in production', async () => {
    deployAs({
      NODE_ENV: 'production',
      VERCEL: '1',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    mockStsServiceToken.mockResolvedValue('minted.uts.token');
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ live: [] }));

    // A complete answer naming nothing live: the takeover may proceed.
    await expect(utsGrantLiveness([PAIR], new AbortController().signal)).resolves.toEqual(
      new Set()
    );

    expect(mockStsServiceToken).toHaveBeenCalledWith('production', {
      audience: UTS_INTERNAL_AUDIENCE,
      scope: UTS_GRANTS_LIVE_SCOPE,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      new URL(`${UTS_ENDPOINTS.production.issuer}${UTS_GRANTS_LIVE_PATH}`),
      expect.objectContaining({ method: 'POST' })
    );
  });
});
