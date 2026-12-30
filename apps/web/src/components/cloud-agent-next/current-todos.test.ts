import type { AssistantMessage } from '@/types/opencode';
import type { Part, StoredMessage, ToolPart } from './types';
import {
  CURRENT_TODOS_CACHE_MAX_ENTRIES,
  CURRENT_TODOS_CACHE_TTL_MS,
  getCurrentTodos,
  invalidateCurrentTodosCache,
} from './current-todos';
import { getTodoPresentation } from './tool-todos';

function toolPart(id: string, state: ToolPart['state'], tool = 'todowrite'): ToolPart {
  return {
    id,
    sessionID: 'ses-1',
    messageID: 'message-1',
    type: 'tool',
    callID: `call-${id}`,
    tool,
    state,
  };
}

function completedPart(id: string, todos: unknown, metadata: Record<string, unknown> = {}) {
  return toolPart(id, {
    status: 'completed',
    input: { todos },
    output: '',
    title: 'todowrite',
    metadata,
    time: { start: 1, end: 2 },
  });
}

function runningPart(id: string, todos: unknown) {
  return toolPart(id, {
    status: 'running',
    input: { todos },
    time: { start: 1 },
  });
}

function textPart(id: string, text = 'working'): Part {
  return {
    id,
    sessionID: 'ses-1',
    messageID: 'message-1',
    type: 'text',
    text,
  };
}

function message(id: string, parts: Part[]): StoredMessage {
  const info: AssistantMessage = {
    id,
    sessionID: 'ses-1',
    role: 'assistant',
    time: { created: 1, completed: 2 },
    parentID: 'user-1',
    modelID: 'test-model',
    providerID: 'test-provider',
    mode: 'code',
    agent: 'test-agent',
    path: { cwd: '/', root: '/' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  return { info, parts };
}

function countingPart<T extends Part>(part: T, onAccess: () => void): T {
  return new Proxy(part, {
    get(target, property, receiver) {
      // `type` and `tool` are cheap discriminator probes used to detect in-place mutation
      // into a todo source; deeper resolution must not touch unchanged parts.
      if (property !== 'type' && property !== 'tool') onAccess();
      return Reflect.get(target, property, receiver);
    },
  });
}

function countingValue<T extends object>(value: T, onAccess: () => void): T {
  return new Proxy(value, {
    get(target, property, receiver) {
      onAccess();
      return Reflect.get(target, property, receiver);
    },
  });
}

const pending = { content: 'Pending task', status: 'pending', priority: 'medium' };
const active = { content: 'Active task', status: 'in_progress', priority: 'high' };
const done = { content: 'Finished task', status: 'completed', priority: 'low' };

describe('getCurrentTodos', () => {
  beforeEach(() => {
    invalidateCurrentTodosCache();
  });

  it('returns the latest native todowrite list from chat history', () => {
    const messages = [
      message('m1', [completedPart('p1', [pending, active])]),
      message('m2', [completedPart('p2', [pending, active, done])]),
    ];

    expect(getCurrentTodos(messages)).toMatchObject({
      sourcePartId: 'p2',
      shown: [pending, active, done],
      completed: 1,
      total: 3,
      hiddenBefore: 0,
      hiddenAfter: 0,
    });
  });

  it('replays the latest todowrite inside a multi-part assistant message', () => {
    const messages = [
      message('m1', [
        textPart('text-1', 'working'),
        completedPart('p1', [pending]),
        completedPart('p2', [active]),
      ]),
    ];

    expect(getCurrentTodos(messages)?.shown).toEqual([active]);
  });

  it('prefers the compact metadata view for the visible subset', () => {
    const changed = { ...active, changed: true };
    const messages = [
      message('m1', [
        completedPart('p1', [pending], {
          todos: [done, active, pending],
          view: { mode: 'compact', todos: [changed], hiddenBefore: 1, hiddenAfter: 1 },
        }),
      ]),
    ];

    expect(getCurrentTodos(messages)).toMatchObject({
      shown: [changed],
      completed: 1,
      total: 3,
      hiddenBefore: 1,
      hiddenAfter: 1,
    });
  });

  it('uses optimistic input while the native todowrite is still running', () => {
    const messages = [message('m1', [runningPart('p1', [active])])];

    expect(getCurrentTodos(messages)).toMatchObject({
      sourcePartId: 'p1',
      shown: [active],
      total: 1,
    });
  });

  it('ignores error todowrite parts and falls back to the last applied list', () => {
    const messages = [
      message('m1', [completedPart('p1', [pending])]),
      message('m2', [
        toolPart('p2', {
          status: 'error',
          input: { todos: [done] },
          error: 'boom',
          time: { start: 1, end: 2 },
        }),
      ]),
    ];

    expect(getCurrentTodos(messages)?.shown).toEqual([pending]);
  });

  it('ignores malformed status-only todowrite parts without reading input', () => {
    const statusOnly = (id: string, status: string): ToolPart =>
      toolPart(id, { status } as unknown as ToolPart['state']);

    expect(
      getCurrentTodos([message('m1', [completedPart('p1', [pending]), statusOnly('p2', 'error')])])
        ?.shown
    ).toEqual([pending]);
    expect(getCurrentTodos([message('m2', [statusOnly('p3', 'running')])])).toBeNull();
    expect(getCurrentTodos([message('m3', [statusOnly('p4', 'completed')])])).toBeNull();
    expect(getCurrentTodos([message('m4', [statusOnly('p5', 'pending')])])).toBeNull();

    const cached = completedPart('p6', [pending]);
    expect(getCurrentTodos([message('m5', [cached])])?.shown).toEqual([pending]);
    cached.state = { status: 'error' } as unknown as ToolPart['state'];
    expect(getCurrentTodos([message('m5', [cached])])).toBeNull();
  });

  it('keeps each chat isolated to the messages it is given', () => {
    const chatA = [message('a', [completedPart('p1', [pending])])];
    const chatB = [message('b', [completedPart('p2', [done])])];

    expect(getCurrentTodos(chatA)?.shown).toEqual([pending]);
    expect(getCurrentTodos(chatB)?.shown).toEqual([done]);
    expect(getCurrentTodos(chatA)?.shown).toEqual([pending]);
    expect(getCurrentTodos(chatB)?.shown).toEqual([done]);
  });

  it('returns null without a native todowrite list or with malformed input', () => {
    expect(getCurrentTodos([])).toBeNull();
    expect(getCurrentTodos([message('m1', [completedPart('p1', [])])])).toMatchObject({
      total: 0,
    });
    expect(getCurrentTodos([message('m1', [completedPart('p1', null)])])).toBeNull();
    expect(
      getCurrentTodos([
        message('m1', [
          toolPart(
            'p1',
            {
              status: 'completed',
              input: {},
              output: '',
              title: 'read',
              metadata: {},
              time: { start: 1, end: 2 },
            },
            'read'
          ),
        ]),
      ])
    ).toBeNull();
  });

  it('does not re-resolve unchanged prefix parts on streaming deltas', () => {
    let textPartAccesses = 0;
    let todoFieldAccesses = 0;
    const trackedPending = countingValue(pending, () => {
      todoFieldAccesses++;
    });
    const trackedActive = countingValue(active, () => {
      todoFieldAccesses++;
    });
    const todoPart = completedPart('p1', [trackedPending, trackedActive]);
    const prefix = [
      message('m1', [todoPart]),
      ...Array.from({ length: 8 }, (_, index) =>
        message(`m${index + 2}`, [
          countingPart(textPart(`t${index}`), () => {
            textPartAccesses++;
          }),
        ])
      ),
    ];

    const first = getCurrentTodos(prefix);
    expect(first).toMatchObject({ sourcePartId: 'p1', shown: [pending, active] });
    textPartAccesses = 0;
    todoFieldAccesses = 0;

    const updatedTail = message('m10', [textPart('streamed', 'more text')]);
    const second = getCurrentTodos([...prefix.slice(0, -1), updatedTail]);

    expect(second).toBe(first);
    expect(textPartAccesses).toBe(0);
    expect(todoFieldAccesses).toBe(0);
  });

  it('reuses unchanged prefix parts beyond cache capacity during streaming', () => {
    let textPartAccesses = 0;
    let todoFieldAccesses = 0;
    const trackedPending = countingValue(pending, () => {
      todoFieldAccesses++;
    });
    const trackedActive = countingValue(active, () => {
      todoFieldAccesses++;
    });
    const todoPart = completedPart('p1', [trackedPending, trackedActive]);
    const prefix: StoredMessage[] = [message('m0', [todoPart])];
    for (let index = 1; index <= CURRENT_TODOS_CACHE_MAX_ENTRIES + 32; index++) {
      const parts = Array.from({ length: 3 }, (_, partIndex) =>
        countingPart(textPart(`t-${index}-${partIndex}`), () => {
          textPartAccesses++;
        })
      );
      prefix.push(message(`m${index}`, parts));
    }

    const first = getCurrentTodos(prefix);
    expect(first).toMatchObject({ sourcePartId: 'p1', shown: [pending, active] });
    textPartAccesses = 0;
    todoFieldAccesses = 0;

    const transcript = [...prefix];
    for (let delta = 0; delta < 5; delta++) {
      transcript[transcript.length - 1] = message(`tail-${delta}`, [
        textPart(`stream-${delta}`, `delta ${delta}`),
      ]);
      const next = getCurrentTodos(transcript);
      expect(next).toBe(first);
      expect(textPartAccesses).toBe(0);
      expect(todoFieldAccesses).toBe(0);
    }
  });

  it('does not rescan unchanged parts in a long streaming message', () => {
    let textPartAccesses = 0;
    let todoFieldAccesses = 0;
    const trackedPending = countingValue(pending, () => {
      todoFieldAccesses++;
    });
    const trackedActive = countingValue(active, () => {
      todoFieldAccesses++;
    });
    const todoPart = completedPart('p1', [trackedPending, trackedActive]);
    const parts: Part[] = [todoPart];
    for (let index = 0; index < CURRENT_TODOS_CACHE_MAX_ENTRIES + 32; index++) {
      parts.push(
        countingPart(textPart(`t-${index}`), () => {
          textPartAccesses++;
        })
      );
    }

    const first = getCurrentTodos([message('m1', parts)]);
    expect(first).toMatchObject({ sourcePartId: 'p1', shown: [pending, active] });
    textPartAccesses = 0;
    todoFieldAccesses = 0;

    let currentParts = parts;
    for (let delta = 0; delta < 5; delta++) {
      currentParts = [...currentParts.slice(0, -1), textPart(`stream-${delta}`)];
      const next = getCurrentTodos([message('m1', currentParts)]);
      expect(next).toBe(first);
    }

    expect(textPartAccesses).toBe(0);
    expect(todoFieldAccesses).toBe(0);
  });

  it('skips rows before a still-valid todo source when streaming appends rows', () => {
    let prefixPartReads = 0;
    const prefixMessages: StoredMessage[] = [];
    for (let index = 0; index < 24; index++) {
      const parts = [textPart(`prefix-${index}-a`), textPart(`prefix-${index}-b`)];
      const trackedParts = new Proxy(parts, {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) prefixPartReads++;
          return Reflect.get(target, property, receiver);
        },
      });
      prefixMessages.push(message(`prefix-${index}`, trackedParts));
    }
    expect(getCurrentTodos(prefixMessages)).toBeNull();
    prefixPartReads = 0;

    const withSource = [
      ...prefixMessages,
      message('source-row', [completedPart('source-part', [pending])]),
    ];
    const first = getCurrentTodos(withSource);
    expect(first).toMatchObject({ sourcePartId: 'source-part', shown: [pending] });
    prefixPartReads = 0;

    const appended = [...withSource, message('stream-row', [textPart('stream-text')])];
    const next = getCurrentTodos(appended);
    expect(next).toBe(first);
    expect(prefixPartReads).toBe(0);
  });

  it('validates a cached todo source at most once per streaming delta', () => {
    let sourceStateReads = 0;
    const baseSource = completedPart('source-part', [pending]);
    const sourcePart = new Proxy(baseSource, {
      get(target, property, receiver) {
        if (property === 'state') sourceStateReads++;
        return Reflect.get(target, property, receiver);
      },
    });
    const messages = [
      message('before', [textPart('before-text')]),
      message('source', [sourcePart]),
    ];
    const first = getCurrentTodos(messages);
    expect(first).toMatchObject({ sourcePartId: 'source-part', shown: [pending] });
    sourceStateReads = 0;

    const next = getCurrentTodos([...messages, message('after', [textPart('after-text')])]);
    expect(next).toBe(first);
    expect(sourceStateReads).toBe(1);
  });

  it('does not scan prefix parts before the source in a long streaming message', () => {
    const prefixParts: Part[] = Array.from(
      { length: CURRENT_TODOS_CACHE_MAX_ENTRIES + 32 },
      (_, index) => textPart(`prefix-${index}`)
    );
    const todoPart = completedPart('p1', [pending, active]);
    const sourceIndex = prefixParts.length;
    const first = getCurrentTodos([
      message('m1', [...prefixParts, todoPart, textPart('stream', 'first')]),
    ]);
    expect(first).toMatchObject({ sourcePartId: 'p1', shown: [pending, active] });
    let prefixReads = 0;

    for (let delta = 0; delta < 4; delta++) {
      const parts: Part[] = [...prefixParts, todoPart, textPart('stream', `delta ${delta}`)];
      const trackedParts = new Proxy(parts, {
        get(target, property, receiver) {
          if (typeof property === 'string' && /^\d+$/.test(property)) {
            if (Number(property) < sourceIndex) prefixReads++;
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const next = getCurrentTodos([message('m1', trackedParts)]);
      expect(next).toBe(first);
    }

    expect(prefixReads).toBe(0);
  });

  it('detects a persisted part mutated in place into a todo source when the source invalidates', () => {
    const prefixPart = toolPart(
      'p1',
      {
        status: 'completed',
        input: { todos: [pending] },
        output: '',
        title: 'read',
        metadata: {},
        time: { start: 1, end: 2 },
      },
      'read'
    );
    const earlier = message('m1', [prefixPart]);
    const source = completedPart('p2', [done]);
    const later = message('m2', [source]);
    const messages = [earlier, later];

    // Prime the prefix snapshot while it is a non-todowrite tool part.
    expect(getCurrentTodos([earlier])).toBeNull();
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p2', shown: [done] });

    prefixPart.tool = 'todowrite';
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p2', shown: [done] });

    source.state = {
      status: 'error',
      input: { todos: [done] },
      error: 'boom',
      time: { start: 1, end: 2 },
    };
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p1', shown: [pending] });
  });

  it('detects in-place interior part replacements and splices in a cached message', () => {
    const base = message('m1', [completedPart('p1', [pending])]);
    const parts: Part[] = [textPart('first'), textPart('middle'), textPart('last')];
    const transcript = message('m2', parts);
    const messages = [base, transcript];

    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p1', shown: [pending] });

    parts[1] = completedPart('p2', [done]);
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p2', shown: [done] });

    parts[1] = toolPart('p2', {
      status: 'error',
      input: { todos: [done] },
      error: 'boom',
      time: { start: 1, end: 2 },
    });
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p1', shown: [pending] });

    const splicedParts: Part[] = [textPart('a'), textPart('b'), textPart('c')];
    const spliced = message('m2', splicedParts);
    const splicedMessages = [base, spliced];
    expect(getCurrentTodos(splicedMessages)).toMatchObject({
      sourcePartId: 'p1',
      shown: [pending],
    });

    splicedParts.splice(1, 1, completedPart('p3', [active]));
    expect(getCurrentTodos(splicedMessages)).toMatchObject({
      sourcePartId: 'p3',
      shown: [active],
    });
  });

  it('validates non-tail message snapshots when parts are replaced in place', () => {
    const first = message('m1', [completedPart('p1', [pending])]);
    const second = message('m2', [textPart('t2')]);
    const messages = [first, second];

    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p1', shown: [pending] });

    first.parts[0] = completedPart('p2', [done]);
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p2', shown: [done] });
    expect(getCurrentTodos([first, second])).toMatchObject({
      sourcePartId: 'p2',
      shown: [done],
    });
    expect(getCurrentTodos([first, message('m2', [textPart('t2', 'later')])])).toMatchObject({
      sourcePartId: 'p2',
      shown: [done],
    });

    const base = message('m0', [completedPart('p0', [active])]);
    const middle = message('m1', [textPart('t1')]);
    const tail = message('m2', [textPart('t2')]);
    expect(getCurrentTodos([base, middle, tail])).toMatchObject({
      sourcePartId: 'p0',
      shown: [active],
    });

    middle.parts[0] = completedPart('p3', [done]);
    expect(getCurrentTodos([base, middle, tail])).toMatchObject({
      sourcePartId: 'p3',
      shown: [done],
    });
  });

  it('revalidates earlier messages when appending new rows', () => {
    const root = message('root', [completedPart('p0', [pending])]);
    const middle = message('m1', [textPart('t1')]);
    const tail = message('m2', [textPart('t2')]);
    const messages = [root, middle, tail];
    expect(getCurrentTodos(messages)?.sourcePartId).toBe('p0');

    middle.parts[0] = completedPart('p1', [done]);
    messages.push(message('m3', [textPart('t3')]));
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p1', shown: [done] });

    const secondRoot = message('second-root', [completedPart('p20', [pending])]);
    const secondTail = message('second-tail', [textPart('t20')]);
    expect(getCurrentTodos([secondRoot, secondTail])?.sourcePartId).toBe('p20');
    expect(
      getCurrentTodos([
        secondRoot,
        message('second-replaced', [completedPart('p21', [active])]),
        message('second-appended', [textPart('t21')]),
      ])
    ).toMatchObject({ sourcePartId: 'p21', shown: [active] });

    const thirdRoot = message('third-root', [completedPart('p30', [pending])]);
    const thirdTail = message('third-tail', [textPart('t30')]);
    expect(getCurrentTodos([thirdRoot, thirdTail])?.sourcePartId).toBe('p30');
    expect(
      getCurrentTodos([
        thirdRoot,
        message('third-inserted', [completedPart('p31', [active])]),
        thirdTail,
      ])
    ).toMatchObject({ sourcePartId: 'p31', shown: [active] });

    const plainFirst = message('plain-first', [textPart('ta')]);
    const plainSecond = message('plain-second', [textPart('tb')]);
    const plainMessages = [plainFirst, plainSecond];
    expect(getCurrentTodos(plainMessages)).toBeNull();
    plainFirst.parts[0] = completedPart('p40', [done]);
    plainMessages.push(message('plain-appended', [textPart('tc')]));
    expect(getCurrentTodos(plainMessages)).toMatchObject({ sourcePartId: 'p40', shown: [done] });

    const running = runningPart('pr', [pending]);
    const runningMessages = [message('running-root', [running])];
    expect(getCurrentTodos(runningMessages)).toMatchObject({
      sourcePartId: 'pr',
      shown: [pending],
    });
    running.state = {
      status: 'completed',
      input: { todos: [active] },
      output: '',
      title: 'todowrite',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    runningMessages.push(message('running-appended', [textPart('tr')]));
    expect(getCurrentTodos(runningMessages)).toMatchObject({
      sourcePartId: 'pr',
      shown: [active],
    });

    const reassignRoot = message('reassign-root', [completedPart('p50', [pending])]);
    const reassignMiddle = message('reassign-middle', [textPart('t50')]);
    const reassignMessages = [
      reassignRoot,
      reassignMiddle,
      message('reassign-tail', [textPart('t51')]),
    ];
    expect(getCurrentTodos(reassignMessages)?.sourcePartId).toBe('p50');
    reassignMiddle.parts = [completedPart('p51', [done])];
    reassignMessages.push(message('reassign-appended', [textPart('t52')]));
    expect(getCurrentTodos(reassignMessages)).toMatchObject({
      sourcePartId: 'p51',
      shown: [done],
    });
  });

  it('revalidates cached todowrite parts when state or payload changes in place', () => {
    const running = runningPart('p1', [pending]);
    expect(getCurrentTodos([message('m1', [running])])).toMatchObject({
      sourcePartId: 'p1',
      shown: [pending],
    });

    running.state = {
      status: 'completed',
      input: { todos: [active] },
      output: '',
      title: 'todowrite',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    expect(getCurrentTodos([message('m1', [running])])).toMatchObject({
      sourcePartId: 'p1',
      shown: [active],
    });

    if (running.state.status === 'completed') {
      (running.state.input.todos as unknown[])[0] = done;
    }
    expect(getCurrentTodos([message('m1', [running])])).toMatchObject({
      sourcePartId: 'p1',
      shown: [done],
    });

    const completed = completedPart('p2', [pending]);
    expect(getCurrentTodos([message('m2', [completed])])).toMatchObject({
      sourcePartId: 'p2',
      shown: [pending],
    });
    completed.state = {
      status: 'completed',
      input: { todos: [pending] },
      output: '',
      title: 'todowrite',
      metadata: {
        todos: [done],
        view: { mode: 'compact', todos: [done], hiddenBefore: 1, hiddenAfter: 0 },
      },
      time: { start: 1, end: 2 },
    };
    expect(getCurrentTodos([message('m2', [completed])])).toMatchObject({
      sourcePartId: 'p2',
      shown: [done],
      hiddenBefore: 1,
    });

    running.state = {
      status: 'error',
      input: { todos: [active] },
      error: 'boom',
      time: { start: 1, end: 2 },
    };
    expect(getCurrentTodos([message('m1', [running])])).toBeNull();
  });

  it('revalidates a retained todo part after it recovers from an error in place', () => {
    const part = runningPart('p1', [pending]);
    const messages = [message('m1', [part])];
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p1', shown: [pending] });

    part.state = {
      status: 'error',
      input: { todos: [pending] },
      error: 'boom',
      time: { start: 1, end: 2 },
    };
    expect(getCurrentTodos(messages)).toBeNull();

    part.state = {
      status: 'completed',
      input: { todos: [done] },
      output: '',
      title: 'todowrite',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    expect(getCurrentTodos(messages)).toMatchObject({
      sourcePartId: 'p1',
      shown: [done],
    });
  });

  it('revalidates a newer todo part that changes in place after the cached source', () => {
    const base = completedPart('p0', [pending]);
    const trailing = runningPart('p1', [active]);
    const messages = [message('m0', [base, trailing])];
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p1', shown: [active] });

    trailing.state = {
      status: 'error',
      input: { todos: [active] },
      error: 'boom',
      time: { start: 1, end: 2 },
    };
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p0', shown: [pending] });

    trailing.state = {
      status: 'completed',
      input: { todos: [done] },
      output: '',
      title: 'todowrite',
      metadata: {},
      time: { start: 1, end: 2 },
    };
    expect(getCurrentTodos(messages)).toMatchObject({ sourcePartId: 'p1', shown: [done] });
  });

  it('detects message.parts reassignment on a cached message', () => {
    const base = message('m1', [completedPart('p1', [pending])]);
    const target = message('m2', [textPart('t1')]);
    const messages = [base, target];
    expect(getCurrentTodos(messages)).toMatchObject({
      sourcePartId: 'p1',
      shown: [pending],
    });

    target.parts = [...target.parts, completedPart('p2', [done])];
    expect(getCurrentTodos(messages)).toMatchObject({
      sourcePartId: 'p2',
      shown: [done],
    });

    target.parts = [];
    expect(getCurrentTodos(messages)).toMatchObject({
      sourcePartId: 'p1',
      shown: [pending],
    });

    target.parts = undefined as unknown as Part[];
    expect(getCurrentTodos(messages)).toMatchObject({
      sourcePartId: 'p1',
      shown: [pending],
    });
  });

  it('reuses unchanged todo parts within an updated tail message', () => {
    let unchangedPartAccesses = 0;
    const todoPart = completedPart('p1', [pending, active]);
    const unchangedPart = countingPart(textPart('t1', 'first'), () => {
      unchangedPartAccesses++;
    });
    const messages = [message('m1', [todoPart, unchangedPart, textPart('t2', 'tail')])];

    const first = getCurrentTodos(messages);
    unchangedPartAccesses = 0;

    const updated = [message('m1', [todoPart, unchangedPart, textPart('t2', 'tail updated')])];
    const second = getCurrentTodos(updated);

    expect(second).toBe(first);
    expect(unchangedPartAccesses).toBe(0);
  });

  it('falls back when the latest todowrite becomes an error or is removed', () => {
    const base = message('m1', [completedPart('p1', [pending])]);
    const good = message('m2', [completedPart('p2', [done])]);
    expect(getCurrentTodos([base, good])?.sourcePartId).toBe('p2');

    const errored = message('m2', [
      toolPart('p2', {
        status: 'error',
        input: { todos: [done] },
        error: 'boom',
        time: { start: 1, end: 2 },
      }),
    ]);
    expect(getCurrentTodos([base, errored])).toMatchObject({
      sourcePartId: 'p1',
      shown: [pending],
    });

    const removed = message('m2', [textPart('t2')]);
    expect(getCurrentTodos([base, removed])).toMatchObject({
      sourcePartId: 'p1',
      shown: [pending],
    });

    const mutable = message('m3', [completedPart('p3', [active]), completedPart('p4', [done])]);
    expect(getCurrentTodos([base, mutable])?.sourcePartId).toBe('p4');
    mutable.parts.pop();
    expect(getCurrentTodos([base, mutable])?.sourcePartId).toBe('p3');
  });

  it('keeps the latest result when older messages are prepended', () => {
    const current = message('m2', [completedPart('p2', [done])]);
    const messages = [current];
    const first = getCurrentTodos(messages);
    expect(first?.sourcePartId).toBe('p2');

    const older = message('m1', [completedPart('p1', [pending])]);
    const prepended = [older, current];

    expect(getCurrentTodos(prepended)).toBe(first);
    expect(getCurrentTodos(prepended)?.shown).toEqual([done]);

    const emptyTail = [message('m3', [textPart('t3')])];
    expect(getCurrentTodos(emptyTail)).toBeNull();
    const withOlder = [older, ...emptyTail];
    expect(getCurrentTodos(withOlder)?.sourcePartId).toBe('p1');
  });

  it('scans every newly appended message when multiple rows are added at once', () => {
    const plain = message('m0', [textPart('t0')]);
    expect(getCurrentTodos([plain])).toBeNull();
    const appended = [
      plain,
      message('m1', [completedPart('p1', [pending])]),
      message('m2', [textPart('t2')]),
    ];
    expect(getCurrentTodos(appended)).toMatchObject({
      sourcePartId: 'p1',
      shown: [pending],
    });

    const older = message('a0', [completedPart('p0', [done])]);
    expect(getCurrentTodos([older])?.sourcePartId).toBe('p0');
    const grown = [
      older,
      message('a1', [completedPart('p1', [active])]),
      message('a2', [textPart('t2')]),
    ];
    expect(getCurrentTodos(grown)?.sourcePartId).toBe('p1');
    const streamed = [...grown.slice(0, -1), message('a2', [textPart('t2', 'more')])];
    expect(getCurrentTodos(streamed)?.sourcePartId).toBe('p1');
  });

  it('only resolves newly appended messages when the cached suffix has no todo', () => {
    let suffixPartAccesses = 0;
    const count = () => {
      suffixPartAccesses++;
    };
    const suffix = Array.from({ length: 8 }, (_, index) =>
      message(`m${index}`, [countingPart(textPart(`t${index}`), count)])
    );
    const base = message('base', [completedPart('p0', [pending])]);
    expect(getCurrentTodos([base, ...suffix])?.sourcePartId).toBe('p0');
    suffixPartAccesses = 0;

    const appended = [...suffix];
    for (let index = 0; index < 4; index++) {
      appended.push(message(`tail${index}`, [textPart(`tail-text-${index}`)]));
      expect(getCurrentTodos([base, ...appended])?.sourcePartId).toBe('p0');
    }
    expect(suffixPartAccesses).toBe(0);

    const emptyMessages = suffix.map(row => row);
    expect(getCurrentTodos(emptyMessages)).toBeNull();
    suffixPartAccesses = 0;
    const grown = [...emptyMessages, message('next', [textPart('next-text')])];
    expect(getCurrentTodos(grown)).toBeNull();
    expect(suffixPartAccesses).toBe(0);
  });

  it('finds older todos when a cached transcript shrinks past the previous source', () => {
    const base = message('m0', [completedPart('p0', [pending])]);
    const middle = message('m1', [textPart('t1')]);
    const tail = message('m2', [completedPart('p2', [done])]);

    expect(getCurrentTodos([base, middle, tail])?.sourcePartId).toBe('p2');
    expect(getCurrentTodos([base, middle])).toMatchObject({
      sourcePartId: 'p0',
      shown: [pending],
    });

    const cachedBase = message('n0', [completedPart('n1', [active])]);
    const cachedMiddle = message('n1', [textPart('tn1')]);
    expect(getCurrentTodos([cachedBase, cachedMiddle])?.sourcePartId).toBe('n1');
    expect(
      getCurrentTodos([cachedBase, cachedMiddle, message('n2', [completedPart('n2', [done])])])
        ?.sourcePartId
    ).toBe('n2');
    expect(getCurrentTodos([cachedBase, cachedMiddle])?.sourcePartId).toBe('n1');
  });

  it('composes split static and dynamic transcript lookups', () => {
    const staticMessages = [message('m1', [completedPart('p1', [pending])])];
    const dynamicMessages = [message('m2', [completedPart('p2', [done])])];
    const combined = [...staticMessages, ...dynamicMessages];

    const split = getCurrentTodos(dynamicMessages) ?? getCurrentTodos(staticMessages);
    const fallbackEmpty = getCurrentTodos([]) ?? getCurrentTodos(staticMessages);
    const fallbackNoTodos =
      getCurrentTodos([message('m2', [textPart('t2')])]) ?? getCurrentTodos(staticMessages);
    expect(split).toEqual(getCurrentTodos(combined));
    expect(fallbackEmpty).toEqual(getCurrentTodos(staticMessages));
    expect(fallbackNoTodos).toEqual(getCurrentTodos(staticMessages));
  });

  it('reuses continuation state when streaming replaces the anchor message row', () => {
    let unchangedPartAccesses = 0;
    const info: AssistantMessage = {
      id: 'stream-anchor',
      sessionID: 'ses-1',
      role: 'assistant',
      time: { created: 1, completed: 2 },
      parentID: 'user-1',
      modelID: 'test-model',
      providerID: 'test-provider',
      mode: 'code',
      agent: 'test-agent',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const todoPart = completedPart('p1', [pending, active]);
    const unchangedPart = countingPart(textPart('t1', 'unchanged'), () => {
      unchangedPartAccesses++;
    });
    let parts: Part[] = [todoPart, unchangedPart, textPart('stream', 'first')];
    const first = getCurrentTodos([{ info, parts }]);
    expect(first).toMatchObject({ sourcePartId: 'p1', shown: [pending, active] });
    unchangedPartAccesses = 0;

    for (let delta = 0; delta < CURRENT_TODOS_CACHE_MAX_ENTRIES + 4; delta++) {
      parts = [...parts.slice(0, -1), textPart('stream', `delta ${delta}`)];
      const next = getCurrentTodos([{ info, parts }]);
      expect(next).toBe(first);
    }
    expect(unchangedPartAccesses).toBe(0);
  });

  it('keeps continuation state isolated when replaced rows share a session and message id', () => {
    const infoA: AssistantMessage = {
      id: 'shared-anchor',
      sessionID: 'ses-1',
      role: 'assistant',
      time: { created: 1, completed: 2 },
      parentID: 'user-1',
      modelID: 'test-model',
      providerID: 'test-provider',
      mode: 'code',
      agent: 'test-agent',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const infoB: AssistantMessage = {
      ...infoA,
      time: { created: 3, completed: 4 },
      parentID: 'user-2',
    };

    const partA = completedPart('a1', [pending]);
    const partB = completedPart('b1', [done]);
    const chatA = [{ info: infoA, parts: [partA] }];
    const chatB = [{ info: infoB, parts: [partB] }];
    const firstA = getCurrentTodos(chatA);
    const firstB = getCurrentTodos(chatB);
    expect(firstA).toMatchObject({ sourcePartId: 'a1', shown: [pending] });
    expect(firstB).toMatchObject({ sourcePartId: 'b1', shown: [done] });

    // Evict partA from partCache while keeping chatA's transcript snapshot warm, so a
    // reused snapshot vs a recomputation yields observably different object identity.
    for (let index = 0; index < CURRENT_TODOS_CACHE_MAX_ENTRIES + 4; index++) {
      const filler = message(`filler-${index}`, [completedPart(`filler-part-${index}`, [active])]);
      getCurrentTodos([filler]);
      expect(getCurrentTodos(chatA)).toBe(firstA);
    }

    expect(getCurrentTodos(chatB)).toMatchObject({ sourcePartId: 'b1', shown: [done] });
    expect(getCurrentTodos(chatA)).toBe(firstA);

    const streamedA = getCurrentTodos([{ info: infoA, parts: [partA, textPart('ta', 'more')] }]);
    const streamedB = getCurrentTodos([{ info: infoB, parts: [partB, textPart('tb', 'more')] }]);
    expect(streamedA).toBe(firstA);
    expect(streamedB).toMatchObject({ sourcePartId: 'b1', shown: [done] });
  });

  it('deletes previous anchor cache entries when a row update replaces its info object', () => {
    const baseInfo: AssistantMessage = {
      id: 'row-update-anchor',
      sessionID: 'ses-1',
      role: 'assistant',
      time: { created: 1, completed: 2 },
      parentID: 'user-1',
      modelID: 'test-model',
      providerID: 'test-provider',
      mode: 'code',
      agent: 'test-agent',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const anchorParts: Part[] = [completedPart('anchor-todo', [pending])];
    const oldRow: StoredMessage = { info: baseInfo, parts: anchorParts };
    const first = getCurrentTodos([oldRow]);
    expect(first).toMatchObject({ sourcePartId: 'anchor-todo', shown: [pending] });

    let sentinelCanaryAccesses = 0;
    const sentinels: StoredMessage[] = [];
    for (let index = 0; index < CURRENT_TODOS_CACHE_MAX_ENTRIES - 2; index++) {
      const parts: Part[] = [completedPart(`s${index}`, [done])];
      if (index === 0) {
        parts.push(
          countingPart(textPart('canary-s0'), () => {
            sentinelCanaryAccesses++;
          })
        );
      } else {
        parts.push(textPart(`text-s${index}`));
      }
      const sentinel = message('', parts);
      sentinels.push(sentinel);
      getCurrentTodos([sentinel]);
    }
    expect(getCurrentTodos([oldRow])).toBe(first);

    const updatedRow: StoredMessage = {
      info: { ...baseInfo, cost: 99, time: { ...baseInfo.time, completed: 3 } },
      parts: anchorParts,
    };
    expect(getCurrentTodos([updatedRow])).toBe(first);

    const fillers = Array.from({ length: CURRENT_TODOS_CACHE_MAX_ENTRIES + 4 }, (_, index) =>
      message(`cache-filler-${index}`, [textPart(`cache-filler-text-${index}`)])
    );
    expect(
      getCurrentTodos([message('cache-filler-anchor', [textPart('anchor')]), ...fillers])
    ).toBeNull();

    sentinelCanaryAccesses = 0;
    expect(getCurrentTodos([sentinels[0]!])).toMatchObject({
      sourcePartId: 's0',
      shown: [done],
    });
    expect(sentinelCanaryAccesses).toBe(0);
  });

  it('bounds cache entries, evicts the oldest entry, and refreshes LRU order on reads', () => {
    const messagesAndResults = [] as { messages: StoredMessage[]; result: unknown }[];
    for (let index = 0; index < CURRENT_TODOS_CACHE_MAX_ENTRIES + 1; index++) {
      const messages = [
        message(`m${index}`, [completedPart(`p${index}`, [index === 0 ? pending : done])]),
      ];
      messagesAndResults.push({ messages, result: getCurrentTodos(messages) });
    }

    const first = messagesAndResults[0]!;
    const second = messagesAndResults[1]!;
    const third = messagesAndResults[2]!;

    expect(getCurrentTodos(second.messages)).toBe(second.result);
    for (let index = 0; index < 2; index++) {
      getCurrentTodos([message(`extra${index}`, [completedPart(`extra-part${index}`, [done])])]);
    }

    expect(getCurrentTodos(second.messages)).toBe(second.result);
    const thirdAgain = getCurrentTodos(third.messages);
    expect(thirdAgain).toEqual(third.result);
    expect(thirdAgain).not.toBe(third.result);

    const firstAgain = getCurrentTodos(first.messages);
    expect(firstAgain).toEqual(first.result);
    expect(firstAgain).not.toBe(first.result);
  });

  it('expires cached entries after the TTL', () => {
    let now = 1_000;
    const nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const messages = [message('m1', [completedPart('p1', [pending])])];
      const first = getCurrentTodos(messages);
      expect(getCurrentTodos(messages)).toBe(first);

      now += CURRENT_TODOS_CACHE_TTL_MS;
      const expired = getCurrentTodos(messages);
      expect(expired).toEqual(first);
      expect(expired).not.toBe(first);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('recomputes results after explicit invalidation', () => {
    const messages = [message('m1', [completedPart('p1', [pending])])];
    const first = getCurrentTodos(messages);
    expect(getCurrentTodos(messages)).toBe(first);

    invalidateCurrentTodosCache();
    const invalidated = getCurrentTodos(messages);
    expect(invalidated).toEqual(first);
    expect(invalidated).not.toBe(first);
  });

  it('invalidates tool presentation caches alongside current todo caches', () => {
    let contentReads = 0;
    const todo = {
      get content() {
        contentReads++;
        return 'Cached task';
      },
      status: 'completed',
    };
    const metadata = { todos: [todo] };
    expect(getTodoPresentation([], metadata).total).toBe(1);
    const readsAfterFirst = contentReads;
    expect(getTodoPresentation([], metadata).total).toBe(1);
    expect(contentReads).toBe(readsAfterFirst);

    invalidateCurrentTodosCache();
    expect(getTodoPresentation([], metadata).total).toBe(1);
    expect(contentReads).toBeGreaterThan(readsAfterFirst);
  });

  it('isolates interleaved chats sharing a sessionID', () => {
    const chatA = [message('same', [completedPart('p1', [pending])])];
    const chatB = [message('same', [completedPart('p2', [done])])];

    const firstA = getCurrentTodos(chatA);
    const firstB = getCurrentTodos(chatB);
    expect(firstA?.shown).toEqual([pending]);
    expect(firstB?.shown).toEqual([done]);

    expect(getCurrentTodos(chatA)).toBe(firstA);
    expect(getCurrentTodos(chatB)).toBe(firstB);
    expect(getCurrentTodos(chatA)?.sourcePartId).toBe('p1');
    expect(getCurrentTodos(chatB)?.sourcePartId).toBe('p2');
  });
});
