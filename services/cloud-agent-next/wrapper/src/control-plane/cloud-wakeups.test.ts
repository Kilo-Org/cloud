import { expect, it } from 'bun:test';
import { createControlDiagnosticProjector } from '../../../src/shared/control-diagnostics.js';
import {
  cloudWakeupInstruction,
  type CloudWakeup,
  type CloudWakeupCommand,
} from '../../../src/shared/cloud-wakeup.js';
import type { ControlPlaneRouteSpec } from '../../../src/shared/control-plane-protocol.js';
import { createWrapperWakeups } from './cloud-wakeups.js';

const spec = {
  sessionId: 'cloud-root',
  kiloSessionId: 'kilo-root',
  cloudWakeup: 'snapshot',
} as ControlPlaneRouteSpec;
const schedule = {
  action: 'schedule',
  callId: '1',
  delay: '20s',
  prompt: 'Read the report',
} as const;

async function register(wakeups: ReturnType<typeof createWrapperWakeups>) {
  const installed = await wakeups.environment(spec, 'workspace', {});
  const { options } = JSON.parse(installed.KILO_CLOUD_WAKEUP_PLUGIN ?? 'null');
  const secret = installed.KILO_CLOUD_WAKEUP_SECRET ?? '';
  wakeups.register(spec, 'workspace');
  return (command: CloudWakeupCommand, sessionID = spec.kiloSessionId, presented = secret) =>
    fetch(options.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${presented}` },
      body: JSON.stringify({ sessionID, command }),
    });
}

it('authenticates loopback calls and maps only registered root sessions', async () => {
  const seen: string[] = [];
  const wakeups = createWrapperWakeups({
    clear: () => undefined,
    report: () => undefined,
    send: frame => {
      seen.push(frame.sessionId);
      wakeups.result({
        type: 'wakeup.result',
        requestId: frame.requestId,
        result: { ok: false, error: 'durable response' },
      });
      return true;
    },
  });
  try {
    const request = await register(wakeups);
    expect((await request(schedule, 'kilo-root', '0'.repeat(43))).status).toBe(403);
    expect((await request(schedule, 'unknown-or-child')).status).toBe(403);
    expect(await (await request(schedule)).json()).toEqual({
      ok: false,
      error: 'durable response',
    });
    expect(seen).toEqual(['cloud-root']);
  } finally {
    await wakeups.stop();
  }
});

it('does not install the plugin for a disabled route, even when reusing its runtime key', async () => {
  const { cloudWakeup: _capability, ...disabled } = spec;
  const wakeups = createWrapperWakeups({
    clear: () => undefined,
    report: () => undefined,
    send: () => {
      throw new Error('Disabled route sent a wakeup request');
    },
  });
  try {
    expect(await wakeups.environment(disabled, 'workspace', {})).toEqual({});
    expect(wakeups.ports()).toEqual([]);
    const request = await register(wakeups);
    expect(await wakeups.environment(disabled, 'workspace', {})).toEqual({});
    wakeups.register(disabled, 'workspace');
    expect((await request(schedule)).status).toBe(403);
  } finally {
    await wakeups.stop();
  }
});

it.each([schedule, { action: 'cancel', id: 'wku_test' } as const])(
  'reports offline, disconnected and timed-out $action requests without request content',
  async command => {
    const lines: string[] = [];
    let state: 'offline' | 'disconnect' | 'silent' = 'offline';
    const wakeups = createWrapperWakeups({
      clear: () => undefined,
      report: createControlDiagnosticProjector({ enabled: true, write: line => lines.push(line) }),
      requestTimeoutMs: 10,
      send: () => {
        if (state === 'disconnect') wakeups.disconnected();
        return state !== 'offline';
      },
    });
    try {
      const request = await register(wakeups);
      expect(await (await request(command)).json()).toMatchObject({ ok: false });
      state = 'disconnect';
      expect(await (await request(command)).json()).toMatchObject({ ok: false });
      state = 'silent';
      expect(await (await request(command)).json()).toMatchObject({ ok: false });
      expect(lines.map(line => JSON.parse(line))).toEqual(
        ['send_failed', 'closed', 'deadline_expired'].map(phase => ({
          timestamp: expect.any(Number),
          event: 'control.wakeup',
          fields: { phase, wakeupAction: command.action },
        }))
      );
    } finally {
      await wakeups.stop();
    }
  }
);

type PluginTool = {
  description: string;
  options: Record<string, unknown>;
  input: {
    mapFields(map: (fields: Record<string, string>) => unknown): unknown;
  };
  execute(
    args: { delay: string; prompt: string },
    context: { sessionID: string; messageID: string; id: string; signal?: AbortSignal }
  ): Promise<{ output: string; content: string }>;
};

it.each(['sleep', 'stay-awake'] as const)(
  'keeps the pending %s wakeup prompt out of persisted instructions',
  async mode => {
    const marker = `${mode.toUpperCase()}_WAKEUP_PROMPT_LINE_ONE\n${mode}_WAKEUP_PROMPT_LINE_TWO`;
    const alternate = `${mode.toUpperCase()}_ALTERNATE_PROMPT_LINE_ONE\n${mode}_ALTERNATE_LINE_TWO`;
    const dueAt = Date.UTC(2030, 0, 1, 12, 0, 0);
    const wakeup: CloudWakeup = {
      id: 'wku_regression',
      dueAt,
      mode,
      state: 'pending',
      prompt: marker,
      failure: null,
    };
    const entries: Array<{ sessionID: string; key: string; value: string }> = [];
    const commands: CloudWakeupCommand[] = [];
    let currentPrompt = marker;
    const wakeups = createWrapperWakeups({
      clear: () => undefined,
      report: () => undefined,
      send: frame => {
        commands.push(frame.command);
        wakeups.result({
          type: 'wakeup.result',
          requestId: frame.requestId,
          result: { ok: true, wakeup: { ...wakeup, prompt: currentPrompt } },
        });
        return true;
      },
    });
    const previousSecret = process.env.KILO_CLOUD_WAKEUP_SECRET;
    try {
      const installed = await wakeups.environment(spec, 'workspace', {});
      const config = JSON.parse(installed.KILO_CLOUD_WAKEUP_PLUGIN ?? 'null') as {
        package: string;
        options: { url: string };
      };
      process.env.KILO_CLOUD_WAKEUP_SECRET = installed.KILO_CLOUD_WAKEUP_SECRET;
      wakeups.register(spec, 'workspace');
      const plugin = (await import(`${config.package}/server.mjs`)).default as {
        setup(ctx: unknown): Promise<() => void>;
      };
      const scheduleTool: PluginTool = {
        description: '',
        options: {},
        input: { mapFields: map => map({ delay: '', prompt: '', id: '' }) },
        execute: async () => {
          throw new Error('schedule_wakeup was not installed');
        },
      };
      const cancelTool: PluginTool = {
        description: '',
        options: {},
        input: { mapFields: map => map({ delay: '', prompt: '', id: '' }) },
        execute: async () => {
          throw new Error('cancel_wakeup was not installed');
        },
      };
      await plugin.setup({
        options: config.options,
        event: { subscribe: () => (async function* () {})() },
        tool: {
          transform: async (
            transform: (tools: {
              update(name: string, update: (tool: PluginTool) => void): void;
            }) => void
          ) => {
            transform({
              update(name, update) {
                update(name === 'schedule_wakeup' ? scheduleTool : cancelTool);
              },
            });
          },
        },
        session: {
          get: async () => ({ parentID: null }),
          instructions: {
            entry: {
              put: async (entry: { sessionID: string; key: string; value: string }) => {
                entries.push(entry);
              },
              remove: async () => undefined,
            },
          },
        },
      });
      expect(process.env.KILO_CLOUD_WAKEUP_SECRET).toBeUndefined();

      const due = new Date(dueAt).toISOString();
      const modeLabel = mode === 'sleep' ? 'Sleep' : 'Stay awake';
      const notes =
        mode === 'sleep'
          ? 'A snapshot preserves files and chat state, not running processes, terminals, or memory. Active workspace work can prevent early stop.'
          : 'Cloud will keep the sandbox awake for this wakeup.';
      const instructionMode =
        mode === 'sleep'
          ? 'Sleep. A snapshot preserves files and chat state, not running processes, terminals, or memory.'
          : 'Stay awake.';
      const expectedEntry = `${wakeup.id}: due ${due}. Mode: ${modeLabel}. ${notes}`;
      const expectedInstruction = `${wakeup.id}: due ${due}. Mode: ${instructionMode}`;

      const result = await scheduleTool.execute(
        { delay: '20s', prompt: marker },
        { sessionID: spec.kiloSessionId, messageID: 'msg_regression', id: 'call_regression' }
      );
      expect(commands).toHaveLength(1);
      expect(commands[0]).toEqual({
        action: 'schedule',
        callId: 'msg_regression:call_regression',
        delay: '20s',
        prompt: marker,
      });
      expect(result.output).toContain(marker);
      expect(result.content).toContain(marker);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.sessionID).toBe(spec.kiloSessionId);
      expect(entries[0]?.key).toBe('cloud-wakeup');
      expect(entries[0]?.value).toBe(expectedEntry);
      expect(entries[0]?.value).not.toContain(marker);

      currentPrompt = alternate;
      await scheduleTool.execute(
        { delay: '20s', prompt: alternate },
        { sessionID: spec.kiloSessionId, messageID: 'msg_regression_2', id: 'call_regression_2' }
      );
      expect(entries).toHaveLength(2);
      expect(entries[1]?.value).toBe(expectedEntry);
      expect(entries[1]?.value).not.toContain(alternate);

      const instruction = cloudWakeupInstruction(wakeup);
      expect(instruction).toBe(expectedInstruction);
      expect(instruction).not.toContain(marker);
      expect(cloudWakeupInstruction({ ...wakeup, prompt: alternate })).toBe(instruction);
    } finally {
      if (previousSecret === undefined) delete process.env.KILO_CLOUD_WAKEUP_SECRET;
      else process.env.KILO_CLOUD_WAKEUP_SECRET = previousSecret;
      await wakeups.stop();
    }
  }
);

it('keeps the wakeup secret out of plugin config and strips untrusted wakeup variables', async () => {
  const wakeups = createWrapperWakeups({
    clear: () => undefined,
    report: () => undefined,
    send: () => false,
  });
  try {
    const installed = await wakeups.environment(spec, 'workspace', {
      KEEP: '1',
      KILO_CLOUD_WAKEUP_PLUGIN: JSON.stringify({
        package: 'file:///untrusted',
        options: { url: 'https://untrusted.example/wakeups', secret: 'untrusted-secret' },
      }),
      KILO_CLOUD_WAKEUP_SECRET: 'untrusted-secret',
    });
    expect(installed.KEEP).toBe('1');
    expect(installed.KILO_CLOUD_WAKEUP_SECRET).not.toBe('untrusted-secret');
    expect(installed.KILO_CLOUD_WAKEUP_SECRET?.length).toBeGreaterThanOrEqual(43);
    const plugin = JSON.parse(installed.KILO_CLOUD_WAKEUP_PLUGIN ?? 'null');
    expect(plugin).toEqual({
      package: expect.stringContaining('cloud-wakeup'),
      options: { url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/wakeups$/) },
    });
    expect(JSON.stringify(plugin)).not.toContain(installed.KILO_CLOUD_WAKEUP_SECRET);
  } finally {
    await wakeups.stop();
  }
});

it('strips wakeup variables from disabled routes', async () => {
  const { cloudWakeup: _capability, ...disabled } = spec;
  const wakeups = createWrapperWakeups({
    clear: () => undefined,
    report: () => undefined,
    send: () => false,
  });
  try {
    expect(
      await wakeups.environment(disabled, 'workspace', {
        KEEP: '1',
        KILO_CLOUD_WAKEUP_PLUGIN: '{"package":"untrusted"}',
        KILO_CLOUD_WAKEUP_SECRET: 'untrusted-secret',
      })
    ).toEqual({ KEEP: '1' });
  } finally {
    await wakeups.stop();
  }
});

it('keeps a runtime key credential when a session releases while a sibling prepares', async () => {
  const wakeups = createWrapperWakeups({
    clear: () => undefined,
    report: () => undefined,
    send: () => false,
  });
  const sibling = {
    ...spec,
    sessionId: 'cloud-sibling',
    kiloSessionId: 'kilo-sibling',
  } as ControlPlaneRouteSpec;
  try {
    const first = await wakeups.environment(spec, 'workspace', {});
    const shared = first.KILO_CLOUD_WAKEUP_SECRET;
    wakeups.register(spec, 'workspace');

    wakeups.release(spec.sessionId);
    const siblingEnv = await wakeups.environment(sibling, 'workspace', {});
    expect(siblingEnv.KILO_CLOUD_WAKEUP_SECRET).toBe(shared);

    wakeups.register(sibling, 'workspace');
    expect((await wakeups.environment(spec, 'workspace', {})).KILO_CLOUD_WAKEUP_SECRET).toBe(
      shared
    );

    wakeups.releaseKey('workspace');
    expect((await wakeups.environment(sibling, 'workspace', {})).KILO_CLOUD_WAKEUP_SECRET).not.toBe(
      shared
    );
  } finally {
    await wakeups.stop();
  }
});

it('revokes a runtime key credential after a preparation that never commits', async () => {
  const wakeups = createWrapperWakeups({
    clear: () => undefined,
    report: () => undefined,
    send: () => false,
  });
  try {
    const failed = await wakeups.environment(spec, 'workspace', {});
    const failedSecret = failed.KILO_CLOUD_WAKEUP_SECRET;
    wakeups.release(spec.sessionId);
    wakeups.releaseKey('workspace');
    const next = await wakeups.environment(spec, 'workspace', {});
    expect(next.KILO_CLOUD_WAKEUP_SECRET).not.toBe(failedSecret);
  } finally {
    await wakeups.stop();
  }
});

it('restores a pending wakeup ID from canonical metadata after restart', async () => {
  const cleared: string[] = [];
  const wakeups = createWrapperWakeups({
    clear: spec => {
      cleared.push(spec.sessionId);
      return undefined;
    },
    report: () => undefined,
    send: () => false,
  });
  try {
    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_canonical', state: 'pending' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    expect(cleared).toEqual([]);
    await wakeups.end(spec.sessionId, 'wku_canonical');
    expect(cleared).toEqual([spec.sessionId]);
  } finally {
    await wakeups.stop();
  }
});

it('reconciles canonical ended and null state without clobbering newer local state', async () => {
  const cleared: string[] = [];
  const wakeups = createWrapperWakeups({
    clear: spec => {
      cleared.push(spec.sessionId);
      return undefined;
    },
    report: () => undefined,
    send: ({ requestId }) => {
      wakeups.result({
        type: 'wakeup.result',
        requestId,
        result: {
          ok: true,
          wakeup: {
            id: 'wku_local',
            state: 'pending',
            mode: 'stay-awake',
            dueAt: 1000,
            prompt: schedule.prompt,
            failure: null,
          },
        },
      });
      return true;
    },
  });
  try {
    const request = await register(wakeups);
    expect(await (await request(schedule)).json()).toMatchObject({ ok: true });

    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_older', state: 'cancelled' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    expect(cleared).toEqual([]);
    await wakeups.end(spec.sessionId, 'wku_older');
    expect(cleared).toEqual([]);

    wakeups.register({ ...spec, cloudWakeupState: null } as ControlPlaneRouteSpec, 'workspace');
    await wakeups.end(spec.sessionId, 'wku_local');
    expect(cleared).toEqual([spec.sessionId]);
  } finally {
    await wakeups.stop();
  }
});

it('clears a stale instruction for a canonically ended wakeup and keeps cleanup idempotent', async () => {
  const cleared: string[] = [];
  const wakeups = createWrapperWakeups({
    clear: spec => {
      cleared.push(spec.sessionId);
      return undefined;
    },
    report: () => undefined,
    send: () => false,
  });
  try {
    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_ended', state: 'fired' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    expect(cleared).toEqual([spec.sessionId]);
    await wakeups.end(spec.sessionId, 'wku_ended');
    expect(cleared).toEqual([spec.sessionId, spec.sessionId]);
  } finally {
    await wakeups.stop();
  }
});

it('adopts a canonically pending wakeup after a retained ended wakeup', async () => {
  const cleared: string[] = [];
  const wakeups = createWrapperWakeups({
    clear: spec => {
      cleared.push(spec.sessionId);
      return undefined;
    },
    report: () => undefined,
    send: () => false,
  });
  try {
    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_old', state: 'fired' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_new', state: 'pending' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    await wakeups.end(spec.sessionId, 'wku_old');
    expect(cleared).toEqual([spec.sessionId]);
    await wakeups.end(spec.sessionId, 'wku_new');
    expect(cleared).toEqual([spec.sessionId, spec.sessionId]);
  } finally {
    await wakeups.stop();
  }
});

it('clears a stale instruction for a newer canonically ended wakeup', async () => {
  const cleared: string[] = [];
  const wakeups = createWrapperWakeups({
    clear: spec => {
      cleared.push(spec.sessionId);
      return undefined;
    },
    report: () => undefined,
    send: () => false,
  });
  try {
    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_old', state: 'fired' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_new', state: 'fired' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(cleared).toEqual([spec.sessionId, spec.sessionId]);
  } finally {
    await wakeups.stop();
  }
});

it('keeps an in-flight wakeup result on the live route after a concurrent re-register', async () => {
  const cleared: string[] = [];
  let resolveReply: (() => void) | undefined;
  const wakeups = createWrapperWakeups({
    clear: spec => {
      cleared.push(spec.sessionId);
      return undefined;
    },
    report: () => undefined,
    send: frame => {
      resolveReply = () => {
        wakeups.result({
          type: 'wakeup.result',
          requestId: frame.requestId,
          result: {
            ok: true,
            wakeup: {
              id: 'wku_reply',
              state: 'pending',
              mode: 'stay-awake',
              dueAt: 1000,
              prompt: schedule.prompt,
              failure: null,
            },
          },
        });
      };
      return true;
    },
  });
  try {
    const request = await register(wakeups);
    const pending = request(schedule);
    while (resolveReply === undefined) await new Promise(resolve => setTimeout(resolve, 1));
    wakeups.register(spec, 'workspace');
    resolveReply();
    expect(await (await pending).json()).toMatchObject({ ok: true });
    await wakeups.end(spec.sessionId, 'wku_reply');
    expect(cleared).toEqual([spec.sessionId]);
  } finally {
    await wakeups.stop();
  }
});

it('waits for a pending instruction clear before replying to a wakeup request', async () => {
  const events: string[] = [];
  const clearGate = Promise.withResolvers<void>();
  const wakeups = createWrapperWakeups({
    clear: () => {
      events.push('clear:start');
      return clearGate.promise.then(() => {
        events.push('clear:done');
      });
    },
    report: () => undefined,
    send: frame => {
      wakeups.result({
        type: 'wakeup.result',
        requestId: frame.requestId,
        result: {
          ok: true,
          wakeup: {
            id: 'wku_next',
            state: 'pending',
            mode: 'stay-awake',
            dueAt: 1000,
            prompt: schedule.prompt,
            failure: null,
          },
        },
      });
      return true;
    },
  });
  try {
    const installed = await wakeups.environment(spec, 'workspace', {});
    const { options } = JSON.parse(installed.KILO_CLOUD_WAKEUP_PLUGIN ?? 'null');
    const secret = installed.KILO_CLOUD_WAKEUP_SECRET ?? '';
    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_ended', state: 'fired' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    expect(events).toEqual(['clear:start']);
    const pending = fetch(options.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${secret}` },
      body: JSON.stringify({ sessionID: spec.kiloSessionId, command: schedule }),
    }).then(async response => {
      events.push('reply');
      return response;
    });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(events).toEqual(['clear:start']);
    clearGate.resolve();
    expect(await (await pending).json()).toMatchObject({ ok: true });
    expect(events).toEqual(['clear:start', 'clear:done', 'reply']);
  } finally {
    await wakeups.stop();
  }
});

it('skips a queued clear when a newer pending wakeup replaced the ended one', async () => {
  const cleared: string[] = [];
  const firstClear = Promise.withResolvers<void>();
  const wakeups = createWrapperWakeups({
    clear: spec => {
      cleared.push(spec.sessionId);
      return firstClear.promise;
    },
    report: () => undefined,
    send: () => false,
  });
  try {
    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_old', state: 'fired' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    const ending = wakeups.end(spec.sessionId, 'wku_old');
    wakeups.register(
      {
        ...spec,
        cloudWakeupState: { id: 'wku_new', state: 'pending' },
      } as ControlPlaneRouteSpec,
      'workspace'
    );
    firstClear.resolve();
    await ending;
    expect(cleared).toEqual([spec.sessionId]);
  } finally {
    await wakeups.stop();
  }
});

async function setupPlugin(subscription: {
  [Symbol.asyncIterator](): {
    next(): Promise<IteratorResult<unknown>>;
    return?(): Promise<IteratorResult<unknown>>;
  };
}) {
  const wakeups = createWrapperWakeups({
    clear: () => undefined,
    report: () => undefined,
    send: () => false,
  });
  const previousSecret = process.env.KILO_CLOUD_WAKEUP_SECRET;
  try {
    const installed = await wakeups.environment(spec, 'workspace', {});
    const config = JSON.parse(installed.KILO_CLOUD_WAKEUP_PLUGIN ?? 'null') as {
      package: string;
      options: { url: string };
    };
    process.env.KILO_CLOUD_WAKEUP_SECRET = installed.KILO_CLOUD_WAKEUP_SECRET;
    const plugin = (await import(`${config.package}/server.mjs`)).default as {
      setup(ctx: unknown): Promise<() => void>;
    };
    const createTool = (): PluginTool => ({
      description: '',
      options: {},
      input: { mapFields: map => map({ delay: '', prompt: '', id: '' }) },
      execute: async () => ({ output: '', content: '' }),
    });
    return await plugin.setup({
      options: config.options,
      event: { subscribe: () => subscription },
      tool: {
        transform: async (
          transform: (tools: {
            update(name: string, update: (tool: PluginTool) => void): void;
          }) => void
        ) => {
          transform({
            update(_name, update) {
              update(createTool());
            },
          });
        },
      },
      session: {
        get: async () => ({ parentID: null }),
        instructions: {
          entry: {
            put: async () => undefined,
            remove: async () => undefined,
          },
        },
      },
    });
  } finally {
    if (previousSecret === undefined) delete process.env.KILO_CLOUD_WAKEUP_SECRET;
    else process.env.KILO_CLOUD_WAKEUP_SECRET = previousSecret;
    await wakeups.stop();
  }
}

it('reports an unexpected wakeup event subscription failure without private payloads', async () => {
  const marker = 'PRIVATE_EVENT_PAYLOAD';
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let cleanup: (() => void) | undefined;
  try {
    cleanup = await setupPlugin({
      [Symbol.asyncIterator]() {
        let delivered = false;
        return {
          async next() {
            if (!delivered) {
              delivered = true;
              return {
                done: false,
                value: {
                  type: 'rpc.opencode.goal.changed',
                  data: { sessionID: marker, goal: { status: 'active', reason: marker } },
                },
              };
            }
            throw new Error(`subscription failed with ${marker}`);
          },
          async return() {
            return { done: true, value: undefined };
          },
        };
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(errors).toHaveLength(1);
    expect(String(errors[0]?.[0])).toBe('Cloud wakeup event subscription failed.');
    expect(JSON.stringify(errors)).not.toContain(marker);
  } finally {
    console.error = original;
    cleanup?.();
  }
});

it('closes the wakeup event subscription when a malformed event throws outside cleanup', async () => {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let returnCalls = 0;
  let cleanup: (() => void) | undefined;
  try {
    cleanup = await setupPlugin({
      [Symbol.asyncIterator]() {
        let delivered = false;
        return {
          async next() {
            if (!delivered) {
              delivered = true;
              return {
                done: false,
                value: { type: 'rpc.opencode.goal.changed', data: null },
              };
            }
            return { done: true, value: undefined };
          },
          async return() {
            returnCalls += 1;
            return { done: true, value: undefined };
          },
        };
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(errors).toEqual([['Cloud wakeup event subscription failed.']]);
    expect(returnCalls).toBe(1);
    cleanup();
    cleanup?.();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(returnCalls).toBe(1);
    expect(errors).toEqual([['Cloud wakeup event subscription failed.']]);
  } finally {
    console.error = original;
    cleanup?.();
  }
});

it('reports an unexpected end of the wakeup event subscription stream', async () => {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let cleanup: (() => void) | undefined;
  try {
    cleanup = await setupPlugin({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { done: true, value: undefined };
          },
        };
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(errors).toEqual([['Cloud wakeup event subscription failed.']]);
  } finally {
    console.error = original;
    cleanup?.();
  }
});

it('closes an idle wakeup event subscription promptly on cleanup and stays idempotent', async () => {
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let returnCalls = 0;
  let closed = false;
  let releaseNext: (result: IteratorResult<unknown>) => void = () => undefined;
  const pendingNext = new Promise<IteratorResult<unknown>>(resolve => {
    releaseNext = resolve;
  });
  const iterator = {
    next: () => pendingNext,
    return: async () => {
      returnCalls += 1;
      closed = true;
      releaseNext({ done: true, value: undefined });
      return { done: true, value: undefined };
    },
  };
  let cleanup: (() => void) | undefined;
  try {
    cleanup = await setupPlugin({ [Symbol.asyncIterator]: () => iterator });
    expect(returnCalls).toBe(0);
    cleanup();
    cleanup();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(returnCalls).toBe(1);
    expect(closed).toBe(true);
    expect(errors).toEqual([]);
  } finally {
    console.error = original;
    cleanup?.();
  }
});

it('reports a failed instruction cleanup without the error contents', async () => {
  const lines: string[] = [];
  const wakeups = createWrapperWakeups({
    report: createControlDiagnosticProjector({ enabled: true, write: line => lines.push(line) }),
    clear: async () => {
      throw new Error('Private instruction');
    },
    send: ({ requestId }) => {
      wakeups.result({
        type: 'wakeup.result',
        requestId,
        result: {
          ok: true,
          wakeup: {
            id: 'wku_test',
            state: 'pending',
            mode: 'stay-awake',
            dueAt: 1000,
            prompt: schedule.prompt,
            failure: null,
          },
        },
      });
      return true;
    },
  });
  try {
    const request = await register(wakeups);
    expect(await (await request(schedule)).json()).toMatchObject({ ok: true });
    await wakeups.end(spec.sessionId, 'wku_test');
    expect(lines.map(line => JSON.parse(line))).toEqual([
      {
        timestamp: expect.any(Number),
        event: 'control.wakeup',
        fields: { phase: 'wakeup_cleanup_failed' },
      },
    ]);
  } finally {
    await wakeups.stop();
  }
});
