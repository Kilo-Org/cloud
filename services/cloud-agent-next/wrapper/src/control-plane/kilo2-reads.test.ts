import { describe, expect, it } from 'bun:test';
import { KILO_ACTIVITY_MESSAGE_LIMIT } from '../kilo-api.js';
import { Kilo2HttpError, type Kilo2Api } from './kilo2-api.js';
import { createKilo2Reads } from './kilo2-reads.js';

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

  it('skips listing sessions when no sessions are active', async () => {
    const requests: RecordedRequest[] = [];
    const signal = new AbortController().signal;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return {};
      },
    } as unknown as Kilo2Api;

    const statuses = await createKilo2Reads(api, '/workspace').reads.getSessionStatuses(
      '/workspace',
      signal
    );

    expect(statuses).toEqual({});
    expect(requests).toEqual([{ path: '/api/session/active', signal }]);
  });

  it('looks up a small active set directly and filters by directory', async () => {
    const requests: RecordedRequest[] = [];
    const signal = new AbortController().signal;
    const sessions: Record<string, unknown> = {
      ses_a: {
        id: 'ses_a',
        location: { directory: '/workspace' },
        time: { created: 1, updated: 2 },
      },
      ses_b: {
        id: 'ses_b',
        location: { directory: '/other' },
        time: { created: 1, updated: 2 },
      },
    };
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') {
          return { ses_a: { type: 'running' }, ses_b: { type: 'running' } };
        }
        return sessions[path.slice('/api/session/'.length)];
      },
    } as unknown as Kilo2Api;

    const statuses = await createKilo2Reads(api, '/workspace').reads.getSessionStatuses(
      '/workspace',
      signal
    );

    expect(statuses).toEqual({ ses_a: { type: 'busy' } });
    expect(requests.map(request => request.path)).toEqual([
      '/api/session/active',
      '/api/session/ses_a',
      '/api/session/ses_b',
    ]);
    expect(requests[0]?.signal).toBe(signal);
    expect(requests.slice(1).every(request => request.signal instanceof AbortSignal)).toBe(true);
  });

  it('omits a directly looked up active session that vanished with a 404', async () => {
    const requests: RecordedRequest[] = [];
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_gone: { type: 'running' } };
        throw new Kilo2HttpError(404, '/api/session/ses_gone');
      },
    } as unknown as Kilo2Api;

    const statuses = await createKilo2Reads(api, '/workspace').reads.getSessionStatuses(
      '/workspace'
    );

    expect(statuses).toEqual({});
    expect(requests.map(request => request.path)).toEqual([
      '/api/session/active',
      '/api/session/ses_gone',
    ]);
  });

  it('propagates non-404 failures from a direct active session lookup', async () => {
    const api = {
      async request() {
        return { data: [], cursor: {} };
      },
      async data(path: string) {
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        throw new Kilo2HttpError(500, path);
      },
    } as unknown as Kilo2Api;

    await expect(
      createKilo2Reads(api, '/workspace').reads.getSessionStatuses('/workspace')
    ).rejects.toBeInstanceOf(Kilo2HttpError);
  });

  it('falls back to directory pagination for large active sets', async () => {
    const requests: RecordedRequest[] = [];
    const active = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [`ses_${index}`, { type: 'running' }])
    );
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return {
          data: [
            {
              id: 'ses_0',
              location: { directory: '/workspace' },
              time: { created: 1, updated: 2 },
            },
            {
              id: 'ses_other',
              location: { directory: '/workspace' },
              time: { created: 1, updated: 2 },
            },
          ],
          cursor: {},
        };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return active;
      },
    } as unknown as Kilo2Api;

    const statuses = await createKilo2Reads(api, '/workspace').reads.getSessionStatuses(
      '/workspace'
    );

    expect(statuses).toEqual({ ses_0: { type: 'busy' } });
    expect(requests.some(request => request.path.startsWith('/api/session?'))).toBe(true);
    expect(requests.filter(request => request.path.startsWith('/api/session/ses_'))).toEqual([]);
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
});
