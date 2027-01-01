jest.mock('cloudflare:workers', () => ({ DurableObject: class {} }), {
  virtual: true,
});

jest.mock('./util/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const tracker = {
  trackAttribution: jest.fn(),
  getLinesAddedByHash: jest.fn(),
  getAttributionEvents: jest.fn(),
  getDebugData: jest.fn(),
  deleteAttribution: jest.fn(),
};
jest.mock('./dos/AttributionTracker.do', () => ({
  AttributionTrackerDO: class {},
  attributionTrackerKey: () => 'do-key',
  getAttributionTrackerDO: () => tracker,
}));

let identityError: unknown;
jest.mock('./util/auth', () => ({
  authMiddleware: async (
    c: { set: (key: string, value: string) => void },
    next: () => Promise<void>
  ) => {
    c.set('user_id', 'user-1');
    c.set('organization_id', 'org-1');
    c.set('token', 'token');
    c.set('organization_role', 'owner');
    return next();
  },
  identityMiddleware: async (_c: unknown, next: () => Promise<void>) => {
    if (identityError !== undefined) throw identityError;
    return next();
  },
  selectUtsUserRoute: () => async (_c: unknown, next: () => Promise<void>) => next(),
  attributionProtectedResourceMetadata: async () => null,
}));
jest.mock('./util/admin-auth', () => ({
  adminAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
}));

import type { HonoContext } from './ai-attribution.worker';
import { logger } from './util/logger';

type LogFields = {
  operation: string;
  statusCode: number;
  errorClass: string;
  errorCode: string;
  error: string;
  stack?: string;
  route?: string;
  method?: string;
};

const validPayload = () => ({
  project_id: 'project-1',
  branch: 'main',
  file_path: 'src/index.ts',
  status: 'accepted' as const,
  task_id: null,
  lines_added: [{ line_number: 1, line_hash: 'a'.repeat(40) }],
  lines_removed: [],
});

const env = () =>
  ({
    ENVIRONMENT: 'development',
    ATTRIBUTION_TRACK_ORG_RATE_LIMITER: { limit: jest.fn(async () => ({ success: true })) },
    ATTRIBUTION_TRACK_USER_RATE_LIMITER: { limit: jest.fn(async () => ({ success: true })) },
  }) as unknown as HonoContext['Bindings'];

async function loadApp() {
  const { default: app } = await import('./ai-attribution.worker');
  return app;
}

const warnMock = logger.warn as jest.Mock;
const errorMock = logger.error as jest.Mock;

function lastLog(mock: jest.Mock): { message: string; fields: LogFields } {
  const call = mock.mock.calls.at(-1);
  expect(call).toBeDefined();
  return { message: call?.[0] as string, fields: call?.[1] as LogFields };
}

const credential = ['token', 'redacted-value'].join('=');

beforeEach(() => {
  identityError = undefined;
  warnMock.mockClear();
  errorMock.mockClear();
  for (const fn of Object.values(tracker)) fn.mockReset();
});

describe('attribution worker structured error logging', () => {
  it('logs a bounded structured warning when reading the track body fails', async () => {
    const app = await loadApp();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new TypeError(`stream ended early ${credential}`));
      },
    });

    const response = await app.request(
      '/attributions/track',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: stream as unknown as BodyInit,
        duplex: 'half',
      } as RequestInit,
      env()
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      success: false,
      error: 'Invalid request payload',
    });
    expect(tracker.trackAttribution).not.toHaveBeenCalled();
    const { message, fields } = lastLog(warnMock);
    expect(message).toBe('Attribution tracking request ended before completion');
    expect(fields).toMatchObject({
      operation: 'read_track_body',
      statusCode: 400,
      errorClass: 'TypeError',
      errorCode: 'UnknownErrorCode',
      organization_id: 'org-1',
    });
    expect(fields.error).toContain('stream ended early');
    expect(JSON.stringify(warnMock.mock.calls)).not.toContain('redacted-value');
  });

  it('logs structured fields and no console dump when tracking attribution fails', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    const app = await loadApp();
    tracker.trackAttribution.mockRejectedValueOnce(
      Object.assign(new Error(`database busy ${credential}`), { code: 'SQLITE_BUSY' })
    );

    try {
      const response = await app.request(
        '/attributions/track',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(validPayload()),
        },
        env()
      );

      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        success: false,
        error: 'Failed to track attribution',
      });
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }

    const { message, fields } = lastLog(errorMock);
    expect(message).toBe('Failed to track attribution');
    expect(fields).toMatchObject({
      operation: 'track_attribution',
      statusCode: 500,
      errorClass: 'Error',
      errorCode: 'SQLITE_BUSY',
      organization_id: 'org-1',
      project_id: 'project-1',
      branch: 'main',
      file_path: 'src/index.ts',
    });
    expect(fields.error).toContain('database busy');
    expect(fields.stack).toBeDefined();
    expect(JSON.stringify(errorMock.mock.calls)).not.toContain('redacted-value');
  });

  it.each([
    [
      'get_attributions',
      '/admin/attributions?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts',
      'GET',
      'getLinesAddedByHash',
      'Failed to get attributions',
    ],
    [
      'get_attribution_events',
      '/admin/attribution-events?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts',
      'GET',
      'getAttributionEvents',
      'Failed to get attribution events',
    ],
    [
      'get_debug_data',
      '/admin/debug-data?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts',
      'GET',
      'getDebugData',
      'Failed to get debug data',
    ],
    [
      'delete_attribution',
      '/admin/attribution/42?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts',
      'DELETE',
      'deleteAttribution',
      'Failed to delete attribution',
    ],
  ] as const)(
    'logs structured fields for admin %s failures',
    async (operation, path, method, trackerMethod, failureMessage) => {
      const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
      const app = await loadApp();
      const rejected = Object.assign(new Error(`admin failure ${credential}`), {
        code: 'SensitiveCustomCode',
      });
      tracker[trackerMethod].mockRejectedValueOnce(rejected);

      try {
        const response = await app.request(path, { method }, env());

        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ success: false, error: failureMessage });
        expect(consoleError).not.toHaveBeenCalled();
      } finally {
        consoleError.mockRestore();
      }

      const { message, fields } = lastLog(errorMock);
      expect(message).toBe(failureMessage);
      expect(fields).toMatchObject({
        operation,
        statusCode: 500,
        errorClass: 'Error',
        errorCode: 'UnknownErrorCode',
        organization_id: 'org-1',
        project_id: 'project-1',
        file_path: 'src/index.ts',
      });
      expect(JSON.stringify(errorMock.mock.calls)).not.toContain('redacted-value');
      expect(JSON.stringify(errorMock.mock.calls)).not.toContain('SensitiveCustomCode');
    }
  );

  it('classifies Durable Object platform failures into bounded error codes', async () => {
    const app = await loadApp();
    tracker.getLinesAddedByHash.mockRejectedValueOnce(
      new Error('Durable Object is overloaded. Too many requests queued.')
    );

    const response = await app.request(
      '/admin/attributions?organization_id=org-1&project_id=project-1&file_path=src%2Findex.ts',
      {},
      env()
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      success: false,
      error: 'Failed to get attributions',
    });
    const { fields } = lastLog(errorMock);
    expect(fields).toMatchObject({
      operation: 'get_attributions',
      statusCode: 500,
      errorClass: 'Error',
      errorCode: 'overloaded_queued_requests',
    });
  });

  it('logs bounded route, method and classification for unhandled errors', async () => {
    const app = await loadApp();
    identityError = new TypeError(`middleware failed ${credential}`);

    const response = await app.request(
      '/attributions/whoami',
      { method: 'GET', headers: { authorization: `Bearer ${credential}` } },
      env()
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      success: false,
      error: 'Internal server error',
    });
    const { message, fields } = lastLog(errorMock);
    expect(message).toBe('Unhandled error');
    expect(fields).toMatchObject({
      operation: 'unhandled_error',
      statusCode: 500,
      errorClass: 'TypeError',
      errorCode: 'UnknownErrorCode',
      route: '/attributions/whoami',
      method: 'GET',
    });
    expect(fields.error).toContain('middleware failed');
    expect(fields.stack).toBeDefined();
    expect(JSON.stringify(errorMock.mock.calls)).not.toContain('redacted-value');
  });

  it('bounds custom Error names and codes without leaking them', async () => {
    const app = await loadApp();
    identityError = Object.assign(new Error(`custom failure ${credential}`), {
      name: 'SensitiveCustomError',
      code: 'SensitiveCustomCode',
    });

    const response = await app.request('/attributions/whoami', {}, env());

    expect(response.status).toBe(500);
    const { fields } = lastLog(errorMock);
    expect(fields).toMatchObject({
      operation: 'unhandled_error',
      statusCode: 500,
      errorClass: 'UnknownError',
      errorCode: 'UnknownErrorCode',
      route: '/attributions/whoami',
      method: 'GET',
    });
    expect(fields.errorClass).not.toBe('SensitiveCustomError');
    expect(fields.errorCode).not.toBe('SensitiveCustomCode');
    expect(fields.error).not.toContain('redacted-value');
  });

  it('uses fixed fallbacks for non-Error thrown values', async () => {
    const app = await loadApp();
    tracker.trackAttribution.mockRejectedValueOnce({
      name: 'SensitiveThrownObject',
      code: 'SensitiveCustomCode',
      message: `thrown ${credential}`,
    });

    const response = await app.request(
      '/attributions/track',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validPayload()),
      },
      env()
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      success: false,
      error: 'Failed to track attribution',
    });
    const { fields } = lastLog(errorMock);
    expect(fields).toMatchObject({
      operation: 'track_attribution',
      statusCode: 500,
      errorClass: 'UnknownError',
      errorCode: 'UnknownErrorCode',
    });
    expect(JSON.stringify(errorMock.mock.calls)).not.toContain('SensitiveThrownObject');
    expect(JSON.stringify(errorMock.mock.calls)).not.toContain('SensitiveCustomCode');
    expect(JSON.stringify(errorMock.mock.calls)).not.toContain('redacted-value');
  });

  it('uses a fixed fallback for unrecognized HTTP methods', async () => {
    const app = await loadApp();
    identityError = new Error(`middleware failed ${credential}`);

    const response = await app.request('/attributions/whoami', { method: 'BREW' }, env());

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      success: false,
      error: 'Internal server error',
    });
    const { fields } = lastLog(errorMock);
    expect(fields).toMatchObject({
      operation: 'unhandled_error',
      statusCode: 500,
      errorClass: 'Error',
      errorCode: 'UnknownErrorCode',
      method: 'OTHER',
    });
  });
});
