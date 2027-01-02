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
  counts: {
    typeReads: number;
    idReads: number;
    propertyReads: number;
    descriptorReads: number;
    prototypeReads: number;
    filterCalls: number;
  };
} {
  const counts = {
    typeReads: 0,
    idReads: 0,
    propertyReads: 0,
    descriptorReads: 0,
    prototypeReads: 0,
    filterCalls: 0,
  };
  const instrumented = parts.map(
    part =>
      new Proxy(part, {
        get(target, property, receiver) {
          counts.propertyReads += 1;
          if (property === 'type') counts.typeReads += 1;
          if (property === 'id') counts.idReads += 1;
          return Reflect.get(target, property, receiver);
        },
        getOwnPropertyDescriptor(target, property) {
          counts.descriptorReads += 1;
          return Reflect.getOwnPropertyDescriptor(target, property);
        },
        getPrototypeOf(target) {
          counts.prototypeReads += 1;
          return Reflect.getPrototypeOf(target);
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
    clearSessionUsageSummaryCache();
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

  it('reuses cached contributions for unchanged messages in newly built arrays', () => {
    const { parts, counts } = withPartReadCounters([
      textPart('text-1'),
      stepFinishPart('sf-1', { cost: 0.1 }),
    ]);
    const message = { info: assistantInfo({ cost: 0.1 }), parts };

    const first = getSessionUsageSummary([message]);
    const afterFirst = { ...counts };

    const second = getSessionUsageSummary([message]);

    expect(second).toEqual(first);
    expect(afterFirst.typeReads).toBe(parts.length);
    expect(counts).toEqual(afterFirst);
  });

  it('recomputes when info or parts references are replaced on the same wrapper', () => {
    const initialParts = withPartReadCounters([stepFinishPart('sf-1', { cost: 0.25 })]);
    const message = { info: assistantInfo({ cost: 0.25 }), parts: initialParts.parts };

    const initial = getSessionUsageSummary([message]);
    expect(initial.models).toEqual([
      {
        providerID: 'kilo',
        modelID: 'claude-sonnet-4',
        steps: 1,
        costUsd: 0.25,
        tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      },
    ]);
    expect(initialParts.counts.typeReads).toBe(1);

    message.info = assistantInfo({ providerID: 'anthropic', modelID: 'claude', cost: 0.9 });
    const afterInfo = getSessionUsageSummary([message]);
    expect(afterInfo.models).toEqual([
      {
        providerID: 'anthropic',
        modelID: 'claude',
        steps: 1,
        costUsd: 0.25,
        tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      },
    ]);
    expect(initialParts.counts.typeReads).toBe(2);

    const replacedParts = withPartReadCounters([stepFinishPart('sf-2', { cost: 0.75 })]);
    message.parts = replacedParts.parts;
    const afterParts = getSessionUsageSummary([message]);
    expect(afterParts.models).toEqual([
      {
        providerID: 'anthropic',
        modelID: 'claude',
        steps: 1,
        costUsd: 0.75,
        tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      },
    ]);
    expect(initialParts.counts.typeReads).toBe(2);
    expect(replacedParts.counts.typeReads).toBe(1);
  });

  it('recomputes when message info fields or parts boundaries change in place', () => {
    const info = assistantInfo({
      cost: 0.1,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 4 } },
    });
    const message = { info, parts: [] as Part[] };

    expect(getSessionUsageSummary([message])).toEqual({
      tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      models: [
        {
          providerID: 'kilo',
          modelID: 'claude-sonnet-4',
          steps: 1,
          costUsd: 0.1,
          tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
        },
      ],
    });

    info.cost = 0.4;
    info.providerID = 'anthropic';
    info.modelID = 'claude';
    info.tokens.input = 5;
    expect(getSessionUsageSummary([message])).toEqual({
      tokens: { input: 5, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      models: [
        {
          providerID: 'anthropic',
          modelID: 'claude',
          steps: 1,
          costUsd: 0.4,
          tokens: { input: 5, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
        },
      ],
    });

    const { parts, counts } = withPartReadCounters([stepFinishPart('sf-1', { cost: 0.1 })]);
    const streamed = { info: assistantInfo(), parts };
    expect(getSessionUsageSummary([streamed]).models[0]?.costUsd).toBe(0.1);
    expect(counts.typeReads).toBe(1);

    const secondStep = stepFinishPart('sf-2', { cost: 0.2 });
    streamed.parts.push(secondStep);
    expect(getSessionUsageSummary([streamed]).models[0]?.costUsd).toBeCloseTo(0.3, 10);

    streamed.parts = [stepFinishPart('sf-3', { cost: 0.3 }), secondStep];
    expect(getSessionUsageSummary([streamed]).models[0]?.costUsd).toBeCloseTo(0.5, 10);
    expect(streamed.parts[0].id).toBe('sf-3');
  });

  it('recomputes when the remaining cached info fields change in place', () => {
    const info = assistantInfo({
      cost: 0.2,
      tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
    });
    const message = { info, parts: [textPart('text-1')] };

    expect(getSessionUsageSummary([message]).tokens).toEqual({
      input: 1,
      output: 2,
      reasoning: 3,
      cacheRead: 4,
      cacheWrite: 5,
    });

    info.tokens.output = 20;
    expect(getSessionUsageSummary([message]).tokens.output).toBe(20);

    info.tokens.reasoning = 30;
    expect(getSessionUsageSummary([message]).tokens.reasoning).toBe(30);

    info.tokens.cache.read = 40;
    expect(getSessionUsageSummary([message]).tokens.cacheRead).toBe(40);

    info.tokens.cache.write = 50;
    expect(getSessionUsageSummary([message]).tokens.cacheWrite).toBe(50);
  });

  it('recomputes when a kilo2 task wrapper message id changes in place', () => {
    const info = assistantInfo({ id: 'm2', cost: 0.5 });
    const message = { info, parts: [taskToolPart('m2_000001')] };

    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.5);

    info.id = 'other';
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0);
  });

  it('recomputes when the parts array is replaced', () => {
    const parts: Part[] = [
      textPart('text-1'),
      stepFinishPart('sf-1', { cost: 0.1 }),
      textPart('text-2'),
    ];
    const message = { info: assistantInfo(), parts };

    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.1);

    message.parts = [textPart('text-1'), stepFinishPart('sf-2', { cost: 0.2 }), textPart('text-2')];
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.2);

    message.parts = [textPart('text-1'), stepFinishPart('sf-3', { cost: 0.4 }), textPart('text-2')];
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.4);
  });

  it('recomputes when a part is replaced via a new same-length array', () => {
    const text = textPart('text-1');
    const initialStep = stepFinishPart('sf-1', { cost: 0.1 });
    const message = { info: assistantInfo(), parts: [text, initialStep] as Part[] };

    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.1);

    message.parts = [text, stepFinishPart('sf-2', { cost: 0.3 })];
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.3);
  });

  it('recomputes when a part is assigned at the same index of the cached array', () => {
    const message = {
      info: assistantInfo(),
      parts: [textPart('text-1'), stepFinishPart('sf-1', { cost: 0.1 })] as Part[],
    };

    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.1);

    message.parts[1] = stepFinishPart('sf-2', { cost: 0.3 });
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.3);

    message.parts[0] = stepFinishPart('sf-3', { cost: 0.2 });
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBeCloseTo(0.5, 10);
  });

  it('recomputes when each cached info field changes independently in place', () => {
    const fields: Array<{
      apply: (info: AssistantMessage) => void;
      assert: (summary: ReturnType<typeof getSessionUsageSummary>) => void;
    }> = [
      {
        apply: info => {
          info.providerID = 'anthropic';
        },
        assert: summary => expect(summary.models[0]?.providerID).toBe('anthropic'),
      },
      {
        apply: info => {
          info.modelID = 'claude';
        },
        assert: summary => expect(summary.models[0]?.modelID).toBe('claude'),
      },
      {
        apply: info => {
          info.cost = 0.4;
        },
        assert: summary => expect(summary.models[0]?.costUsd).toBe(0.4),
      },
      {
        apply: info => {
          info.tokens.input = 7;
        },
        assert: summary => expect(summary.tokens.input).toBe(7),
      },
    ];

    for (const field of fields) {
      clearSessionUsageSummaryCache();
      const info = assistantInfo({
        cost: 0.1,
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 4 } },
      });
      const message = { info, parts: [textPart('text-1')] };

      getSessionUsageSummary([message]);
      field.apply(info);
      field.assert(getSessionUsageSummary([message]));
    }
  });

  it('recomputes when cached part objects are replaced with updated fields', () => {
    const step = stepFinishPart('sf-1', {
      cost: 0.1,
      tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
    }) as StepFinishPart & { model: { providerID: string; modelID: string } };
    step.model = { providerID: 'anthropic', modelID: 'claude' };
    const message = {
      info: assistantInfo({ cost: 0.5 }),
      parts: [] as Part[],
    };
    const replaceParts = () => {
      message.parts = [
        textPart('text-1'),
        {
          ...step,
          tokens: { ...step.tokens, cache: { ...step.tokens.cache } },
        } as Part,
        textPart('text-2'),
      ];
    };

    replaceParts();
    expect(getSessionUsageSummary([message]).models).toEqual([
      {
        providerID: 'anthropic',
        modelID: 'claude',
        steps: 1,
        costUsd: 0.1,
        tokens: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
      },
    ]);

    step.cost = 0.2;
    replaceParts();
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.2);

    step.tokens.input = 10;
    replaceParts();
    expect(getSessionUsageSummary([message]).tokens.input).toBe(10);

    step.tokens.output = 20;
    replaceParts();
    expect(getSessionUsageSummary([message]).tokens.output).toBe(20);

    step.tokens.reasoning = 30;
    replaceParts();
    expect(getSessionUsageSummary([message]).tokens.reasoning).toBe(30);

    step.tokens.cache.read = 40;
    replaceParts();
    expect(getSessionUsageSummary([message]).tokens.cacheRead).toBe(40);

    step.tokens.cache.write = 50;
    replaceParts();
    expect(getSessionUsageSummary([message]).tokens.cacheWrite).toBe(50);

    step.model.providerID = 'openai';
    replaceParts();
    expect(getSessionUsageSummary([message]).models[0]?.providerID).toBe('openai');

    step.model.modelID = 'gpt';
    replaceParts();
    expect(getSessionUsageSummary([message]).models[0]?.modelID).toBe('gpt');

    (step as { type: string }).type = 'text';
    replaceParts();
    expect(getSessionUsageSummary([message]).models).toEqual([
      {
        providerID: 'kilo',
        modelID: 'claude-sonnet-4',
        steps: 1,
        costUsd: 0.5,
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
  });

  it('recomputes when task tool parts are replaced with changed tool or id', () => {
    const task = taskToolPart('tool-1');
    const message = {
      info: assistantInfo({ id: 'm1', cost: 0.5 }),
      parts: [task],
    };

    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0);

    (task as { tool: string }).tool = 'bash';
    message.parts = [{ ...task } as Part];
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.5);

    const kilo2Task = taskToolPart('m2_000001');
    const kilo2Message = {
      info: assistantInfo({ id: 'm2', cost: 0.5 }),
      parts: [kilo2Task],
    };

    expect(getSessionUsageSummary([kilo2Message]).models[0]?.costUsd).toBe(0.5);

    kilo2Task.id = 'other_000001';
    kilo2Message.parts = [{ ...kilo2Task } as Part];
    expect(getSessionUsageSummary([kilo2Message]).models[0]?.costUsd).toBe(0);
  });

  it('recomputes when inherited getter-backed part fields change after replacement', () => {
    const values = {
      cost: 0.1,
      input: 1,
      output: 2,
      reasoning: 3,
      read: 4,
      write: 5,
      providerID: 'kilo',
      modelID: 'claude-sonnet-4',
    };
    const cache = Object.create({
      get read() {
        return values.read;
      },
      get write() {
        return values.write;
      },
    });
    const tokens = Object.create({
      get input() {
        return values.input;
      },
      get output() {
        return values.output;
      },
      get reasoning() {
        return values.reasoning;
      },
      get cache() {
        return cache;
      },
    });
    const model = Object.create({
      get providerID() {
        return values.providerID;
      },
      get modelID() {
        return values.modelID;
      },
    });
    const makePart = () =>
      Object.create({
        get type() {
          return 'step-finish';
        },
        get id() {
          return 'sf-1';
        },
        get cost() {
          return values.cost;
        },
        get tokens() {
          return tokens;
        },
        get model() {
          return model;
        },
      }) as Part;
    const message = { info: assistantInfo({ cost: 0.5 }), parts: [] as Part[] };

    message.parts = [makePart()];
    expect(getSessionUsageSummary([message]).models).toEqual([
      {
        providerID: 'kilo',
        modelID: 'claude-sonnet-4',
        steps: 1,
        costUsd: 0.1,
        tokens: { input: 1, output: 2, reasoning: 3, cacheRead: 4, cacheWrite: 5 },
      },
    ]);

    values.cost = 0.2;
    message.parts = [makePart()];
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.2);

    values.input = 10;
    message.parts = [makePart()];
    expect(getSessionUsageSummary([message]).tokens.input).toBe(10);

    values.providerID = 'anthropic';
    values.modelID = 'claude';
    message.parts = [makePart()];
    expect(getSessionUsageSummary([message]).models[0]?.providerID).toBe('anthropic');
    expect(getSessionUsageSummary([message]).models[0]?.modelID).toBe('claude');
  });

  it('recomputes when proxy get-trap-backed part fields change after replacement', () => {
    const values: Record<string, unknown> = {
      type: 'step-finish',
      id: 'sf-1',
      cost: 0.1,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 4 } },
    };
    const makePart = () =>
      new Proxy({} as Part, {
        get(_target, property) {
          return values[String(property)];
        },
      });
    const message = { info: assistantInfo(), parts: [] as Part[] };

    message.parts = [makePart()];
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.1);

    values.cost = 0.3;
    message.parts = [makePart()];
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0.3);

    values.type = 'text';
    message.parts = [makePart()];
    expect(getSessionUsageSummary([message]).models[0]?.costUsd).toBe(0);
    expect(getSessionUsageSummary([message]).models[0]?.steps).toBe(1);
  });

  it('reuses cached contributions when numeric fields are NaN', () => {
    const { parts, counts } = withPartReadCounters([
      stepFinishPart('sf-1', {
        cost: Number.NaN,
        tokens: {
          input: Number.NaN,
          output: 2,
          reasoning: 0,
          cache: { read: 3, write: 4 },
        },
      }),
    ]);
    const message = {
      info: assistantInfo({
        cost: Number.NaN,
        tokens: { input: Number.NaN, output: 2, reasoning: 0, cache: { read: 3, write: 4 } },
      }),
      parts,
    };

    const first = getSessionUsageSummary([message]);
    const afterFirst = { ...counts };
    expect(counts.typeReads).toBe(1);

    const second = getSessionUsageSummary([message]);
    expect(second).toEqual(first);
    expect(counts).toEqual(afterFirst);
  });

  it('clears the cache for one session or all sessions', () => {
    const sessionA = withPartReadCounters([stepFinishPart('sf-a', { cost: 0.1 })]);
    const sessionB = withPartReadCounters([stepFinishPart('sf-b', { cost: 0.2 })]);
    const messageA = {
      info: assistantInfo({ id: 'm-a', sessionID: 'ses-a' }),
      parts: sessionA.parts,
    };
    const messageB = {
      info: assistantInfo({ id: 'm-b', sessionID: 'ses-b' }),
      parts: sessionB.parts,
    };

    getSessionUsageSummary([messageA]);
    getSessionUsageSummary([messageB]);
    expect(sessionA.counts.typeReads).toBe(1);
    expect(sessionB.counts.typeReads).toBe(1);

    clearSessionUsageSummaryCache('ses-a');
    getSessionUsageSummary([messageA]);
    getSessionUsageSummary([messageB]);
    expect(sessionA.counts.typeReads).toBe(2);
    expect(sessionB.counts.typeReads).toBe(1);

    clearSessionUsageSummaryCache();
    getSessionUsageSummary([messageA]);
    getSessionUsageSummary([messageB]);
    expect(sessionA.counts.typeReads).toBe(3);
    expect(sessionB.counts.typeReads).toBe(2);
  });

  it('expires cached entries after the TTL', () => {
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      const { parts, counts } = withPartReadCounters([stepFinishPart('sf-1', { cost: 0.1 })]);
      const message = { info: assistantInfo(), parts };

      nowSpy.mockReturnValue(1_000);
      getSessionUsageSummary([message]);
      expect(counts.typeReads).toBe(1);

      nowSpy.mockReturnValue(60_999);
      getSessionUsageSummary([message]);
      expect(counts.typeReads).toBe(1);

      nowSpy.mockReturnValue(61_000);
      getSessionUsageSummary([message]);
      expect(counts.typeReads).toBe(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('evicts the least recently used session past the session bound', () => {
    const sessions = Array.from({ length: 64 }, (_, index) => {
      const { parts, counts } = withPartReadCounters([
        stepFinishPart(`sf-${index}`, { cost: 0.01 }),
      ]);
      return {
        message: { info: assistantInfo({ id: `m-${index}`, sessionID: `ses-${index}` }), parts },
        counts,
      };
    });

    for (const session of sessions) getSessionUsageSummary([session.message]);
    expect(sessions.every(session => session.counts.typeReads === 1)).toBe(true);

    getSessionUsageSummary([sessions[0]!.message]);
    expect(sessions[0]!.counts.typeReads).toBe(1);

    const { parts, counts } = withPartReadCounters([stepFinishPart('sf-64', { cost: 0.01 })]);
    const newest = {
      message: { info: assistantInfo({ id: 'm-64', sessionID: 'ses-64' }), parts },
      counts,
    };
    getSessionUsageSummary([newest.message]);

    getSessionUsageSummary([sessions[0]!.message]);
    expect(sessions[0]!.counts.typeReads).toBe(1);
    getSessionUsageSummary([sessions[1]!.message]);
    expect(sessions[1]!.counts.typeReads).toBe(2);
  });

  it('isolates cached contributions from mutations to returned summaries', () => {
    const message = {
      info: assistantInfo({
        cost: 0.4,
        tokens: { input: 5, output: 6, reasoning: 1, cache: { read: 2, write: 3 } },
      }),
      parts: [textPart('text-1')],
    };

    const first = getSessionUsageSummary([message]);
    first.tokens.input = 999;
    first.models[0]!.tokens.output = 888;
    first.models[0]!.steps = 999;
    first.models[0]!.costUsd = 999;
    first.models.push({
      providerID: 'other',
      modelID: 'other',
      steps: 1,
      costUsd: 1,
      tokens: { input: 1, output: 1, reasoning: 1, cacheRead: 1, cacheWrite: 1 },
    });

    expect(getSessionUsageSummary([message])).toEqual({
      tokens: { input: 5, output: 6, reasoning: 1, cacheRead: 2, cacheWrite: 3 },
      models: [
        {
          providerID: 'kilo',
          modelID: 'claude-sonnet-4',
          steps: 1,
          costUsd: 0.4,
          tokens: { input: 5, output: 6, reasoning: 1, cacheRead: 2, cacheWrite: 3 },
        },
      ],
    });
  });

  it('preserves multi-model order and aggregation across cached messages', () => {
    const messageOne = withPartReadCounters([
      stepFinishPart('sf-1', {
        cost: 0.1,
        ...({ model: { providerID: 'anthropic', modelID: 'claude' } } as Partial<StepFinishPart>),
      }),
      stepFinishPart('sf-2', {
        cost: 0.2,
        ...({ model: { providerID: 'openai', modelID: 'gpt' } } as Partial<StepFinishPart>),
      }),
    ]);
    const messageTwo = withPartReadCounters([
      stepFinishPart('sf-3', {
        cost: 0.3,
        ...({ model: { providerID: 'openai', modelID: 'gpt' } } as Partial<StepFinishPart>),
      }),
    ]);
    const messages = [
      { info: assistantInfo({ id: 'm1' }), parts: messageOne.parts },
      { info: assistantInfo({ id: 'm2' }), parts: messageTwo.parts },
    ];

    const first = getSessionUsageSummary(messages);
    const firstReads = messageOne.counts.typeReads + messageTwo.counts.typeReads;
    const second = getSessionUsageSummary(messages);

    expect(second).toEqual(first);
    expect(messageOne.counts.typeReads + messageTwo.counts.typeReads).toBe(firstReads);
    expect(second.models).toEqual([
      {
        providerID: 'anthropic',
        modelID: 'claude',
        steps: 1,
        costUsd: 0.1,
        tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 4 },
      },
      {
        providerID: 'openai',
        modelID: 'gpt',
        steps: 2,
        costUsd: expect.closeTo(0.5, 10),
        tokens: { input: 2, output: 4, reasoning: 0, cacheRead: 6, cacheWrite: 8 },
      },
    ]);
    expect(second.tokens).toEqual({
      input: 3,
      output: 6,
      reasoning: 0,
      cacheRead: 9,
      cacheWrite: 12,
    });
  });

  it('allocates no Maps for single-model messages and single-model transcripts', () => {
    clearSessionUsageSummaryCache();
    const OriginalMap = globalThis.Map;
    let allocations = 0;
    class CountingMap<K, V> extends OriginalMap<K, V> {
      constructor(entries?: readonly (readonly [K, V])[] | null) {
        super(entries);
        allocations += 1;
      }
    }

    const messages = [
      { info: assistantInfo({ id: 'm1', cost: 0.1 }), parts: [textPart('text-1')] },
      {
        info: assistantInfo({ id: 'm2', cost: 0.2 }),
        parts: [stepFinishPart('sf-1', { cost: 0.2 })],
      },
    ];
    let summary;
    globalThis.Map = CountingMap as unknown as MapConstructor;
    try {
      summary = getSessionUsageSummary(messages);
    } finally {
      globalThis.Map = OriginalMap;
    }

    expect(allocations).toBe(0);
    expect(summary.models).toHaveLength(1);
    expect(summary.models[0]?.steps).toBe(2);
  });

  it('returns empty totals without reading time or touching the cache for empty messages', () => {
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      nowSpy.mockClear();
      expect(getSessionUsageSummary([])).toEqual({
        tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        models: [],
      });
      expect(nowSpy).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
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
