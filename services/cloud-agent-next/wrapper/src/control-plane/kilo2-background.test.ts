import { expect, spyOn, test } from 'bun:test';
import { readKilo2BackgroundActivity } from './kilo2-background.js';
import type { Kilo2Api } from './kilo2-api.js';
import type { BackgroundJob } from '../../../src/shared/background-activity.js';

const shell = {
  kind: 'shell',
  id: 'job_shell',
  sessionID: 'ses_child',
  shellID: 'sh_child',
  command: 'sleep 1',
  status: 'running',
  time: { started: 1 },
} satisfies BackgroundJob;
const agent = {
  kind: 'subagent',
  id: 'job_agent',
  sessionID: 'ses_root',
  childSessionID: 'ses_child',
  agent: 'explore',
  description: 'Inspect commands',
  status: 'running',
  time: { started: 1 },
} satisfies BackgroundJob;

async function errorMessage(result: Promise<unknown>) {
  try {
    await result;
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
function apiFor(
  jobs: unknown[],
  parentID = 'ses_root',
  shells: unknown[] = jobs.flatMap(job =>
    job && typeof job === 'object' && 'shellID' in job
      ? [{ id: job.shellID, status: 'running' }]
      : []
  )
): Kilo2Api {
  return {
    request: async () => {
      throw new Error('Unexpected session enumeration');
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) {
        const query = new URL(path, 'https://example.test').searchParams;
        expect(Object.fromEntries(query)).toEqual({
          sessionID: 'ses_root',
          descendants: 'true',
          status: 'running',
        });
        return jobs;
      }
      if (path.startsWith('/api/shell?')) {
        const query = new URL(path, 'https://example.test').searchParams;
        expect(query.get('location[directory]')).toBe('/workspace/app');
        return shells;
      }
      if (path.startsWith('/api/form?'))
        return [{ id: 'form_child', sessionID: 'ses_child', title: 'Choose', fields: [] }];
      if (path.startsWith('/api/permission/request?'))
        return [
          {
            id: 'permission_sibling',
            sessionID: 'ses_sibling',
            action: 'shell',
            resources: [],
            save: [],
          },
        ];
      const id = path.split('/').at(-1);
      return {
        id,
        ...(id === 'ses_child' ? { parentID } : {}),
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      };
    },
  };
}

function sessionRecord(id: string, parentID?: string, directory = '/workspace/app') {
  return {
    id,
    ...(parentID ? { parentID } : {}),
    location: { directory },
    time: { created: 1, updated: 2 },
  };
}

test('resolves multi-page listings and a 32-hop chain without reads for listed sessions', async () => {
  const leaves = Array.from({ length: 220 }, (_, index) => `ses_leaf_${index}`);
  const chain = Array.from({ length: 32 }, (_, index) => `ses_chain_${index + 1}`);
  const records = new Map<string, ReturnType<typeof sessionRecord>>();
  records.set('ses_root', sessionRecord('ses_root'));
  for (const id of leaves) records.set(id, sessionRecord(id, 'ses_root'));
  for (let index = 0; index < chain.length; index++) {
    records.set(
      chain[index],
      sessionRecord(chain[index], index === 0 ? 'ses_root' : chain[index - 1])
    );
  }
  records.set('ses_sibling', sessionRecord('ses_sibling', 'ses_root', '/workspace/other'));
  const ordered = [...records.values()];
  const jobs = [
    ...leaves.map((sessionID, index) => ({
      ...shell,
      id: `job_leaf_${index}`,
      sessionID,
      shellID: `sh_leaf_${index}`,
    })),
    { ...shell, id: 'job_chain', sessionID: chain.at(-1)!, shellID: 'sh_chain' },
  ];
  const shells = jobs.map(job => ({ id: job.shellID, status: 'running' }));
  const sessionReads: string[] = [];
  const listRequests: string[] = [];
  const api: Kilo2Api = {
    request: async path => {
      const url = new URL(path, 'https://example.test');
      expect(url.pathname).toBe('/api/session');
      expect(url.searchParams.get('limit')).toBe('100');
      expect(url.searchParams.get('location[directory]')).toBe('/workspace/app');
      const cursor = url.searchParams.get('cursor');
      const start = cursor ? Number(cursor.slice(4)) : 0;
      listRequests.push(cursor ?? 'first');
      const data = ordered.slice(start, start + 100);
      const next = start + 100 < ordered.length ? `cur:${start + 100}` : null;
      return { data, cursor: { next } };
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) return jobs;
      if (path.startsWith('/api/shell?')) return shells;
      if (path.startsWith('/api/form?'))
        return [{ id: 'form_chain', sessionID: chain.at(-1)!, title: 'Chain', fields: [] }];
      if (path.startsWith('/api/permission/request?'))
        return [
          {
            id: 'permission_sibling',
            sessionID: 'ses_sibling',
            action: 'shell',
            resources: [],
            save: [],
          },
        ];
      const id = path.split('/').at(-1) ?? '';
      sessionReads.push(id);
      const record = records.get(id);
      if (!record) throw new Error(`Unexpected session ${id}`);
      return record;
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs.map(job => job.id)).toEqual([
    ...leaves.map((_, index) => `job_leaf_${index}`),
    'job_chain',
  ]);
  expect(result.sessions.map(session => session.id)).toEqual([
    'ses_root',
    ...leaves,
    ...chain.toReversed(),
  ]);
  expect(result.waits).toEqual([{ sessionID: chain.at(-1)!, kind: 'question' }]);
  expect(listRequests).toEqual(['first', 'cur:100', 'cur:200']);
  expect(sessionReads).toEqual(['ses_root', 'ses_sibling']);
});

test('bounds prefetched listing pages and falls back for sessions beyond the listing', async () => {
  const listed = Array.from({ length: 400 }, (_, index) => `ses_listed_${index}`);
  const jobs = [
    { ...shell, id: 'job_inside', sessionID: listed[0], shellID: 'sh_inside' },
    { ...shell, id: 'job_beyond', sessionID: listed[350], shellID: 'sh_beyond' },
  ];
  const shells = jobs.map(job => ({ id: job.shellID, status: 'running' }));
  const sessionReads: string[] = [];
  const listRequests: string[] = [];
  const api: Kilo2Api = {
    request: async path => {
      const url = new URL(path, 'https://example.test');
      const cursor = url.searchParams.get('cursor');
      const start = cursor ? Number(cursor.slice(4)) : 0;
      listRequests.push(cursor ?? 'first');
      const data = listed.slice(start, start + 100).map(id => sessionRecord(id, 'ses_root'));
      const next = start + 100 < listed.length ? `cur:${start + 100}` : null;
      return { data, cursor: { next } };
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) return jobs;
      if (path.startsWith('/api/shell?')) return shells;
      if (path.startsWith('/api/form?')) return [];
      if (path.startsWith('/api/permission/request?')) return [];
      const id = path.split('/').at(-1) ?? '';
      sessionReads.push(id);
      if (id === 'ses_root') return sessionRecord(id);
      if (listed.includes(id)) return sessionRecord(id, 'ses_root');
      throw new Error(`Unexpected session ${id}`);
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs.map(job => job.id)).toEqual(['job_inside', 'job_beyond']);
  expect(result.sessions.map(session => session.id)).toEqual(['ses_root', listed[0], listed[350]]);
  expect(listRequests).toEqual(['first', 'cur:100', 'cur:200']);
  expect(sessionReads).toEqual(['ses_root', listed[350]]);
});

test('anchors listing expiry to completion so slow multi-page prefetches stay usable', async () => {
  let now = 1_000_000;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const listed = Array.from({ length: 300 }, (_, index) =>
      sessionRecord(`ses_listed_${index}`, 'ses_root')
    );
    const target = listed[250].id;
    const jobs = [{ ...shell, id: 'job_slow', sessionID: target, shellID: 'sh_slow' }];
    const sessionReads: string[] = [];
    const listRequests: string[] = [];
    const api: Kilo2Api = {
      request: async path => {
        now += 3_000;
        const cursor = new URL(path, 'https://example.test').searchParams.get('cursor');
        const start = cursor ? Number(cursor.slice(4)) : 0;
        listRequests.push(cursor ?? 'first');
        const next = start + 100 < listed.length ? `cur:${start + 100}` : null;
        return { data: listed.slice(start, start + 100), cursor: { next } };
      },
      data: async path => {
        if (path.startsWith('/api/experimental/job?')) return jobs;
        if (path.startsWith('/api/shell?')) return [{ id: 'sh_slow', status: 'running' }];
        if (path.startsWith('/api/form?')) return [];
        if (path.startsWith('/api/permission/request?')) return [];
        const id = path.split('/').at(-1) ?? '';
        sessionReads.push(id);
        if (id === 'ses_root') return sessionRecord(id);
        if (id === target) return sessionRecord(id, 'ses_root');
        throw new Error(`Unexpected session ${id}`);
      },
    };
    const result = await readKilo2BackgroundActivity(
      api,
      'ses_root',
      '/workspace/app',
      new AbortController().signal
    );
    expect(result.jobs.map(job => job.id)).toEqual(['job_slow']);
    expect(result.sessions.map(session => session.id)).toEqual(['ses_root', target]);
    expect(listRequests).toEqual(['first', 'cur:100', 'cur:200']);
    expect(sessionReads).toEqual(['ses_root']);
  } finally {
    clock.mockRestore();
  }
});

test('refreshes the listing prefetch after TTL expiry within the same inventory read', async () => {
  let now = 2_000_000;
  const clock = spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const jobs = [
      ...Array.from({ length: 8 }, (_, index) => ({
        ...shell,
        id: `job_a_${index}`,
        sessionID: 'ses_a',
        shellID: `sh_a_${index}`,
      })),
      ...Array.from({ length: 8 }, (_, index) => ({
        ...shell,
        id: `job_b_${index}`,
        sessionID: 'ses_b',
        shellID: `sh_b_${index}`,
      })),
      { ...shell, id: 'job_c', sessionID: 'ses_c', shellID: 'sh_c' },
    ];
    const shells = jobs.map(job => ({ id: job.shellID, status: 'running' }));
    const sessionReads: string[] = [];
    let listAttempts = 0;
    const api: Kilo2Api = {
      request: async () => {
        listAttempts += 1;
        return {
          data: listAttempts === 1 ? [] : [sessionRecord('ses_c', 'ses_root')],
          cursor: { next: null },
        };
      },
      data: async path => {
        if (path.startsWith('/api/experimental/job?')) return jobs;
        if (path.startsWith('/api/shell?')) return shells;
        if (path.startsWith('/api/form?')) return [];
        if (path.startsWith('/api/permission/request?')) return [];
        const id = path.split('/').at(-1) ?? '';
        sessionReads.push(id);
        if (id === 'ses_root') return sessionRecord(id);
        if (id === 'ses_a') {
          now += 5_001;
          return sessionRecord(id, 'ses_root');
        }
        if (id === 'ses_b' || id === 'ses_c') return sessionRecord(id, 'ses_root');
        throw new Error(`Unexpected session ${id}`);
      },
    };
    const result = await readKilo2BackgroundActivity(
      api,
      'ses_root',
      '/workspace/app',
      new AbortController().signal
    );
    expect(result.jobs).toHaveLength(17);
    expect(result.sessions.map(session => session.id)).toEqual([
      'ses_root',
      'ses_a',
      'ses_b',
      'ses_c',
    ]);
    expect(listAttempts).toBe(2);
    expect(sessionReads).toEqual(['ses_root', 'ses_a', 'ses_b']);
  } finally {
    clock.mockRestore();
  }
});

test('stops on a repeated cursor and enforces directory isolation for prefetched sessions', async () => {
  const jobs = [
    { ...shell, id: 'job_a', sessionID: 'ses_a', shellID: 'sh_a' },
    { ...shell, id: 'job_b', sessionID: 'ses_b', shellID: 'sh_b' },
    { ...shell, id: 'job_other', sessionID: 'ses_other', shellID: 'sh_other' },
  ];
  const shells = jobs.map(job => ({ id: job.shellID, status: 'running' }));
  const sessionReads: string[] = [];
  const listRequests: string[] = [];
  const api: Kilo2Api = {
    request: async path => {
      const url = new URL(path, 'https://example.test');
      expect(url.searchParams.get('location[directory]')).toBe('/workspace/app');
      const cursor = url.searchParams.get('cursor');
      listRequests.push(cursor ?? 'first');
      if (!cursor) return { data: [sessionRecord('ses_a', 'ses_root')], cursor: { next: 'same' } };
      return {
        data: [
          sessionRecord('ses_b', 'ses_root'),
          sessionRecord('ses_other', 'ses_root', '/workspace/other'),
        ],
        cursor: { next: 'same' },
      };
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) return jobs;
      if (path.startsWith('/api/shell?')) return shells;
      if (path.startsWith('/api/form?')) return [];
      if (path.startsWith('/api/permission/request?')) return [];
      const id = path.split('/').at(-1) ?? '';
      sessionReads.push(id);
      if (id === 'ses_root') return sessionRecord(id);
      if (id === 'ses_other') return sessionRecord(id, 'ses_root', '/workspace/other');
      throw new Error(`Unexpected session ${id}`);
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs.map(job => job.id)).toEqual(['job_a', 'job_b']);
  expect(result.sessions.map(session => session.id)).toEqual(['ses_root', 'ses_a', 'ses_b']);
  expect(listRequests).toEqual(['first', 'same']);
  expect(sessionReads).toEqual(['ses_root', 'ses_other']);
});

test('falls back to deduplicated session reads on listing failure and preserves wait order', async () => {
  const jobs = [
    { ...shell, id: 'job_1', sessionID: 'ses_child', shellID: 'sh_1' },
    { ...shell, id: 'job_2', sessionID: 'ses_child', shellID: 'sh_2' },
  ];
  const shells = jobs.map(job => ({ id: job.shellID, status: 'running' }));
  const sessionReads: string[] = [];
  let listAttempts = 0;
  const api: Kilo2Api = {
    request: async () => {
      listAttempts += 1;
      throw new Error('listing unavailable');
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) return jobs;
      if (path.startsWith('/api/shell?')) return shells;
      if (path.startsWith('/api/form?'))
        return [{ id: 'form_child', sessionID: 'ses_child', title: 'Question', fields: [] }];
      if (path.startsWith('/api/permission/request?'))
        return [
          {
            id: 'permission_child',
            sessionID: 'ses_child',
            action: 'shell',
            resources: [],
            save: [],
          },
        ];
      const id = path.split('/').at(-1) ?? '';
      sessionReads.push(id);
      if (id === 'ses_root') return sessionRecord(id);
      if (id === 'ses_child') return sessionRecord(id, 'ses_root');
      throw new Error(`Unexpected session ${id}`);
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs.map(job => job.id)).toEqual(['job_1', 'job_2']);
  expect(result.waits).toEqual([
    { sessionID: 'ses_child', kind: 'question' },
    { sessionID: 'ses_child', kind: 'permission' },
  ]);
  expect(listAttempts).toBe(1);
  expect(sessionReads).toEqual(['ses_root', 'ses_child']);
});

test('propagates caller cancellation during the directory listing prefetch', async () => {
  const controller = new AbortController();
  const cancelled = new Error('background listing cancelled');
  const sessionReads: string[] = [];
  const api: Kilo2Api = {
    request: async () => {
      controller.abort(cancelled);
      throw cancelled;
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?'))
        return [{ ...shell, sessionID: 'ses_child', shellID: 'sh_child' }];
      if (path.startsWith('/api/shell?')) return [{ id: 'sh_child', status: 'running' }];
      if (path.startsWith('/api/form?')) return [];
      if (path.startsWith('/api/permission/request?')) return [];
      const id = path.split('/').at(-1) ?? '';
      sessionReads.push(id);
      if (id === 'ses_root') return sessionRecord(id);
      throw new Error(`Unexpected session ${id}`);
    },
  };
  expect(
    await readKilo2BackgroundActivity(api, 'ses_root', '/workspace/app', controller.signal).catch(
      (error: unknown) => error
    )
  ).toBe(cancelled);
  expect(sessionReads).toEqual(['ses_root']);
});

test('propagates required individual session read failures after an incomplete listing', async () => {
  const sessionReads: string[] = [];
  const api: Kilo2Api = {
    request: async () => ({ data: [], cursor: { next: null } }),
    data: async path => {
      if (path.startsWith('/api/experimental/job?'))
        return [{ ...shell, sessionID: 'ses_missing', shellID: 'sh_missing' }];
      if (path.startsWith('/api/shell?')) return [{ id: 'sh_missing', status: 'running' }];
      if (path.startsWith('/api/form?')) return [];
      if (path.startsWith('/api/permission/request?')) return [];
      const id = path.split('/').at(-1) ?? '';
      sessionReads.push(id);
      if (id === 'ses_root') return sessionRecord(id);
      throw new Error(`Session unavailable: ${id}`);
    },
  };
  expect(
    await errorMessage(
      readKilo2BackgroundActivity(api, 'ses_root', '/workspace/app', new AbortController().signal)
    )
  ).toContain('Session unavailable: ses_missing');
  expect(sessionReads).toEqual(['ses_root', 'ses_missing']);
});

test('does not enumerate sessions when ownership checks only concern the root', async () => {
  const jobs = [{ ...shell, id: 'job_root', sessionID: 'ses_root', shellID: 'sh_root' }];
  const sessionReads: string[] = [];
  let listAttempts = 0;
  const api: Kilo2Api = {
    request: async () => {
      listAttempts += 1;
      return { data: [], cursor: { next: null } };
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) return jobs;
      if (path.startsWith('/api/shell?')) return [{ id: 'sh_root', status: 'running' }];
      if (path.startsWith('/api/form?'))
        return [{ id: 'form_root', sessionID: 'ses_root', title: 'Root question', fields: [] }];
      if (path.startsWith('/api/permission/request?'))
        return [
          {
            id: 'permission_root',
            sessionID: 'ses_root',
            action: 'shell',
            resources: [],
            save: [],
          },
        ];
      const id = path.split('/').at(-1) ?? '';
      sessionReads.push(id);
      if (id === 'ses_root') return sessionRecord(id);
      throw new Error(`Unexpected session ${id}`);
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs.map(job => job.id)).toEqual(['job_root']);
  expect(result.waits).toEqual([
    { sessionID: 'ses_root', kind: 'question' },
    { sessionID: 'ses_root', kind: 'permission' },
  ]);
  expect(listAttempts).toBe(0);
  expect(sessionReads).toEqual(['ses_root']);
});

test('keeps the prefetched directory index local to each inventory read', async () => {
  let listAttempts = 0;
  const api: Kilo2Api = {
    request: async () => {
      listAttempts += 1;
      return { data: [sessionRecord('ses_child', 'ses_root')], cursor: { next: null } };
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?'))
        return [{ ...shell, sessionID: 'ses_child', shellID: 'sh_child' }];
      if (path.startsWith('/api/shell?')) return [{ id: 'sh_child', status: 'running' }];
      if (path.startsWith('/api/form?')) return [];
      if (path.startsWith('/api/permission/request?')) return [];
      const id = path.split('/').at(-1) ?? '';
      if (id === 'ses_root') return sessionRecord(id);
      throw new Error(`Unexpected session ${id}`);
    },
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await readKilo2BackgroundActivity(
      api,
      'ses_root',
      '/workspace/app',
      new AbortController().signal
    );
    expect(result.jobs).toHaveLength(1);
  }
  expect(listAttempts).toBe(2);
});

test('reads the pinned inventory, includes descendant work and excludes sibling waits', async () => {
  const result = await readKilo2BackgroundActivity(
    apiFor([shell, agent, { kind: 'image' }]),
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs).toEqual([shell, agent]);
  expect(result.waits).toEqual([{ sessionID: 'ses_child', kind: 'question' }]);
  expect(result.sessions.map(session => session.id)).toEqual(['ses_root', 'ses_child']);
});

test('only reports shell jobs that still have a running shell in the current runtime', async () => {
  const live = { ...shell, id: 'job_live', shellID: 'sh_live' };
  const exited = { ...shell, id: 'job_exited', shellID: 'sh_exited' };
  const result = await readKilo2BackgroundActivity(
    apiFor([shell, live, exited, agent], 'ses_root', [
      { id: live.shellID, status: 'running' },
      { id: exited.shellID, status: 'exited' },
      { id: 'sh_unrelated', status: 'running' },
    ]),
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs).toEqual([live, agent]);
});

test('drops sibling inventory even if the native filter returns it', async () => {
  const result = await readKilo2BackgroundActivity(
    apiFor([{ ...shell, sessionID: 'ses_sibling' }, agent]),
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs).toEqual([agent]);
  expect(result.sessions.map(session => session.id)).not.toContain('ses_sibling');
});

test('keeps subagents and waits when the shell inventory read fails', async () => {
  const api = apiFor([shell, agent]);
  const data = api.data;
  api.data = async (path, options) => {
    if (path.startsWith('/api/shell?')) throw new Error('shell inventory unavailable');
    return data(path, options);
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs).toEqual([agent]);
  expect(result.waits).toEqual([{ sessionID: 'ses_child', kind: 'question' }]);
});

test('propagates caller cancellation during the shell inventory read', async () => {
  const api = apiFor([shell, agent]);
  const controller = new AbortController();
  const cancelled = new Error('background read cancelled');
  const data = api.data;
  api.data = async (path, options) => {
    if (path.startsWith('/api/shell?')) {
      controller.abort(cancelled);
      throw cancelled;
    }
    return data(path, options);
  };
  expect(
    await readKilo2BackgroundActivity(api, 'ses_root', '/workspace/app', controller.signal).catch(
      (error: unknown) => error
    )
  ).toBe(cancelled);
});

test('drops an agent whose child does not belong to its owning chat', async () => {
  const result = await readKilo2BackgroundActivity(
    apiFor([agent, { ...shell, sessionID: 'ses_root' }], 'ses_sibling'),
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs).toEqual([{ ...shell, sessionID: 'ses_root' }]);
});

test('skips unreadable job kinds and truncates a large inventory', async () => {
  const many = Array.from({ length: 300 }, (_, index) => ({
    ...shell,
    id: `job_${index}`,
    shellID: `sh_${index}`,
  }));
  const result = await readKilo2BackgroundActivity(
    apiFor([{ kind: 'future_kind', id: 'job_future' }, shell, ...many]),
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs[0]).toEqual(shell);
  expect(result.jobs).toHaveLength(256);
});

test('does not turn a failed native read into an empty inventory', async () => {
  const api = apiFor([]);
  api.data = async () => {
    throw new Error('runtime unavailable');
  };
  expect(
    await errorMessage(
      readKilo2BackgroundActivity(api, 'ses_root', '/workspace/app', new AbortController().signal)
    )
  ).toContain('runtime unavailable');
});

test('starts the root session read concurrently with jobs, questions, and permissions', async () => {
  const events: string[] = [];
  function record(kind: string) {
    events.push(`start:${kind}`);
    return Promise.resolve().then(() => {
      events.push(`end:${kind}`);
    });
  }
  const api: Kilo2Api = {
    request: async () => {
      throw new Error('Unexpected session enumeration');
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) {
        await record('jobs');
        return [];
      }
      if (path.startsWith('/api/form?')) {
        await record('questions');
        return [];
      }
      if (path.startsWith('/api/permission/request?')) {
        await record('permissions');
        return [];
      }
      if (path === '/api/session/ses_root') {
        await record('root');
        return {
          id: 'ses_root',
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        };
      }
      throw new Error(`Unexpected data path ${path}`);
    },
  };
  await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  const starts = ['root', 'jobs', 'questions', 'permissions'].map(kind =>
    events.indexOf(`start:${kind}`)
  );
  expect(starts.every(index => index >= 0)).toBe(true);
  expect(Math.max(...starts)).toBeLessThan(events.findIndex(event => event.startsWith('end:')));
});

test('stops resolving waits once the inventory limit is reached', async () => {
  const sessionRequests: string[] = [];
  const questions = Array.from({ length: 256 }, (_, index) => ({
    id: `form_${index}`,
    sessionID: 'ses_child',
    title: `Question ${index}`,
    fields: [],
  }));
  const api: Kilo2Api = {
    request: async () => {
      throw new Error('Unexpected session enumeration');
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) return [];
      if (path.startsWith('/api/form?')) return questions;
      if (path.startsWith('/api/permission/request?'))
        return [
          {
            id: 'permission_extra',
            sessionID: 'ses_extra',
            action: 'shell',
            resources: [],
            save: [],
          },
        ];
      const id = path.split('/').at(-1) ?? '';
      sessionRequests.push(id);
      if (id === 'ses_child')
        return {
          id,
          parentID: 'ses_root',
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        };
      if (id === 'ses_root')
        return {
          id,
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        };
      throw new Error(`Unexpected session ${id}`);
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.waits).toHaveLength(256);
  expect(result.waits.every(wait => wait.sessionID === 'ses_child')).toBe(true);
  expect(sessionRequests).toEqual(['ses_root', 'ses_child']);
});

test('rejects a root session outside the requested directory', async () => {
  const api = apiFor([]);
  const data = api.data;
  api.data = async (path, options) => {
    if (path === '/api/session/ses_root')
      return {
        id: 'ses_root',
        location: { directory: '/workspace/other' },
        time: { created: 1, updated: 2 },
      };
    return data(path, options);
  };
  expect(
    await errorMessage(
      readKilo2BackgroundActivity(api, 'ses_root', '/workspace/app', new AbortController().signal)
    )
  ).toBe('Background activity directory mismatch');
});

test('rejects cyclic parent chains without hanging', async () => {
  const api: Kilo2Api = {
    request: async () => {
      throw new Error('Unexpected session enumeration');
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?'))
        return [{ ...shell, id: 'job_a', sessionID: 'ses_a', shellID: 'sh_a' }];
      if (path.startsWith('/api/shell?')) return [{ id: 'sh_a', status: 'running' }];
      if (path.startsWith('/api/form?')) return [];
      if (path.startsWith('/api/permission/request?')) return [];
      const id = path.split('/').at(-1) ?? '';
      if (id === 'ses_root')
        return {
          id,
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        };
      if (id === 'ses_a')
        return {
          id,
          parentID: 'ses_b',
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        };
      if (id === 'ses_b')
        return {
          id,
          parentID: 'ses_a',
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        };
      throw new Error(`Unexpected session ${id}`);
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs).toEqual([]);
  expect(result.sessions).toEqual([{ id: 'ses_root' }]);
});

test('enforces the 32-hop ownership boundary', async () => {
  const depth32 = { ...shell, id: 'job_32', sessionID: 'ses_32', shellID: 'sh_32' };
  const depth33 = { ...shell, id: 'job_33', sessionID: 'ses_33', shellID: 'sh_33' };
  const api: Kilo2Api = {
    request: async () => {
      throw new Error('Unexpected session enumeration');
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) return [depth32, depth33];
      if (path.startsWith('/api/shell?'))
        return [
          { id: 'sh_32', status: 'running' },
          { id: 'sh_33', status: 'running' },
        ];
      if (path.startsWith('/api/form?')) return [];
      if (path.startsWith('/api/permission/request?')) return [];
      const id = path.split('/').at(-1) ?? '';
      const location = { directory: '/workspace/app' };
      const time = { created: 1, updated: 2 };
      if (id === 'ses_root') return { id, location, time };
      const match = /^ses_(\d+)$/.exec(id);
      if (!match) throw new Error(`Unexpected session ${id}`);
      const depth = Number(match[1]);
      return { id, parentID: depth === 1 ? 'ses_root' : `ses_${depth - 1}`, location, time };
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs.map(job => job.id)).toEqual(['job_32']);
  expect(result.sessions).toHaveLength(33);
  expect(result.sessions.map(session => session.id)).not.toContain('ses_33');
});

test('caps session lookups at the inventory limit while preserving the owned prefix', async () => {
  const sessionRequests = new Map<string, number>();
  const jobs = Array.from({ length: 200 }, (_, index) => ({
    ...shell,
    id: `job_${index}`,
    sessionID: `ses_leaf_${index}`,
    shellID: `sh_${index}`,
  }));
  const api: Kilo2Api = {
    request: async () => {
      throw new Error('Unexpected session enumeration');
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) return jobs;
      if (path.startsWith('/api/shell?'))
        return jobs.map(job => ({ id: job.shellID, status: 'running' }));
      if (path.startsWith('/api/form?')) return [];
      if (path.startsWith('/api/permission/request?')) return [];
      const id = path.split('/').at(-1) ?? '';
      sessionRequests.set(id, (sessionRequests.get(id) ?? 0) + 1);
      const location = { directory: '/workspace/app' };
      const time = { created: 1, updated: 2 };
      if (id === 'ses_root') return { id, location, time };
      if (id.startsWith('ses_leaf_'))
        return { id, parentID: id.replace('leaf', 'parent'), location, time };
      if (id.startsWith('ses_parent_')) return { id, parentID: 'ses_root', location, time };
      throw new Error(`Unexpected session ${id}`);
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(sessionRequests.size).toBeLessThanOrEqual(256);
  expect([...sessionRequests.values()].every(count => count === 1)).toBe(true);
  expect(result.jobs.length).toBeGreaterThan(0);
  expect(result.jobs.map(job => job.id)).toEqual(
    Array.from({ length: result.jobs.length }, (_, index) => `job_${index}`)
  );
  expect(result.sessions.some(session => session.id === 'ses_parent_0')).toBe(true);
});

test('keeps eight session lookups in flight near the lookup cap', async () => {
  const jobs = Array.from({ length: 255 }, (_, index) => ({
    ...shell,
    id: `job_${index}`,
    sessionID: `ses_leaf_${index}`,
    shellID: `sh_${index}`,
  }));
  const lookups = new Map<string, number>();
  let active = 0;
  let started = 0;
  let maxActive = 0;
  let maxTailActive = 0;
  const api: Kilo2Api = {
    request: async () => {
      throw new Error('Unexpected session enumeration');
    },
    data: async path => {
      if (path.startsWith('/api/experimental/job?')) return jobs;
      if (path.startsWith('/api/shell?'))
        return jobs.map(job => ({ id: job.shellID, status: 'running' }));
      if (path.startsWith('/api/form?')) return [];
      if (path.startsWith('/api/permission/request?')) return [];
      const id = path.split('/').at(-1) ?? '';
      if (id === 'ses_root')
        return {
          id,
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        };
      lookups.set(id, (lookups.get(id) ?? 0) + 1);
      started += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (started > 200) maxTailActive = Math.max(maxTailActive, active);
      await Promise.resolve();
      active -= 1;
      return {
        id,
        parentID: 'ses_root',
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      };
    },
  };
  const result = await readKilo2BackgroundActivity(
    api,
    'ses_root',
    '/workspace/app',
    new AbortController().signal
  );
  expect(result.jobs).toHaveLength(255);
  expect([...lookups.values()].every(count => count === 1)).toBe(true);
  expect(maxActive).toBe(8);
  expect(maxTailActive).toBeGreaterThan(1);
});
