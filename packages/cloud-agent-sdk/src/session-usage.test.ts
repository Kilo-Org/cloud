import type { AssistantMessage, Part, StepFinishPart } from './types';
import { clearSessionUsageSummaryCache, getSessionUsageSummary } from './session-usage';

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

  it('reuses cached message usage without reading parts on repeated calls', () => {
    const { parts, counts } = withPartReadCounters([
      textPart('text-1'),
      stepFinishPart('sf-1', { cost: 0.1 }),
      stepFinishPart('sf-2', { cost: 0.2 }),
    ]);
    const message = { info: assistantInfo({ cost: 0.3 }), parts };

    const first = getSessionUsageSummary([message]);
    expect(counts.typeReads).toBe(parts.length);
    expect(counts.idReads).toBe(0);
    counts.typeReads = 0;

    const second = getSessionUsageSummary([message]);

    expect(second).toEqual(first);
    expect(counts.typeReads).toBe(0);
    expect(counts.idReads).toBe(0);
  });

  it('recomputes when a reused message replaces its info, parts, or parts length', () => {
    const initial = withPartReadCounters([stepFinishPart('sf-1', { cost: 0.1 })]);
    const message = {
      info: assistantInfo({ cost: 0, providerID: 'kilo', modelID: 'claude-sonnet-4' }),
      parts: initial.parts,
    };

    const first = getSessionUsageSummary([message]);
    expect(first.models[0]).toMatchObject({
      providerID: 'kilo',
      modelID: 'claude-sonnet-4',
      costUsd: 0.1,
    });

    message.info = assistantInfo({ cost: 0, providerID: 'other', modelID: 'claude-sonnet-4' });
    const afterInfo = getSessionUsageSummary([message]);
    expect(afterInfo.models[0]).toMatchObject({
      providerID: 'other',
      modelID: 'claude-sonnet-4',
      costUsd: 0.1,
    });
    expect(initial.counts.typeReads).toBe(2 * initial.parts.length);

    const replaced = withPartReadCounters([
      stepFinishPart('sf-2', { cost: 0.2 }),
      stepFinishPart('sf-3', { cost: 0.3 }),
    ]);
    message.parts = replaced.parts;
    const afterParts = getSessionUsageSummary([message]);
    expect(afterParts.models[0]).toMatchObject({ steps: 2, costUsd: expect.closeTo(0.5, 10) });
    expect(replaced.counts.typeReads).toBe(replaced.parts.length);
    expect(initial.counts.typeReads).toBe(2 * initial.parts.length);

    replaced.parts.push(stepFinishPart('sf-4', { cost: 0.4 }));
    const afterLength = getSessionUsageSummary([message]);
    expect(afterLength.models[0]).toMatchObject({ steps: 3, costUsd: expect.closeTo(0.9, 10) });
    expect(replaced.counts.typeReads).toBeGreaterThan(replaced.parts.length);
  });

  it('returns fresh summary objects and tokens that cannot corrupt cached contributions', () => {
    const message = {
      info: assistantInfo({ cost: 0, providerID: 'kilo', modelID: 'claude-sonnet-4' }),
      parts: [stepFinishPart('sf-1', { cost: 0.1 })],
    };

    const first = getSessionUsageSummary([message]);
    first.tokens.input = 999;
    const firstModel = first.models[0];
    expect(firstModel).toBeDefined();
    if (!firstModel) throw new Error('expected one model');
    firstModel.steps = 999;
    firstModel.tokens.output = 999;
    first.models.push({
      providerID: 'fake',
      modelID: 'fake',
      steps: 1,
      costUsd: 1,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    });

    const second = getSessionUsageSummary([message]);

    expect(second.tokens).toEqual({
      input: 1,
      output: 2,
      reasoning: 0,
      cacheRead: 3,
      cacheWrite: 4,
    });
    expect(second.models).toEqual([
      {
        providerID: 'kilo',
        modelID: 'claude-sonnet-4',
        steps: 1,
        costUsd: 0.1,
        tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      },
    ]);
  });

  it('skips non-assistant messages without touching their parts', () => {
    const { parts, counts } = withPartReadCounters([
      textPart('text-1'),
      stepFinishPart('sf-1', { cost: 0.1 }),
    ]);
    const messages = [
      {
        info: { ...assistantInfo(), role: 'user' as const },
        parts,
      },
    ] as unknown as Parameters<typeof getSessionUsageSummary>[0];

    const summary = getSessionUsageSummary(messages);

    expect(summary.tokens).toEqual({
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
    });
    expect(summary.models).toEqual([]);
    expect(counts.typeReads).toBe(0);
    expect(counts.idReads).toBe(0);
  });

  it('returns an empty summary without reading the clock or cache', () => {
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      const summary = getSessionUsageSummary([]);

      expect(summary).toEqual({
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        models: [],
      });
      expect(nowSpy).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('recomputes after explicit cache clearing or TTL expiry', () => {
    const { parts, counts } = withPartReadCounters([stepFinishPart('sf-1', { cost: 0.1 })]);
    const message = { info: assistantInfo({ cost: 0 }), parts };

    getSessionUsageSummary([message]);
    expect(counts.typeReads).toBe(parts.length);

    clearSessionUsageSummaryCache('ses-1');
    getSessionUsageSummary([message]);
    expect(counts.typeReads).toBe(2 * parts.length);

    let now = Date.now() + 10_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      getSessionUsageSummary([message]);
      expect(counts.typeReads).toBe(2 * parts.length);
      now += 60_001;
      getSessionUsageSummary([message]);
      expect(counts.typeReads).toBe(3 * parts.length);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
