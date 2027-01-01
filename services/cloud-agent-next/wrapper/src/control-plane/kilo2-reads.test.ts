import { describe, expect, it } from 'bun:test';
import { KILO_ACTIVITY_MESSAGE_LIMIT } from '../kilo-api.js';
import { Kilo2HttpError, type Kilo2Api } from './kilo2-api.js';
import {
  ACTIVE_LIST_CACHE_MAX_IDS,
  ACTIVE_SESSION_CACHE_MAX_ENTRIES,
  createKilo2Reads,
} from './kilo2-reads.js';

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
    expect(requests.map(request => request.path)).toEqual(['/api/session/active']);
    expect(requests[0]?.signal).toBeInstanceOf(AbortSignal);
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
    expect(requests.every(request => request.signal instanceof AbortSignal)).toBe(true);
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

  it('isolates non-404 active lookup failures by falling back to the directory list', async () => {
    const requests: RecordedRequest[] = [];
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return {
          data: [
            {
              id: 'ses_workspace',
              location: { directory: '/workspace' },
              time: { created: 1, updated: 2 },
            },
          ],
          cursor: {},
        };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') {
          return {
            ses_workspace: { type: 'running' },
            ses_other: { type: 'running' },
          };
        }
        if (path === '/api/session/ses_workspace') {
          return {
            id: 'ses_workspace',
            location: { directory: '/workspace' },
            time: { created: 1, updated: 2 },
          };
        }
        throw new Kilo2HttpError(500, path);
      },
    } as unknown as Kilo2Api;

    const statuses = await createKilo2Reads(api, '/workspace').reads.getSessionStatuses(
      '/workspace'
    );

    expect(statuses).toEqual({ ses_workspace: { type: 'busy' } });
    expect(requests.map(request => request.path)).toEqual([
      '/api/session/active',
      '/api/session/ses_workspace',
      '/api/session/ses_other',
      '/api/session?limit=100&location[directory]=%2Fworkspace',
    ]);
  });

  it('primes active session details from a successful fallback listing and expires them with the cache TTL', async () => {
    const requests: RecordedRequest[] = [];
    let current = 1_000;
    let failLookup = true;
    const sessionInfo = {
      id: 'ses_a',
      location: { directory: '/workspace' },
      time: { created: 1, updated: 2 },
    };
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return {
          data: path.endsWith('location[directory]=%2Fworkspace') ? [sessionInfo] : [],
          cursor: {},
        };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        if (failLookup) throw new Kilo2HttpError(500, path);
        return sessionInfo;
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', {
      now: () => current,
      cacheTtlMs: 100,
    });
    const activeRequests = () =>
      requests.filter(request => request.path === '/api/session/active').length;
    const detailRequests = () =>
      requests.filter(request => request.path === '/api/session/ses_a').length;
    const listRequests = () =>
      requests.filter(request => request.path.startsWith('/api/session?')).length;

    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(activeRequests()).toBe(1);
    expect(detailRequests()).toBe(1);
    expect(listRequests()).toBe(1);

    current = 1_099;
    expect(await reads.getSessionStatuses('/other')).toEqual({});
    expect(activeRequests()).toBe(1);
    expect(detailRequests()).toBe(1);
    expect(listRequests()).toBe(1);

    current = 1_100;
    failLookup = false;
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(activeRequests()).toBe(2);
    expect(detailRequests()).toBe(2);
    expect(listRequests()).toBe(1);
  });

  it('excludes foreign-directory sessions from fallback status listings', async () => {
    const requests: RecordedRequest[] = [];
    const sessionInfo = {
      id: 'ses_a',
      location: { directory: '/workspace' },
      time: { created: 1, updated: 2 },
    };
    let failLookup = true;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [sessionInfo], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        if (failLookup) throw new Kilo2HttpError(500, path);
        return sessionInfo;
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');
    const detailRequests = () =>
      requests.filter(request => request.path === '/api/session/ses_a').length;

    expect(await reads.getSessionStatuses('/other')).toEqual({});
    expect(detailRequests()).toBe(1);
    failLookup = false;
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(detailRequests()).toBe(1);
  });

  it('sends location[directory] and filters list results to the requested directory', async () => {
    const requests: RecordedRequest[] = [];
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return {
          data: [
            {
              id: 'ses_a',
              location: { directory: '/workspace' },
              time: { created: 1, updated: 2 },
            },
            {
              id: 'ses_b',
              location: { directory: '/other' },
              time: { created: 1, updated: 2 },
            },
            {
              id: 'ses_c',
              location: { directory: '/workspace' },
              time: { created: 1, updated: 2 },
            },
          ],
          cursor: {},
        };
      },
      async data() {
        throw new Error('unexpected data request');
      },
    } as unknown as Kilo2Api;

    const sessions = await createKilo2Reads(api, '/workspace').list('/workspace');

    expect(sessions.map(session => session.id)).toEqual(['ses_a', 'ses_c']);
    expect(requests.map(request => request.path)).toEqual([
      '/api/session?limit=100&location[directory]=%2Fworkspace',
    ]);
  });

  it('excludes foreign-directory sessions from fallback status reads', async () => {
    const requests: RecordedRequest[] = [];
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return {
          data: [
            {
              id: 'ses_a',
              location: { directory: '/workspace' },
              time: { created: 1, updated: 2 },
            },
            {
              id: 'ses_b',
              location: { directory: '/other' },
              time: { created: 1, updated: 2 },
            },
          ],
          cursor: {},
        };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') {
          return { ses_a: { type: 'running' }, ses_b: { type: 'running' } };
        }
        throw new Kilo2HttpError(500, path);
      },
    } as unknown as Kilo2Api;

    const statuses = await createKilo2Reads(api, '/workspace').reads.getSessionStatuses(
      '/workspace'
    );

    expect(statuses).toEqual({ ses_a: { type: 'busy' } });
    expect(requests.at(-1)?.path).toBe('/api/session?limit=100&location[directory]=%2Fworkspace');
  });

  it('omits location[directory] for unfiltered list reads', async () => {
    const requests: RecordedRequest[] = [];
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return {
          data: [
            {
              id: 'ses_a',
              location: { directory: '/workspace' },
              time: { created: 1, updated: 2 },
            },
            {
              id: 'ses_b',
              location: { directory: '/other' },
              time: { created: 1, updated: 2 },
            },
          ],
          cursor: {},
        };
      },
      async data() {
        throw new Error('unexpected data request');
      },
    } as unknown as Kilo2Api;

    const sessions = await createKilo2Reads(api, '/workspace').list(undefined);

    expect(sessions.map(session => session.id)).toEqual(['ses_a', 'ses_b']);
    expect(requests.map(request => request.path)).toEqual(['/api/session?limit=100']);
  });

  it('bounds list pagination by total fetched rows before directory filtering', async () => {
    const requests: RecordedRequest[] = [];
    let page = 0;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        page += 1;
        return {
          data: Array.from({ length: 100 }, (_, index) => ({
            id: `ses_${page}_${index}`,
            location: { directory: '/other' },
            time: { created: 1, updated: 2 },
          })),
          cursor: { next: `cursor-${page}` },
        };
      },
      async data() {
        throw new Error('unexpected data request');
      },
    } as unknown as Kilo2Api;

    let error: unknown;
    try {
      await createKilo2Reads(api, '/workspace').list('/workspace');
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('bounded window');
    expect(requests).toHaveLength(11);
  });

  it('rejects status reads aborted while the fallback directory listing is in flight', async () => {
    const requests: RecordedRequest[] = [];
    const listStarted = Promise.withResolvers<void>();
    const releaseList = Promise.withResolvers<void>();
    const sessionInfo = {
      id: 'ses_a',
      location: { directory: '/workspace' },
      time: { created: 1, updated: 2 },
    };
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        listStarted.resolve();
        await releaseList.promise;
        return { data: [sessionInfo], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        throw new Kilo2HttpError(500, path);
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');
    const controller = new AbortController();
    const pending = reads.getSessionStatuses('/workspace', controller.signal);
    await listStarted.promise;
    controller.abort(new Error('cancelled during listing'));
    releaseList.resolve();
    let error: unknown;
    try {
      await pending;
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('cancelled during listing');
  });

  it('retains active lookup failure suppression for ids unresolved by fallback listings until the cache TTL expires', async () => {
    const requests: RecordedRequest[] = [];
    let current = 1_000;
    let failLookup = true;
    const sessionInfo = {
      id: 'ses_a',
      location: { directory: '/workspace' },
      time: { created: 1, updated: 2 },
    };
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        if (failLookup) throw new Kilo2HttpError(500, path);
        return sessionInfo;
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', {
      now: () => current,
      cacheTtlMs: 100,
    });
    const activeRequests = () =>
      requests.filter(request => request.path === '/api/session/active').length;
    const detailRequests = () =>
      requests.filter(request => request.path === '/api/session/ses_a').length;
    const listRequests = () =>
      requests.filter(request => request.path.startsWith('/api/session?')).length;

    expect(await reads.getSessionStatuses('/workspace')).toEqual({});
    expect(activeRequests()).toBe(1);
    expect(detailRequests()).toBe(1);
    expect(listRequests()).toBe(1);

    current = 1_099;
    expect(await reads.getSessionStatuses('/other')).toEqual({});
    expect(activeRequests()).toBe(1);
    expect(detailRequests()).toBe(1);
    expect(listRequests()).toBe(2);

    current = 1_100;
    failLookup = false;
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(activeRequests()).toBe(2);
    expect(detailRequests()).toBe(2);
    expect(listRequests()).toBe(2);
  });

  it('clears active lookup failure state when the session stops being active', async () => {
    const requests: RecordedRequest[] = [];
    let current = 1_000;
    let active: Record<string, { type: 'running' }> = { ses_a: { type: 'running' } };
    let failLookup = true;
    const sessionInfo = {
      id: 'ses_a',
      location: { directory: '/workspace' },
      time: { created: 1, updated: 2 },
    };
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return active;
        if (failLookup) throw new Kilo2HttpError(500, path);
        return sessionInfo;
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', {
      now: () => current,
      cacheTtlMs: 100,
    });
    const detailRequests = () =>
      requests.filter(request => request.path === '/api/session/ses_a').length;

    expect(await reads.getSessionStatuses('/workspace')).toEqual({});
    expect(detailRequests()).toBe(1);

    active = {};
    current = 1_100;
    expect(await reads.getSessionStatuses('/workspace')).toEqual({});

    active = { ses_a: { type: 'running' } };
    current = 1_200;
    failLookup = false;
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(detailRequests()).toBe(2);
  });

  it('looks up large active sets directly instead of paginating directories', async () => {
    const requests: RecordedRequest[] = [];
    const active = Object.fromEntries(
      Array.from({ length: 17 }, (_, index) => [`ses_${index}`, { type: 'running' }])
    );
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return active;
        const id = path.slice('/api/session/'.length);
        return {
          id,
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;

    const statuses = await createKilo2Reads(api, '/workspace').reads.getSessionStatuses(
      '/workspace'
    );

    expect(Object.keys(statuses)).toHaveLength(17);
    expect(requests.filter(request => request.path === '/api/session/active')).toHaveLength(1);
    expect(requests.filter(request => request.path.startsWith('/api/session/ses_'))).toHaveLength(
      17
    );
    expect(requests.some(request => request.path.startsWith('/api/session?'))).toBe(false);
  });

  it('caches details for active lists larger than the previous cache cap across directory reads', async () => {
    const requests: RecordedRequest[] = [];
    const activeCount = 65;
    expect(ACTIVE_SESSION_CACHE_MAX_ENTRIES).toBe(ACTIVE_LIST_CACHE_MAX_IDS);
    expect(ACTIVE_SESSION_CACHE_MAX_ENTRIES).toBeGreaterThanOrEqual(activeCount);
    const active = Object.fromEntries(
      Array.from({ length: activeCount }, (_, index) => [`ses_${index}`, { type: 'running' }])
    );
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return active;
        const id = path.slice('/api/session/'.length);
        return {
          id,
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');
    const detailRequests = () =>
      requests.filter(request => request.path.startsWith('/api/session/ses_')).length;

    expect(Object.keys(await reads.getSessionStatuses('/workspace'))).toHaveLength(activeCount);
    expect(detailRequests()).toBe(activeCount);
    expect(await reads.getSessionStatuses('/other')).toEqual({});
    expect(detailRequests()).toBe(activeCount);
    expect(Object.keys(await reads.getSessionStatuses('/workspace'))).toHaveLength(activeCount);
    expect(detailRequests()).toBe(activeCount);
  });

  it('bounds direct active session lookup concurrency', async () => {
    const requests: RecordedRequest[] = [];
    const active = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`ses_${index}`, { type: 'running' }])
    );
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const startWaiters: Array<{ target: number; resolve: () => void }> = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const notifyStarts = () => {
      for (let index = startWaiters.length - 1; index >= 0; index -= 1) {
        if (started.length >= startWaiters[index]!.target) {
          startWaiters.splice(index, 1)[0]!.resolve();
        }
      }
    };
    const waitForStarts = (target: number) => {
      if (started.length >= target) return Promise.resolve();
      return new Promise<void>(resolve => {
        startWaiters.push({ target, resolve });
      });
    };
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return active;
        const id = path.slice('/api/session/'.length);
        started.push(id);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        notifyStarts();
        await new Promise<void>(resolve => {
          releases.push(() => {
            inFlight -= 1;
            resolve();
          });
        });
        return {
          id,
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');

    const statuses = reads.getSessionStatuses('/workspace');
    await waitForStarts(8);
    expect(started).toHaveLength(8);
    expect(inFlight).toBe(8);
    while (started.length < 20) {
      const target = Math.min(started.length + 8, 20);
      for (const release of releases.splice(0)) release();
      await waitForStarts(target);
      expect(inFlight).toBeLessThanOrEqual(8);
    }
    for (const release of releases.splice(0)) release();

    expect(await statuses).toEqual(
      Object.fromEntries(Object.keys(active).map(id => [id, { type: 'busy' }]))
    );
    expect(maxInFlight).toBe(8);
    expect(requests.some(request => request.path.startsWith('/api/session?'))).toBe(false);
  });

  it('reuses active session details across directory status reads', async () => {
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
    const { reads } = createKilo2Reads(api, '/workspace');

    expect(await reads.getSessionStatuses('/workspace', signal)).toEqual({
      ses_a: { type: 'busy' },
    });
    expect(await reads.getSessionStatuses('/other', signal)).toEqual({
      ses_b: { type: 'busy' },
    });
    expect(
      requests
        .filter(request => request.path.startsWith('/api/session/ses_'))
        .map(request => request.path)
    ).toEqual(['/api/session/ses_a', '/api/session/ses_b']);
    expect(requests.filter(request => request.path === '/api/session/active')).toHaveLength(1);
  });

  it('coalesces concurrent active session lookups across directory status reads', async () => {
    const requests: RecordedRequest[] = [];
    const signal = new AbortController().signal;
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let lookupsStarted = 0;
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
        lookupsStarted += 1;
        if (lookupsStarted === 2) started.resolve();
        await gate.promise;
        return sessions[path.slice('/api/session/'.length)];
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');

    const workspace = reads.getSessionStatuses('/workspace', signal);
    const other = reads.getSessionStatuses('/other', signal);
    await started.promise;
    gate.resolve();

    expect(await workspace).toEqual({ ses_a: { type: 'busy' } });
    expect(await other).toEqual({ ses_b: { type: 'busy' } });
    expect(requests.filter(request => request.path.startsWith('/api/session/ses_'))).toHaveLength(
      2
    );
  });

  it('starts a fresh lookup after the last waiter aborts an in-flight lookup', async () => {
    const requests: RecordedRequest[] = [];
    const controller = new AbortController();
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const lookupSignals: Array<AbortSignal | undefined> = [];
    let sessionFetches = 0;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        sessionFetches += 1;
        lookupSignals.push(options?.signal);
        if (sessionFetches === 1) {
          firstStarted.resolve();
          await releaseFirst.promise;
          throw new Error('aborted lookup released');
        }
        return {
          id: 'ses_a',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');

    const first = reads.getSessionStatuses('/workspace', controller.signal);
    await firstStarted.promise;
    controller.abort(new Error('caller cancelled'));
    let firstError: unknown;
    try {
      await first;
    } catch (error) {
      firstError = error;
    }
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toBe('caller cancelled');
    expect(lookupSignals).toHaveLength(1);
    expect(lookupSignals[0]?.aborted).toBe(true);

    const second = reads.getSessionStatuses('/workspace');
    releaseFirst.resolve();
    expect(await second).toEqual({ ses_a: { type: 'busy' } });
    expect(sessionFetches).toBe(2);
  });

  it('keeps a shared active lookup alive when one waiter aborts', async () => {
    const requests: RecordedRequest[] = [];
    const activeGate = Promise.withResolvers<Record<string, { type: 'running' }>>();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let sessionFetches = 0;
    let lookupSignal: AbortSignal | undefined;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return activeGate.promise;
        sessionFetches += 1;
        lookupSignal = options?.signal;
        started.resolve();
        await gate.promise;
        return {
          id: 'ses_a',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');
    const aborted = new AbortController();
    const first = reads.getSessionStatuses('/workspace', aborted.signal);
    const second = reads.getSessionStatuses('/workspace', new AbortController().signal);
    activeGate.resolve({ ses_a: { type: 'running' } });

    await started.promise;
    aborted.abort(new Error('first waiter cancelled'));

    let firstError: unknown;
    try {
      await first;
    } catch (error) {
      firstError = error;
    }
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toBe('first waiter cancelled');
    expect(sessionFetches).toBe(1);
    expect(lookupSignal?.aborted).toBe(false);

    gate.resolve();
    expect(await second).toEqual({ ses_a: { type: 'busy' } });
    expect(sessionFetches).toBe(1);
    expect(lookupSignal?.aborted).toBe(false);
    expect(requests.filter(request => request.path.startsWith('/api/session/ses_'))).toHaveLength(
      1
    );
  });

  it('cancels remaining active lookups once fallback to the directory list is required', async () => {
    const requests: RecordedRequest[] = [];
    const active = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`ses_${index}`, { type: 'running' }])
    );
    const started: string[] = [];
    const lookupSignals = new Map<string, AbortSignal | undefined>();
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
          ],
          cursor: {},
        };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return active;
        const id = path.slice('/api/session/'.length);
        started.push(id);
        lookupSignals.set(id, options?.signal);
        if (id === 'ses_0') throw new Kilo2HttpError(500, path);
        const signal = options?.signal;
        await new Promise<void>(resolve => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          id,
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;

    const statuses = await createKilo2Reads(api, '/workspace').reads.getSessionStatuses(
      '/workspace'
    );

    expect(statuses).toEqual({ ses_0: { type: 'busy' } });
    expect(started).toHaveLength(8);
    expect(started).not.toContain('ses_8');
    const inFlight = started.filter(id => id !== 'ses_0');
    expect(inFlight).toHaveLength(7);
    for (const id of inFlight) {
      expect(lookupSignals.get(id)?.aborted).toBe(true);
    }
    expect(requests.at(-1)?.path).toBe('/api/session?limit=100&location[directory]=%2Fworkspace');
  });

  it('invalidates cached active session details when a session stops being active', async () => {
    const requests: RecordedRequest[] = [];
    let current = 1_000;
    let active: Record<string, { type: 'running' }> = { ses_a: { type: 'running' } };
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return active;
        return {
          id: 'ses_a',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', {
      now: () => current,
      cacheTtlMs: 100,
    });

    await reads.getSessionStatuses('/workspace');
    current = 1_100;
    active = {};
    expect(await reads.getSessionStatuses('/workspace')).toEqual({});
    current = 1_200;
    active = { ses_a: { type: 'running' } };
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(requests.filter(request => request.path === '/api/session/ses_a')).toHaveLength(2);
  });

  it('expires cached active session details after the cache TTL', async () => {
    const requests: RecordedRequest[] = [];
    let current = 1_000;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        return {
          id: 'ses_a',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', {
      now: () => current,
      cacheTtlMs: 100,
    });

    await reads.getSessionStatuses('/workspace');
    current = 1_099;
    await reads.getSessionStatuses('/workspace');
    expect(requests.filter(request => request.path === '/api/session/ses_a')).toHaveLength(1);
    current = 1_100;
    await reads.getSessionStatuses('/workspace');
    expect(requests.filter(request => request.path === '/api/session/ses_a')).toHaveLength(2);
  });

  it('bounds cached active session details by max entries', async () => {
    const requests: RecordedRequest[] = [];
    const sessions: Record<string, unknown> = {
      ses_a: {
        id: 'ses_a',
        location: { directory: '/workspace' },
        time: { created: 1, updated: 2 },
      },
      ses_b: {
        id: 'ses_b',
        location: { directory: '/workspace' },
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
    const { reads } = createKilo2Reads(api, '/workspace', {
      now: () => 0,
      cacheMaxEntries: 1,
    });

    await reads.getSessionStatuses('/workspace');
    await reads.getSessionStatuses('/workspace');
    expect(
      requests
        .filter(request => request.path.startsWith('/api/session/ses_'))
        .map(request => request.path)
    ).toEqual(['/api/session/ses_a', '/api/session/ses_b', '/api/session/ses_a']);
  });

  it('bounds direct lookups with the request timeout when the caller omits signal', async () => {
    const requests: RecordedRequest[] = [];
    let lookupSignal: AbortSignal | undefined;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        lookupSignal = options?.signal;
        const signal = options?.signal;
        if (!signal) throw new Error('missing lookup signal');
        return await new Promise((_, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', { lookupTimeoutMs: 10 });

    const statuses = await reads.getSessionStatuses('/workspace');

    expect(statuses).toEqual({});
    expect(lookupSignal?.aborted).toBe(true);
    expect(requests.some(request => request.path.startsWith('/api/session?'))).toBe(true);
  });

  it('reuses the global active list across directories and refreshes it after the TTL', async () => {
    const requests: RecordedRequest[] = [];
    let current = 1_000;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        return {
          id: 'ses_a',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', {
      now: () => current,
      cacheTtlMs: 100,
    });
    const activeRequests = () =>
      requests.filter(request => request.path === '/api/session/active').length;

    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    for (const directory of ['/other', '/workspace', '/other', '/workspace']) {
      expect(await reads.getSessionStatuses(directory)).toEqual(
        directory === '/workspace' ? { ses_a: { type: 'busy' } } : {}
      );
    }
    current = 1_099;
    expect(await reads.getSessionStatuses('/other')).toEqual({});
    expect(activeRequests()).toBe(1);
    current = 1_100;
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(activeRequests()).toBe(2);
  });

  it('coalesces the global active list request across concurrent directory reads', async () => {
    const requests: RecordedRequest[] = [];
    const activeGate = Promise.withResolvers<Record<string, { type: 'running' }>>();
    let activeCalls = 0;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') {
          activeCalls += 1;
          return activeGate.promise;
        }
        const id = path.slice('/api/session/'.length);
        return {
          id,
          location: { directory: id === 'ses_a' ? '/workspace' : '/other' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');

    const workspace = reads.getSessionStatuses('/workspace');
    const other = reads.getSessionStatuses('/other');
    expect(activeCalls).toBe(1);
    activeGate.resolve({
      ses_a: { type: 'running' },
      ses_b: { type: 'running' },
    });

    expect(await workspace).toEqual({ ses_a: { type: 'busy' } });
    expect(await other).toEqual({ ses_b: { type: 'busy' } });
    expect(activeCalls).toBe(1);
    expect(
      requests.filter(request => request.path.startsWith('/api/session/ses_')).map(r => r.path)
    ).toEqual(['/api/session/ses_a', '/api/session/ses_b']);
  });

  it('invalidates the global active list when metadata reconciliation starts', async () => {
    const requests: RecordedRequest[] = [];
    let activeCalls = 0;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') {
          activeCalls += 1;
          return { ses_a: { type: 'running' } };
        }
        return {
          id: 'ses_a',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');

    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    await reads.listSessionMetadata(new AbortController().signal);
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(activeCalls).toBe(2);
  });

  it('does not cache an invalidated in-flight global active list response', async () => {
    const requests: RecordedRequest[] = [];
    const gate = Promise.withResolvers<Record<string, { type: 'running' }>>();
    let activeCalls = 0;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') {
          activeCalls += 1;
          if (activeCalls === 1) return gate.promise;
          return { ses_b: { type: 'running' } };
        }
        const id = path.slice('/api/session/'.length);
        return {
          id,
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');

    const first = reads.getSessionStatuses('/workspace');
    await reads.listSessionMetadata(new AbortController().signal);
    gate.resolve({ ses_a: { type: 'running' } });
    expect(await first).toEqual({ ses_a: { type: 'busy' } });
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_b: { type: 'busy' } });
    expect(activeCalls).toBe(2);
  });

  it('does not cache oversized global active lists', async () => {
    const requests: RecordedRequest[] = [];
    const active = Object.fromEntries(
      Array.from({ length: ACTIVE_LIST_CACHE_MAX_IDS + 1 }, (_, index) => [
        `ses_${index}`,
        { type: 'running' },
      ])
    );
    let activeCalls = 0;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') {
          activeCalls += 1;
          return active;
        }
        throw new Kilo2HttpError(404, path);
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');

    expect(await reads.getSessionStatuses('/workspace')).toEqual({});
    expect(await reads.getSessionStatuses('/workspace')).toEqual({});
    expect(activeCalls).toBe(2);
  });

  it('caches a global active list at the configured id bound', async () => {
    const active = Object.fromEntries(
      Array.from({ length: ACTIVE_LIST_CACHE_MAX_IDS }, (_, index) => [
        `ses_${index}`,
        { type: 'running' },
      ])
    );
    let activeCalls = 0;
    const api = {
      async request(_path: string, _options?: { signal?: AbortSignal }) {
        return { data: [], cursor: {} };
      },
      async data(path: string, _options?: { signal?: AbortSignal }) {
        if (path === '/api/session/active') {
          activeCalls += 1;
          return active;
        }
        throw new Kilo2HttpError(404, path);
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');

    expect(await reads.getSessionStatuses('/workspace')).toEqual({});
    expect(await reads.getSessionStatuses('/workspace')).toEqual({});
    expect(activeCalls).toBe(1);
  });

  it('rejects an active list lookup promptly when the API ignores the timeout signal', async () => {
    const active: Record<string, { type: 'running' }> = { ses_a: { type: 'running' } };
    const gate = Promise.withResolvers<Record<string, { type: 'running' }>>();
    const api = {
      async request(_path: string, _options?: { signal?: AbortSignal }) {
        return { data: [], cursor: {} };
      },
      async data(path: string, _options?: { signal?: AbortSignal }) {
        if (path !== '/api/session/active') throw new Kilo2HttpError(404, path);
        return gate.promise;
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', { lookupTimeoutMs: 5 });
    const pending = reads.getSessionStatuses('/workspace');

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        pending.then(
          () => ({ kind: 'resolved' as const }),
          (reason: unknown) => ({ kind: 'rejected' as const, reason })
        ),
        new Promise<{ kind: 'timed out' }>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timed out' }), 100);
        }),
      ]);
      expect(outcome.kind).toBe('rejected');
      if (outcome.kind === 'rejected') {
        expect(outcome.reason).toBeInstanceOf(DOMException);
        expect((outcome.reason as DOMException).name).toBe('TimeoutError');
      }
    } finally {
      clearTimeout(timer);
      gate.resolve(active);
      await pending.catch(() => {});
    }
  });

  it('does not cache failed or malformed global active list responses', async () => {
    const requests: RecordedRequest[] = [];
    let activeCalls = 0;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') {
          activeCalls += 1;
          if (activeCalls === 1) return { ses_a: { type: 'idle' } };
          if (activeCalls === 2) throw new Kilo2HttpError(503, path);
          return { ses_b: { type: 'running' } };
        }
        return {
          id: 'ses_b',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');

    let malformedError: unknown;
    try {
      await reads.getSessionStatuses('/workspace');
    } catch (error) {
      malformedError = error;
    }
    expect(malformedError).toBeInstanceOf(Error);

    let failedError: unknown;
    try {
      await reads.getSessionStatuses('/workspace');
    } catch (error) {
      failedError = error;
    }
    expect(failedError).toBeInstanceOf(Kilo2HttpError);

    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_b: { type: 'busy' } });
    expect(activeCalls).toBe(3);
  });

  it('keeps the shared global active request alive for remaining waiters and detaches it after the last waiter aborts', async () => {
    const requests: RecordedRequest[] = [];
    const gates = [
      Promise.withResolvers<Record<string, { type: 'running' }>>(),
      Promise.withResolvers<Record<string, { type: 'running' }>>(),
    ];
    const activeSignals: Array<AbortSignal | undefined> = [];
    let current = 1_000;
    let activeCalls = 0;
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') {
          const index = activeCalls;
          activeCalls += 1;
          const signal = options?.signal;
          activeSignals.push(signal);
          if (index < gates.length) {
            return new Promise((resolve, reject) => {
              void gates[index]!.promise.then(resolve);
              const onAbort = () => reject(signal?.reason);
              if (signal?.aborted) onAbort();
              else signal?.addEventListener('abort', onAbort, { once: true });
            });
          }
          return { ses_b: { type: 'running' } };
        }
        const id = path.slice('/api/session/'.length);
        return {
          id,
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', {
      now: () => current,
      cacheTtlMs: 100,
    });

    const aborted = new AbortController();
    const first = reads.getSessionStatuses('/workspace', aborted.signal);
    const second = reads.getSessionStatuses('/workspace', new AbortController().signal);
    expect(activeCalls).toBe(1);
    aborted.abort(new Error('first waiter cancelled'));
    let firstError: unknown;
    try {
      await first;
    } catch (error) {
      firstError = error;
    }
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toBe('first waiter cancelled');
    expect(activeSignals[0]?.aborted).toBe(false);

    gates[0]!.resolve({ ses_a: { type: 'running' } });
    expect(await second).toEqual({ ses_a: { type: 'busy' } });
    expect(activeCalls).toBe(1);

    current = 1_100;
    const last = new AbortController();
    const third = reads.getSessionStatuses('/workspace', last.signal);
    expect(activeCalls).toBe(2);
    last.abort(new Error('last waiter cancelled'));
    let lastError: unknown;
    try {
      await third;
    } catch (error) {
      lastError = error;
    }
    expect(lastError).toBeInstanceOf(Error);
    expect((lastError as Error).message).toBe('last waiter cancelled');
    expect(activeSignals[1]?.aborted).toBe(true);

    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_b: { type: 'busy' } });
    expect(activeCalls).toBe(3);
  });

  it('rejects an already-aborted caller without returning a cached active list', async () => {
    const requests: RecordedRequest[] = [];
    const api = {
      async request(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        return { data: [], cursor: {} };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
        return {
          id: 'ses_a',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    const requestCount = requests.length;
    const aborted = new AbortController();
    aborted.abort(new Error('already cancelled'));

    let error: unknown;
    try {
      await reads.getSessionStatuses('/workspace', aborted.signal);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('already cancelled');
    expect(requests).toHaveLength(requestCount);
  });

  it('rejects an already-aborted caller without returning an empty cached active list', async () => {
    const api = {
      async request(_path: string, _options?: { signal?: AbortSignal }) {
        return { data: [], cursor: {} };
      },
      async data(path: string, _options?: { signal?: AbortSignal }) {
        if (path === '/api/session/active') return {};
        throw new Kilo2HttpError(404, path);
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace');
    expect(await reads.getSessionStatuses('/workspace')).toEqual({});
    const aborted = new AbortController();
    aborted.abort(new Error('already cancelled'));

    let error: unknown;
    try {
      await reads.getSessionStatuses('/workspace', aborted.signal);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('already cancelled');
  });

  it('rejects a caller that aborts while the expired active list is being read', async () => {
    let activeCalls = 0;
    const api = {
      async request(_path: string, _options?: { signal?: AbortSignal }) {
        return { data: [], cursor: {} };
      },
      async data(path: string, _options?: { signal?: AbortSignal }) {
        if (path === '/api/session/active') {
          activeCalls += 1;
          return activeCalls === 1 ? { ses_a: { type: 'running' } } : {};
        }
        return {
          id: 'ses_a',
          location: { directory: '/workspace' },
          time: { created: 1, updated: 2 },
        };
      },
    } as unknown as Kilo2Api;
    const controller = new AbortController();
    let armAbort = false;
    const { reads } = createKilo2Reads(api, '/workspace', {
      cacheTtlMs: 100,
      now: () => {
        if (armAbort) controller.abort(new Error('aborted during cache read'));
        return armAbort ? 2_000 : 1_000;
      },
    });
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    armAbort = true;

    let error: unknown;
    try {
      await reads.getSessionStatuses('/workspace', controller.signal);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('aborted during cache read');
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
