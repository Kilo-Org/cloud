import { describe, expect, it } from 'bun:test';
import { KILO_ACTIVITY_MESSAGE_LIMIT } from '../kilo-api.js';
import type { Kilo2Api } from './kilo2-api.js';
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
