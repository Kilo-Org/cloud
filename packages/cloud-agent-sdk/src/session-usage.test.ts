import type { AssistantMessage, Part, StepFinishPart } from './types';
import { getSessionUsageSummary } from './session-usage';

function assistantInfo(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id: 'msg-1',
    sessionID: 'ses-1',
    role: 'assistant',
    time: { created: 1 },
    parentID: 'msg-0',
    modelID: 'claude-sonnet-4',
    providerID: 'kilo',
    mode: 'code',
    agent: 'test',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...overrides,
  };
}

function stepFinishPart(id: string, overrides: Partial<StepFinishPart> = {}): StepFinishPart {
  return {
    id,
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'step-finish',
    reason: 'stop',
    cost: 0,
    tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 4 } },
    ...overrides,
  };
}

function textPart(id: string): Part {
  return {
    id,
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'text',
    text: 'hello',
  };
}

function taskToolPart(id: string): Part {
  return {
    id,
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'tool',
    tool: 'task',
    callID: 'call-1',
    state: { status: 'pending', input: {} },
  } as Part;
}

function withPartReadCounters(parts: Part[]): {
  parts: Part[];
  counts: { typeReads: number; idReads: number; filterCalls: number };
} {
  const counts = { typeReads: 0, idReads: 0, filterCalls: 0 };
  const instrumented = parts.map(
    part =>
      new Proxy(part, {
        get(target, property, receiver) {
          if (property === 'type') counts.typeReads += 1;
          if (property === 'id') counts.idReads += 1;
          return Reflect.get(target, property, receiver);
        },
      })
  );
  Object.defineProperty(instrumented, 'filter', {
    configurable: true,
    value: (...args: Parameters<Array<Part>['filter']>) => {
      counts.filterCalls += 1;
      return Array.prototype.filter.apply(instrumented, args);
    },
  });
  return { parts: instrumented, counts };
}

describe('getSessionUsageSummary', () => {
  it('preserves insertion order for colliding provider and model boundaries', () => {
    const messages = [
      {
        info: assistantInfo({ id: 'm1', providerID: 'a', modelID: 'bc' }),
        parts: [stepFinishPart('sf-1', { cost: 0.1 })],
      },
      {
        info: assistantInfo({ id: 'm2', providerID: 'ab', modelID: 'c' }),
        parts: [stepFinishPart('sf-2', { cost: 0.2 })],
      },
      {
        info: assistantInfo({ id: 'm3', providerID: 'a', modelID: 'bc' }),
        parts: [stepFinishPart('sf-3', { cost: 0.3 })],
      },
    ];

    const summary = getSessionUsageSummary(messages);

    expect(summary.models).toEqual([
      {
        providerID: 'a',
        modelID: 'bc',
        steps: 2,
        costUsd: expect.closeTo(0.4, 10),
        tokens: { input: 2, output: 4, reasoning: 0, cacheRead: 6, cacheWrite: 8 },
      },
      {
        providerID: 'ab',
        modelID: 'c',
        steps: 1,
        costUsd: 0.2,
        tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      },
    ]);
    expect(summary.tokens).toEqual({
      input: 3,
      output: 6,
      reasoning: 0,
      cacheRead: 9,
      cacheWrite: 12,
    });
  });

  it('adds fallback info cost to the first routed step model when step costs are missing', () => {
    const messages = [
      {
        info: assistantInfo({ cost: 0.25 }),
        parts: [
          textPart('text-1'),
          stepFinishPart('sf-1', {
            cost: Number.NaN,
            ...({
              model: { providerID: 'anthropic', modelID: 'claude' },
            } as Partial<StepFinishPart>),
          }),
          stepFinishPart('sf-2', {
            cost: Number.NaN,
            ...({ model: { providerID: 'openai', modelID: 'gpt' } } as Partial<StepFinishPart>),
          }),
        ],
      },
    ];

    const summary = getSessionUsageSummary(messages);

    expect(summary.models).toEqual([
      {
        providerID: 'anthropic',
        modelID: 'claude',
        steps: 1,
        costUsd: 0.25,
        tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      },
      {
        providerID: 'openai',
        modelID: 'gpt',
        steps: 1,
        costUsd: 0,
        tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      },
    ]);
  });

  it('excludes stepless task wrappers but keeps kilo2 and non-task infos', () => {
    const taskWrapper = {
      info: assistantInfo({ id: 'm1', cost: 0.5 }),
      parts: [taskToolPart('tool-1')],
    };
    const kilo2TaskWrapper = {
      info: assistantInfo({ id: 'm2', cost: 0.5 }),
      parts: [taskToolPart('m2_000001')],
    };
    const plainMessage = {
      info: assistantInfo({ id: 'm3', providerID: 'other', cost: 0.5 }),
      parts: [textPart('text-3')],
    };

    const summary = getSessionUsageSummary([taskWrapper, kilo2TaskWrapper, plainMessage]);

    expect(summary.models).toEqual([
      {
        providerID: 'kilo',
        modelID: 'claude-sonnet-4',
        steps: 2,
        costUsd: 0.5,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
      {
        providerID: 'other',
        modelID: 'claude-sonnet-4',
        steps: 1,
        costUsd: 0.5,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
  });

  it('reads each part type once without filtering step-finish parts', () => {
    const { parts, counts } = withPartReadCounters([
      textPart('text-1'),
      stepFinishPart('sf-1', { cost: 0.1 }),
      stepFinishPart('sf-2', { cost: 0.2 }),
      textPart('text-2'),
    ]);

    const summary = getSessionUsageSummary([{ info: assistantInfo({ cost: 0.3 }), parts }]);

    expect(summary.models[0]?.steps).toBe(2);
    expect(counts.filterCalls).toBe(0);
    expect(counts.typeReads).toBe(parts.length);
  });

  it('avoids scanning part ids when no task tool triggers the fallback exception', () => {
    const { parts, counts } = withPartReadCounters([
      textPart('text-1'),
      stepFinishPart('sf-1', { cost: Number.NaN }),
    ]);

    getSessionUsageSummary([{ info: assistantInfo({ cost: 0.3 }), parts }]);

    expect(counts.idReads).toBe(0);
    expect(counts.typeReads).toBe(parts.length);
  });

  it('counts consumed input from an errored assistant response with zero output', () => {
    const summary = getSessionUsageSummary([
      {
        info: assistantInfo({
          tokens: { input: 400, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          error: { name: 'MessageAbortedError', data: { message: 'aborted' } },
        }),
        parts: [],
      },
    ]);

    expect(summary.tokens).toEqual({
      input: 400,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it('sanitizes non-finite and negative token counts in a stepless assistant snapshot', () => {
    const summary = getSessionUsageSummary([
      {
        info: assistantInfo({
          tokens: {
            input: Number.NaN,
            output: Number.POSITIVE_INFINITY,
            reasoning: Number.NEGATIVE_INFINITY,
            cache: { read: -1, write: -2 },
          },
        }),
        parts: [textPart('text-1')],
      },
    ]);

    expect(summary.tokens).toEqual({
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it('does not fall back to the assistant snapshot when step-finish tokens are malformed', () => {
    const summary = getSessionUsageSummary([
      {
        info: assistantInfo({
          tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        parts: [
          stepFinishPart('sf-1', {
            tokens: {
              input: Number.NaN,
              output: -1,
              reasoning: Number.POSITIVE_INFINITY,
              cache: { read: -2, write: Number.NaN },
            },
          }),
        ],
      },
    ]);

    expect(summary.tokens).toEqual({
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });
});
