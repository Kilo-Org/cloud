import { describe, it, expect, vi } from 'vitest';
import {
  applySessionLiveSummaryStatus,
  decideLiveSummaryPersist,
  EMPTY_SESSION_LIVE_SUMMARY_STATE,
  failureKindForToolPart,
  foldSessionLiveSummary,
  sessionLiveSummaryChanged,
  type SessionLiveBatchItem,
} from './session-live-summary';
import { storedAssistantErrorSchema } from './stored-session-items';

const part = (
  tool: string,
  status: string,
  input: Record<string, unknown>
): SessionLiveBatchItem => ({
  type: 'part',
  data: { type: 'tool', tool, state: { status, input } },
});

const run = (batch: readonly SessionLiveBatchItem[], status: string | null = 'busy') =>
  foldSessionLiveSummary(EMPTY_SESSION_LIVE_SUMMARY_STATE, batch, status);

describe('foldSessionLiveSummary', () => {
  it('maps an editing tool to its file basename', () => {
    expect(run([part('edit', 'running', { filePath: '/home/user/project/src/index.ts' })])).toEqual(
      {
        step: { verb: 'editing', target: 'index.ts' },
        plan: null,
        changes: null,
        failure: null,
      }
    );
  });
  it('reads file paths from file_path and path keys', () => {
    expect(run([part('write', 'pending', { file_path: 'a/b/c.md' })]).step?.target).toBe('c.md');
    expect(run([part('apply_patch', 'running', { path: 'x/y.tsx' })]).step).toEqual({
      verb: 'editing',
      target: 'y.tsx',
    });
  });

  it('keeps a file basename to the characters it draws', () => {
    expect(
      run([part('edit', 'running', { filePath: 'src/report\u202Efdp.exe' })]).step?.target
    ).toBe('reportfdp.exe');
  });

  it('draws the step, command and plan step without C1 controls', () => {
    const edited = run([part('edit', 'running', { filePath: 'src/a\u0085b.ts' })]);
    expect(edited.step).toEqual({ verb: 'editing', target: 'a b.ts' });
    const ran = run([part('bash', 'running', { command: 'ls\u0080a\u009bb' })]);
    expect(ran.step).toEqual({ verb: 'running', target: 'ls a b' });
    const planned = run([
      part('todowrite', 'running', {
        todos: [{ content: 'fix\u0085the\u009bcard', status: 'in_progress' }],
      }),
    ]);
    expect(planned.plan?.current).toBe('fix the card');
  });

  it('maps read to a reading step', () => {
    expect(run([part('read', 'running', { filePath: '/tmp/a/notes.txt' })]).step).toEqual({
      verb: 'reading',
      target: 'notes.txt',
    });
  });

  it('maps bash to a running step with the trimmed command', () => {
    const long = `pnpm ${'x'.repeat(80)}`;
    const step = run([part('bash', 'running', { command: long })]).step;
    expect(step?.verb).toBe('running');
    expect(step?.target?.length).toBeLessThanOrEqual(40);
    expect(step?.target?.endsWith('…')).toBe(true);
  });

  it('maps search tools to searching with their target', () => {
    expect(run([part('grep', 'running', { pattern: 'needle' })]).step).toEqual({
      verb: 'searching',
      target: 'needle',
    });
    expect(run([part('glob', 'running', { pattern: 'src/**/*.ts' })]).step?.verb).toBe('searching');
    expect(run([part('list', 'running', { path: '/a/b/c' })]).step).toEqual({
      verb: 'searching',
      target: 'c',
    });
    expect(run([part('list', 'running', { filePath: '/a/b/dir.ts' })]).step).toEqual({
      verb: 'searching',
      target: 'dir.ts',
    });
    expect(run([part('list', 'running', { file_path: 'x/y/z.md' })]).step).toEqual({
      verb: 'searching',
      target: 'z.md',
    });
    expect(run([part('codesearch', 'running', { query: 'how does it work' })]).step?.verb).toBe(
      'searching'
    );
    expect(run([part('websearch', 'running', { query: 'drizzle jsonb' })]).step?.target).toBe(
      'drizzle jsonb'
    );
    expect(
      run([part('webfetch', 'running', { url: 'https://docs.example.com/a/b' })]).step
    ).toEqual({ verb: 'searching', target: 'docs.example.com' });
  });

  it('maps a web fetch to its host, keeping a port and falling back to the text', () => {
    expect(
      run([part('webfetch', 'running', { url: ' https://localhost:8080/a/b?q=1#top ' })]).step
    ).toEqual({ verb: 'searching', target: 'localhost:8080' });
    expect(run([part('web_fetch', 'running', { url: 'docs.example.com/a' })]).step).toEqual({
      verb: 'searching',
      target: 'docs.example.com/a',
    });
  });

  it('maps unknown tools to other with no target', () => {
    expect(run([part('task', 'running', { description: 'do it' })]).step).toEqual({
      verb: 'other',
      target: null,
    });
    expect(run([part('mcp__thing__do', 'pending', {})]).step).toEqual({
      verb: 'other',
      target: null,
    });
  });

  it('ignores a completed tool part and keeps a pending one', () => {
    const completed = run([part('edit', 'completed', { filePath: 'a.ts' })]);
    expect(completed.step).toBeNull();
    const both = run([
      part('edit', 'running', { filePath: 'a.ts' }),
      part('bash', 'completed', { command: 'ls' }),
    ]);
    expect(both.step).toEqual({ verb: 'editing', target: 'a.ts' });
  });

  it('uses the newest pending or running part when a batch carries several', () => {
    expect(
      run([
        part('read', 'running', { filePath: 'a.ts' }),
        part('bash', 'running', { command: 'ls' }),
      ]).step
    ).toEqual({ verb: 'running', target: 'ls' });
  });

  it('shows thinking for a reasoning part while busy', () => {
    expect(run([{ type: 'part', data: { type: 'reasoning' } }], 'busy').step).toEqual({
      verb: 'thinking',
      target: null,
    });
    expect(run([{ type: 'part', data: { type: 'reasoning' } }], 'idle').step).toBeNull();
  });

  it('shows thinking when the same batch reports a busy status', () => {
    const state = run(
      [
        { type: 'session_status', data: { status: 'busy' } },
        { type: 'part', data: { type: 'reasoning' } },
      ],
      null
    );
    expect(state.step).toEqual({ verb: 'thinking', target: null });
  });

  it('prefers the caller status over a status item in the same batch', () => {
    const reasoning = run(
      [
        { type: 'session_status', data: { status: 'busy' } },
        { type: 'part', data: { type: 'reasoning' } },
      ],
      'idle'
    );
    expect(reasoning.step).toBeNull();
    const failed = { ...EMPTY_SESSION_LIVE_SUMMARY_STATE, failure: { kind: 'provider' as const } };
    const next = foldSessionLiveSummary(
      failed,
      [{ type: 'session_status', data: { status: 'busy' } }],
      'idle'
    );
    expect(next.failure).toEqual({ kind: 'provider' });
  });

  it('reads a tool input record without copying or enumerating it', () => {
    const touches: string[] = [];
    const input = new Proxy(
      { command: 'ls' },
      {
        get(target, key, receiver) {
          touches.push(`get:${String(key)}`);
          return Reflect.get(target, key, receiver);
        },
        has(target, key) {
          touches.push(`has:${String(key)}`);
          return Reflect.has(target, key);
        },
        ownKeys(target) {
          touches.push('ownKeys');
          return Reflect.ownKeys(target);
        },
      }
    );
    const state = run([
      { type: 'part', data: { type: 'tool', tool: 'task', state: { status: 'running', input } } },
    ]);
    expect(state.step).toEqual({ verb: 'other', target: null });
    expect(touches).toEqual([]);
  });

  it('sums diff entries without probing or cloning them', () => {
    const touches: string[] = [];
    const entry = new Proxy(
      { file: 'a.ts', additions: 2, deletions: 1 },
      {
        has(target, key) {
          touches.push(`has:${String(key)}`);
          return Reflect.has(target, key);
        },
        ownKeys(target) {
          touches.push('ownKeys');
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, key) {
          touches.push(`descriptor:${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      }
    );
    expect(run([{ type: 'session_diff', data: [entry] }]).changes).toEqual({
      files: 1,
      added: 2,
      removed: 1,
    });
    expect(touches).toEqual([]);
  });

  it('never uses text part content', () => {
    const state = run([{ type: 'part', data: { type: 'text', text: 'secret prompt' } }]);
    expect(JSON.stringify(state)).not.toContain('secret prompt');
    expect(state.step).toBeNull();
  });

  it('builds the plan from todowrite todos, excluding cancelled', () => {
    const state = run([
      part('todowrite', 'running', {
        todos: [
          { content: 'first', status: 'completed' },
          { content: 'second', status: 'in_progress' },
          { content: 'third', status: 'pending' },
          { content: 'fourth', status: 'cancelled' },
        ],
      }),
    ]);
    expect(state.plan).toEqual({ done: 1, total: 3, current: 'second' });
  });

  it('counts a todo with an unknown status as an outstanding step', () => {
    const state = run([
      part('todowrite', 'running', {
        todos: [
          { content: 'one', status: 'completed' },
          { content: 'two', status: 'in_progress' },
          { content: 'queued', status: 'queued' },
        ],
      }),
    ]);
    expect(state.plan).toEqual({ done: 1, total: 3, current: 'two' });
  });

  it('keeps a plan of only unknown statuses and marks none done or current', () => {
    const state = run([
      part('todowrite', 'running', {
        todos: [
          { content: 'a', status: 'complete' },
          { content: 'b', status: 'done' },
        ],
      }),
    ]);
    expect(state.plan).toEqual({ done: 0, total: 2, current: null });
  });

  it('drops the plan when every todo is cancelled', () => {
    const state = run([
      part('todowrite', 'running', { todos: [{ content: 'never', status: 'cancelled' }] }),
    ]);
    expect(state.plan).toBeNull();
  });

  it('builds the plan from a completed todowrite part', () => {
    expect(
      run([part('todowrite', 'completed', { todos: [{ content: 'done', status: 'completed' }] })])
    ).toEqual({
      step: null,
      plan: { done: 1, total: 1, current: null },
      changes: null,
      failure: null,
    });
  });

  it('reads a tool part that omits its input', () => {
    expect(
      run(
        [{ type: 'part', data: { type: 'tool', tool: 'bash', state: { status: 'running' } } }],
        'busy'
      ).step
    ).toEqual({ verb: 'running', target: null });
    expect(failureKindForToolPart({ type: 'tool', tool: 'bash', state: { status: 'error' } })).toBe(
      'tool'
    );
  });

  it('sums the session diff snapshot', () => {
    const state = run([
      {
        type: 'session_diff',
        data: [
          { file: 'a.ts', additions: 3, deletions: 1 },
          { file: 'b.ts', additions: 2, deletions: 4 },
        ],
      },
    ]);
    expect(state.changes).toEqual({ files: 2, added: 5, removed: 5 });
  });

  it('reads an empty diff as no changes', () => {
    expect(run([{ type: 'session_diff', data: [] }]).changes).toEqual({
      files: 0,
      added: 0,
      removed: 0,
    });
  });

  it('treats omitted diff counts as zero and clamps negative counts', () => {
    const state = run([
      {
        type: 'session_diff',
        data: [
          { file: 'a.ts' },
          { file: 'b.ts', additions: -3, deletions: -2 },
          { file: 'c.ts', additions: 4, deletions: -1 },
        ],
      },
    ]);
    expect(state.changes).toEqual({ files: 3, added: 4, removed: 0 });
  });

  it('maps assistant errors to failure kinds', () => {
    const message = (error: Record<string, unknown>): SessionLiveBatchItem => ({
      type: 'message',
      data: { role: 'assistant', error },
    });
    expect(
      run([message({ name: 'ProviderAuthError', data: { providerID: 'p', message: 'x' } })], null)
        .failure
    ).toEqual({ kind: 'provider' });
    expect(
      run([message({ name: 'APIError', data: { message: 'x', isRetryable: true } })], null).failure
    ).toEqual({ kind: 'provider' });
    expect(
      run([message({ name: 'MessageAbortedError', data: { message: 'x' } })], null).failure
    ).toEqual({ kind: 'cancelled' });
    expect(run([message({ name: 'UnknownError', data: { message: 'x' } })], null).failure).toEqual({
      kind: 'other',
    });
  });

  it('ignores malformed message items and non-assistant errors', () => {
    for (const data of [null, 'message', [], {}]) {
      expect(run([{ type: 'message', data }], null).failure).toBeNull();
    }
    const parse = vi.spyOn(storedAssistantErrorSchema, 'safeParse');
    try {
      expect(
        run(
          [
            {
              type: 'message',
              data: {
                role: 'user',
                error: { name: 'APIError', data: { message: 'x', isRetryable: true } },
              },
            },
          ],
          null
        ).failure
      ).toBeNull();
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('reads a message without enumerating or cloning it', () => {
    const touches: string[] = [];
    const message = new Proxy(
      {
        role: 'assistant',
        error: { name: 'APIError', data: { message: 'x', isRetryable: true } },
      },
      {
        has(target, key) {
          touches.push(`has:${String(key)}`);
          return Reflect.has(target, key);
        },
        ownKeys(target) {
          touches.push('ownKeys');
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, key) {
          touches.push(`descriptor:${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      }
    );
    expect(run([{ type: 'message', data: message }], null).failure).toEqual({
      kind: 'provider',
    });
    expect(touches).toEqual([]);
  });

  it('accepts an assistant error with only a name and rejects a non-object error', () => {
    expect(
      run([{ type: 'message', data: { role: 'assistant', error: { name: 'APIError' } } }], null)
        .failure
    ).toEqual({ kind: 'provider' });
    expect(
      run([{ type: 'message', data: { role: 'assistant', error: 'boom' } }], null).failure
    ).toBeNull();
  });

  it('maps session_close reasons to failure kinds', () => {
    expect(run([{ type: 'session_close', data: { reason: 'error' } }], null).failure).toEqual({
      kind: 'other',
    });
    expect(run([{ type: 'session_close', data: { reason: 'interrupted' } }], null).failure).toEqual(
      {
        kind: 'cancelled',
      }
    );
    // A queued follow-up handoff is not a stop, so it shows no failure.
    expect(
      run([{ type: 'session_close', data: { reason: 'superseded' } }], null).failure
    ).toBeNull();
  });

  it('keeps a tool failure when a completed close follows it', () => {
    const state = run(
      [
        part('bash', 'error', { command: 'false' }),
        { type: 'session_close', data: { reason: 'completed' } },
        { type: 'session_status', data: { status: 'idle' } },
      ],
      null
    );
    expect(applySessionLiveSummaryStatus(state, 'idle').failure).toEqual({ kind: 'tool' });
  });

  it('reads an errored tool part as a tool failure', () => {
    const state = run([part('bash', 'error', { command: 'false' })], null);
    expect(state.failure).toEqual({ kind: 'tool' });
    expect(state.step).toBeNull();
  });

  it('reports only an errored tool part as a tool failure', () => {
    for (const status of ['pending', 'running', 'completed']) {
      expect(failureKindForToolPart(part('bash', status, {}).data)).toBeNull();
    }
    expect(failureKindForToolPart(part('bash', 'error', {}).data)).toBe('tool');
  });

  it('clears the failure when the batch reports a new turn', () => {
    const failed = run(
      [
        {
          type: 'message',
          data: {
            role: 'assistant',
            error: { name: 'APIError', data: { message: 'boom', isRetryable: true } },
          },
        },
      ],
      null
    );
    expect(failed.failure).toEqual({ kind: 'provider' });
    const next = foldSessionLiveSummary(
      failed,
      [part('edit', 'running', { filePath: 'a.ts' })],
      'busy'
    );
    expect(next.failure).toBeNull();
  });

  it('keeps the prior failure when no status transition is reported', () => {
    const failed = run([{ type: 'session_close', data: { reason: 'error' } }], null);
    const next = foldSessionLiveSummary(failed, [part('bash', 'running', { command: 'ls' })], null);
    expect(next.failure).toEqual({ kind: 'other' });
  });

  it('clears the prior failure when the batch reports a busy status', () => {
    const failed = { ...EMPTY_SESSION_LIVE_SUMMARY_STATE, failure: { kind: 'provider' as const } };
    const next = foldSessionLiveSummary(
      failed,
      [{ type: 'session_status', data: { status: 'busy' } }],
      null
    );
    expect(next.failure).toBeNull();
  });

  it('handles a batch item only under its own type', () => {
    const messageFields = {
      type: 'text',
      role: 'assistant',
      error: { name: 'APIError', data: { message: 'x', isRetryable: true } },
    };
    expect(run([{ type: 'part', data: messageFields }], null).failure).toBeNull();
    expect(
      run([{ type: 'session_status', data: { status: 'idle', reason: 'error' } }], 'idle').failure
    ).toBeNull();
    const failed = { ...EMPTY_SESSION_LIVE_SUMMARY_STATE, failure: { kind: 'provider' as const } };
    const decoyDiff = Object.assign([{ file: 'a.ts' }], { status: 'busy', reason: 'error' });
    expect(
      foldSessionLiveSummary(failed, [{ type: 'session_diff', data: decoyDiff }], null).failure
    ).toEqual({ kind: 'provider' });
  });

  it('keeps the other summary fields when a batch carries a part or message', () => {
    const active = {
      step: { verb: 'reading' as const, target: 'notes.txt' },
      plan: { done: 1, total: 2, current: 'two' },
      changes: { files: 2, added: 3, removed: 1 },
      failure: { kind: 'tool' as const },
    };
    expect(
      foldSessionLiveSummary(active, [part('bash', 'running', { command: 'ls' })], null)
    ).toEqual({
      step: { verb: 'running', target: 'ls' },
      plan: active.plan,
      changes: active.changes,
      failure: active.failure,
    });
    expect(
      foldSessionLiveSummary(active, [{ type: 'part', data: { type: 'text', text: 'x' } }], null)
    ).toEqual(active);
    expect(
      foldSessionLiveSummary(active, [{ type: 'message', data: { role: 'user' } }], null)
    ).toEqual(active);
  });

  it('applies a busy transition by clearing the failure', () => {
    const failed = { ...EMPTY_SESSION_LIVE_SUMMARY_STATE, failure: { kind: 'provider' as const } };
    expect(applySessionLiveSummaryStatus(failed, 'busy').failure).toBeNull();
  });

  it('applies an idle transition by clearing the step and plan', () => {
    const active = {
      step: { verb: 'editing' as const, target: 'a.ts' },
      plan: { done: 1, total: 2, current: 'b' },
      changes: { files: 1, added: 1, removed: 0 },
      failure: null,
    };
    const idle = applySessionLiveSummaryStatus(active, 'idle');
    expect(idle.step).toBeNull();
    expect(idle.plan).toBeNull();
    expect(idle.changes).toEqual({ files: 1, added: 1, removed: 0 });
  });

  it.each(['busy', 'working', 'running'])(
    'applies a %s transition by clearing only the failure',
    status => {
      const active = {
        step: { verb: 'editing' as const, target: 'a.ts' },
        plan: { done: 1, total: 2, current: 'b' },
        changes: { files: 1, added: 1, removed: 0 },
        failure: { kind: 'provider' as const },
      };
      expect(applySessionLiveSummaryStatus(active, status)).toEqual({
        ...active,
        failure: null,
      });
    }
  );

  it.each(['idle', 'failed'])(
    'applies a %s transition by clearing only the step and plan',
    status => {
      const active = {
        step: { verb: 'editing' as const, target: 'a.ts' },
        plan: { done: 1, total: 2, current: 'b' },
        changes: { files: 1, added: 1, removed: 0 },
        failure: { kind: 'tool' as const },
      };
      const next = applySessionLiveSummaryStatus(active, status);
      expect(next.step).toBeNull();
      expect(next.plan).toBeNull();
      expect(next.changes).toEqual(active.changes);
      expect(next.failure).toEqual(active.failure);
    }
  );

  it('leaves the summary unchanged for an unclassified status', () => {
    const active = {
      step: { verb: 'editing' as const, target: 'a.ts' },
      plan: { done: 1, total: 2, current: 'b' },
      changes: { files: 1, added: 1, removed: 0 },
      failure: { kind: 'tool' as const },
    };
    expect(applySessionLiveSummaryStatus(active, 'question')).toBe(active);
    expect(applySessionLiveSummaryStatus(active, null)).toBe(active);
  });

  it('reports a visible change only when a drawn field moves', () => {
    const base = {
      ...EMPTY_SESSION_LIVE_SUMMARY_STATE,
      step: { verb: 'editing' as const, target: 'a' },
    };
    expect(sessionLiveSummaryChanged(base, { ...base })).toBe(false);
    expect(
      sessionLiveSummaryChanged(base, { ...base, step: { verb: 'reading', target: 'a' } })
    ).toBe(true);
  });

  it('detects a summary field appearing or disappearing', () => {
    const empty = EMPTY_SESSION_LIVE_SUMMARY_STATE;
    const step = { ...empty, step: { verb: 'editing' as const, target: 'a' } };
    const plan = { ...empty, plan: { done: 1, total: 2, current: 'b' } };
    const changes = { ...empty, changes: { files: 2, added: 3, removed: 4 } };
    const failure = { ...empty, failure: { kind: 'tool' as const } };
    for (const state of [step, plan, changes, failure]) {
      expect(sessionLiveSummaryChanged(empty, state)).toBe(true);
      expect(sessionLiveSummaryChanged(state, empty)).toBe(true);
    }
  });

  it('compares every drawn field of the summary', () => {
    const base = {
      step: { verb: 'editing' as const, target: 'a' },
      plan: { done: 1, total: 2, current: 'b' },
      changes: { files: 2, added: 3, removed: 4 },
      failure: { kind: 'tool' as const },
    };
    expect(sessionLiveSummaryChanged(base, { ...base })).toBe(false);
    expect(
      sessionLiveSummaryChanged(base, { ...base, step: { verb: 'editing', target: 'z' } })
    ).toBe(true);
    expect(sessionLiveSummaryChanged(base, { ...base, plan: { ...base.plan, done: 0 } })).toBe(
      true
    );
    expect(sessionLiveSummaryChanged(base, { ...base, plan: { ...base.plan, total: 3 } })).toBe(
      true
    );
    expect(
      sessionLiveSummaryChanged(base, { ...base, plan: { ...base.plan, current: null } })
    ).toBe(true);
    expect(
      sessionLiveSummaryChanged(base, { ...base, changes: { ...base.changes, files: 1 } })
    ).toBe(true);
    expect(
      sessionLiveSummaryChanged(base, { ...base, changes: { ...base.changes, added: 0 } })
    ).toBe(true);
    expect(
      sessionLiveSummaryChanged(base, { ...base, changes: { ...base.changes, removed: 5 } })
    ).toBe(true);
    expect(sessionLiveSummaryChanged(base, { ...base, failure: { kind: 'provider' } })).toBe(true);
  });

  it('compares summary fields without serializing them', () => {
    const previous = {
      step: { verb: 'editing' as const, target: 'a' },
      plan: { done: 1, total: 2, current: 'b' },
      changes: { files: 2, added: 3, removed: 4 },
      failure: { kind: 'tool' as const },
    };
    const next = {
      step: { verb: 'editing' as const, target: 'a' },
      plan: { done: 1, total: 2, current: 'b' },
      changes: { files: 2, added: 3, removed: 4 },
      failure: { kind: 'tool' as const },
    };
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      expect(sessionLiveSummaryChanged(previous, next)).toBe(false);
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  it('treats equal summary fields as unchanged regardless of key order', () => {
    const previous = {
      step: { verb: 'editing' as const, target: 'a' },
      plan: { done: 1, total: 2, current: 'b' },
      changes: { files: 2, added: 3, removed: 4 },
      failure: { kind: 'tool' as const },
    };
    const next = {
      failure: { kind: 'tool' as const },
      changes: { removed: 4, added: 3, files: 2 },
      plan: { current: 'b', total: 2, done: 1 },
      step: { target: 'a', verb: 'editing' as const },
    };
    expect(sessionLiveSummaryChanged(previous, next)).toBe(false);
  });

  it('accepts a tool part with an omitted input', () => {
    const state = run([
      {
        type: 'part',
        data: { type: 'tool', tool: 'bash', state: { status: 'running' } },
      },
    ]);
    expect(state.step).toEqual({ verb: 'running', target: null });
    expect(failureKindForToolPart({ type: 'tool', tool: 'bash', state: { status: 'error' } })).toBe(
      'tool'
    );
  });

  it('ignores malformed tool parts and rejects malformed diff entries', () => {
    const malformed: unknown[] = [
      null,
      'tool',
      [],
      {},
      { type: 'tool', tool: 'bash' },
      { type: 'tool', tool: 1, state: { status: 'running' } },
      { type: 'tool', tool: 'bash', state: null },
      { type: 'tool', tool: 'bash', state: { status: 'unknown' } },
      {
        type: 'tool',
        tool: 'todowrite',
        state: { status: 'unknown', input: { todos: [{ content: 'x', status: 'pending' }] } },
      },
      { type: 'tool', tool: 'bash', state: { status: 'running', input: [] } },
      { type: 'tool', tool: 'bash', state: { status: 'running', input: null } },
      { type: 'tool', tool: 'bash', state: { status: 'running', input: 'ls' } },
      { type: 'tool', tool: 'bash', state: { status: 'running', input: 1 } },
      { type: 'tool', tool: 'bash', state: { status: 'error', input: [] } },
      { type: 'tool', tool: [], state: { status: 'running' } },
      { type: 1, tool: 'bash', state: { status: 'running' } },
    ];
    for (const raw of malformed) {
      expect(failureKindForToolPart(raw)).toBeNull();
      expect(run([{ type: 'part', data: raw }], 'busy')).toEqual(EMPTY_SESSION_LIVE_SUMMARY_STATE);
    }
    expect(failureKindForToolPart(part('bash', 'error', { command: 'false' }).data)).toBe('tool');

    const badDiffs: unknown[] = [
      null,
      {},
      [null],
      [[]],
      [{}],
      [{ file: 1 }],
      [{ file: 'a.ts', additions: '1' }],
      [{ file: 'a.ts', additions: Number.NaN }],
      [{ file: 'a.ts', additions: null }],
      [{ file: 'a.ts', deletions: Infinity }],
      [{ file: 'a.ts', deletions: null }],
    ];
    for (const data of badDiffs) {
      expect(run([{ type: 'session_diff', data }]).changes).toBeNull();
    }
  });

  it('validates assistant errors only when a message carries one', () => {
    const parse = vi.spyOn(storedAssistantErrorSchema, 'safeParse');
    try {
      run([{ type: 'message', data: { role: 'assistant' } }], null);
      run([{ type: 'message', data: { role: 'assistant', error: undefined } }], null);
      run([{ type: 'message', data: { role: 'user' } }], null);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  it('scans only the final session_diff snapshot in a batch', () => {
    const touches: string[] = [];
    const supersededEntry = new Proxy(
      { file: 'old.ts', additions: 10, deletions: 5 },
      {
        get(target, key, receiver) {
          touches.push(`get:${String(key)}`);
          return Reflect.get(target, key, receiver);
        },
        has(target, key) {
          touches.push(`has:${String(key)}`);
          return Reflect.has(target, key);
        },
        ownKeys(target) {
          touches.push('ownKeys');
          return Reflect.ownKeys(target);
        },
      }
    );
    const state = run([
      { type: 'session_diff', data: [supersededEntry] },
      { type: 'session_diff', data: [{ file: 'new.ts', additions: 4, deletions: 2 }] },
    ]);
    expect(state.changes).toEqual({ files: 1, added: 4, removed: 2 });
    expect(touches).toEqual([]);
    expect(
      run([
        { type: 'session_diff', data: [{ file: 'old.ts', additions: 1, deletions: 0 }] },
        { type: 'session_diff', data: null },
      ]).changes
    ).toBeNull();
  });

  it('derives step and plan only from the final winning part in a batch', () => {
    const stepTouches: string[] = [];
    const supersededStepInput = new Proxy(
      { filePath: 'src/superseded.ts' },
      {
        get(target, key, receiver) {
          stepTouches.push(`get:${String(key)}`);
          return Reflect.get(target, key, receiver);
        },
      }
    );
    const todoTouches: string[] = [];
    const supersededTodoInput = new Proxy(
      { todos: [{ content: 'old', status: 'in_progress' }] },
      {
        get(target, key, receiver) {
          todoTouches.push(`get:${String(key)}`);
          return Reflect.get(target, key, receiver);
        },
      }
    );
    const state = run([
      part('edit', 'running', supersededStepInput),
      part('todowrite', 'running', supersededTodoInput),
      part('bash', 'running', { command: 'pnpm test' }),
      part('todowrite', 'completed', { todos: [{ content: 'final', status: 'completed' }] }),
    ]);
    expect(state.step).toEqual({ verb: 'running', target: 'pnpm test' });
    expect(state.plan).toEqual({ done: 1, total: 1, current: null });
    expect(stepTouches).toEqual([]);
    expect(todoTouches).toEqual([]);
  });

  it('skips assistant error parsing when the turn is busy or superseded by a later failure', () => {
    const apiError = { name: 'APIError', data: { message: 'x', isRetryable: true } };
    const abortedError = { name: 'MessageAbortedError', data: { message: 'stop' } };
    const parse = vi.spyOn(storedAssistantErrorSchema, 'safeParse');
    try {
      expect(
        run([{ type: 'message', data: { role: 'assistant', error: apiError } }], 'busy').failure
      ).toBeNull();
      expect(
        run(
          [
            { type: 'message', data: { role: 'assistant', error: apiError } },
            { type: 'session_status', data: { status: 'busy' } },
          ],
          null
        ).failure
      ).toBeNull();
      expect(
        run(
          [
            { type: 'message', data: { role: 'assistant', error: apiError } },
            { type: 'session_close', data: { reason: 'error' } },
          ],
          null
        ).failure
      ).toEqual({ kind: 'other' });
      expect(
        run(
          [
            { type: 'message', data: { role: 'assistant', error: apiError } },
            part('bash', 'error', { command: 'false' }),
          ],
          null
        ).failure
      ).toEqual({ kind: 'tool' });
      expect(parse).not.toHaveBeenCalled();

      expect(
        run(
          [
            { type: 'message', data: { role: 'assistant', error: apiError } },
            { type: 'message', data: { role: 'assistant', error: abortedError } },
          ],
          null
        ).failure
      ).toEqual({ kind: 'cancelled' });
      expect(parse).toHaveBeenCalledTimes(1);

      expect(
        run(
          [
            { type: 'message', data: { role: 'assistant', error: apiError } },
            { type: 'message', data: { role: 'assistant', error: { name: 'APIError' } } },
          ],
          null
        ).failure
      ).toEqual({ kind: 'provider' });

      expect(
        run(
          [
            part('bash', 'error', { command: 'false' }),
            { type: 'message', data: { role: 'assistant', error: 'boom' } },
          ],
          null
        ).failure
      ).toEqual({ kind: 'tool' });

      expect(
        run(
          [
            { type: 'message', data: { role: 'assistant', error: apiError } },
            { type: 'session_close', data: { reason: 'completed' } },
          ],
          null
        ).failure
      ).toEqual({ kind: 'provider' });
    } finally {
      parse.mockRestore();
    }
  });
});

describe('decideLiveSummaryPersist', () => {
  it('always persists on a status transition or a failure change', () => {
    expect(
      decideLiveSummaryPersist({
        nowMs: 1_000,
        statusTransition: true,
        failureChanged: false,
        lastPersistedAtMs: 999,
      })
    ).toBe(true);
    expect(
      decideLiveSummaryPersist({
        nowMs: 1_000,
        statusTransition: false,
        failureChanged: true,
        lastPersistedAtMs: 999,
      })
    ).toBe(true);
  });

  it('throttles a plain change to one write per window', () => {
    expect(
      decideLiveSummaryPersist({
        nowMs: 5_000,
        statusTransition: false,
        failureChanged: false,
        lastPersistedAtMs: 4_000,
      })
    ).toBe(false);
    expect(
      decideLiveSummaryPersist({
        nowMs: 15_000,
        statusTransition: false,
        failureChanged: false,
        lastPersistedAtMs: 4_000,
      })
    ).toBe(true);
    expect(
      decideLiveSummaryPersist({
        nowMs: 1,
        statusTransition: false,
        failureChanged: false,
        lastPersistedAtMs: null,
      })
    ).toBe(true);
  });
});
