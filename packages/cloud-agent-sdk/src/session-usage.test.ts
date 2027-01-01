import type { AssistantMessage, Part, StepFinishPart } from './types';
import { clearSessionUsageCache, getSessionUsageSummary } from './session-usage';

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
  beforeEach(() => {
    clearSessionUsageCache();
  });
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

  it('reuses cached contributions for unchanged messages with zero part property reads', () => {
    const { parts, counts } = withPartReadCounters([
      textPart('text-1'),
      stepFinishPart('sf-1', { cost: 0.1 }),
    ]);
    const message = { info: assistantInfo({ cost: 0.1 }), parts };

    const first = getSessionUsageSummary([message]);
    expect(first.models).toHaveLength(1);
    expect(counts.typeReads).toBe(parts.length);
    expect(counts.idReads).toBe(0);
    expect(counts.filterCalls).toBe(0);

    const streaming = {
      info: assistantInfo({ id: 'm-stream', providerID: 'other', modelID: 'stream-model' }),
      parts: [stepFinishPart('sf-stream', { cost: 0.2 })],
    };

    const second = getSessionUsageSummary([message, streaming]);
    const third = getSessionUsageSummary([message, streaming]);

    expect(counts.typeReads).toBe(parts.length);
    expect(counts.idReads).toBe(0);
    expect(counts.filterCalls).toBe(0);
    expect(second).toEqual(third);
    expect(second.models.map(model => [model.providerID, model.modelID])).toEqual([
      ['kilo', 'claude-sonnet-4'],
      ['other', 'stream-model'],
    ]);
  });

  it('invalidates cached entries when info, parts, length, or explicit clear changes', () => {
    const { parts, counts } = withPartReadCounters([
      textPart('text-1'),
      stepFinishPart('sf-1', { cost: 0.1 }),
    ]);
    const message = { info: assistantInfo({ cost: 0.1 }), parts };

    getSessionUsageSummary([message]);
    expect(counts.typeReads).toBe(parts.length);

    message.info = assistantInfo({ cost: 0.2 });
    getSessionUsageSummary([message]);
    expect(counts.typeReads).toBe(parts.length * 2);

    const replacement = withPartReadCounters([stepFinishPart('sf-new', { cost: 0.3 })]);
    message.parts = replacement.parts;
    getSessionUsageSummary([message]);
    expect(replacement.counts.typeReads).toBe(replacement.parts.length);

    const grown = withPartReadCounters([textPart('text-a'), stepFinishPart('sf-a', { cost: 0.1 })]);
    const lengthMessage = { info: assistantInfo({ cost: 0.1 }), parts: grown.parts };
    getSessionUsageSummary([lengthMessage]);
    expect(grown.counts.typeReads).toBe(grown.parts.length);

    grown.parts.push(textPart('text-b'));
    const trackedPartCount = grown.parts.length - 1;
    getSessionUsageSummary([lengthMessage]);
    expect(grown.counts.typeReads).toBe(trackedPartCount * 2);

    clearSessionUsageCache('ses-1');
    getSessionUsageSummary([lengthMessage]);
    expect(grown.counts.typeReads).toBe(trackedPartCount * 3);

    clearSessionUsageCache();
    getSessionUsageSummary([lengthMessage]);
    expect(grown.counts.typeReads).toBe(trackedPartCount * 4);
  });

  it('expires cached entries after the TTL', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      const { parts, counts } = withPartReadCounters([
        textPart('text-1'),
        stepFinishPart('sf-1', { cost: 0.1 }),
      ]);
      const message = { info: assistantInfo({ cost: 0.1 }), parts };

      getSessionUsageSummary([message]);
      expect(counts.typeReads).toBe(parts.length);

      nowSpy.mockReturnValue(60_999);
      getSessionUsageSummary([message]);
      expect(counts.typeReads).toBe(parts.length);

      nowSpy.mockReturnValue(61_000);
      getSessionUsageSummary([message]);
      expect(counts.typeReads).toBe(parts.length * 2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('bounds session caches to 64 sessions with LRU eviction', () => {
    const tracked: Array<{
      message: { info: AssistantMessage; parts: Part[] };
      partCount: number;
      counts: { typeReads: number; idReads: number; filterCalls: number };
    }> = [];

    for (let index = 0; index < 65; index += 1) {
      const { parts, counts } = withPartReadCounters([
        stepFinishPart(`sf-${index}`, { cost: 0.1 }),
      ]);
      tracked.push({
        message: {
          info: assistantInfo({ id: `m-${index}`, sessionID: `ses-${index}`, cost: 0.1 }),
          parts,
        },
        partCount: parts.length,
        counts,
      });
    }

    for (let index = 0; index < 64; index += 1) {
      getSessionUsageSummary([tracked[index]!.message]);
    }
    // Touch the oldest session so it becomes most recently used.
    getSessionUsageSummary([tracked[0]!.message]);
    expect(tracked[0]!.counts.typeReads).toBe(tracked[0]!.partCount);

    getSessionUsageSummary([tracked[64]!.message]);
    expect(tracked[64]!.counts.typeReads).toBe(tracked[64]!.partCount);

    getSessionUsageSummary([tracked[0]!.message]);
    expect(tracked[0]!.counts.typeReads).toBe(tracked[0]!.partCount);

    getSessionUsageSummary([tracked[1]!.message]);
    expect(tracked[1]!.counts.typeReads).toBe(tracked[1]!.partCount * 2);

    getSessionUsageSummary([tracked[64]!.message]);
    expect(tracked[64]!.counts.typeReads).toBe(tracked[64]!.partCount);
  });

  it('returns fresh summary objects that do not corrupt cached entries', () => {
    const message = {
      info: assistantInfo({ cost: 0.4 }),
      parts: [stepFinishPart('sf-1', { cost: 0.1 }), stepFinishPart('sf-2', { cost: 0.2 })],
    };

    const first = getSessionUsageSummary([message]);
    first.tokens.input = 999;
    first.models[0]!.steps = 999;
    first.models[0]!.costUsd = 999;
    first.models[0]!.tokens.input = 999;
    first.models.push({
      providerID: 'mutated',
      modelID: 'mutated',
      steps: 1,
      costUsd: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    });

    const second = getSessionUsageSummary([message]);
    expect(second.tokens).toEqual({
      input: 2,
      output: 4,
      reasoning: 0,
      cacheRead: 6,
      cacheWrite: 8,
    });
    expect(second.models).toHaveLength(1);
    expect(second.models[0]!.providerID).toBe('kilo');
    expect(second.models[0]!.modelID).toBe('claude-sonnet-4');
    expect(second.models[0]!.steps).toBe(2);
    expect(second.models[0]!.costUsd).toBeCloseTo(0.3, 10);
    expect(second.models[0]!.tokens).toEqual({
      input: 2,
      output: 4,
      reasoning: 0,
      cacheRead: 6,
      cacheWrite: 8,
    });
  });

  it('keeps first-seen model order across mixed cache hits and misses', () => {
    const m1 = {
      info: assistantInfo({
        id: 'm1',
        sessionID: 'ses-mix',
        providerID: 'a',
        modelID: 'bc',
        cost: 0.1,
      }),
      parts: [stepFinishPart('sf-1', { cost: 0.1 })],
    };
    const m2 = {
      info: assistantInfo({
        id: 'm2',
        sessionID: 'ses-mix',
        providerID: 'ab',
        modelID: 'c',
        cost: 0.2,
      }),
      parts: [stepFinishPart('sf-2', { cost: 0.2 })],
    };

    const first = getSessionUsageSummary([m1, m2]);
    expect(first.models.map(model => [model.providerID, model.modelID])).toEqual([
      ['a', 'bc'],
      ['ab', 'c'],
    ]);

    const m2Replacement = {
      info: assistantInfo({
        id: 'm2',
        sessionID: 'ses-mix',
        providerID: 'ab',
        modelID: 'c',
        cost: 0.2,
      }),
      parts: [stepFinishPart('sf-2b', { cost: 0.2 })],
    };
    const m3 = {
      info: assistantInfo({
        id: 'm3',
        sessionID: 'ses-mix',
        providerID: 'abc',
        modelID: '',
        cost: 0.3,
      }),
      parts: [stepFinishPart('sf-3', { cost: 0.3 })],
    };

    const second = getSessionUsageSummary([m1, m2Replacement, m3]);
    expect(second.models.map(model => [model.providerID, model.modelID])).toEqual([
      ['a', 'bc'],
      ['ab', 'c'],
      ['abc', ''],
    ]);
    expect(second.models[0]!.steps).toBe(1);
    expect(second.models[1]!.costUsd).toBeCloseTo(0.2, 10);
    expect(second.models[2]!.costUsd).toBeCloseTo(0.3, 10);
  });

  it('returns zeroed usage for empty messages without reading the clock', () => {
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('Date.now should not be called for empty messages');
    });
    try {
      expect(getSessionUsageSummary([])).toEqual({
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        models: [],
      });
    } finally {
      nowSpy.mockRestore();
    }
  });
});
