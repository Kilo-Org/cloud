import { describe, expect, it } from 'vitest';

import {
  type AssistantMessage,
  type Part,
  type StepFinishPart,
  type StoredMessage,
  type UserMessage,
} from '@kilocode/cloud-agent-sdk';

import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';

import { createChildSessionModelResolver, getChildSessionModelLabel } from './child-session-model';

/**
 * Child-session model label resolution.
 *
 * Contract:
 *  - scans from the last message to the first
 *  - the last assistant message with resolvable model data wins
 *  - returns null for empty transcripts, user-only transcripts, and legacy
 *    blank provider/model fields
 *  - prefers the routed model on the last step-finish part over info-level
 *    provider/model
 *  - falls back to a date-suffix-stripped raw modelID for unknown models
 */

const catalogOption: SessionModelOption = {
  id: 'anthropic/claude-sonnet-4',
  name: 'Claude Sonnet 4',
  displayId: 'claude-sonnet-4',
  variants: [],
  isPreferred: false,
  showGatewayMetadata: false,
  provider: { id: 'anthropic', name: 'Anthropic' },
  modelRef: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
};

function assistantInfo(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    id: 'msg-1',
    sessionID: 'ses-1',
    role: 'assistant',
    time: { created: 1 },
    parentID: 'msg-0',
    modelID: 'claude-sonnet-4',
    providerID: 'anthropic',
    mode: 'code',
    agent: 'test',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...overrides,
  };
}

function userInfo(overrides: Partial<UserMessage> = {}): UserMessage {
  return {
    id: 'u-1',
    sessionID: 'ses-1',
    role: 'user',
    time: { created: 1 },
    agent: 'test',
    model: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
    ...overrides,
  };
}

function stepFinish(overrides: Partial<StepFinishPart> = {}): StepFinishPart {
  return {
    id: 'p-finish',
    sessionID: 'ses-1',
    messageID: 'msg-1',
    type: 'step-finish',
    reason: 'stop',
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    ...overrides,
  };
}

function storedMessage(info: AssistantMessage | UserMessage, parts: Part[] = []): StoredMessage {
  return { info, parts };
}

// The `model` field is present on the wire and in the Zod contract but
// absent from the generated `StepFinishPart` type, so we cast — same
// pattern as `message-model-label.test.ts` and `part-utils.test.ts`.
function stepFinishWithRouted(
  routed: { providerID: string; modelID: string },
  overrides: Partial<StepFinishPart> = {}
): StepFinishPart {
  return Object.assign(stepFinish(overrides), { model: routed }) as StepFinishPart;
}

describe('getChildSessionModelLabel', () => {
  it('returns null for an empty transcript', () => {
    expect(getChildSessionModelLabel([], [catalogOption])).toBeNull();
  });

  it('returns null for a user-only transcript', () => {
    const messages = [storedMessage(userInfo())];
    expect(getChildSessionModelLabel(messages, [catalogOption])).toBeNull();
  });

  it('returns the catalog name when info matches a catalog option', () => {
    const messages = [storedMessage(assistantInfo())];
    expect(getChildSessionModelLabel(messages, [catalogOption])).toBe('Claude Sonnet 4');
  });

  it('strips a trailing date suffix for an unknown model', () => {
    const messages = [
      storedMessage(assistantInfo({ providerID: 'kilo', modelID: 'claude-sonnet-4-20260101' })),
    ];
    expect(getChildSessionModelLabel(messages, [catalogOption])).toBe('claude-sonnet-4');
  });

  it('returns null for legacy blank providerID/modelID', () => {
    const messages = [storedMessage(assistantInfo({ providerID: '', modelID: '' }))];
    expect(getChildSessionModelLabel(messages, [catalogOption])).toBeNull();
  });

  it('prefers the routed model on the last step-finish part', () => {
    const info = assistantInfo({
      id: 'm1',
      providerID: 'kilo',
      modelID: 'kilo-auto/efficient',
    });
    const finish = stepFinishWithRouted(
      { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
      { id: 'sf-1' }
    );
    const messages = [storedMessage(info, [finish])];
    expect(getChildSessionModelLabel(messages, [catalogOption])).toBe('Claude Sonnet 4');
  });

  it('lets the last assistant message with model data win', () => {
    const first = storedMessage(
      assistantInfo({ id: 'm1', providerID: 'openai', modelID: 'gpt-4o' })
    );
    const second = storedMessage(
      assistantInfo({ id: 'm2', providerID: 'anthropic', modelID: 'claude-sonnet-4' })
    );
    expect(getChildSessionModelLabel([first, second], [catalogOption])).toBe('Claude Sonnet 4');
  });
});

function modelOption(name: string, input: Partial<SessionModelOption> = {}): SessionModelOption {
  return {
    id: `kilo/${name}`,
    name,
    displayId: name,
    variants: [],
    isPreferred: false,
    showGatewayMetadata: false,
    provider: { id: 'kilo', name: 'Kilo' },
    modelRef: { providerID: 'kilo', modelID: 'model' },
    ...input,
  };
}

function textPart(
  id: string,
  text: string,
  context: { messageID?: string; sessionID?: string } = {}
): Part {
  return {
    id,
    sessionID: context.sessionID ?? 'ses-1',
    messageID: context.messageID ?? 'msg-1',
    type: 'text',
    text,
  };
}

function readCountingStepFinish(
  routed: { providerID: string; modelID: string },
  reads: { count: number },
  overrides: Partial<StepFinishPart> = {}
): StepFinishPart {
  const part = { ...stepFinish(overrides) };
  Object.defineProperty(part, 'model', {
    enumerable: true,
    get: () => {
      reads.count += 1;
      return routed;
    },
  });
  return part as StepFinishPart;
}

describe('createChildSessionModelResolver', () => {
  it('reuses unchanged model and part summaries across streaming text updates', () => {
    const resolver = createChildSessionModelResolver();
    const reads = { count: 0 };
    const info = assistantInfo({ id: 'm1', providerID: 'kilo', modelID: 'unused' });
    const finish = readCountingStepFinish({ providerID: 'kilo', modelID: 'model' }, reads, {
      id: 'sf-1',
    });
    const trailing = storedMessage(userInfo({ id: 'u-2' }), [textPart('t2', 'tail')]);
    const messages = [storedMessage(info, [textPart('t1', 'hello'), finish]), trailing];
    const options = [modelOption('Catalog Model'), catalogOption];

    expect(resolver.resolveLabel(messages, options)).toBe('Catalog Model');
    expect(reads.count).toBe(1);

    const streamingMessage = storedMessage(info, [textPart('t1', 'hello world'), finish]);
    const streaming = [streamingMessage, trailing];
    expect(resolver.resolveLabel(streaming, options)).toBe('Catalog Model');
    expect(reads.count).toBe(1);

    const appended = [suppliedStreamingMessage(streamingMessage), trailing];
    expect(resolver.resolveLabel(appended, options)).toBe('Catalog Model');
    expect(reads.count).toBe(1);
  });

  it('reuses validated info fields when streaming updates only change text parts', () => {
    const resolver = createChildSessionModelResolver();
    let reads = 0;
    const info = assistantInfo({ id: 'm1', providerID: 'kilo', modelID: 'model' });
    Object.defineProperty(info, 'providerID', {
      get: () => {
        reads += 1;
        return 'kilo';
      },
    });
    Object.defineProperty(info, 'modelID', {
      get: () => {
        reads += 1;
        return 'model';
      },
    });
    const options = [modelOption('Catalog Model')];
    const first = storedMessage(info, [textPart('t1', 'hello')]);
    expect(resolver.resolveLabel([first], options)).toBe('Catalog Model');
    expect(reads).toBe(2);

    const second = storedMessage(info, [textPart('t1', 'hello world')]);
    expect(resolver.resolveLabel([second], options)).toBe('Catalog Model');
    expect(reads).toBe(2);
  });

  it('does not build a catalog index for a model-less transcript', () => {
    let catalogReads = 0;
    const option: SessionModelOption = {
      ...modelOption('Catalog Model'),
      get modelRef() {
        catalogReads += 1;
        return { providerID: 'kilo', modelID: 'model' };
      },
    };
    const resolver = createChildSessionModelResolver();
    expect(resolver.resolveLabel([], [option])).toBeNull();
    expect(catalogReads).toBe(0);
  });

  it('resolves a streaming tail update without reading earlier messages', () => {
    const resolver = createChildSessionModelResolver();
    let earlierReads = 0;
    const earlierInfo = assistantInfo({ id: 'm1', providerID: 'kilo', modelID: 'model' });
    const earlier: StoredMessage = {
      get info() {
        earlierReads += 1;
        return earlierInfo;
      },
      parts: [],
    };
    const info = assistantInfo({ id: 'm2', providerID: 'kilo', modelID: 'model' });
    const first = storedMessage(info, [textPart('t1', 'hello', { messageID: 'm2' })]);
    const options = [modelOption('Catalog Model')];

    expect(resolver.resolveLabel([earlier, first], options)).toBe('Catalog Model');
    expect(earlierReads).toBe(0);

    const streamed = storedMessage(info, [textPart('t1', 'hello world', { messageID: 'm2' })]);
    const indexReads: number[] = [];
    const proxied = new Proxy([earlier, streamed], {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          indexReads.push(Number(prop));
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(resolver.resolveLabel(proxied, options)).toBe('Catalog Model');
    expect(earlierReads).toBe(0);
    expect(indexReads).not.toContain(0);
  });

  it('updates the label when an existing routed part is replaced or removed', () => {
    const resolver = createChildSessionModelResolver();
    const info = assistantInfo({ id: 'm1', providerID: 'openai', modelID: 'gpt-4o' });
    const options = [
      modelOption('Kilo Model'),
      {
        ...modelOption('Anthropic Model'),
        modelRef: { providerID: 'anthropic', modelID: 'claude-sonnet-4' },
      },
      {
        ...modelOption('OpenAI Model'),
        modelRef: { providerID: 'openai', modelID: 'gpt-4o' },
      },
    ];
    const original = storedMessage(info, [
      textPart('t1', 'hello'),
      stepFinishWithRouted({ providerID: 'kilo', modelID: 'model' }),
    ]);
    expect(resolver.resolveLabel([original], options)).toBe('Kilo Model');

    const replaced = storedMessage(info, [
      textPart('t1', 'hello'),
      stepFinishWithRouted({ providerID: 'anthropic', modelID: 'claude-sonnet-4' }, { id: 'sf-2' }),
    ]);
    expect(resolver.resolveLabel([replaced], options)).toBe('Anthropic Model');

    const removed = storedMessage(info, [textPart('t1', 'hello')]);
    expect(resolver.resolveLabel([removed], options)).toBe('OpenAI Model');
  });

  it('tolerates malformed routed models and falls back to info fields', () => {
    const resolver = createChildSessionModelResolver();
    const info = assistantInfo({ providerID: 'anthropic', modelID: 'claude-sonnet-4' });
    const malformed = Object.assign(stepFinish({ id: 'sf-bad' }), {
      model: { providerID: '', modelID: 'claude-sonnet-4' },
    }) as StepFinishPart;
    const messages = [storedMessage(info, [malformed])];
    expect(resolver.resolveLabel(messages, [catalogOption])).toBe('Claude Sonnet 4');
  });

  it('handles changed earlier parts, appends, prepends, reorder, and replacement', () => {
    const resolver = createChildSessionModelResolver();
    const options = [
      modelOption('Kilo Model'),
      {
        ...modelOption('OpenAI Model'),
        modelRef: { providerID: 'openai', modelID: 'gpt-4o' },
      },
    ];
    const firstInfo = assistantInfo({ id: 'm1', providerID: 'openai', modelID: 'gpt-4o' });
    const first = storedMessage(firstInfo, [textPart('t1', 'first', { messageID: 'm1' })]);
    const secondInfo = assistantInfo({ id: 'm2', providerID: 'kilo', modelID: 'model' });
    const second = storedMessage(secondInfo, [textPart('t2', 'second', { messageID: 'm2' })]);
    expect(resolver.resolveLabel([first, second], options)).toBe('Kilo Model');

    const firstWithoutModel = storedMessage(
      assistantInfo({ id: 'm1', providerID: '', modelID: '' }),
      [textPart('t1', 'first', { messageID: 'm1' })]
    );
    expect(resolver.resolveLabel([firstWithoutModel, second], options)).toBe('Kilo Model');

    const secondWithoutModel = storedMessage(
      assistantInfo({ id: 'm2', providerID: '', modelID: '' }),
      [textPart('t2', 'second', { messageID: 'm2' })]
    );
    expect(resolver.resolveLabel([first, secondWithoutModel], options)).toBe('OpenAI Model');

    const prepended = storedMessage(
      assistantInfo({ id: 'm0', providerID: 'anthropic', modelID: 'claude-sonnet-4' }),
      [textPart('t0', 'older', { messageID: 'm0' })]
    );
    expect(resolver.resolveLabel([prepended, first, secondWithoutModel], options)).toBe(
      'OpenAI Model'
    );

    expect(resolver.resolveLabel([first, secondWithoutModel, prepended], options)).toBe(
      'claude-sonnet-4'
    );
    expect(resolver.resolveLabel([secondWithoutModel, first], options)).toBe('OpenAI Model');
    expect(resolver.resolveLabel([prepended], options)).toBe('claude-sonnet-4');
    expect(resolver.resolveLabel([], options)).toBeNull();
  });

  it('clears cached summaries on invalidate() and dispose()', () => {
    const reads = { count: 0 };
    const resolver = createChildSessionModelResolver();
    const info = assistantInfo({ id: 'm1', providerID: 'kilo', modelID: 'unused' });
    const finish = readCountingStepFinish({ providerID: 'kilo', modelID: 'model' }, reads, {
      id: 'sf-1',
    });
    const messages = [storedMessage(info, [finish])];
    const options = [modelOption('Catalog Model')];

    expect(resolver.resolveLabel(messages, options)).toBe('Catalog Model');
    expect(reads.count).toBe(1);
    expect(resolver.resolveLabel(messages, options)).toBe('Catalog Model');
    expect(reads.count).toBe(1);

    resolver.invalidate();
    expect(resolver.resolveLabel(messages, options)).toBe('Catalog Model');
    expect(reads.count).toBe(2);

    resolver.dispose();
    expect(resolver.resolveLabel(messages, options)).toBe('Catalog Model');
    expect(reads.count).toBe(3);
  });

  it('evicts expired message summaries on an unrelated call without a transcript', () => {
    let now = 0;
    const reads = { count: 0 };
    const resolver = createChildSessionModelResolver({ ttlMs: 100, now: () => now });
    const finish = readCountingStepFinish({ providerID: 'kilo', modelID: 'model' }, reads, {
      id: 'sf-1',
    });
    const message = storedMessage(
      assistantInfo({ id: 'm1', providerID: 'kilo', modelID: 'unused' }),
      [finish]
    );
    const other = storedMessage(assistantInfo({ id: 'm2', providerID: 'kilo', modelID: 'model' }), [
      textPart('t2', 'other', { messageID: 'm2' }),
    ]);

    expect(resolver.resolveMessageModel(message)).toEqual({ providerID: 'kilo', modelID: 'model' });
    expect(reads.count).toBe(1);

    // Another call at an expired time must clear the entry cache eagerly.
    now = 150;
    expect(resolver.resolveMessageModel(other)).toEqual({ providerID: 'kilo', modelID: 'model' });

    // Rewinding to a time before the original entry expired proves the entry
    // was evicted rather than lazily rejected on read.
    now = 50;
    expect(resolver.resolveMessageModel(message)).toEqual({ providerID: 'kilo', modelID: 'model' });
    expect(reads.count).toBe(2);
  });

  it('invalidates on session change, catalog replacement, and disposal', () => {
    const resolver = createChildSessionModelResolver();
    const messages = [
      storedMessage(assistantInfo({ providerID: 'kilo', modelID: 'model' }), [
        textPart('t1', 'hello'),
      ]),
    ];
    const firstOptions = [modelOption('First')];
    expect(resolver.resolveLabel(messages, firstOptions)).toBe('First');

    resolver.invalidate();
    const otherSession = [
      storedMessage(
        assistantInfo({
          id: 'other',
          sessionID: 'ses-2',
          providerID: 'openai',
          modelID: 'gpt-4o',
        }),
        [textPart('t2', 'other', { messageID: 'other', sessionID: 'ses-2' })]
      ),
    ];
    expect(resolver.resolveLabel(otherSession, firstOptions)).toBe('gpt-4o');

    const replacement = modelOption('Replaced', {
      modelRef: { providerID: 'openai', modelID: 'gpt-4o' },
    });
    expect(resolver.resolveLabel(otherSession, [replacement])).toBe('Replaced');
    resolver.dispose();
    expect(resolver.resolveLabel(otherSession, firstOptions)).toBe('gpt-4o');
  });

  it('preserves first-match precedence for duplicate and gateway-overlapping catalog rows', () => {
    const resolver = createChildSessionModelResolver();
    const messages = [storedMessage(assistantInfo({ providerID: 'kilo', modelID: 'model' }))];
    const duplicates = [modelOption('First'), modelOption('Second')];
    expect(resolver.resolveLabel(messages, duplicates)).toBe('First');

    const gatewayFirst = modelOption('Gateway', {
      id: 'model',
      showGatewayMetadata: true,
      modelRef: undefined,
    });
    const referenceSecond = modelOption('Reference');
    expect(resolver.resolveLabel(messages, [gatewayFirst, referenceSecond])).toBe('Gateway');
    expect(resolver.resolveLabel(messages, [referenceSecond, gatewayFirst])).toBe('Reference');
  });

  it('recomputes after expiration and falls back when bounded caches cannot store an index', () => {
    let now = 0;
    const reads = { count: 0 };
    const resolver = createChildSessionModelResolver({
      ttlMs: 100,
      maxEntries: 1,
      maxPartEntries: 1,
      maxCatalogEntries: 1,
      now: () => now,
    });
    const info = assistantInfo({ id: 'm1', providerID: 'anthropic', modelID: 'claude-sonnet-4' });
    const finish = readCountingStepFinish({ providerID: 'kilo', modelID: 'model' }, reads, {
      id: 'sf-1',
    });
    const messages = [storedMessage(info, [finish])];
    const options = [catalogOption, modelOption('First'), modelOption('Second')];
    expect(resolver.resolveLabel(messages, options)).toBe('First');
    expect(reads.count).toBe(1);

    now = 50;
    expect(resolver.resolveLabel(messages, options)).toBe('First');
    expect(reads.count).toBe(1);

    now = 150;
    expect(resolver.resolveLabel(messages, options)).toBe('First');
    expect(reads.count).toBe(2);

    const appended = [
      ...messages,
      storedMessage(
        assistantInfo({ id: 'm2', providerID: 'anthropic', modelID: 'claude-sonnet-4' }),
        [textPart('t2', 'tail', { messageID: 'm2' })]
      ),
    ];
    expect(resolver.resolveLabel(appended, options)).toBe('Claude Sonnet 4');
  });
});

function suppliedStreamingMessage(message: StoredMessage): StoredMessage {
  return { info: message.info, parts: [...message.parts] };
}
