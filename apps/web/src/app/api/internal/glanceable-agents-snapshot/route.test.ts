import { NextRequest } from 'next/server';
import { TRPCError } from '@trpc/server';
import {
  buildHomeWidgetData,
  buildHomeWidgetPresentation,
  homeWidgetRefreshAt,
} from '@kilocode/app-shared/home-widget';

import { buildGlanceableDeliveryForUser } from '@/lib/glanceable-agents-snapshot-server';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import { ActiveSessionsReadError } from '@/lib/active-sessions-read-error';

jest.mock('@/lib/glanceable-agents-snapshot-server', () => ({
  buildGlanceableDeliveryForUser: jest.fn(),
}));
jest.mock('@kilocode/web-shared/routers/organizations/utils', () => ({
  ensureMemberOrganizationAccess: jest.fn(),
}));

import { POST } from './route';

const mockedAccess = jest.mocked(ensureMemberOrganizationAccess);
const mockedBuild = jest.mocked(buildGlanceableDeliveryForUser);

function request(): NextRequest {
  return new NextRequest('https://app.example.test/api/internal/glanceable-agents-snapshot', {
    method: 'POST',
    headers: { 'x-internal-secret': 'glanceable-snapshot-secret' },
    body: JSON.stringify({ userId: 'oauth/user-1', organizationId: 'org-1' }),
  });
}

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'glanceable-snapshot-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

describe('POST /api/internal/glanceable-agents-snapshot', () => {
  beforeEach(() => {
    mockedAccess.mockReset();
    mockedBuild.mockReset();
    jest.spyOn(console, 'info').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('publishes a complete snapshot and counts it once', async () => {
    const now = Date.now();
    const data = buildHomeWidgetData({
      sessions: [],
      userId: 'user-1',
      organizationId: 'org-1',
      now,
    });
    mockedBuild.mockResolvedValue({
      response: {
        ...data,
        home: buildHomeWidgetPresentation(data, now),
        refreshAt: homeWidgetRefreshAt(data, now),
      },
      liveActivitySnapshot: data.snapshot,
      sessionCards: [],
    });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ...data.snapshot,
      homeWidgetDetails: data.details,
      liveActivitySnapshot: data.snapshot,
      sessionCards: [],
    });
    expect(console.info).toHaveBeenCalledTimes(1);
    expect(console.info).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        reason: 'complete',
        stage: 'snapshot',
        status: 200,
      })
    );
  });

  it.each(['operation', 'fetch_headers', 'response_body'] as const)(
    'counts %s deadlines once and returns no snapshot',
    async stage => {
      mockedBuild.mockRejectedValue(
        new ActiveSessionsReadError({ reason: 'read_deadline', stage })
      );
      const response = await POST(request());
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'Snapshot temporarily unavailable' });
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith(
        JSON.stringify({
          event: 'glanceable_agents_snapshot_outcome',
          reason: 'read_deadline',
          stage,
          status: 503,
        })
      );
      expect(console.error).not.toHaveBeenCalled();
    }
  );

  it.each([401, 403, 503])(
    'does not treat upstream status %i as lost scope or a deadline',
    async upstreamStatus => {
      const failure = {
        reason: 'upstream_non_ok',
        stage: 'fetch_headers',
        upstreamStatus,
        refusalId: crypto.randomUUID(),
      } as const;
      const error = new ActiveSessionsReadError(failure);
      mockedBuild.mockRejectedValue(error);
      await expect(POST(request())).rejects.toBe(error);
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(
        JSON.stringify({ event: 'glanceable_agents_snapshot_outcome', ...failure, status: 500 })
      );
    }
  );

  it('retains framework error capture for unexpected build failures', async () => {
    const error = new Error('unexpected build failure');
    mockedBuild.mockRejectedValue(error);
    await expect(POST(request())).rejects.toBe(error);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'glanceable_agents_snapshot_outcome',
        reason: 'unexpected_failure',
        stage: 'snapshot',
        status: 500,
      })
    );
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'answers 403 for a %s access denial',
    async code => {
      mockedAccess.mockRejectedValue(new TRPCError({ code }));
      const response = await POST(request());
      expect(response.status).toBe(403);
      expect(mockedBuild).not.toHaveBeenCalled();
    }
  );

  it('answers 500 when the access check itself fails', async () => {
    // The worker ends every session card on a 403, so a database failure must
    // not look like a lost scope.
    mockedAccess.mockRejectedValue(new Error('connection reset'));
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(mockedBuild).not.toHaveBeenCalled();
  });
});
