import { describe, expect, it } from 'bun:test';
import { KILO_ACTIVITY_MESSAGE_LIMIT } from '../kilo-api.js';
import { Kilo2HttpError, type Kilo2Api } from './kilo2-api.js';
import { ACTIVE_SESSION_LOOKUP_LIMIT, createKilo2Reads } from './kilo2-reads.js';

type RecordedRequest = { path: string; signal?: AbortSignal };

function createMockApi(raw: unknown, requests: RecordedRequest[]) {
  return {
    async request(path: string, options?: { signal?: AbortSignal }) {
      requests.push({ path, signal: options?.signal });
      return raw;
    },
    async data(path: string, options?: { signal?: AbortSignal }) {
      requests.push({ path, signal: options?.signal });
      return {
        id: 'ses_root',
        location: { directory: '/workspace' },
        time: { created: 1, updated: 2 },
      };
    },
  } as unknown as Kilo2Api;
}

describe('createKilo2Reads', () => {
  it('reads messages oldest first from the message page without fetching the session', async () => {
    const requests: RecordedRequest[] = [];
    const signal = new AbortController().signal;
    const api = createMockApi(
      {
        data: [
          { id: 'msg_c', type: 'assistant', time: { created: 3 } },
          { id: 'msg_b', type: 'assistant', time: { created: 2 } },
          { id: 'msg_a', type: 'user', time: { created: 1 } },
        ],
        cursor: { next: 'cursor-2' },
      },
      requests
    );

    const result = await createKilo2Reads(api, '/workspace').messages('ses_root', signal);

    expect(result.messages.map(message => message.id)).toEqual(['msg_a', 'msg_b', 'msg_c']);
    expect(result.olderCursor).toBe('cursor-2');
    expect(requests).toEqual([
      {
        path: `/api/session/ses_root/message?limit=${KILO_ACTIVITY_MESSAGE_LIMIT}&order=desc`,
        signal,
      },
    ]);
  });

  it('projects recent activity with only the message page request', async () => {
    const requests: RecordedRequest[] = [];
    const api = createMockApi(
      {
        data: [{ id: 'msg_answer', type: 'assistant', time: { created: 2 }, text: 'hello' }],
        cursor: {},
      },
      requests
    );
    const signal = new AbortController().signal;

    const activity = await createKilo2Reads(api, '/workspace').reads.getRecentActivity(
      'ses_root',
      '/workspace',
      signal
    );

    expect(activity).toMatchObject([{ sessionId: 'ses_root', id: 'msg_answer' }]);
    expect(requests).toEqual([
      {
        path: `/api/session/ses_root/message?limit=${KILO_ACTIVITY_MESSAGE_LIMIT}&order=desc`,
        signal,
      },
    ]);
  });

  it('rejects a malformed message page', async () => {
    const requests: RecordedRequest[] = [];
    const api = createMockApi({ data: 'not-an-array', cursor: {} }, requests);

    let error: unknown;
    try {
      await createKilo2Reads(api, '/workspace').messages('ses_root');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(requests).toHaveLength(1);
  });

  function createStatusApi(options: {
    active: Record<string, { type: 'running' }>;
    sessions?: Record<string, { directory: string } | Error>;
    listed?: { id: string; directory: string }[];
    requests: RecordedRequest[];
  }) {
    return {
      async request(path: string, opts?: { signal?: AbortSignal }) {
        options.requests.push({ path, signal: opts?.signal });
        return {
          data: (options.listed ?? []).map(session => ({
            id: session.id,
            location: { directory: session.directory },
            time: { created: 1, updated: 2 },
          })),
          cursor: {},
        };
      },
      async data(path: string, opts?: { signal?: AbortSignal }) {
        options.requests.push({ path, signal: opts?.signal });
        if (path === '/api/session/active') return options.active;
        const id = decodeURIComponent(path.slice('/api/session/'.length));
        const result = options.sessions?.[id];
        if (result instanceof Error) throw result;
        if (!result) throw new Kilo2HttpError(404, path);
        return {
          id,
          location: { directory: result.directory },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
  }

  it('short-circuits status lookup when no sessions are active', async () => {
    const requests: RecordedRequest[] = [];
    const signal = new AbortController().signal;
    const reads = createKilo2Reads(createStatusApi({ active: {}, requests }), '/workspace').reads;

    expect(await reads.getSessionStatuses('/workspace', signal)).toEqual({});
    expect(requests).toEqual([{ path: '/api/session/active', signal }]);
  });

  it('resolves only active sessions in the requested directory and skips vanished sessions', async () => {
    const requests: RecordedRequest[] = [];
    const signal = new AbortController().signal;
    const reads = createKilo2Reads(
      createStatusApi({
        active: {
          ses_here: { type: 'running' },
          ses_other: { type: 'running' },
          ses_gone: { type: 'running' },
        },
        sessions: {
          ses_here: { directory: '/workspace' },
          ses_other: { directory: '/elsewhere' },
          ses_gone: new Kilo2HttpError(404, '/api/session/ses_gone'),
        },
        requests,
      }),
      '/workspace'
    ).reads;

    expect(await reads.getSessionStatuses('/workspace', signal)).toEqual({
      ses_here: { type: 'busy' },
    });
    expect(requests.map(request => request.path).sort()).toEqual(
      [
        '/api/session/active',
        '/api/session/ses_gone',
        '/api/session/ses_here',
        '/api/session/ses_other',
      ].sort()
    );
    expect(requests.every(request => request.signal === signal)).toBe(true);
    expect(requests.some(request => request.path.startsWith('/api/session?'))).toBe(false);
  });

  it('propagates non-404 active session lookup failures', async () => {
    const requests: RecordedRequest[] = [];
    const reads = createKilo2Reads(
      createStatusApi({
        active: { ses_bad: { type: 'running' } },
        sessions: { ses_bad: new Kilo2HttpError(500, '/api/session/ses_bad') },
        requests,
      }),
      '/workspace'
    ).reads;

    await expect(reads.getSessionStatuses('/workspace')).rejects.toThrow('HTTP 500');
  });

  it('falls back to directory listing when active sessions exceed the lookup limit', async () => {
    const requests: RecordedRequest[] = [];
    const active = Object.fromEntries(
      Array.from({ length: ACTIVE_SESSION_LOOKUP_LIMIT + 1 }, (_, index) => [
        `ses_${index}`,
        { type: 'running' as const },
      ])
    );
    const reads = createKilo2Reads(
      createStatusApi({
        active,
        listed: [
          { id: 'ses_0', directory: '/workspace' },
          { id: 'ses_1', directory: '/workspace' },
          { id: 'ses_other', directory: '/workspace' },
        ],
        requests,
      }),
      '/workspace'
    ).reads;

    expect(await reads.getSessionStatuses('/workspace')).toEqual({
      ses_0: { type: 'busy' },
      ses_1: { type: 'busy' },
    });
    expect(requests.map(request => request.path)).toEqual([
      '/api/session/active',
      '/api/session?limit=100&directory=%2Fworkspace',
    ]);
  });
});
