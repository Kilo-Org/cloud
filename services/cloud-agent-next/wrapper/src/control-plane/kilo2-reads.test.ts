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
      '/api/session?limit=100&directory=%2Fworkspace',
    ]);
  });

  it('reuses recent active lookup failures across directory status reads until the cache TTL expires', async () => {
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
          data: path.endsWith('directory=%2Fworkspace') ? [sessionInfo] : [],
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
    const detailRequests = () =>
      requests.filter(request => request.path === '/api/session/ses_a').length;
    const listRequests = () =>
      requests.filter(request => request.path.startsWith('/api/session?')).length;

    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(detailRequests()).toBe(1);
    expect(listRequests()).toBe(1);

    current = 1_099;
    expect(await reads.getSessionStatuses('/other')).toEqual({});
    expect(detailRequests()).toBe(1);
    expect(listRequests()).toBe(2);

    current = 1_100;
    failLookup = false;
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(detailRequests()).toBe(2);
    expect(listRequests()).toBe(2);
  });

  it('clears active lookup failure state when the session stops being active', async () => {
    const requests: RecordedRequest[] = [];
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
        return {
          data: path.endsWith('directory=%2Fworkspace') ? [sessionInfo] : [],
          cursor: {},
        };
      },
      async data(path: string, options?: { signal?: AbortSignal }) {
        requests.push({ path, signal: options?.signal });
        if (path === '/api/session/active') return active;
        if (failLookup) throw new Kilo2HttpError(500, path);
        return sessionInfo;
      },
    } as unknown as Kilo2Api;
    const { reads } = createKilo2Reads(api, '/workspace', {
      now: () => 0,
      cacheTtlMs: 100,
    });
    const detailRequests = () =>
      requests.filter(request => request.path === '/api/session/ses_a').length;

    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(detailRequests()).toBe(1);

    active = {};
    expect(await reads.getSessionStatuses('/workspace')).toEqual({});

    active = { ses_a: { type: 'running' } };
    failLookup = false;
    expect(await reads.getSessionStatuses('/workspace')).toEqual({ ses_a: { type: 'busy' } });
    expect(detailRequests()).toBe(2);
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

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const second = reads.getSessionStatuses('/workspace');
      const statuses = await Promise.race([
        second,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('reused aborted lookup')), 250);
        }),
      ]);
      expect(statuses).toEqual({ ses_a: { type: 'busy' } });
    } finally {
      clearTimeout(timer);
      releaseFirst.resolve();
    }
    expect(sessionFetches).toBe(2);
  });

  it('keeps a shared active lookup alive when one waiter aborts', async () => {
    const requests: RecordedRequest[] = [];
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
        if (path === '/api/session/active') return { ses_a: { type: 'running' } };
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

    await started.promise;
    await new Promise(resolve => setTimeout(resolve, 0));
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
      Array.from({ length: 12 }, (_, index) => [`ses_${index}`, { type: 'running' }])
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
          const timeout = setTimeout(resolve, 100);
          signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timeout);
              resolve();
            },
            { once: true }
          );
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
    expect(requests.at(-1)?.path).toBe('/api/session?limit=100&directory=%2Fworkspace');
  });

  it('invalidates cached active session details when a session stops being active', async () => {
    const requests: RecordedRequest[] = [];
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
    const { reads } = createKilo2Reads(api, '/workspace');

    await reads.getSessionStatuses('/workspace');
    active = {};
    expect(await reads.getSessionStatuses('/workspace')).toEqual({});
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
