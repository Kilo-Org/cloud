import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import {
  createBackgroundActivityReader,
  selectBackgroundActivity,
  backgroundActivityLabel,
  backgroundActivitySummary,
  serializeBackgroundActivityReads,
  type BackgroundActivityState,
} from './background-activity';
import type {
  BackgroundActivityInventory,
  BackgroundJob,
} from '@kilocode/session-ingest-contracts';
import { cloudAgentId } from './test-helpers';

const inventory: BackgroundActivityInventory = {
  sessionID: 'ses_root',
  sessions: [
    { id: 'ses_root' },
    { id: 'ses_child', parentID: 'ses_root', title: 'Explore' },
    { id: 'ses_grandchild', parentID: 'ses_child' },
    { id: 'ses_sibling' },
  ],
  jobs: [
    {
      id: 'job_agent',
      kind: 'subagent',
      sessionID: 'ses_root',
      childSessionID: 'ses_child',
      agent: 'explore',
      description: 'Inspect commands',
      status: 'running',
      time: { started: 1 },
    },
    {
      id: 'job_shell',
      kind: 'shell',
      sessionID: 'ses_child',
      shellID: 'sh_child',
      command: 'sleep 10',
      status: 'running',
      time: { started: 1 },
    },
    {
      id: 'job_done',
      kind: 'shell',
      sessionID: 'ses_root',
      shellID: 'sh_done',
      command: 'true',
      status: 'completed',
      time: { started: 1, completed: 2 },
    },
    {
      id: 'job_sibling',
      kind: 'shell',
      sessionID: 'ses_sibling',
      shellID: 'sh_sibling',
      command: 'sleep 10',
      status: 'running',
      time: { started: 1 },
    },
  ],
  waits: [],
};

test('counts only running root and descendant jobs, deduplicated by native identity', () => {
  const items = selectBackgroundActivity({
    ...inventory,
    jobs: [...inventory.jobs, inventory.jobs[0]!],
  });
  expect(items.map(item => item.id)).toEqual(['job_agent', 'job_shell']);
  expect(items[1]).toMatchObject({ descendant: true, parentLabel: 'Explore' });
  expect(backgroundActivityLabel({ status: 'current', inventory })).toBe(
    'Background · 1 agent running · 1 shell running'
  );
  expect(backgroundActivitySummary({ status: 'current', inventory })).toBe('1 agent · 1 shell');
});

test.each(['question', 'permission'] as const)('%s waits are separate from runnable work', kind => {
  const value = { ...inventory, waits: [{ sessionID: 'ses_grandchild', kind }] };
  expect(selectBackgroundActivity(value)[0]?.waiting).toBe(true);
  expect(backgroundActivityLabel({ status: 'current', inventory: value })).toBe(
    'Background · 1 shell running · 1 needs input'
  );
  expect(backgroundActivitySummary({ status: 'current', inventory: value })).toBe(
    '1 shell · 1 needs input'
  );
});

test('the compact summary pluralizes counts and names unknown status', () => {
  const shell = inventory.jobs[1]!;
  const value = {
    ...inventory,
    jobs: [
      ...inventory.jobs,
      { ...shell, id: 'job_shell_2', shellID: 'sh_child_2' },
      { ...inventory.jobs[0]!, id: 'job_agent_2', childSessionID: 'ses_grandchild' },
    ],
  };
  expect(backgroundActivitySummary({ status: 'current', inventory: value })).toBe(
    '2 agents · 2 shells'
  );
  expect(backgroundActivitySummary({ status: 'loading' })).toBe('Checking status');
  expect(backgroundActivitySummary({ status: 'unavailable' })).toBe('Status unavailable');
});

test('computes session ancestry once instead of walking per job and wait', () => {
  let parentReads = 0;
  const depth = 120;
  const sessions = Array.from({ length: depth }, (_, index) => {
    const id = `ses_${index}`;
    if (index === 0) return { id };
    const session: { id: string; title: string; parentID?: string } = {
      id,
      title: `Agent ${index}`,
    };
    Object.defineProperty(session, 'parentID', {
      enumerable: true,
      get() {
        parentReads++;
        return `ses_${index - 1}`;
      },
    });
    return session;
  });
  const jobs: BackgroundJob[] = Array.from({ length: 20 }, (_, index) => ({
    id: `job_${index}`,
    kind: 'subagent',
    sessionID: 'ses_119',
    childSessionID: 'ses_1',
    agent: 'explore',
    description: 'Inspect',
    status: 'running',
    time: { started: 1 },
  }));
  const value: BackgroundActivityInventory = {
    sessionID: 'ses_0',
    sessions,
    jobs,
    waits: Array.from({ length: 20 }, () => ({ sessionID: 'ses_119', kind: 'question' as const })),
  };
  const items = selectBackgroundActivity(value);
  expect(items).toHaveLength(20);
  expect(items.every(item => item.waiting)).toBe(true);
  expect(parentReads).toBeLessThanOrEqual(depth);
});

test('handles session cycles, missing parents, and an omitted root session', () => {
  const job = (id: string, sessionID: string): BackgroundJob => ({
    id,
    kind: 'shell',
    sessionID,
    shellID: `sh_${id}`,
    command: 'sleep 1',
    status: 'running',
    time: { started: 1 },
  });
  const cyclic: BackgroundActivityInventory = {
    sessionID: 'ses_root',
    sessions: [
      { id: 'ses_root' },
      { id: 'ses_a', parentID: 'ses_b', title: 'A' },
      { id: 'ses_b', parentID: 'ses_a', title: 'B' },
      { id: 'ses_leaf', parentID: 'ses_a', title: 'Leaf' },
      { id: 'ses_orphan', parentID: 'ses_missing', title: 'Orphan' },
    ],
    jobs: [job('job_leaf', 'ses_leaf'), job('job_cycle', 'ses_b'), job('job_orphan', 'ses_orphan')],
    waits: [],
  };
  expect(selectBackgroundActivity(cyclic)).toEqual([]);
  const omittedRoot: BackgroundActivityInventory = {
    sessionID: 'ses_root',
    sessions: [{ id: 'ses_child', parentID: 'ses_root', title: 'Child' }],
    jobs: [job('job_child', 'ses_child')],
    waits: [],
  };
  expect(selectBackgroundActivity(omittedRoot)).toEqual([
    expect.objectContaining({
      id: 'job_child',
      descendant: true,
      parentLabel: 'Child',
      waiting: false,
    }),
  ]);
});

test('selects descendants of a cyclic session and matches waits inside the cycle', () => {
  let parentReads = 0;
  const session = (id: string, parentID: string, title: string) => {
    const value: { id: string; title: string; parentID?: string } = { id, title };
    Object.defineProperty(value, 'parentID', {
      enumerable: true,
      get() {
        parentReads++;
        return parentID;
      },
    });
    return value;
  };
  const value: BackgroundActivityInventory = {
    sessionID: 'ses_a',
    sessions: [
      session('ses_a', 'ses_b', 'Cycle A'),
      session('ses_b', 'ses_a', 'Cycle B'),
      session('ses_leaf', 'ses_b', 'Leaf'),
      session('ses_deep', 'ses_leaf', 'Deep'),
    ],
    jobs: [
      {
        id: 'job_subagent',
        kind: 'subagent',
        sessionID: 'ses_a',
        childSessionID: 'ses_b',
        agent: 'explore',
        description: 'Inspect',
        status: 'running',
        time: { started: 1 },
      },
      ...Array.from({ length: 5 }, (_, index): BackgroundJob => ({
        id: `job_deep_${index}`,
        kind: 'shell',
        sessionID: 'ses_deep',
        shellID: `sh_deep_${index}`,
        command: 'sleep 1',
        status: 'running',
        time: { started: 1 },
      })),
      {
        id: 'job_outside',
        kind: 'shell',
        sessionID: 'ses_outside',
        shellID: 'sh_outside',
        command: 'sleep 1',
        status: 'running',
        time: { started: 1 },
      },
    ],
    waits: [{ sessionID: 'ses_a', kind: 'question' }],
  };
  const items = selectBackgroundActivity(value);
  expect(items).toHaveLength(6);
  expect(items.some(item => item.id === 'job_outside')).toBe(false);
  expect(items[0]).toMatchObject({
    id: 'job_subagent',
    waiting: true,
    descendant: false,
  });
  expect(items.slice(1).every(item => item.descendant && item.parentLabel === 'Deep')).toBe(true);
  expect(items.slice(1).every(item => !item.waiting)).toBe(true);
  expect(parentReads).toBe(4);
});

test('includes a job on an omitted root session and rejects an empty ancestor', () => {
  const job = (id: string, sessionID: string): BackgroundJob => ({
    id,
    kind: 'shell',
    sessionID,
    shellID: `sh_${id}`,
    command: 'sleep 1',
    status: 'running',
    time: { started: 1 },
  });
  const absentRoot: BackgroundActivityInventory = {
    sessionID: 'ses_root',
    sessions: [],
    jobs: [job('job_root', 'ses_root')],
    waits: [],
  };
  expect(selectBackgroundActivity(absentRoot)).toEqual([
    expect.objectContaining({
      id: 'job_root',
      descendant: false,
      waiting: false,
    }),
  ]);
  const emptyRoot: BackgroundActivityInventory = {
    sessionID: '',
    sessions: [],
    jobs: [job('job_empty', '')],
    waits: [],
  };
  expect(selectBackgroundActivity(emptyRoot)).toEqual([]);
  const emptySessionJob: BackgroundActivityInventory = {
    sessionID: 'ses_root',
    sessions: [{ id: 'ses_root' }, { id: '', parentID: 'ses_root' }],
    jobs: [job('job_empty_id', '')],
    waits: [],
  };
  expect(selectBackgroundActivity(emptySessionJob)).toEqual([]);
});

test('matches shell waits at their session and labels untitled descendants', () => {
  const shell = (id: string, sessionID: string): BackgroundJob => ({
    id,
    kind: 'shell',
    sessionID,
    shellID: `sh_${id}`,
    command: 'sleep 1',
    status: 'running',
    time: { started: 1 },
  });
  const value: BackgroundActivityInventory = {
    sessionID: 'ses_root',
    sessions: [{ id: 'ses_root' }, { id: 'ses_child', parentID: 'ses_root' }],
    jobs: [shell('job_root', 'ses_root'), shell('job_child', 'ses_child')],
    waits: [{ sessionID: 'ses_child', kind: 'question' }],
  };
  const items = selectBackgroundActivity(value);
  expect(items).toEqual([
    expect.objectContaining({
      id: 'job_root',
      waiting: false,
      descendant: false,
    }),
    expect.objectContaining({
      id: 'job_child',
      waiting: true,
      descendant: true,
      parentLabel: 'Descendant agent',
    }),
  ]);
  expect(backgroundActivityLabel({ status: 'current', inventory: value })).toBe(
    'Background · 1 shell running · 1 needs input'
  );
  expect(backgroundActivitySummary({ status: 'current', inventory: value })).toBe(
    '1 shell · 1 needs input'
  );
});

test('label and summary reuse supplied items without reading the inventory again', () => {
  let parentReads = 0;
  const child: { id: string; title: string; parentID?: string } = {
    id: 'ses_child',
    title: 'Explore',
  };
  Object.defineProperty(child, 'parentID', {
    enumerable: true,
    get() {
      parentReads++;
      return 'ses_root';
    },
  });
  const value: BackgroundActivityInventory = {
    sessionID: 'ses_root',
    sessions: [{ id: 'ses_root' }, child],
    jobs: [
      {
        id: 'job_agent',
        kind: 'subagent',
        sessionID: 'ses_root',
        childSessionID: 'ses_child',
        agent: 'explore',
        description: 'Inspect',
        status: 'running',
        time: { started: 1 },
      },
      {
        id: 'job_shell',
        kind: 'shell',
        sessionID: 'ses_child',
        shellID: 'sh_child',
        command: 'sleep 1',
        status: 'running',
        time: { started: 1 },
      },
    ],
    waits: [],
  };
  const items = selectBackgroundActivity(value);
  expect(parentReads).toBe(1);
  expect(backgroundActivityLabel({ status: 'current', inventory: value }, items)).toBe(
    'Background · 1 agent running · 1 shell running'
  );
  expect(backgroundActivitySummary({ status: 'current', inventory: value }, items)).toBe(
    '1 agent · 1 shell'
  );
  expect(parentReads).toBe(1);
});

test('switching back waits for the old request, then makes a fresh read instead of reusing its inventory', async () => {
  let finish!: (value: unknown) => void;
  const read = jest
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve;
        })
    )
    .mockResolvedValue({ ...inventory, jobs: [] });
  const source = serializeBackgroundActivityReads(read);
  const sessionId = cloudAgentId('workspace_11111111-1111-4111-8111-111111111111');
  const old = new AbortController();
  const first = source({ sessionId, signal: old.signal }).catch(() => 'aborted');
  old.abort();
  const second = source({ sessionId, signal: new AbortController().signal });
  expect(read).toHaveBeenCalledTimes(1);
  finish(inventory);
  expect(await first).toBe('aborted');
  expect(await second).toEqual({ ...inventory, jobs: [] });
  expect(read).toHaveBeenCalledTimes(2);
});

describe('authoritative reader', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const advance = () => jest.advanceTimersByTimeAsync(100);

  test('coalesces lifecycle bursts and publishes an overtaken read before reading again', async () => {
    let resolve!: (value: unknown) => void;
    const read = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise(r => {
            resolve = r;
          })
      )
      .mockResolvedValue({ ...inventory, jobs: [] });
    const states: BackgroundActivityState[] = [];
    const reader = createBackgroundActivityReader({
      sessionID: 'ses_root',
      read,
      publish: state => states.push(state),
    });
    reader.start();
    await advance();
    for (let i = 0; i < 10; i++) reader.invalidate();
    await jest.advanceTimersByTimeAsync(2000);
    expect(read).toHaveBeenCalledTimes(1);
    resolve(inventory);
    await advance();
    expect(states.filter(state => state.status === 'current')).toEqual([
      { status: 'current', inventory },
    ]);
    await jest.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(states.filter(state => state.status === 'current')).toEqual([
      { status: 'current', inventory },
      { status: 'current', inventory: { ...inventory, jobs: [] } },
    ]);
    expect(states.filter(state => state.status === 'loading')).toHaveLength(1);
    reader.stop();
  });

  test('streaming invalidations do not starve a current publication', async () => {
    const read = jest.fn().mockResolvedValue(inventory);
    const states: BackgroundActivityState[] = [];
    const reader = createBackgroundActivityReader({
      sessionID: 'ses_root',
      read,
      publish: state => states.push(state),
    });
    reader.start();
    for (let i = 0; i < 50; i++) {
      reader.invalidate();
      await jest.advanceTimersByTimeAsync(50);
    }
    expect(states.filter(state => state.status === 'current').length).toBeGreaterThan(0);
    expect(read.mock.calls.length).toBeLessThanOrEqual(4);
    reader.stop();
  });

  test('stop hides the strip, and retry while stopped does nothing', async () => {
    const read = jest.fn().mockResolvedValue(inventory);
    const publish = jest.fn();
    const reader = createBackgroundActivityReader({ sessionID: 'ses_root', read, publish });
    reader.start();
    await advance();
    reader.stop();
    expect(publish).toHaveBeenLastCalledWith({ status: 'inactive' });
    reader.retry();
    await advance();
    expect(publish).toHaveBeenLastCalledWith({ status: 'inactive' });
    expect(read).toHaveBeenCalledTimes(1);
  });

  test('disconnect aborts the in-flight read and reconnect does not wait for it', async () => {
    let resolve!: (value: unknown) => void;
    const read = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise(r => {
            resolve = r;
          })
      )
      .mockResolvedValue({ ...inventory, jobs: [] });
    const states: BackgroundActivityState[] = [];
    const reader = createBackgroundActivityReader({
      sessionID: 'ses_root',
      read,
      publish: state => states.push(state),
    });
    reader.start();
    await advance();
    const firstSignal = read.mock.calls[0]![0] as AbortSignal;
    reader.stop();
    expect(firstSignal.aborted).toBe(true);
    reader.start();
    await advance();
    expect(read).toHaveBeenCalledTimes(2);
    resolve(inventory);
    await advance();
    expect(states.filter(state => state.status === 'current')).toEqual([
      { status: 'current', inventory: { ...inventory, jobs: [] } },
    ]);
    reader.stop();
  });

  test('failed reads report unavailable, retry within a bound, and support an explicit retry', async () => {
    const read = jest.fn().mockRejectedValue(new Error('offline'));
    const publish = jest.fn();
    const reader = createBackgroundActivityReader({ sessionID: 'ses_root', read, publish });
    reader.start();
    await jest.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith({ status: 'unavailable' });
    read.mockResolvedValue(inventory);
    reader.retry();
    await advance();
    expect(publish).toHaveBeenLastCalledWith({ status: 'current', inventory });
    reader.stop();
  });

  test('an offline sandbox hides the strip instead of reporting unavailable', async () => {
    const read = jest.fn().mockResolvedValue(null);
    const publish = jest.fn();
    const reader = createBackgroundActivityReader({ sessionID: 'ses_root', read, publish });
    reader.start();
    await jest.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenLastCalledWith({ status: 'inactive' });
    reader.stop();
  });

  test('a different chat response cannot restore liveness', async () => {
    const publish = jest.fn();
    const reader = createBackgroundActivityReader({
      sessionID: 'ses_other',
      read: async () => inventory,
      publish,
    });
    reader.start();
    await jest.advanceTimersByTimeAsync(5000);
    expect(publish).toHaveBeenLastCalledWith({ status: 'unavailable' });
    expect(publish.mock.calls.some(([state]) => state.status === 'current')).toBe(false);
    reader.stop();
  });
});

test('typechecks cleanly under strict downstream consumer compiler options', () => {
  const requireFromHere = createRequire(__filename);
  const tsc = resolve(dirname(requireFromHere.resolve('typescript/package.json')), 'bin/tsc');
  const entry = resolve(__dirname, 'background-activity.ts');
  const result = spawnSync(
    process.execPath,
    [
      tsc,
      '--ignoreConfig',
      '--noEmit',
      '--strict',
      '--noUncheckedIndexedAccess',
      '--exactOptionalPropertyTypes',
      '--noFallthroughCasesInSwitch',
      '--noImplicitOverride',
      '--noImplicitReturns',
      '--noPropertyAccessFromIndexSignature',
      '--noUnusedLocals',
      '--noUnusedParameters',
      '--useUnknownInCatchVariables',
      '--module',
      'ESNext',
      '--moduleResolution',
      'Bundler',
      '--target',
      'ESNext',
      '--skipLibCheck',
      entry,
    ],
    { encoding: 'utf8' }
  );
  expect({ status: result.status, output: `${result.stdout}${result.stderr}`.trim() }).toEqual({
    status: 0,
    output: '',
  });
}, 30_000);
